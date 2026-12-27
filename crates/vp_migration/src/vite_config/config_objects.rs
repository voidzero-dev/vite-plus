//! Find the config objects of a Vite config with only the syntax of its file.

use std::collections::HashMap;

use ast_grep_core::{Doc, Node};

use super::{
    default_export_seed_nodes, enclosing_function, is_cjs_default_export_lhs,
    is_define_config_call, pair_key_matches, sets_key,
};

/// The types of Vite and Vitest to which Vite+ adds blocks, such as `lint`.
const CONFIG_TYPES: [&str; 8] = [
    "InlineConfig",
    "UserConfig",
    "UserConfigExport",
    "UserConfigFn",
    "UserConfigFnObject",
    "UserConfigFnPromise",
    "ViteUserConfig",
    "ViteUserConfigExport",
];

/// The config objects of the default export.
///
/// This follows `defineConfig` calls, config functions, conditions, and the variables of the file. It
/// does not read other files, and does not look for the properties of a spread.
pub(super) struct ConfigObjects<'a, D: Doc> {
    /// The object literals. For a `return config` statement whose variable has another value, this is
    /// the variable, because an edit can change the statement to `return { ...config }`.
    pub(super) objects: Vec<Node<'a, D>>,
    /// The other object literals of the config. They can have a key, but a merge does not edit them.
    pub(super) read_only: Vec<Node<'a, D>>,
    /// Whether an edit of `objects` changes each result of the default export.
    pub(super) is_complete: bool,
    /// Whether only the properties in `objects` set the config. A spread, a computed key, a function
    /// around the config, or another use of its variable can also set a property.
    pub(super) is_plain: bool,
    /// Whether the config has a declared type of `CONFIG_TYPES`.
    pub(super) has_config_type: bool,
    /// The offsets of the values of the variables that `follow` reads now.
    variables: Vec<usize>,
    /// The offsets of the values that `read` knows.
    read: Vec<usize>,
}

impl<'a, D: Doc> ConfigObjects<'a, D> {
    pub(super) fn find(root: &Node<'a, D>) -> Self {
        let mut config = ConfigObjects {
            objects: Vec::new(),
            read_only: Vec::new(),
            is_complete: true,
            is_plain: true,
            has_config_type: false,
            variables: Vec::new(),
            read: Vec::new(),
        };
        for export in default_export_seed_nodes(root) {
            config.is_complete &= config.follow(&exported_value(&export), true);
        }
        config.is_complete &= !config.objects.is_empty();
        // `module.exports.fmt = {}`
        let cjs_exports = root.dfs().filter(is_cjs_default_export_lhs).count();
        config.is_plain &= config.is_complete && cjs_exports <= 1;
        config
    }

    /// Add the config objects that `value` evaluates to. Returns `false` if it has another result.
    ///
    /// `is_typed` is `false` for the value of a variable without a type. TypeScript then reads a string
    /// such as `'warn'` in a new block as `string`, and `defineConfig` rejects it.
    fn follow(&mut self, value: &Node<'a, D>, is_typed: bool) -> bool {
        let children = named_children(value);
        match value.kind().as_ref() {
            "parenthesized_expression" | "non_null_expression" => {
                children.first().is_some_and(|value| self.follow(value, is_typed))
            }
            "as_expression" | "satisfies_expression" | "type_assertion" => {
                // `as const` makes the arrays of a new block `readonly`, and `defineConfig` rejects them.
                // Another assertion accepts each new property.
                let is_typed = !is_const_assertion(value)
                    && (value.kind() != "satisfies_expression"
                        || children.last().is_some_and(|ty| self.accepts_new_block(ty, 0)));
                without_wrapper(value).is_some_and(|value| self.follow(&value, is_typed))
            }
            "object" if is_typed => {
                self.is_plain &= !value.children().any(|property| {
                    property.kind() == "spread_element"
                        || property
                            .field("key")
                            .is_some_and(|key| key.kind() == "computed_property_name")
                });
                self.add(value.clone());
                true
            }
            "object" => {
                self.read_only.push(value.clone());
                false
            }
            "identifier" => self.follow_variable(value),
            "ternary_expression" => {
                let [consequence, alternative] = ["consequence", "alternative"].map(|branch| {
                    value.field(branch).is_some_and(|branch| self.follow(&branch, is_typed))
                });
                consequence && alternative
            }
            _ if is_function(value) => self.follow_function(value, is_typed),
            "call_expression" => {
                let arguments = value.field("arguments").map(|list| named_children(&list));
                let arguments = arguments.unwrap_or_default();
                if is_define_config_call(value) {
                    return arguments.first().is_some_and(|config| self.follow(config, true));
                }
                // `mergeConfig(base, defineConfig({ ... }))`
                let config = arguments
                    .iter()
                    .rposition(|argument| is_define_config_call(&resolve(argument)));
                let callee = value.field("function");
                let is_merge = callee.as_ref().is_some_and(|callee| callee.text() == "mergeConfig");
                for (index, argument) in arguments.iter().enumerate() {
                    // `withPreset(defineConfig({ ... }), options)`
                    let is_options =
                        config.is_some() && !is_merge && resolve(argument).kind() == "object";
                    if Some(index) != config && !is_options {
                        self.read(argument);
                    }
                }
                if let Some(index) = config {
                    self.is_plain = false;
                    return self.follow(&arguments[index], true);
                }
                // `(() => defineConfig({ ... }))()`
                let function = callee.filter(|callee| is_function(&resolve(callee)));
                self.is_plain &= function.is_some();
                function.is_some_and(|function| self.follow(&function, is_typed))
            }
            _ => false,
        }
    }

