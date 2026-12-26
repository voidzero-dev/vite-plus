//! Find the config objects of a Vite config with only the syntax of its file.

use ast_grep_core::{Doc, Node};

use super::{
    default_export_seed_nodes, enclosing_function, is_cjs_default_export_lhs, is_define_config_call,
};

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
            variables: Vec::new(),
            read: Vec::new(),
        };
        for export in default_export_seed_nodes(root) {
            let value = export
                .field("value")
                // `export = config`
                .or_else(|| export.children().skip_while(|child| child.kind() != "=").nth(1))
                .unwrap_or(export);
            config.is_complete &= config.follow(&value, true);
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
            "as_expression" | "satisfies_expression" => {
                children.first().is_some_and(|value| self.follow(value, true))
            }
            "type_assertion" => children.last().is_some_and(|value| self.follow(value, true)),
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

    fn follow_function(&mut self, function: &Node<'a, D>, is_typed: bool) -> bool {
        let Some(body) = function.field("body") else { return false };
        if body.kind() != "statement_block" {
            return self.follow(&body, is_typed);
        }
        let range = function.range();
        let returns = body.dfs().filter(|node| {
            node.kind() == "return_statement"
                && enclosing_function(node).is_some_and(|function| function.range() == range)
        });
        let mut is_complete = true;
        for statement in returns {
            let count = self.objects.len();
            let value = named_children(&statement).into_iter().next();
            if value.as_ref().is_some_and(|value| self.follow(value, is_typed)) {
                continue;
            }
            match value.filter(|value| value.kind() == "identifier") {
                Some(variable) => {
                    self.read_only.extend(self.objects.drain(count..));
                    self.add(variable);
                    self.is_plain = false;
                }
                None => is_complete = false,
            }
        }
        is_complete
    }

    fn follow_variable(&mut self, variable: &Node<'a, D>) -> bool {
        let variable = Variable::find(variable);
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
                is_complete = self.follow(value, variable.is_typed);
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
        let is_plain = self.is_plain;
        let count = self.objects.len();
        self.follow(value, true);
        self.read_only.extend(self.objects.drain(count..));
        self.is_plain = is_plain;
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
    /// Whether the variable always has the one value in `values`.
    is_known: bool,
    is_typed: bool,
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
        let mut is_typed = false;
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
                is_typed = declarator.field("type").is_some();
                values.extend(declarator.field("value"));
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
        let is_known = count == 1 && values.len() == 1;
        Variable { values, is_known, is_typed, is_used_once: reads == 1 }
    }
}

fn is_field<D: Doc>(node: &Node<'_, D>, parent: &Node<'_, D>, name: &str) -> bool {
    parent.field(name).is_some_and(|field| field.range() == node.range())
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

/// The children of `node` without punctuation and comments.
fn named_children<'a, D: Doc>(node: &Node<'a, D>) -> Vec<Node<'a, D>> {
    node.children().filter(|child| child.is_named() && child.kind() != "comment").collect()
}

/// `node` without the parentheses and type assertions around it.
fn without_wrappers<'a, D: Doc>(node: &Node<'a, D>) -> Node<'a, D> {
    let inner = match node.kind().as_ref() {
        "parenthesized_expression"
        | "as_expression"
        | "satisfies_expression"
        | "non_null_expression" => named_children(node).into_iter().next(),
        "type_assertion" => named_children(node).pop(),
        _ => None,
    };
    inner.map_or_else(|| node.clone(), |inner| without_wrappers(&inner))
}
