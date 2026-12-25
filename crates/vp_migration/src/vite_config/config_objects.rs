//! Find the config objects that the default export of a Vite config evaluates to.

use std::{ops::Range, path::Path, rc::Rc};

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
    if value.kind() != "identifier" {
        return function_literal(&value);
    }
    let declaration = find_declaration(&value)?;
    match declaration.kind().as_ref() {
        "function_declaration" => Some(declaration),
        "variable_declarator" => {
            let assigned = variable_values(&declaration, &value.text())?.assigned;
            function_literal(&declaration.field("value").filter(|_| assigned.is_empty())?)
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
        return helper_of(Some(&import.source), &import.export);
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

/// A function or value that the file imports from the module `source`.
pub(super) struct Import {
    pub(super) source: String,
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
                );
            }
            let source = string_value(&binding.field("source")?);
            // The default export of a package usually has the other exports as properties.
            (import_binding(&binding, &name).is_none() || !source.starts_with('.'))
                .then_some(source)
        })?;
        return Some(Import { source, export });
    }
    let name = value.text();
    let binding = find_binding(&name, &value)?;
    if binding.kind() == "import_statement" {
        let (_, export) = import_binding(&binding, &name)?;
        return Some(Import { source: string_value(&binding.field("source")?), export });
    }
    // `const { defineConfig } = require('vite')`
    let Destructured::Property(export) = destructured(&binding, &name)?.1 else { return None };
    Some(Import { source: module_source(&binding.field("value")?)?, export })
}

/// The module that `value` loads, for `require('module')` and `await import('module')`.
fn module_source<D: Doc>(value: &Node<'_, D>) -> Option<String> {
    let call = without_wrappers(value);
    if !matches!(call.field("function")?.text().as_ref(), "require" | "import") {
        return None;
    }
    call_arguments(&call).first().filter(|source| source.kind() == "string").map(string_value)
}

/// The part of an object that an object pattern reads.
pub(super) enum Destructured {
    Property(String),
    /// The properties without these ones, for `...rest`.
    Rest(Vec<String>),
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
        string_value(&key.unwrap_or_else(|| property.clone()))
    };
    let node = properties.iter().find(|property| pattern_binds_name(property, name))?;
    let value = match node.kind().as_ref() {
        "shorthand_property_identifier_pattern" => Destructured::Property(name.to_owned()),
        "pair_pattern" if node.field("value")?.kind() == "identifier" => {
            Destructured::Property(key(node))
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
pub(super) fn reexport_source<D: Doc>(export: &Node<'_, D>) -> Option<String> {
    let specifier = export.parent().filter(|parent| parent.kind() == "export_specifier")?;
    let statement = specifier.ancestors().find(|node| node.kind() == "export_statement")?;
    Some(string_value(&statement.field("source")?))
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

/// The declaration of `name` that applies at `node`. It can have a pattern or a namespace.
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
    /// `config[key] = value`, or a call that can set any key
    UnknownKey,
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

/// Find the values that the file gives to the variable, parameter, or import `name` that
/// `declaration` declares. `None` if the file assigns an unknown value.
pub(super) fn variable_values<'a, D: Doc>(
    declaration: &Node<'a, D>,
    name: &str,
) -> Option<VariableValues<'a, D>> {
    let mut assigned = Vec::new();
    let mut changes = Vec::new();
    // Another function can have a variable with the same name.
    let is_same = |node: &Node<'a, D>| {
        find_binding(name, node).is_some_and(|found| found.range() == declaration.range())
    };
    let is_variable = |node: &Node<'a, D>| {
        let node = without_wrappers(node);
        node.text() == name && is_same(&node)
    };
    let block = declaring_block(declaration);
    for node in declaration.ancestors().last()?.dfs() {
        match node.kind().as_ref() {
            "assignment_expression" | "augmented_assignment_expression" => {
                let Some(left) = node.field("left").map(|left| without_wrappers(&left)) else {
                    continue;
                };
                if left.kind() == "identifier" {
                    if is_variable(&left) {
                        assigned.extend(node.field("right"));
                    }
                } else if let Some(index) = left.field("index") {
                    if index.kind() != "string"
                        && left.field("object").is_some_and(|object| is_variable(&object))
                    {
                        changes.push((Change::UnknownKey, false));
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
            "call_expression" => {
                let Some(callee) = node.field("function").map(|callee| callee.text()) else {
                    continue;
                };
                let arguments = call_arguments(&node);
                let Some(index) = arguments.iter().position(is_variable) else {
                    // `apply({ config });` can change the variable. A call with a result, such as
                    // `load({ config })`, usually only reads it.
                    let has_variable = |argument: &Node<'a, D>| {
                        matches!(argument.kind().as_ref(), "object" | "array")
                            && named_children(argument)
                                .into_iter()
                                .any(|item| is_variable(&item.field("value").unwrap_or(item)))
                    };
                    if statement_of(&node).is_some() && arguments.iter().any(has_variable) {
                        changes.push((Change::UnknownKey, false));
                    }
                    continue;
                };
                if callee == "Object.assign" && index == 0 {
                    // Whether the statement is in the block of the variable
                    let always = block.as_ref().is_some_and(|block| {
                        statement_of(&node)
                            .and_then(|statement| statement.parent())
                            .is_some_and(|parent| parent.range() == block.range())
                    });
                    let values = arguments.into_iter().skip(1);
                    changes.extend(values.map(|value| (Change::Copy(value), always)));
                } else if !["console.", "JSON.", "Object."].iter().any(|o| callee.starts_with(o)) {
                    changes.push((Change::Call(node, index), false));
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