    /// Whether TypeScript accepts a new block, such as `lint`, in an object with this declared type.
    ///
    /// This knows `CONFIG_TYPES` and reads the types of this file. Another type, such as an import or
    /// `typeof base`, can be closed.
    fn accepts_new_block(&mut self, ty: &Node<'a, D>, depth: usize) -> bool {
        // `type Config = Config;`
        if depth > 5 {
            return false;
        }
        let children = named_children(ty);
        let mut is_open = |ty: &Node<'a, D>| self.accepts_new_block(ty, depth + 1);
        match ty.kind().as_ref() {
            "type_annotation"
            | "parenthesized_type"
            | "intersection_type"
            | "union_type"
            | "extends_type_clause" => children.iter().any(is_open),
            "predefined_type" => matches!(ty.text().as_ref(), "any" | "object" | "unknown"),
            "function_type" => ty.field("return_type").is_some_and(|ty| is_open(&ty)),
            "object_type" | "interface_body" => children.iter().any(|member| {
                member.kind() == "index_signature"
                    && !member.children().any(|child| child.kind() == "mapped_type_clause")
            }),
            "generic_type" => {
                let Some(name) = ty.field("name") else { return false };
                let arguments = ty.field("type_arguments").map(|list| named_children(&list));
                let argument = arguments.and_then(|types| types.into_iter().next());
                match name.text().as_ref() {
                    "Awaited" | "Omit" | "Partial" | "Promise" | "Readonly" | "Required" => {
                        argument.is_some_and(|ty| is_open(&ty))
                    }
                    "Record" => argument.is_some_and(|key| key.text() == "string"),
                    _ => is_open(&name),
                }
            }
            _ => {
                let Some(root) = ty.ancestors().last() else { return false };
                let declaration = root.dfs().find(|node| {
                    matches!(
                        node.kind().as_ref(),
                        "type_alias_declaration" | "interface_declaration"
                    ) && node.field("name").is_some_and(|name| name.text() == ty.text())
                });
                if let Some(declaration) = declaration {
                    let bases =
                        declaration.children().find(|node| node.kind() == "extends_type_clause");
                    return [declaration.field("value"), declaration.field("body"), bases]
                        .into_iter()
                        .flatten()
                        .any(|ty| is_open(&ty));
                }
                let is_config_type = is_config_type(&root, &ty.text());
                self.has_config_type |= is_config_type;
                is_config_type
            }
        }
    }

    fn follow_function(&mut self, function: &Node<'a, D>, is_typed: bool) -> bool {
        let return_type = function.field("return_type");
        let is_typed = is_typed && return_type.is_none_or(|ty| self.accepts_new_block(&ty, 0));
        let Some(body) = function.field("body") else { return false };
        if body.kind() != "statement_block" {
            return self.follow(&body, is_typed);
        }
        let mut is_complete = true;
        for statement in returns_of(function, &body) {
            let count = self.objects.len();
            let value = named_children(&statement).into_iter().next();
            if value.as_ref().is_some_and(|value| self.follow(value, is_typed)) {
                continue;
            }
            match value.filter(|value| value.kind() == "identifier") {
                // A spread of a Promise loses the settings, but an async function can await it.
                Some(variable) if is_async(function) || is_object(&variable) => {
                    self.read_only.extend(self.objects.drain(count..));
                    self.add(variable);
                    self.is_plain = false;
                }
                _ => is_complete = false,
            }
        }
        is_complete
    }

