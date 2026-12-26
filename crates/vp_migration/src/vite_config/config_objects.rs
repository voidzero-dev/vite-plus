//! Find the config objects that the default export of a Vite config evaluates to.

use std::{cell::Cell, ops::Range, path::Path, rc::Rc};

use ast_grep_core::{Doc, Node};
use vp_error::Error;

use super::{
    MERGE_CONFIG_RULES, decl_binds_name, default_export_seed_nodes, enclosing_function,
    has_unsupported_direct_return, is_in_projects, key_override::returns_argument,
    pattern_binds_name, range_in_any, scope_binds_name, unused_declaration_ranges,
};
use crate::ast_grep;

/// The values of the default export of a Vite config.
pub(super) struct ConfigObjects<'a, D: Doc> {
    vite_config: &'a Path,
    /// The ranges that `MERGE_CONFIG_RULES` match.
    editable: Vec<Range<usize>>,
    /// The object literals and the variables of `return config` statements that a merge edits.
    pub(super) configs: Vec<Node<'a, D>>,
    /// The results of the default export that a merge cannot edit.
    pub(super) other_values: Vec<Node<'a, D>>,
    /// Whether this module can follow the default export. If not, `configs` can miss a result.
    pub(super) known: bool,
    /// Whether a merge into `configs` reaches each result of the default export.
    pub(super) complete: bool,
    /// The variables that `follow` read: the offset, whether it read the initial value, the number
    /// of `configs` before it, and the result.
    visited: Vec<(usize, bool, usize, Option<Followed>)>,
    /// The functions that `follow` reads now.
    calls: Vec<Call<'a, D>>,
    /// The results of [`variable_values`] for the offsets of declarations.
    values: Vec<(usize, Option<Rc<VariableValues<'a, D>>>)>,
    /// The number of `follow` calls.
    steps: usize,
}

/// A function that `follow` reads.
struct Call<'a, D: Doc> {
    /// The offset of the function.
    function: usize,
    /// `None` for a function that the file does not call, such as a callback.
    arguments: Option<Vec<Node<'a, D>>>,
    /// The number of `visited` variables before the call.
    visited: usize,
}

/// The limit for `steps`, because each function in a chain can call the next one more than once.
const MAX_STEPS: usize = 10_000;

/// The same limit for [`Aliases::steps`]. A file has an alias search for each variable that the
/// lookup reads.
const MAX_ALIAS_STEPS: usize = 1_000;

/// The result of [`ConfigObjects::follow`] for a value.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Followed {
    /// A merge into `configs` always reaches the value.
    Editable,
    /// A merge into `configs` reaches the value if an unknown function returns its argument.
    Assumed,
    /// A merge into `configs` reaches the value, but the value can be `undefined`.
    Optional,
    /// The value, or one of its possible results, is in `other_values`.
    Fixed,
    /// The value has an unknown form.
    Unknown,
}

/// Find the config objects that the default export evaluates to. If it has an unknown form, use all
/// matches of `MERGE_CONFIG_RULES` that can affect it.
pub(super) fn find_config_objects<'a, D: Doc>(
    root: &Node<'a, D>,
    vite_config: &'a Path,
) -> Result<ConfigObjects<'a, D>, Error> {
    let mut matches = Vec::new();
    for rule in &ast_grep::load_rules(MERGE_CONFIG_RULES)? {
        for node in root.find_all(&rule.matcher) {
            // The first object is the config. Only `return config` has none.
            matches.extend(
                node.dfs()
                    .find(|child| child.kind() == "object")
                    .or_else(|| node.children().find(|child| child.kind() == "identifier")),
            );
        }
    }
    let mut objects = ConfigObjects {
        vite_config,
        editable: matches.iter().map(Node::range).collect(),
        configs: Vec::new(),
        other_values: Vec::new(),
        known: true,
        complete: false,
        visited: Vec::new(),
        calls: Vec::new(),
        values: Vec::new(),
        steps: 0,
    };
    let exports: Vec<_> = default_export_seed_nodes(root).iter().map(exported_value).collect();
    if exports.iter().any(|export| reexport_source(export).is_some()) {
        // Another module declares the config, so this file has no object to edit.
        return Ok(objects);
    }
    match objects.follow_one_of(&exports, false) {
        Followed::Editable | Followed::Assumed | Followed::Optional => objects.complete = true,
        Followed::Fixed => {}
        Followed::Unknown => {
            let unused = unused_declaration_ranges(root);
            matches.retain(|config| {
                let range = config.range();
                !range_in_any(&range, &unused)
                    && !is_in_projects(config)
                    // A config inside another one is not a Vite+ config.
                    && !objects.editable.iter().any(|outer| {
                        *outer != range && range_in_any(&range, std::slice::from_ref(outer))
                    })
            });
            objects.configs = matches;
            objects.known = false;
            objects.complete = !has_unsupported_direct_return(root, &unused);
        }
    }
    Ok(objects)
}

