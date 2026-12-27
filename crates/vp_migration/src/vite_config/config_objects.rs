//! Find the config objects of a Vite config with only the syntax of its file.

use std::{collections::HashMap, ops::Range};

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

/// The blocks that Vite+ adds to `CONFIG_TYPES`.
const BLOCKS: [&str; 7] = ["check", "create", "fmt", "lint", "pack", "run", "staged"];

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
                let arguments = arguments.unwrap_or_default();
                match (name.text().as_ref(), arguments.as_slice()) {
                    ("Awaited" | "Partial" | "Promise" | "Readonly" | "Required", [ty]) => {
                        is_open(ty)
                    }
                    ("Omit", [ty, keys]) => !can_have_block(&keys.text()) && is_open(ty),
                    ("Record", [key, _]) => key.text() == "string",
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
    /// The value that the only declaration destructures, as in `const { config } = shared;`.
    source: Option<Node<'a, D>>,
    /// Whether this file declares the variable. An import does not count.
    is_declared: bool,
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
        let mut source = None;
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
                source = node
                    .ancestors()
                    .find(|ancestor| !ancestor.kind().ends_with("_pattern"))
                    .filter(|ancestor| ancestor.kind() == "variable_declarator")
                    .and_then(|declarator| declarator.field("value"));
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
            source: source.filter(|_| count == 1),
            is_declared: count > 0,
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
        "switch_statement" => statement.field("body").is_some_and(|body| {
            let cases = named_children(&body);
            let has_default = cases.iter().any(|case| case.kind() == "switch_default");
            let always = |case: &Node<'_, D>| {
                !case.dfs().any(|node| node.kind() == "break_statement")
                    && named_children(case).iter().any(|statement| always_assigns(statement, name))
            };
            // `case 'a': case 'b': return {};`
            let has_no_code = |case: &Node<'_, D>| case.field("body").is_none();
            has_default
                && cases.last().is_some_and(always)
                && cases.iter().all(|case| has_no_code(case) || always(case))
        }),
        "try_statement" => {
            let always = |part: &str| {
                statement.field(part).map(|part| {
                    let block = part.field("body").unwrap_or(part);
                    always_assigns(&block, name)
                })
            };
            always("finalizer") == Some(true)
                || always("body") == Some(true) && always("handler") != Some(false)
        }
        "return_statement" | "throw_statement" => true,
        _ => false,
    }
}