    fn follow_variable(&mut self, variable: &Node<'a, D>) -> bool {
        let variable = Variable::find(variable);
        let is_typed = variable.ty.as_ref().is_some_and(|ty| self.accepts_new_block(ty, 0));
        self.is_plain &= variable.is_used_once;
        let count = self.variables.len();
        let mut is_complete = false;
        for value in &variable.values {
            let offset = value.range().start;
            if self.variables.contains(&offset) {
                continue;
            }
            self.variables.push(offset);
            if variable.is_known {
                is_complete = self.follow(value, is_typed);
            } else {
                self.read(value);
            }
        }
        self.variables.truncate(count);
        is_complete
    }

    /// Follow `value` only to find its keys.
    fn read(&mut self, value: &Node<'a, D>) {
        let offset = value.range().start;
        if self.read.contains(&offset) {
            return;
        }
        self.read.push(offset);
        let (is_plain, has_config_type) = (self.is_plain, self.has_config_type);
        let count = self.objects.len();
        self.follow(value, true);
        self.read_only.extend(self.objects.drain(count..));
        (self.is_plain, self.has_config_type) = (is_plain, has_config_type);
    }

    fn add(&mut self, object: Node<'a, D>) {
        if !self.objects.iter().any(|other| other.range() == object.range()) {
            self.objects.push(object);
        }
    }
}

/// The declaration and the values of a variable of this file.
struct Variable<'a, D: Doc> {
    values: Vec<Node<'a, D>>,
    /// Whether `values` has each value. A parameter or a destructured variable has another one.
    is_complete: bool,
    /// Whether the variable can stay `undefined`, as in `let config; if (ci) config = {};`.
    can_be_unassigned: bool,
    /// Whether the variable always has the one value in `values`.
    is_known: bool,
    ty: Option<Node<'a, D>>,
    /// Whether the type is `UserConfig`, which excludes a Promise.
    is_user_config: bool,
    is_used_once: bool,
}

impl<'a, D: Doc> Variable<'a, D> {
    /// Find the variable that `usage` reads.
    fn find(usage: &Node<'a, D>) -> Self {
        let name = usage.text();
        let position = usage.range().start;
        let nodes: Vec<_> = usage
            .ancestors()
            .last()
            .iter()
            .flat_map(Node::dfs)
            .filter(|node| {
                matches!(
                    node.kind().as_ref(),
                    "identifier"
                        | "shorthand_property_identifier"
                        | "shorthand_property_identifier_pattern"
                ) && node.text() == name
            })
            .collect();
        let (declarations, uses): (Vec<_>, Vec<_>) = nodes.into_iter().partition(is_declaration);

        // A function that declares the same name has another variable.
        let mut hidden = Vec::new();
        let mut count = 0;
        let mut ty = None;
        let mut is_complete = true;
        let mut uninitialized = None;
        let mut values = Vec::new();
        for node in declarations {
            let scope = node.ancestors().find(|ancestor| {
                ancestor.field("parameters").is_some() || ancestor.field("parameter").is_some()
            });
            if let Some(scope) = scope.filter(|scope| !scope.range().contains(&position)) {
                hidden.push(scope.range());
                continue;
            }
            count += 1;
            if let Some(declarator) =
                node.parent().filter(|parent| parent.kind() == "variable_declarator")
            {
                ty = declarator.field("type");
                match declarator.field("value") {
                    Some(value) => values.push(value),
                    None => uninitialized = Some(declarator),
                }
            } else {
                is_complete = false;
            }
        }
        let mut reads = 0;
        for node in uses {
            let offset = node.range().start;
            if hidden.iter().any(|scope| scope.contains(&offset)) {
                continue;
            }
            match node.parent().filter(|parent| {
                parent.kind() == "assignment_expression" && is_field(&node, parent, "left")
            }) {
                Some(assignment) => values.extend(assignment.field("right")),
                None => reads += 1,
            }
        }
        is_complete &= !values.is_empty();
        let can_be_unassigned = uninitialized.is_some_and(|declarator| {
            !declarator.parent().is_some_and(|declaration| {
                declaration
                    .next_all()
                    .take_while(|statement| statement.range().start < position)
                    .any(|statement| always_assigns(&statement, Some(name.as_ref())))
            })
        });
        let is_known = is_complete && count == 1 && values.len() == 1;
        let is_user_config = count == 1
            && ty.as_ref().is_some_and(|ty: &Node<'_, D>| {
                ty.text().trim_start_matches(':').trim() == "UserConfig"
            });
        let is_used_once = reads == 1;
        Variable {
            values,
            is_complete,
            can_be_unassigned,
            is_known,
            ty,
            is_user_config,
            is_used_once,
        }
    }
}