impl<'a, D: Doc> ConfigObjects<'a, D> {
    /// Add the config objects that `value` evaluates to. An unknown value adds nothing.
    fn follow(&mut self, value: &Node<'a, D>) -> Followed {
        self.steps += 1;
        if self.steps > MAX_STEPS {
            return Followed::Unknown;
        }
        let value = without_wrappers(value);
        if self.editable.contains(&value.range()) {
            if !self.configs.iter().any(|config| config.range() == value.range()) {
                self.configs.push(value);
            }
            return Followed::Editable;
        }
        let is_argument = |call: &Call<'a, D>| {
            let mut arguments = call.arguments.iter().flatten();
            arguments.any(|argument| without_wrappers(argument).range() == value.range())
        };
        if let Some(index) = self.calls.iter().position(is_argument) {
            // The argument belongs to the code around the call, which can call the function again.
            let visited = self.visited.split_off(self.calls[index].visited);
            let calls = self.calls.split_off(index);
            let result = self.follow(&value);
            self.visited.truncate(calls[0].visited);
            self.visited.extend(visited);
            self.calls.extend(calls);
            return result;
        }
        match value.kind().as_ref() {
            "object" => self.follow_last_of(&value, named_children(&value)),
            "identifier" | "shorthand_property_identifier" => match find_declaration(&value) {
                Some(function) if function.kind() == "function_declaration" => {
                    self.follow_function(&function, None)
                }
                Some(declaration) if declaration.kind() != "import_statement" => {
                    self.follow_variable(&declaration, &value)
                }
                _ => Followed::Unknown,
            },
            "ternary_expression" => {
                let branches = ["consequence", "alternative"].map(|branch| value.field(branch));
                self.follow_one_of(&branches.into_iter().flatten().collect::<Vec<_>>(), false)
            }
            "assignment_expression" => {
                value.field("right").map_or(Followed::Unknown, |right| self.follow(&right))
            }
            "call_expression" => self.follow_call(&value),
            // A config function
            _ => find_function(&value)
                .map_or(Followed::Unknown, |function| self.follow_function(&function, None)),
        }
    }

    fn follow_call(&mut self, call: &Node<'a, D>) -> Followed {
        let arguments = call_arguments(call);
        let Some(callee) = call.field("function") else { return Followed::Unknown };
        if let Some(function) = find_function(&callee) {
            let state = self.state();
            let result = self.follow_function(&function, Some(arguments.clone()));
            if result != Followed::Fixed || !arguments.iter().any(|a| self.has_config_option(a)) {
                return result;
            }
            self.restore(state);
            return Followed::Unknown;
        }
        // The function is an argument of a function around the call.
        if find_declaration(&callee).is_some_and(|callee| self.argument(&callee).is_some()) {
            return self.follow(&callee);
        }
        if arguments.is_empty() {
            return Followed::Unknown;
        }
        let helper = config_helper(&callee);
        if helper == Some(Helper::Merge) {
            return self.follow_last_of(call, arguments);
        }

        // Other functions that receive a config, such as `withPlugins(config)`, usually return it.
        // Edit each argument that the function can return, because one of them can be a Vitest
        // project.
        let count = arguments.len();
        let mut result = Followed::Fixed;
        for (index, argument) in arguments.iter().enumerate() {
            if helper.is_none() && self.has_config_option(argument) {
                if result == Followed::Fixed {
                    result = Followed::Unknown;
                }
                continue;
            }
            let state = self.state();
            let followed = self.follow(argument);
            if (followed == Followed::Fixed && count > 1)
                || (helper.is_none() && !returns_argument(&callee, index, count, self.vite_config))
            {
                self.restore(state);
            } else if followed == Followed::Unknown {
                self.restore(state);
                if result == Followed::Fixed {
                    result = Followed::Unknown;
                }
            } else if helper.is_some() || followed != Followed::Editable {
                return followed;
            } else {
                result = Followed::Assumed;
            }
        }
        if result == Followed::Fixed {
            self.other_values.push(call.clone());
        }
        result
    }

    /// Whether `argument` has a config as an option, such as `{ vite: defineConfig({}) }`.
    fn has_config_option(&mut self, argument: &Node<'a, D>) -> bool {
        if argument.kind() != "object" || self.editable.contains(&argument.range()) {
            return false;
        }
        named_children(argument).into_iter().any(|option| {
            let state = self.state();
            let followed = self.follow(&option.field("value").unwrap_or(option));
            self.restore(state);
            followed == Followed::Editable
        })
    }

    /// Follow the results of a function. `arguments` are the values of its parameters.
    fn follow_function(
        &mut self,
        function: &Node<'a, D>,
        arguments: Option<Vec<Node<'a, D>>>,
    ) -> Followed {
        let offset = function.range().start;
        if self.calls.iter().any(|call| call.function == offset) {
            return Followed::Unknown;
        }
        // The next call of this function can have other arguments.
        let visited = self.visited.clone();
        self.calls.push(Call { function: offset, arguments, visited: visited.len() });
        let (results, always_returns) = function_results(function);
        let result = self.follow_one_of(&results, !always_returns);
        self.calls.pop();
        self.visited = visited;
        result
    }

    /// Follow the values of the variable or parameter `name`, and the ones that the file copies into
    /// it.
    fn follow_variable(&mut self, declaration: &Node<'a, D>, name: &Node<'a, D>) -> Followed {
        let offset = declaration.range().start;
        let cached = self.values.iter().find(|(cached, _)| *cached == offset);
        let values = if let Some((_, values)) = cached {
            values.clone()
        } else {
            let values = variable_values(declaration, &name.text()).map(Rc::new);
            self.values.push((offset, values.clone()));
            values
        };
        let Some(values) = values else { return Followed::Unknown };
        let has_initial = values.has_initial(name);
        if let Some((_, _, configs, result)) = self
            .visited
            .iter()
            .find(|(visited, initial, ..)| *visited == offset && *initial == has_initial)
        {
            // Without a result, the value refers to itself, such as `config = wrap(config)`.
            return result.unwrap_or(if self.configs.len() > *configs {
                Followed::Editable
            } else {
                Followed::Unknown
            });
        }
        let initial = if !has_initial {
            None
        } else if declaration.kind() == "variable_declarator" {
            declaration.field("value")
        } else {
            let Some((parameter, arguments)) = self.argument(declaration) else {
                return Followed::Unknown;
            };
            let argument = arguments.get(parameter).cloned();
            match declaration.field("value") {
                Some(default) => {
                    argument.filter(|value| value.kind() != "undefined").or(Some(default))
                }
                None => argument,
            }
        };
        let index = self.visited.len();
        self.visited.push((offset, has_initial, self.configs.len(), None));
        let copied = values.changes.iter().filter_map(|(change, always)| match change {
            Change::Copy(value) if *always => Some(value.clone()),
            _ => None,
        });
        let result = match initial {
            Some(initial) if values.assigned.is_empty() => {
                let layers: Vec<_> = std::iter::once(initial.clone()).chain(copied).collect();
                if layers.len() > 1 {
                    self.follow_last_of(&initial, layers)
                } else {
                    self.follow_one_of(&layers, false)
                }
            }
            initial => {
                let is_optional = has_initial && initial.is_none();
                let values: Vec<_> =
                    initial.into_iter().chain(values.assigned.iter().cloned()).collect();
                self.follow_one_of(&values, is_optional)
            }
        };
        self.visited[index].3 = Some(result);
        result
    }

    /// The index of `parameter`, and the arguments of the call that sets it.
    fn argument(&self, parameter: &Node<'a, D>) -> Option<(usize, &[Node<'a, D>])> {
        let (function, index) = parameter_position(parameter)?;
        let call = self.calls.iter().find(|call| call.function == function)?;
        Some((index, call.arguments.as_deref()?))
    }

    /// Follow `values` if the result is one of them.
    fn follow_one_of(&mut self, values: &[Node<'a, D>], mut is_optional: bool) -> Followed {
        let mut unknown = Vec::new();
        let mut results = Vec::new();
        for value in values {
            if matches!(value.kind().as_ref(), "undefined" | "null") {
                is_optional = true;
                continue;
            }
            match self.follow(value) {
                Followed::Unknown => unknown.push(value.clone()),
                result => results.push(result),
            }
        }
        if results.is_empty() {
            return Followed::Unknown;
        }
        if !unknown.is_empty() || results.contains(&Followed::Fixed) {
            self.other_values.append(&mut unknown);
            Followed::Fixed
        } else if is_optional || results.contains(&Followed::Optional) {
            Followed::Optional
        } else if results.contains(&Followed::Assumed) {
            Followed::Assumed
        } else {
            Followed::Editable
        }
    }

    /// Follow the last of `values` that a merge can always edit. All of them apply to `result` in
    /// this order.
    fn follow_last_of(&mut self, result: &Node<'a, D>, mut values: Vec<Node<'a, D>>) -> Followed {
        let mut assumed = None;
        while let Some(value) = values.pop() {
            let spread = (value.kind() == "spread_element")
                .then(|| named_children(&value).into_iter().next())
                .flatten();
            let state = self.state();
            let followed = self.follow(&spread.unwrap_or(value));
            if followed == Followed::Editable {
                return Followed::Editable;
            }
            if followed == Followed::Assumed && assumed.is_none() {
                assumed = Some(self.configs[state.0..].to_vec());
            }
            self.restore(state);
        }
        if let Some(configs) = assumed {
            self.configs.extend(configs);
            return Followed::Assumed;
        }
        self.other_values.push(result.clone());
        Followed::Fixed
    }

    /// The number of values before a call of `follow`, for [`Self::restore`].
    fn state(&self) -> (usize, usize, usize) {
        (self.configs.len(), self.other_values.len(), self.visited.len())
    }

    /// Remove the values that `follow` added after `state`.
    fn restore(&mut self, (configs, other_values, visited): (usize, usize, usize)) {
        self.configs.truncate(configs);
        self.other_values.truncate(other_values);
        for (.., result) in &mut self.visited[visited..] {
            *result = Some(Followed::Unknown);
        }
    }
}