/// Whether code of this file deletes `config_key` from an object, or sets it to an empty value.
///
/// This does not check which object the code changes, or when.
pub(super) fn can_remove_key<D: Doc>(root: &Node<'_, D>, config_key: &str) -> bool {
    let is_key = |member: &Node<'_, D>| {
        let key = member.field("property").or_else(|| member.field("index"));
        key.is_some_and(|key| pair_key_matches(&key, config_key))
    };
    // `delete config[key]`, but not `delete process.env[key]`
    let is_unknown_key = |member: &Node<'_, D>| {
        member
            .field("index")
            .is_some_and(|index| !matches!(index.kind().as_ref(), "string" | "number"))
            && member
                .field("object")
                .is_some_and(|object| without_wrappers(&object).kind() == "identifier")
    };
    root.dfs().any(|node| match node.kind().as_ref() {
        "unary_expression" => {
            node.field("operator").is_some_and(|operator| operator.text() == "delete")
                && node.field("argument").is_some_and(|member| {
                    let member = without_wrappers(&member);
                    is_key(&member) || is_unknown_key(&member)
                })
        }
        "assignment_expression" => {
            node.field("left").is_some_and(|member| is_key(&without_wrappers(&member)))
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

/// Whether a union of keys, such as `'plugins' | 'fmt'`, can have one of `BLOCKS`.
fn can_have_block(keys: &str) -> bool {
    keys.split('|').map(str::trim).filter(|key| !key.is_empty()).any(|key| {
        let name = key.trim_matches(['\'', '"']);
        // `Omit<UserConfig, Keys>`
        name == key || BLOCKS.contains(&name)
    })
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

/// Whether each result of the default export sets `config_key`.
///
/// A result with unknown properties, such as `load()`, does not count.
pub(super) fn is_key_in_all_results<D: Doc>(root: &Node<'_, D>, config_key: &str) -> bool {
    let exports = default_export_seed_nodes(root);
    let steps = [config_key.to_owned()];
    !exports.is_empty()
        && exports.iter().all(|export| {
            find_presence(&exported_value(export), &steps, &mut HashMap::new()) == Presence::Set
        })
}

/// Whether an expression can be `undefined`. An import does not count.
fn can_be_empty<D: Doc>(value: &Node<'_, D>) -> bool {
    find_presence(value, &[], &mut HashMap::new()) > Presence::Unknown
}

/// The worst value that the code of this file can give.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Presence {
    /// A value that is not `undefined`.
    Set,
    /// A value from another file.
    Unknown,
    /// No value, or one that `find_presence` does not know, such as a parameter. A spread of an object
    /// without the property keeps the earlier property.
    Missing,
    /// A property with an empty value. A spread of its object replaces the earlier property.
    Empty,
}

/// A step of `find_presence` that calls the value.
const CALL: &str = "()";

/// What `value` gives after `steps`, which are the names of properties and `CALL`.
///
/// `results` has the answers for the values that this already checked.
fn find_presence<D: Doc>(
    value: &Node<'_, D>,
    steps: &[String],
    results: &mut HashMap<(Range<usize>, Vec<String>), Presence>,
) -> Presence {
    // `const a = a.b;`
    if steps.len() > 5 {
        return Presence::Missing;
    }
    let value = without_wrappers(value);
    let id = (value.range(), steps.to_vec());
    if let Some(result) = results.get(&id) {
        return *result;
    }
    // `config = { ...config, base: '/' }` reads its own variable.
    results.insert(id.clone(), Presence::Set);
    let mut find = |value: &Node<'_, D>, steps: &[String]| find_presence(value, steps, results);
    let with_step = |step: &str| [&[step.to_owned()], steps].concat();
    // `a?.b`
    let is_optional = value.children().any(|child| child.kind() == "optional_chain");
    let optional = if is_optional { Presence::Missing } else { Presence::Set };
    let result = match value.kind().as_ref() {
        "ternary_expression" => ["consequence", "alternative"]
            .iter()
            .filter_map(|branch| value.field(branch))
            .map(|branch| find(&branch, steps))
            .max()
            .unwrap_or(Presence::Missing),
        "binary_expression" => {
            let operator = value.field("operator").map(|operator| operator.text().into_owned());
            let right = value.field("right").map_or(Presence::Missing, |right| find(&right, steps));
            match operator.as_deref() {
                Some("||" | "??") if steps.is_empty() => right,
                Some("||" | "??") => {
                    value.field("left").map_or(right, |left| find(&left, steps).max(right))
                }
                // `ci && { ... }`
                _ => right.max(Presence::Missing),
            }
        }
        "await_expression" => {
            named_children(&value).first().map_or(Presence::Missing, |promise| find(promise, steps))
        }
        "identifier" | "shorthand_property_identifier" => {
            let variable = Variable::find(&value);
            if variable.is_declared {
                let is_known = variable.is_complete && !variable.can_be_unassigned;
                let first = match &variable.source {
                    _ if is_known => Presence::Set,
                    Some(source) if find(source, &[]) == Presence::Unknown => Presence::Unknown,
                    _ => Presence::Missing,
                };
                variable.values.iter().map(|value| find(value, steps)).fold(first, Presence::max)
            } else {
                let function = value.ancestors().last().and_then(|root| {
                    root.dfs().find(|node| {
                        node.kind() == "function_declaration"
                            && node.field("name").is_some_and(|name| name.text() == value.text())
                    })
                });
                function.map_or(Presence::Unknown, |function| find(&function, steps))
            }
        }
        "member_expression" | "subscript_expression" => {
            let key = value.field("property").or_else(|| value.field("index"));
            match value.field("object").zip(key) {
                Some((object, key)) => {
                    let step = with_step(key.text().trim_matches(['\'', '"', '`']));
                    find(&object, &step).max(optional)
                }
                None => Presence::Missing,
            }
        }
        "call_expression" => {
            let Some(callee) = value.field("function") else { return Presence::Missing };
            if matches!(callee.text().as_ref(), "defineConfig" | "mergeConfig") {
                let arguments = value.field("arguments").map(|list| named_children(&list));
                let arguments = arguments.unwrap_or_default();
                // `mergeConfig` ignores an empty value.
                arguments
                    .iter()
                    .map(|config| find(config, steps))
                    .min()
                    .unwrap_or(Presence::Missing)
            } else {
                find(&callee, &with_step(CALL)).max(optional)
            }
        }
        "arrow_function" | "function_expression" | "function_declaration" | "method_definition" => {
            let is_getter = value.children().any(|child| child.kind() == "get");
            match steps {
                _ if is_getter => find_result(&value, steps, true, find),
                [] => Presence::Set,
                [call, steps @ ..] if call == CALL => find_result(&value, steps, true, find),
                // Vite calls a config function, and rejects it if it returns nothing.
                _ => find_result(&value, steps, false, find),
            }
        }
        "object" => match steps {
            [] => Presence::Set,
            [key, rest @ ..] => {
                let mut result = Presence::Missing;
                // A later property replaces an earlier one.
                for property in named_children(&value).iter().rev() {
                    if property.kind() == "spread_element" {
                        let shared = named_children(property);
                        match shared.first().map(|shared| find(shared, steps)) {
                            Some(Presence::Unknown) => result = Presence::Unknown,
                            Some(Presence::Missing) | None => {}
                            Some(shared) => {
                                result = shared;
                                break;
                            }
                        }
                    } else if sets_key(property, key) {
                        let value = property.field("value").unwrap_or_else(|| property.clone());
                        result = match find(&value, rest) {
                            Presence::Unknown if rest.is_empty() => Presence::Set,
                            Presence::Missing if rest.is_empty() => Presence::Empty,
                            value => value,
                        };
                        break;
                    }
                }
                result
            }
        },
        "undefined" | "null" | "false" if steps.is_empty() => Presence::Empty,
        "array" | "new_expression" | "number" | "regex" | "string" | "template_string" | "true"
            if steps.is_empty() =>
        {
            Presence::Set
        }
        // `import('./shared')`, `['a', 'b'].map(createConfig)`
        "import" | "array" => Presence::Unknown,
        _ => Presence::Missing,
    };
    results.insert(id, result);
    result
}

/// The result of a call of `function`, as in `find_presence`.
///
/// `can_end` is whether the end of the function counts as a result. It gives `undefined`.
fn find_result<'a, D: Doc>(
    function: &Node<'a, D>,
    steps: &[String],
    can_end: bool,
    mut find: impl FnMut(&Node<'a, D>, &[String]) -> Presence,
) -> Presence {
    let Some(body) = function.field("body") else { return Presence::Missing };
    if body.kind() != "statement_block" {
        return find(&body, steps);
    }
    let end = (can_end && !always_assigns(&body, None)).then_some(Presence::Missing);
    returns_of(function, &body)
        .map(|statement| {
            let value = named_children(&statement).into_iter().next();
            value.map_or(Presence::Missing, |value| find(&value, steps))
        })
        .chain(end)
        .max()
        .unwrap_or(Presence::Missing)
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
        // `export default function config() {}`
        .or_else(|| export.field("declaration"))
        // `export = config`
        .or_else(|| export.children().skip_while(|child| child.kind() != "=").nth(1))
        .unwrap_or_else(|| export.clone())
}

/// The children of `node` without punctuation and comments.
fn named_children<'a, D: Doc>(node: &Node<'a, D>) -> Vec<Node<'a, D>> {
    node.children().filter(|child| child.is_named() && child.kind() != "comment").collect()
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