fn is_field<D: Doc>(node: &Node<'_, D>, parent: &Node<'_, D>, name: &str) -> bool {
    parent.field(name).is_some_and(|field| field.range() == node.range())
}

/// Whether the code after `statement` runs only with a value in the variable `name`, or never.
fn always_assigns<D: Doc>(statement: &Node<'_, D>, name: Option<&str>) -> bool {
    match statement.kind().as_ref() {
        "expression_statement" => named_children(statement).first().is_some_and(|assignment| {
            assignment.kind() == "assignment_expression"
                && assignment.field("left").is_some_and(|left| Some(left.text().as_ref()) == name)
        }),
        "statement_block" | "else_clause" => {
            named_children(statement).iter().any(|statement| always_assigns(statement, name))
        }
        "if_statement" => ["consequence", "alternative"].iter().all(|branch| {
            statement.field(branch).is_some_and(|branch| always_assigns(&branch, name))
        }),
        "return_statement" | "throw_statement" => true,
        _ => false,
    }
}

/// Whether code of this file deletes `config_key` from an object, or sets it to an empty value.
///
/// This does not check which object the code changes, or when.
pub(super) fn can_remove_key<D: Doc>(root: &Node<'_, D>, config_key: &str) -> bool {
    let is_key = |member: Option<Node<'_, D>>| {
        let Some(member) = member.map(|member| without_wrappers(&member)) else { return false };
        if let Some(property) = member.field("property") {
            return pair_key_matches(&property, config_key);
        }
        member.field("index").is_some_and(|index| {
            pair_key_matches(&index, config_key)
                // `delete config[key]`, but not `delete process.env[key]`
                || !matches!(index.kind().as_ref(), "string" | "number")
                    && member
                        .field("object")
                        .is_some_and(|object| without_wrappers(&object).kind() == "identifier")
        })
    };
    root.dfs().any(|node| match node.kind().as_ref() {
        "unary_expression" => {
            node.field("operator").is_some_and(|operator| operator.text() == "delete")
                && is_key(node.field("argument"))
        }
        "assignment_expression" => {
            is_key(node.field("left"))
                && node.field("right").is_some_and(|value| can_be_empty(&value))
        }
        _ => false,
    })
}

/// Whether the identifier `node` declares a variable or a parameter.
fn is_declaration<D: Doc>(node: &Node<'_, D>) -> bool {
    let Some(parent) = node.parent() else { return false };
    match parent.kind().as_ref() {
        "variable_declarator" => is_field(node, &parent, "name"),
        "array_pattern" | "pair_pattern" | "rest_pattern" => true,
        _ => {
            node.kind() == "shorthand_property_identifier_pattern"
                || is_field(node, &parent, "pattern")
                || is_field(node, &parent, "parameter")
        }
    }
}

/// Whether `ty`, such as `UserConfig` or `vite.UserConfig`, is a type of `CONFIG_TYPES`.
fn is_config_type<D: Doc>(root: &Node<'_, D>, ty: &str) -> bool {
    let (local, name) = ty.rsplit_once('.').unwrap_or((ty, ty));
    let mut name = name.to_owned();
    // `import('vite').UserConfig`
    let mut source =
        local.strip_prefix("import(").map(|source| source.trim_end_matches(')').to_owned());
    for statement in root.children().filter(|statement| statement.kind() == "import_statement") {
        if let Some(binding) =
            statement.dfs().find(|node| node.kind() == "identifier" && node.text() == local)
        {
            source = statement.field("source").map(|source| source.text().into_owned());
            // `import { UserConfig as Config }`
            if let Some(original) = binding.parent().and_then(|parent| parent.field("name")) {
                name = original.text().into_owned();
            }
        }
    }
    CONFIG_TYPES.contains(&name.as_str())
        && source.is_none_or(|source| {
            let source = source.trim_matches(['\'', '"']);
            // `@voidzero-dev/vite-plus` is an earlier name of `vite-plus`.
            let package = source.strip_prefix("@voidzero-dev/").unwrap_or(source);
            matches!(
                package.split('/').next(),
                Some("vite" | "vite-plus" | "vite-plus-core" | "vitest")
            )
        })
}