/// The expression of a default export that `default_export_seed_nodes` found.
///
/// For a value of another module, see [`reexport_source`].
pub(super) fn exported_value<'a, D: Doc>(export: &Node<'a, D>) -> Node<'a, D> {
    export
        .field("value")
        .or_else(|| export.field("declaration"))
        // `export = config`
        .or_else(|| export.children().skip_while(|child| child.kind() != "=").nth(1))
        .unwrap_or_else(|| export.clone())
}

/// The local function that `value` is or refers to, without a `defineConfig` call around it.
pub(super) fn find_function<'a, D: Doc>(value: &Node<'a, D>) -> Option<Node<'a, D>> {
    let value = without_wrappers(value);
    if !matches!(value.kind().as_ref(), "identifier" | "shorthand_property_identifier") {
        return function_literal(&value);
    }
    let declaration = find_declaration(&value)?;
    match declaration.kind().as_ref() {
        "function_declaration" => Some(declaration),
        "variable_declarator" => {
            let is_constant = is_constant(&declaration, &value.text());
            function_literal(&declaration.field("value").filter(|_| is_constant)?)
        }
        _ => None,
    }
}

fn function_literal<'a, D: Doc>(value: &Node<'a, D>) -> Option<Node<'a, D>> {
    let value = without_wrappers(value);
    match value.kind().as_ref() {
        "arrow_function" | "function_expression" | "function_declaration" => Some(value),
        "call_expression" if config_helper(&value.field("function")?) == Some(Helper::Define) => {
            function_literal(call_arguments(&value).first()?)
        }
        _ => None,
    }
}

/// The values that `function` returns, and whether it always returns one of them.
pub(super) fn function_results<'a, D: Doc>(function: &Node<'a, D>) -> (Vec<Node<'a, D>>, bool) {
    let Some(body) = function.field("body") else { return (Vec::new(), false) };
    if body.kind() != "statement_block" {
        return (vec![body], true);
    }
    let mut always = always_runs(&body, &|_| false);
    let mut results = Vec::new();
    for statement in body.dfs().filter(|node| {
        node.kind() == "return_statement"
            && enclosing_function(node).is_some_and(|owner| owner.range() == function.range())
    }) {
        let value = named_children(&statement).into_iter().next();
        always &= value.is_some();
        results.extend(value);
    }
    (results, always)
}

/// Whether `statement` always returns, throws, or runs a statement that `is_match` accepts. `false`
/// if this is not certain.
fn always_runs<'a, D: Doc>(
    statement: &Node<'a, D>,
    is_match: &dyn Fn(&Node<'a, D>) -> bool,
) -> bool {
    let any = |node: &Node<'a, D>| node.children().any(|child| always_runs(&child, is_match));
    let field = |name| statement.field(name).is_some_and(|child| always_runs(&child, is_match));
    match statement.kind().as_ref() {
        "return_statement" | "throw_statement" => true,
        "expression_statement" => is_match(statement),
        "statement_block" | "else_clause" => any(statement),
        "if_statement" => field("consequence") && field("alternative"),
        "try_statement" => field("finalizer") || (field("body") && field("handler")),
        "finally_clause" | "catch_clause" => field("body"),
        "switch_statement" => {
            let cases = statement.field("body").map_or_else(Vec::new, |body| named_children(&body));
            cases.iter().any(|case| case.kind() == "switch_default")
                && cases.last().is_some_and(any)
                && cases.iter().all(|case| {
                    // A case without a `break` statement continues in the next one.
                    let breaks = case.dfs().filter(|node| node.kind() == "break_statement").count();
                    breaks == 0 || (breaks == 1 && ends_with_break(case) && any(case))
                })
        }
        _ => false,
    }
}

/// Whether the last statement of a `switch` case, or of the block in it, is `break`.
fn ends_with_break<D: Doc>(case: &Node<'_, D>) -> bool {
    named_children(case).last().is_some_and(|last| {
        last.kind() == "break_statement"
            || (last.kind() == "statement_block" && ends_with_break(last))
    })
}

/// The offset of the function that declares `parameter`, and the index of the parameter.
pub(super) fn parameter_position<D: Doc>(parameter: &Node<'_, D>) -> Option<(usize, usize)> {
    let function = enclosing_function(parameter)?;
    let index = parameters(&function).iter().position(|node| node.range() == parameter.range())?;
    Some((function.range().start, index))
}

pub(super) fn parameters<'a, D: Doc>(function: &Node<'a, D>) -> Vec<Node<'a, D>> {
    function.field("parameter").map_or_else(
        || function.field("parameters").map_or_else(Vec::new, |list| named_children(&list)),
        |parameter| vec![parameter],
    )
}

/// The children of `node` without punctuation and comments.
pub(super) fn named_children<'a, D: Doc>(node: &Node<'a, D>) -> Vec<Node<'a, D>> {
    node.children().filter(|child| child.is_named() && child.kind() != "comment").collect()
}

/// `node` without the parentheses, type assertions, and `await` around it.
pub(super) fn without_wrappers<'a, D: Doc>(node: &Node<'a, D>) -> Node<'a, D> {
    let inner = match node.kind().as_ref() {
        "parenthesized_expression"
        | "as_expression"
        | "satisfies_expression"
        | "non_null_expression"
        | "await_expression" => named_children(node).into_iter().next(),
        "type_assertion" => named_children(node).pop(),
        _ => None,
    };
    inner.map_or_else(|| node.clone(), |inner| without_wrappers(&inner))
}

pub(super) fn call_arguments<'a, D: Doc>(call: &Node<'a, D>) -> Vec<Node<'a, D>> {
    call.field("arguments").map_or_else(Vec::new, |list| named_children(&list))
}

/// A function of Vite or Vitest that receives a config.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Helper {
    /// `defineConfig` or `defineProject`, which returns its argument.
    Define,
    /// `mergeConfig` or `Object.assign`. The last argument applies.
    Merge,
}

/// The [`Helper`] that `callee` refers to. Unlike `is_define_config_call`, this follows import
/// aliases and namespaces.
pub(super) fn config_helper<D: Doc>(callee: &Node<'_, D>) -> Option<Helper> {
    let callee = without_wrappers(callee);
    if callee.text() == "Object.assign" {
        return Some(Helper::Merge);
    }
    if let Some(import) = find_import(&callee) {
        return helper_of(Some(&import.source.module), &import.export);
    }
    // `mergeConfig`, or `vite.mergeConfig`
    let (object, name) = match callee.field("property") {
        Some(property) => (callee.field("object")?, property),
        None => (callee.clone(), callee),
    };
    // The file does not declare the name, or gets it from a value such as `await import(path)`.
    if find_declaration(&object).is_some() { None } else { helper_of(None, &name.text()) }
}

/// The [`Helper`] that `module` exports as `name`. Without a module, only the name is known.
pub(super) fn helper_of(module: Option<&str>, name: &str) -> Option<Helper> {
    if module.is_some_and(|module| {
        !matches!(
            module,
            "vite" | "vite-plus" | "rolldown-vite" | "vitest" | "@voidzero-dev/vite-plus-core"
        ) && !["vite-plus/", "vitest/"].iter().any(|package| module.starts_with(package))
    }) {
        return None;
    }
    match name {
        "defineConfig" | "defineProject" => Some(Helper::Define),
        "mergeConfig" => Some(Helper::Merge),
        _ => None,
    }
}

/// How a file loads a module. Each one can select another file of a package.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Loader {
    /// `import shared from 'module'`
    Import,
    /// `import('module')`
    DynamicImport,
    Require,
    /// `require` from `createRequire`, with the path of another file
    OtherRequire,
}

/// A module that the file loads.
pub(super) struct Source {
    pub(super) module: String,
    pub(super) loader: Loader,
}

/// A function or value that the file imports from a module.
pub(super) struct Import {
    pub(super) source: Source,
    pub(super) export: String,
}

/// The import that `value` refers to: `config`, or `shared.config` for a namespace.
pub(super) fn find_import<D: Doc>(value: &Node<'_, D>) -> Option<Import> {
    let value = without_wrappers(value);
    if value.kind() == "member_expression" {
        let object = without_wrappers(&value.field("object")?);
        let export = value.field("property")?.text().into_owned();
        let source = module_source(&object).or_else(|| {
            let name = object.text();
            let binding = find_binding(&name, &object)?;
            if binding.kind() != "import_statement" {
                // `const vite = require('vite')`
                return module_source(
                    &binding.field("value").filter(|_| declares(&binding, &name))?,
                )
                .filter(|_| is_constant(&binding, &name));
            }
            // The default export of a package usually has the other exports as properties.
            statement_source(&binding).filter(|source| {
                import_binding(&binding, &name).is_none() || !source.module.starts_with('.')
            })
        })?;
        return Some(Import { source, export });
    }
    let name = value.text();
    let binding = find_binding(&name, &value)?;
    if binding.kind() == "import_statement" {
        let (_, export) = import_binding(&binding, &name)?;
        return Some(Import { source: statement_source(&binding)?, export });
    }
    // `const { defineConfig } = require('vite')`
    let Destructured::Property(export) = destructured(&binding, &name)?.1 else { return None };
    let source = module_source(&binding.field("value")?)?;
    is_constant(&binding, &name).then_some(Import { source, export })
}

/// Whether the variable `name` that `declaration` declares always has its initial value.
fn is_constant<D: Doc>(declaration: &Node<'_, D>, name: &str) -> bool {
    assigned_values(declaration, name).is_some_and(|assigned| assigned.is_empty())
}

/// The module of `import * as identifier`.
pub(super) fn namespace_source<D: Doc>(identifier: &Node<'_, D>) -> Option<Source> {
    let name = identifier.text();
    let binding = find_binding(&name, identifier)?;
    (binding.kind() == "import_statement" && import_binding(&binding, &name).is_none())
        .then(|| statement_source(&binding))
        .flatten()
}

/// The module that `value` loads, for `require('module')` and `await import('module')`.
pub(super) fn module_source<D: Doc>(value: &Node<'_, D>) -> Option<Source> {
    let call = without_wrappers(value);
    let callee = call.field("function")?;
    let loader = match callee.text().as_ref() {
        "require" if find_binding("require", &callee).is_none_or(|b| is_own_require(&b)) => {
            Loader::Require
        }
        "require" => Loader::OtherRequire,
        "import" => Loader::DynamicImport,
        _ => return None,
    };
    let arguments = call_arguments(&call);
    let module = string_value(arguments.first().filter(|source| source.kind() == "string")?);
    Some(Source { module, loader })
}

/// Whether `declaration` gives `createRequire(import.meta.url)` to `require`, or the same with
/// another expression for the path of the file.
fn is_own_require<D: Doc>(declaration: &Node<'_, D>) -> bool {
    declaration.field("value").is_some_and(|value| {
        value.field("function").is_some_and(|callee| callee.text().ends_with("createRequire"))
            && call_arguments(&value).first().is_some_and(|path| {
                matches!(
                    path.text().as_ref(),
                    "import.meta.url" | "import.meta.filename" | "__filename"
                )
            })
    })
}

/// The module that an `import` or `export` statement loads.
fn statement_source<D: Doc>(statement: &Node<'_, D>) -> Option<Source> {
    let module = string_value(&statement.field("source")?);
    Some(Source { module, loader: Loader::Import })
}

/// The part of an object that an object pattern reads.
pub(super) enum Destructured {
    Property(String),
    /// The properties without these ones, for `...rest`. `None` for a computed key.
    Rest(Vec<Option<String>>),
}

/// The node that binds `name` in the object pattern of `declaration`, and the value that it gets.
/// `None` for a nested pattern or a default value.
pub(super) fn destructured<'a, D: Doc>(
    declaration: &Node<'a, D>,
    name: &str,
) -> Option<(Node<'a, D>, Destructured)> {
    let pattern = declaration.field("name").filter(|pattern| pattern.kind() == "object_pattern")?;
    let properties = named_children(&pattern);
    let key = |property: &Node<'a, D>| {
        let key = property.field("key").or_else(|| property.field("left"));
        let key = key.unwrap_or_else(|| property.clone());
        (key.kind() != "computed_property_name").then(|| string_value(&key))
    };
    let node = properties.iter().find(|property| pattern_binds_name(property, name))?;
    let value = match node.kind().as_ref() {
        "shorthand_property_identifier_pattern" => Destructured::Property(name.to_owned()),
        "pair_pattern" if node.field("value")?.kind() == "identifier" => {
            Destructured::Property(key(node)?)
        }
        "rest_pattern" => Destructured::Rest(properties.iter().map(key).collect()),
        _ => return None,
    };
    Some((node.clone(), value))
}