/// Whether each result of the default export sets the key that `sets_key` finds in an object.
///
/// A result with unknown properties, such as `load()`, does not count.
///
/// `sets_key` returns `None` for a property with another key.
pub(super) fn is_key_in_all_results<D: Doc>(
    root: &Node<'_, D>,
    sets_key: impl Fn(&Node<'_, D>) -> Option<bool>,
) -> bool {
    let mut results = HashMap::new();
    let exports = default_export_seed_nodes(root);
    !exports.is_empty()
        && exports.iter().all(|export| {
            let value = exported_value(export);
            has_key_in_all_results(&value, &sets_key, &mut results)
        })
}

/// `results` has the answer for each value of a variable, by its offset.
fn has_key_in_all_results<D: Doc>(
    value: &Node<'_, D>,
    sets_key: &impl Fn(&Node<'_, D>) -> Option<bool>,
    results: &mut HashMap<usize, bool>,
) -> bool {
    let value = without_wrappers(value);
    let mut check = |value: &Node<'_, D>| has_key_in_all_results(value, sets_key, results);
    match value.kind().as_ref() {
        // `config = { ...config, base: '/' }` keeps the key. A later property replaces an earlier one.
        "object" => named_children(&value)
            .iter()
            .rev()
            .find_map(|property| {
                if property.kind() == "spread_element" {
                    let shared = named_children(property).into_iter().next()?;
                    // The properties of an unknown spread, such as an import, do not count.
                    if check(&shared) {
                        return Some(true);
                    }
                    can_clear_key(&shared, sets_key, &mut Vec::new()).then_some(false)
                } else {
                    sets_key(property)
                }
            })
            .unwrap_or(false),
        "ternary_expression" => ["consequence", "alternative"]
            .iter()
            .all(|branch| value.field(branch).is_some_and(|branch| check(&branch))),
        "await_expression" => named_children(&value).first().is_some_and(check),
        _ if is_function(&value) => match value.field("body") {
            Some(body) if body.kind() == "statement_block" => {
                let mut returns = returns_of(&value, &body).peekable();
                returns.peek().is_some()
                    && returns
                        .all(|statement| named_children(&statement).first().is_some_and(&mut check))
            }
            body => body.is_some_and(|body| check(&body)),
        },
        "call_expression" => {
            let Some(callee) = value.field("function") else { return false };
            if matches!(callee.text().as_ref(), "defineConfig" | "mergeConfig") {
                let arguments = value.field("arguments").map(|list| named_children(&list));
                return arguments.unwrap_or_default().iter().any(&mut check);
            }
            // Another function, such as `select(a, b)`, can drop the key of its argument.
            is_function(&resolve(&callee)) && check(&callee)
        }
        "identifier" => {
            let variable = Variable::find(&value);
            variable.is_complete
                && !variable.can_be_unassigned
                && variable.values.iter().all(|value| {
                    let offset = value.range().start;
                    if let Some(result) = results.get(&offset) {
                        return *result;
                    }
                    // `config = withPreset(config)` reads its own variable.
                    results.insert(offset, true);
                    let result = has_key_in_all_results(value, sets_key, results);
                    results.insert(offset, result);
                    result
                })
        }
        _ => false,
    }
}

/// Whether a spread of `value` can set the key to an empty value, as far as this file shows.
///
/// `seen` has the offsets of the values of variables that this already checked.
fn can_clear_key<D: Doc>(
    value: &Node<'_, D>,
    sets_key: &impl Fn(&Node<'_, D>) -> Option<bool>,
    seen: &mut Vec<usize>,
) -> bool {
    let mut check = |value: &Node<'_, D>| can_clear_key(value, sets_key, seen);
    match value.kind().as_ref() {
        "object" => named_children(value).iter().any(|property| {
            if property.kind() == "spread_element" {
                named_children(property).iter().any(&mut check)
            } else {
                sets_key(property) == Some(false)
            }
        }),
        "identifier" => Variable::find(value).values.iter().any(|value| {
            let offset = value.range().start;
            !seen.contains(&offset) && {
                seen.push(offset);
                can_clear_key(value, sets_key, seen)
            }
        }),
        _ => named_children(value).iter().any(check),
    }
}

/// Whether `value` is always an object, and not a Promise or a function.
pub(super) fn is_object<D: Doc>(value: &Node<'_, D>) -> bool {
    is_unseen_object(value, &mut Vec::new())
}

/// `seen` has the offsets of the values of variables that this already checked.
fn is_unseen_object<D: Doc>(value: &Node<'_, D>, seen: &mut Vec<usize>) -> bool {
    let value = without_wrappers(value);
    match value.kind().as_ref() {
        "object" | "await_expression" => true,
        "ternary_expression" => ["consequence", "alternative"].iter().all(|branch| {
            value.field(branch).is_some_and(|branch| is_unseen_object(&branch, seen))
        }),
        "call_expression" if is_define_config_call(&value) => value
            .field("arguments")
            .and_then(|list| named_children(&list).into_iter().next())
            .is_some_and(|config| is_unseen_object(&config, seen)),
        "call_expression" => {
            value.field("function").is_some_and(|callee| callee.text() == "mergeConfig")
        }
        "identifier" => {
            let variable = Variable::find(&value);
            if variable.is_user_config {
                return true;
            }
            variable.is_complete
                && variable.values.iter().all(|value| {
                    let offset = value.range().start;
                    seen.contains(&offset) || {
                        seen.push(offset);
                        is_unseen_object(value, seen)
                    }
                })
        }
        _ => false,
    }
}

/// `node` without wrappers, or the value of the variable that it reads.
fn resolve<'a, D: Doc>(node: &Node<'a, D>) -> Node<'a, D> {
    let node = without_wrappers(node);
    if node.kind() == "identifier" {
        let variable = Variable::find(&node);
        if let [value] = variable.values.as_slice()
            && variable.is_known
        {
            return without_wrappers(value);
        }
    }
    node
}

fn is_function<D: Doc>(node: &Node<'_, D>) -> bool {
    matches!(node.kind().as_ref(), "arrow_function" | "function_expression")
}

fn is_async<D: Doc>(function: &Node<'_, D>) -> bool {
    function.children().any(|child| child.kind() == "async")
}

/// The `return` statements of `function`, without the ones of the functions in its `body`.
fn returns_of<'a, D: Doc>(
    function: &Node<'a, D>,
    body: &Node<'a, D>,
) -> impl Iterator<Item = Node<'a, D>> {
    let range = function.range();
    body.dfs().filter(move |node| {
        node.kind() == "return_statement"
            && enclosing_function(node).is_some_and(|function| function.range() == range)
    })
}