pub(super) fn string_value<D: Doc>(string: &Node<'_, D>) -> String {
    string.text().trim_matches(['\'', '"']).to_owned()
}

/// The node that declares `name` in an import statement, and the name of the export. `None` for a
/// namespace import.
pub(super) fn import_binding<'a, D: Doc>(
    statement: &Node<'a, D>,
    name: &str,
) -> Option<(Node<'a, D>, String)> {
    if statement.kind() != "import_statement" {
        return None;
    }
    let clause = statement.children().find(|child| child.kind() == "import_clause")?;
    clause.children().find_map(|child| match child.kind().as_ref() {
        "identifier" if child.text() == name => Some((child, "default".to_owned())),
        "named_imports" => child
            .children()
            .filter(|specifier| specifier.kind() == "import_specifier")
            .find(|specifier| {
                specifier
                    .field("alias")
                    .or_else(|| specifier.field("name"))
                    .is_some_and(|local| local.text() == name)
            })
            .and_then(|specifier| {
                let export = string_value(&specifier.field("name")?);
                Some((specifier, export))
            }),
        _ => None,
    })
}

/// The module that supplies `export`, for `export { name } from 'module'`.
pub(super) fn reexport_source<D: Doc>(export: &Node<'_, D>) -> Option<Source> {
    let specifier = export.parent().filter(|parent| parent.kind() == "export_specifier")?;
    statement_source(&specifier.ancestors().find(|node| node.kind() == "export_statement")?)
}

/// The node that declares `identifier`: a `variable_declarator`, a `function_declaration`, an
/// `import_statement`, or a parameter. `None` for other bindings, such as destructured names and
/// namespace imports.
pub(super) fn find_declaration<'a, D: Doc>(identifier: &Node<'a, D>) -> Option<Node<'a, D>> {
    let name = identifier.text();
    find_binding(&name, identifier).filter(|declaration| declares(declaration, &name))
}

/// Whether `declaration` gives the whole value to `name`, and not a part of it.
pub(super) fn declares<D: Doc>(declaration: &Node<'_, D>, name: &str) -> bool {
    match declaration.kind().as_ref() {
        "import_statement" => import_binding(declaration, name).is_some(),
        "function_declaration" => true,
        "variable_declarator" => declaration.field("name").is_some_and(|n| n.text() == name),
        "class_declaration" | "generator_function_declaration" => false,
        _ => declaration.field("pattern").unwrap_or_else(|| declaration.clone()).text() == name,
    }
}

/// The declaration of `name` that applies at `node`. It can have a pattern or a namespace. For the
/// variable of a `for...of` loop, this is the whole statement.
pub(super) fn find_binding<'a, D: Doc>(name: &str, node: &Node<'a, D>) -> Option<Node<'a, D>> {
    let is_namespace = |statement: &Node<'a, D>| {
        statement.kind() == "import_statement"
            && statement.dfs().any(|node| {
                node.kind() == "namespace_import"
                    && node.children().any(|child| child.text() == name)
            })
    };
    for scope in node.ancestors() {
        if matches!(
            scope.kind().as_ref(),
            "program" | "statement_block" | "switch_case" | "switch_default"
        ) {
            let mut statements = scope
                .children()
                .map(|statement| statement.field("declaration").unwrap_or(statement));
            if let Some(declaration) = statements.find(|statement| {
                decl_binds_name(statement, name)
                    || import_binding(statement, name).is_some()
                    || is_namespace(statement)
            }) {
                let declarator = declaration.children().find(|declarator| {
                    declarator.kind() == "variable_declarator"
                        && declarator
                            .field("name")
                            .is_some_and(|pattern| pattern_binds_name(&pattern, name))
                });
                return Some(declarator.unwrap_or(declaration));
            }
        }
        if scope_binds_name(&scope, node, name) {
            if scope.kind() == "for_in_statement" {
                return Some(scope);
            }
            return parameters(&scope)
                .into_iter()
                .find(|parameter| pattern_binds_name(parameter, name));
        }
    }
    None
}

pub(super) struct VariableValues<'a, D: Doc> {
    /// The values of assignments, without the initial value.
    pub(super) assigned: Vec<Node<'a, D>>,
    /// The statements that change the object in the variable, and whether they always apply.
    pub(super) changes: Vec<(Change<'a, D>, bool)>,
    /// The end of the first statement that always assigns the variable.
    pub(super) replaced_at: Option<usize>,
}

/// A change of an object in a variable.
pub(super) enum Change<'a, D: Doc> {
    /// `Object.assign` copies the value into the object.
    Copy(Node<'a, D>),
    /// The call has the object as the argument with this index.
    Call(Node<'a, D>, usize),
    /// `config.key = value`
    Set(String),
    /// `config[key] = value`, or a call that can set any key
    UnknownKey,
    /// `delete config.key`. `None` for `delete config[key]`
    Delete(Option<String>),
}

impl<D: Doc> VariableValues<'_, D> {
    /// Whether the variable can have its initial value where the file reads it as `name`.
    pub(super) fn has_initial(&self, name: &Node<'_, D>) -> bool {
        has_initial(self.replaced_at, name)
    }
}

/// Whether a variable can have its initial value at `name`, for [`VariableValues::replaced_at`].
pub(super) fn has_initial<D: Doc>(replaced_at: Option<usize>, name: &Node<'_, D>) -> bool {
    replaced_at.is_none_or(|end| name.range().start < end)
}

/// Whether `node` refers to the variable `name` that `declaration` declares. Another function can
/// have a variable with the same name.
fn is_variable<D: Doc>(node: &Node<'_, D>, declaration: &Node<'_, D>, name: &str) -> bool {
    let node = without_wrappers(node);
    node.text() == name
        && find_binding(name, &node).is_some_and(|found| found.range() == declaration.range())
}

/// Find the values that the file assigns to the variable, parameter, or import `name` that
/// `declaration` declares. `None` if one of them is unknown.
fn assigned_values<'a, D: Doc>(declaration: &Node<'a, D>, name: &str) -> Option<Vec<Node<'a, D>>> {
    let mut assigned = Vec::new();
    let is_same = |node: &Node<'a, D>| {
        find_binding(name, node).is_some_and(|found| found.range() == declaration.range())
    };
    for node in declaration.ancestors().last()?.dfs() {
        match node.kind().as_ref() {
            "assignment_expression" | "augmented_assignment_expression" => {
                let Some(left) = node.field("left").map(|left| without_wrappers(&left)) else {
                    continue;
                };
                if left.kind() == "identifier" {
                    if is_variable(&left, declaration, name) {
                        assigned.extend(node.field("right"));
                    }
                } else if pattern_binds_name(&left, name) && is_same(&left) {
                    return None;
                }
            }
            "for_in_statement"
                if node.field("kind").is_none()
                    && node.field("left").is_some_and(|left| pattern_binds_name(&left, name))
                    && is_same(&node) =>
            {
                return None;
            }
            _ => {}
        }
    }
    Some(assigned)
}

/// Find the values that the file gives to the variable, parameter, or import `name` that
/// `declaration` declares. `None` if the file assigns an unknown value.
pub(super) fn variable_values<'a, D: Doc>(
    declaration: &Node<'a, D>,
    name: &str,
) -> Option<VariableValues<'a, D>> {
    let assigned = assigned_values(declaration, name)?;
    let mut changes = Vec::new();
    let is_variable = |node: &Node<'a, D>| is_variable(node, declaration, name);
    let block = declaring_block(declaration);
    // Whether the statement of `node` is in the block that declares the variable
    let is_in_block = |node: &Node<'a, D>| {
        block.as_ref().is_some_and(|block| {
            statement_of(node)
                .and_then(|statement| statement.parent())
                .is_some_and(|parent| parent.range() == block.range())
        })
    };
    let root = declaration.ancestors().last()?;
    let aliases = Aliases::find(declaration, name, &root);
    for node in root.dfs() {
        match node.kind().as_ref() {
            "assignment_expression" | "augmented_assignment_expression" => {
                let Some(left) = node.field("left").map(|left| without_wrappers(&left)) else {
                    continue;
                };
                if let Some(object) = left.field("object").filter(|o| aliases.is_object(o)) {
                    let always = node.kind() == "assignment_expression"
                        && is_variable(&without_wrappers(&object))
                        && is_in_block(&node);
                    changes.push(
                        accessed_key(&left)
                            .map_or((Change::UnknownKey, false), |key| (Change::Set(key), always)),
                    );
                }
            }
            "unary_expression" if node.field("operator").is_some_and(|o| o.text() == "delete") => {
                let Some(target) = node.field("argument") else { continue };
                let target = without_wrappers(&target);
                if target.field("object").is_some_and(|object| aliases.is_object(&object)) {
                    changes.push((Change::Delete(accessed_key(&target)), false));
                }
            }
            "call_expression" => {
                let Some(callee) = node.field("function") else { continue };
                let arguments = call_arguments(&node);
                if let Some(name) = global_method(&callee, "Object") {
                    if !arguments.first().is_some_and(|target| aliases.is_object(target)) {
                        continue;
                    }
                    if name == "assign" {
                        let always = is_variable(&arguments[0]) && is_in_block(&node);
                        let values = arguments.into_iter().skip(1);
                        changes.extend(values.map(|value| (Change::Copy(value), always)));
                    } else if name.starts_with("defineProp") {
                        changes.push((Change::UnknownKey, false));
                    }
                    continue;
                }
                if ["console", "JSON"].iter().any(|object| global_method(&callee, object).is_some())
                {
                    continue;
                }
                if aliases.has_unknown_callback(&callee, &arguments) {
                    changes.push((Change::UnknownKey, false));
                }
                for (index, argument) in arguments.iter().enumerate() {
                    let argument = without_wrappers(argument);
                    let depths = aliases.depths(&argument);
                    if depths == Depths::NONE {
                        continue;
                    }
                    if is_variable(&argument)
                        || (depths == Depths::OBJECT && argument.kind() == "identifier")
                    {
                        changes.push((Change::Call(node.clone(), index), false));
                    } else if !matches!(argument.kind().as_ref(), "object" | "array")
                        || ignores_result(&node)
                    {
                        // `apply({ config });` can change the variable. A call with a result, such
                        // as `load({ config })`, usually only reads it.
                        changes.push((Change::UnknownKey, false));
                    }
                }
            }
            _ => {}
        }
    }
    let is_assignment = |statement: &Node<'a, D>| {
        named_children(statement).first().is_some_and(|expression| {
            expression.kind() == "assignment_expression"
                && expression.field("left").is_some_and(|left| is_variable(&left))
        })
    };
    let replaced_at = if assigned.is_empty() {
        None
    } else {
        block.and_then(|block| {
            block
                .children()
                .find(|statement| always_runs(statement, &is_assignment))
                .map(|statement| statement.range().end)
        })
    };
    Some(VariableValues { assigned, changes, replaced_at })
}

/// The key in `config.key` or `config['key']`. `None` for `config[key]`.
pub(super) fn accessed_key<D: Doc>(target: &Node<'_, D>) -> Option<String> {
    target.field("index").map_or_else(
        || target.field("property").map(|property| property.text().into_owned()),
        |index| (index.kind() == "string").then(|| string_value(&index)),
    )
}

/// The levels at which a value contains an object: bit 0 if the value is the object, bit 1 if a
/// property or an item of the value is the object, and so on.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Depths(u8);

impl Depths {
    const NONE: Self = Self(0);
    const OBJECT: Self = Self(1);
    const ANY: Self = Self(u8::MAX);

    fn or(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    /// The depths for a new object that has the value as a property.
    fn wrapped(self) -> Self {
        if self == Self::ANY { self } else { Self(self.0 << 1) }
    }

    /// The depths for a property of the value.
    fn property(self) -> Self {
        if self == Self::ANY { self } else { Self(self.0 >> 1) }
    }

    /// The depths for a copy of the value.
    fn copy(self) -> Self {
        if self == Self::ANY { self } else { Self(self.0 & !Self::OBJECT.0) }
    }

    /// The depths for the result of an unknown function that receives a copy of the value.
    fn unknown(self) -> Self {
        if self == Self::NONE { self } else { Self::ANY }
    }
}

/// The variables, parameters, and loop variables that can give access to one object.
struct Aliases {
    /// The range of the declaration, the name, and the depths of the object in the value.
    names: Vec<(Range<usize>, String, Depths)>,
    /// The number of functions that `depths` read.
    steps: Cell<usize>,
}

impl Aliases {
    /// Find the other names for the object in the variable `name` that `declaration` declares.
    fn find<D: Doc>(declaration: &Node<'_, D>, name: &str, root: &Node<'_, D>) -> Self {
        let mut aliases = Self {
            names: vec![(declaration.range(), name.to_owned(), Depths::OBJECT)],
            steps: Cell::new(0),
        };
        let sources: Vec<_> = root
            .dfs()
            .filter(|node| {
                matches!(
                    node.kind().as_ref(),
                    "variable_declarator"
                        | "for_in_statement"
                        | "assignment_expression"
                        | "augmented_assignment_expression"
                        | "call_expression"
                )
            })
            .collect();
        // An alias can come from another one that the file declares later.
        let mut is_complete = false;
        while !is_complete {
            is_complete = true;
            for source in &sources {
                is_complete &= !aliases.add_source(source);
            }
        }
        aliases
    }