/// The value of an item of `default_export_seed_nodes`.
fn exported_value<'a, D: Doc>(export: &Node<'a, D>) -> Node<'a, D> {
    export
        .field("value")
        // `export = config`
        .or_else(|| export.children().skip_while(|child| child.kind() != "=").nth(1))
        .unwrap_or_else(|| export.clone())
}

/// The children of `node` without punctuation and comments.
fn named_children<'a, D: Doc>(node: &Node<'a, D>) -> Vec<Node<'a, D>> {
    node.children().filter(|child| child.is_named() && child.kind() != "comment").collect()
}

/// Whether an expression can be `undefined`, as far as this file shows.
pub(super) fn can_be_empty<D: Doc>(value: &Node<'_, D>) -> bool {
    let mut seen = Vec::new();
    let mut values = vec![Some(value.clone())];
    while let Some(value) = values.pop() {
        let Some(value) = value.map(|value| without_wrappers(&value)) else { return true };
        if matches!(value.kind().as_ref(), "undefined" | "null" | "false") {
            return true;
        }
        let range = value.range();
        if !seen.contains(&range) {
            seen.push(range);
            values.extend(visible_values(&value, 0));
        }
    }
    false
}

/// The expressions of this file that `value` can evaluate to. `None` is `undefined`.
///
/// This is empty for an unknown value, such as an import.
fn visible_values<'a, D: Doc>(value: &Node<'a, D>, depth: usize) -> Vec<Option<Node<'a, D>>> {
    let branches =
        |names: &[&str]| names.iter().filter_map(|name| value.field(name)).map(Some).collect();
    match value.kind().as_ref() {
        "ternary_expression" => branches(&["consequence", "alternative"]),
        "binary_expression" => match value.field("operator") {
            // `ci && { ... }`
            Some(operator) if operator.text() == "&&" => vec![None],
            _ => branches(&["right"]),
        },
        "await_expression" => named_children(value).into_iter().map(Some).collect(),
        "identifier" | "shorthand_property_identifier" => {
            let variable = Variable::find(value);
            let unassigned = variable.can_be_unassigned.then_some(None);
            variable.values.into_iter().map(Some).chain(unassigned).collect()
        }
        "call_expression" => value
            .field("function")
            .and_then(|callee| find_function(&callee))
            .map_or_else(Vec::new, |function| returned_values(&function)),
        "member_expression" | "subscript_expression" => {
            let key = value.field("property").or_else(|| value.field("index"));
            match value.field("object").zip(key) {
                Some((object, key)) => {
                    let key = key.text();
                    property_values(&object, key.trim_matches(['\'', '"', '`']), depth)
                }
                None => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// The values of the property `key` of `object`, as in `visible_values`.
fn property_values<'a, D: Doc>(
    object: &Node<'a, D>,
    key: &str,
    depth: usize,
) -> Vec<Option<Node<'a, D>>> {
    // `const a = a.b;`
    if depth > 5 {
        return Vec::new();
    }
    let object = without_wrappers(object);
    if object.kind() != "object" {
        let objects = visible_values(&object, depth + 1).into_iter().flatten();
        return objects.flat_map(|object| property_values(&object, key, depth + 1)).collect();
    }
    let mut values = Vec::new();
    let mut has_spread = false;
    // A later property replaces an earlier one.
    for property in named_children(&object).iter().rev() {
        if property.kind() == "spread_element" {
            has_spread = true;
            for shared in named_children(property) {
                values.extend(property_values(&shared, key, depth + 1));
            }
        } else if sets_key(property, key) {
            values.retain(Option::is_some);
            values.push(Some(property.field("value").unwrap_or_else(|| property.clone())));
            return values;
        }
    }
    if !has_spread {
        values.push(None);
    }
    values
}

/// The function of this file that a call of `callee` runs.
fn find_function<'a, D: Doc>(callee: &Node<'a, D>) -> Option<Node<'a, D>> {
    let function = resolve(callee);
    if is_function(&function) {
        return Some(function);
    }
    callee.ancestors().last()?.dfs().find(|node| {
        node.kind() == "function_declaration"
            && node.field("name").is_some_and(|name| name.text() == callee.text())
    })
}