    /// Add the names that get the object from the statement or expression `source`. Returns whether
    /// this found something new.
    fn add_source<D: Doc>(&mut self, source: &Node<'_, D>) -> bool {
        let field = |name| source.field(name);
        match source.kind().as_ref() {
            "variable_declarator" => {
                let (Some(name), Some(value)) = (field("name"), field("value")) else {
                    return false;
                };
                let depths = self.depths(&value);
                self.add(&name, depths)
            }
            "for_in_statement" => {
                let (Some(left), Some(right)) = (field("left"), field("right")) else {
                    return false;
                };
                // `for...in` reads only the keys.
                if field("operator").is_some_and(|operator| operator.text() == "in") {
                    return false;
                }
                self.add_item(&left, &right)
            }
            "call_expression" => {
                let Some(callee) = field("function") else { return false };
                let arguments = call_arguments(source);
                let mut changed = false;
                // `[a, b].forEach((config) => {})`
                if let Some(list) = callee.field("object") {
                    for function in arguments.iter().filter_map(find_function) {
                        for parameter in parameters(&function) {
                            changed |= self.add_item(&parameter, &list);
                        }
                    }
                }
                // `apply({ config })`. For `apply(config)`, see `Change::Call`.
                let is_literal =
                    |argument: &Node<'_, D>| matches!(argument.kind().as_ref(), "object" | "array");
                if arguments.iter().any(is_literal)
                    && let Some(function) = find_function(&callee)
                {
                    for (parameter, argument) in parameters(&function).iter().zip(&arguments) {
                        if is_literal(argument) {
                            changed |= self.add(parameter, self.depths(argument));
                        }
                    }
                }
                changed
            }
            _ => {
                let (Some(left), Some(right)) = (field("left"), field("right")) else {
                    return false;
                };
                let mut depths = self.depths(&right);
                let mut target = without_wrappers(&left);
                // `registry.app = app`
                while let Some(object) = target.field("object") {
                    depths = depths.wrapped();
                    target = without_wrappers(&object);
                }
                self.add(&target, depths)
            }
        }
    }

    /// Add the names in `pattern`, which gets each item of `list`.
    fn add_item<D: Doc>(&mut self, pattern: &Node<'_, D>, list: &Node<'_, D>) -> bool {
        let depths = self.depths(list).property();
        let target = pattern.field("pattern").unwrap_or_else(|| pattern.clone());
        if target.kind() != "array_pattern" || !is_entries(list) {
            return self.add(pattern, depths);
        }
        // The first item of an entry is the key.
        let value = target.children().skip_while(|child| child.kind() != ",").nth(1);
        value.is_some_and(|value| self.add(&value, depths.property()))
    }

    /// Add the names in `pattern`, which gets a value with `depths`.
    fn add<D: Doc>(&mut self, pattern: &Node<'_, D>, depths: Depths) -> bool {
        if depths == Depths::NONE {
            return false;
        }
        match pattern.kind().as_ref() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                let name = pattern.text();
                let Some(binding) = find_binding(&name, pattern) else { return false };
                let range = binding.range();
                if let Some((_, _, known)) = self
                    .names
                    .iter_mut()
                    .find(|(binding, alias, _)| *binding == range && *alias == name)
                {
                    let result = known.or(depths);
                    return std::mem::replace(known, result) != result;
                }
                self.names.push((range, name.into_owned(), depths));
                true
            }
            "object_pattern" | "array_pattern" => {
                let mut changed = false;
                for child in named_children(pattern) {
                    let is_rest = child.kind() == "rest_pattern";
                    changed |=
                        self.add(&child, if is_rest { depths.copy() } else { depths.property() });
                }
                changed
            }
            _ => {
                let inner =
                    ["value", "left", "pattern"].iter().find_map(|name| pattern.field(name));
                let inner = inner.or_else(|| {
                    (pattern.kind() == "rest_pattern")
                        .then(|| named_children(pattern).into_iter().next())
                        .flatten()
                });
                inner.is_some_and(|inner| self.add(&inner, depths))
            }
        }
    }

    /// Whether `value` can be the object itself.
    fn is_object<D: Doc>(&self, value: &Node<'_, D>) -> bool {
        self.depths(value).0 & Depths::OBJECT.0 != 0
    }

    /// Whether the method `callee` of a list with the object can call an unknown function with it,
    /// such as `[config].forEach(apply)`.
    fn has_unknown_callback<D: Doc>(
        &self,
        callee: &Node<'_, D>,
        arguments: &[Node<'_, D>],
    ) -> bool {
        let is_unknown = |argument: &Node<'_, D>| {
            find_import(argument).is_some() || argument.kind() == "call_expression"
        };
        let has_callback = callee.field("property").is_some_and(|method| {
            CALLBACK_METHODS.contains(&method.text().as_ref())
                && arguments.first().is_some_and(|callback| {
                    !matches!(callback.text().as_ref(), "Boolean" | "Number" | "String")
                        && find_function(callback).is_none()
                })
        });
        (has_callback || arguments.iter().any(is_unknown))
            && callee
                .field("object")
                .is_some_and(|list| self.depths(&list).property() != Depths::NONE)
    }

    fn depths<D: Doc>(&self, value: &Node<'_, D>) -> Depths {
        self.depths_in(value, &mut Vec::new())
    }

    /// The depths of the object in `value`. `functions` are the offsets of the functions that this
    /// reads now.
    fn depths_in<D: Doc>(&self, value: &Node<'_, D>, functions: &mut Vec<usize>) -> Depths {
        let value = without_wrappers(value);
        let mut one_of = |values: &[Option<Node<'_, D>>]| {
            values
                .iter()
                .flatten()
                .fold(Depths::NONE, |result, value| result.or(self.depths_in(value, functions)))
        };
        match value.kind().as_ref() {
            "identifier" | "shorthand_property_identifier" => {
                let name = value.text();
                let mut names = self.names.iter().filter(|(_, alias, _)| *alias == name).peekable();
                if names.peek().is_none() {
                    return Depths::NONE;
                }
                let binding = find_binding(&name, &value).map(|binding| binding.range());
                names
                    .find(|(range, ..)| Some(range) == binding.as_ref())
                    .map_or(Depths::NONE, |(.., depths)| *depths)
            }
            "ternary_expression" => {
                one_of(&[value.field("consequence"), value.field("alternative")])
            }
            "binary_expression"
                if value
                    .field("operator")
                    .is_some_and(|o| matches!(o.text().as_ref(), "||" | "??" | "&&")) =>
            {
                one_of(&[value.field("left"), value.field("right")])
            }
            "assignment_expression" => one_of(&[value.field("right")]),
            "array" | "object" => {
                named_children(&value).into_iter().fold(Depths::NONE, |result, item| {
                    result.or(if item.kind() == "spread_element" {
                        one_of(&[named_children(&item).into_iter().next()]).copy()
                    } else {
                        one_of(&[Some(item.field("value").unwrap_or(item))]).wrapped()
                    })
                })
            }
            "member_expression" | "subscript_expression" => {
                one_of(&[value.field("object")]).property()
            }
            "new_expression" => call_arguments(&value)
                .into_iter()
                .fold(Depths::NONE, |result, argument| result.or(one_of(&[Some(argument)])))
                .unknown(),
            "call_expression" => self.call_depths(&value, functions),
            _ => Depths::NONE,
        }
    }

    /// The depths of the object in the result of `call`.
    fn call_depths<D: Doc>(&self, call: &Node<'_, D>, functions: &mut Vec<usize>) -> Depths {
        let Some(callee) = call.field("function") else { return Depths::NONE };
        let arguments = call_arguments(call);
        let first = |functions: &mut Vec<usize>| {
            arguments.first().map_or(Depths::NONE, |argument| self.depths_in(argument, functions))
        };
        if let Some(name) = global_method(&callee, "Object") {
            return match name.as_str() {
                "keys" => Depths::NONE,
                "values" => first(functions).copy(),
                "entries" => first(functions).copy().wrapped(),
                "fromEntries" => first(functions).unknown(),
                _ => first(functions),
            };
        }
        if global_method(&callee, "JSON").is_some() {
            return Depths::NONE;
        }
        match config_helper(&callee) {
            Some(Helper::Define) => return first(functions),
            Some(Helper::Merge) => return Depths::NONE,
            None => {}
        }
        if let Some(function) = find_function(&callee) {
            return self.result_depths(&function, &arguments, functions);
        }
        let method = callee.field("property").map(|method| method.text().into_owned());
        // `configs.at(0)`, or an unknown function that can return its argument
        let list = callee
            .field("object")
            .map_or(Depths::NONE, |object| self.depths_in(&object, functions).copy());
        match method.as_deref() {
            Some(method) if SAME_ITEMS_METHODS.contains(&method) => return list,
            Some("map") => {
                if let Some(function) = arguments.first().and_then(find_function) {
                    return self.result_depths(&function, &[], functions).wrapped();
                }
            }
            _ => {}
        }
        arguments
            .iter()
            .filter(|argument| !matches!(argument.kind().as_ref(), "object" | "array"))
            .fold(list, |result, argument| result.or(self.depths_in(argument, functions)))
            .unknown()
    }

    /// The depths of the object in the result of a call of `function`.
    fn result_depths<'a, D: Doc>(
        &self,
        function: &Node<'a, D>,
        arguments: &[Node<'a, D>],
        functions: &mut Vec<usize>,
    ) -> Depths {
        let offset = function.range().start;
        if functions.contains(&offset) {
            return Depths::NONE;
        }
        self.steps.set(self.steps.get() + 1);
        if self.steps.get() > MAX_ALIAS_STEPS {
            return Depths::ANY;
        }
        functions.push(offset);
        let parameters = parameters(function);
        let depths = function_results(function).0.iter().fold(Depths::NONE, |result, value| {
            let name = without_wrappers(value).text().into_owned();
            let argument = parameters
                .iter()
                .position(|parameter| declares(parameter, &name))
                .and_then(|index| arguments.get(index));
            result.or(self.depths_in(argument.unwrap_or(value), functions))
        });
        functions.pop();
        depths
    }
}