/// The results of `function`. `None` is `undefined`, for `return;` or the end of the function.
fn returned_values<'a, D: Doc>(function: &Node<'a, D>) -> Vec<Option<Node<'a, D>>> {
    match function.field("body") {
        Some(body) if body.kind() == "statement_block" => {
            let end = (!always_assigns(&body, None)).then_some(None);
            returns_of(function, &body)
                .map(|statement| named_children(&statement).into_iter().next())
                .chain(end)
                .collect()
        }
        body => body.into_iter().map(Some).collect(),
    }
}

/// `node` without the parentheses and type assertions around it.
fn without_wrappers<'a, D: Doc>(node: &Node<'a, D>) -> Node<'a, D> {
    without_wrapper(node).map_or_else(|| node.clone(), |inner| without_wrappers(&inner))
}

fn without_wrapper<'a, D: Doc>(node: &Node<'a, D>) -> Option<Node<'a, D>> {
    match node.kind().as_ref() {
        "parenthesized_expression"
        | "as_expression"
        | "satisfies_expression"
        | "non_null_expression" => named_children(node).into_iter().next(),
        "type_assertion" => named_children(node).pop(),
        _ => None,
    }
}

/// `value as const` or `<const>value`.
fn is_const_assertion<D: Doc>(node: &Node<'_, D>) -> bool {
    node.children().any(|child| {
        child.kind() == "const" || child.kind() == "type_arguments" && child.text() == "<const>"
    })
}