/// The array methods that call their first argument with each item.
const CALLBACK_METHODS: [&str; 13] = [
    "every",
    "filter",
    "find",
    "findIndex",
    "findLast",
    "findLastIndex",
    "flatMap",
    "forEach",
    "map",
    "reduce",
    "reduceRight",
    "some",
    "sort",
];

/// The array methods that return an array with the same items or some of them.
const SAME_ITEMS_METHODS: [&str; 6] =
    ["filter", "reverse", "slice", "sort", "toReversed", "toSorted"];

/// Whether `list` is `Object.entries(value)`, also after methods such as `filter`.
fn is_entries<D: Doc>(list: &Node<'_, D>) -> bool {
    let list = without_wrappers(list);
    let Some(callee) = list.field("function") else { return false };
    global_method(&callee, "Object").is_some_and(|name| name == "entries")
        || (callee
            .field("property")
            .is_some_and(|method| SAME_ITEMS_METHODS.contains(&method.text().as_ref()))
            && callee.field("object").is_some_and(|object| is_entries(&object)))
}

/// The name of the method if `callee` is a method of the global `object`, such as `Object.assign`.
pub(super) fn global_method<D: Doc>(callee: &Node<'_, D>, object: &str) -> Option<String> {
    callee.field("object").filter(|node| node.text() == object)?;
    Some(callee.field("property")?.text().into_owned())
}

/// Whether no code uses the result of `call`, for example in `ci && apply({ config });`.
fn ignores_result<D: Doc>(call: &Node<'_, D>) -> bool {
    let mut value = call.clone();
    for parent in call.ancestors() {
        let is_field =
            |name: &str| parent.field(name).is_some_and(|field| field.range() == value.range());
        match parent.kind().as_ref() {
            "expression_statement" => return true,
            "unary_expression" => return parent.text().starts_with("void"),
            // `[config].forEach((item) => apply({ item }))`
            "arrow_function" => {
                return parent
                    .ancestors()
                    .nth(1)
                    .and_then(|call| call.field("function")?.field("property"))
                    .is_some_and(|method| method.text() == "forEach");
            }
            "await_expression" | "parenthesized_expression" | "sequence_expression" => {}
            "binary_expression" if is_field("right") => {}
            "ternary_expression" if !is_field("condition") => {}
            // `apply({ config }).then(done)`
            "member_expression"
                if parent.field("property").is_some_and(|method| {
                    matches!(method.text().as_ref(), "then" | "catch" | "finally")
                }) => {}
            "call_expression"
                if is_field("function")
                    || parent
                        .field("function")
                        .is_some_and(|callee| global_method(&callee, "Promise").is_some()) => {}
            "array" | "arguments" => {}
            _ => return false,
        }
        value = parent;
    }
    false
}

/// The statement that has only the expression `node`.
fn statement_of<'a, D: Doc>(node: &Node<'a, D>) -> Option<Node<'a, D>> {
    node.ancestors()
        .find(|ancestor| ancestor.kind() != "await_expression")
        .filter(|ancestor| ancestor.kind() == "expression_statement")
}

/// The block or program that has the statement `declaration`. For a parameter, the function body.
fn declaring_block<'a, D: Doc>(declaration: &Node<'a, D>) -> Option<Node<'a, D>> {
    if !matches!(declaration.kind().as_ref(), "variable_declarator" | "import_statement") {
        return enclosing_function(declaration)?.field("body");
    }
    declaration.ancestors().find(|ancestor| {
        !matches!(
            ancestor.kind().as_ref(),
            "lexical_declaration" | "variable_declaration" | "export_statement"
        )
    })
}
