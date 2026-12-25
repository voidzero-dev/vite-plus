//! Find out whether other values of a Vite config replace a config block.

use std::{
    ops::Range,
    path::{Path, PathBuf},
};

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use vp_error::Error;

use super::{
    config_objects::{
        Change, ConfigObjects, Destructured, Helper, VariableValues, call_arguments, config_helper,
        declares, destructured, exported_value, find_binding, find_config_objects,
        find_declaration, find_function, find_import, function_results, has_initial, helper_of,
        import_binding, named_children, parameter_position, parameters, reexport_source,
        string_value, variable_values, without_wrappers,
    },
    default_export_seed_nodes, export_specifier_name, is_direct_config_object, pair_key_matches,
    property_sets_key, range_in_any,
};

/// Whether other values of the Vite config replace a `config_key` block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyOverride {
    Never,
    /// A value replaces the block under a condition, or this module cannot find out what it sets.
    Possible,
    Always,
}

/// Check whether later values, such as a spread or a returned variable, replace the `config_key`
/// block that [`merge_json_config`](super::merge_json_config) adds, or the existing one. This
/// follows the variables of the file and its relative imports.
///
/// `Never` also applies if a merge cannot add a block, because the file has no config object to
/// edit or the default export does not use it.
pub fn config_key_override(
    vite_config_path: &Path,
    config_key: &str,
) -> Result<KeyOverride, Error> {
    Ok(match find_origins(vite_config_path, config_key)? {
        Some(origins) if origins.contains(Origins::BLOCK) => {
            if origins.contains_any(Origins::UNKNOWN) {
                KeyOverride::Possible
            } else {
                KeyOverride::Never
            }
        }
        Some(origins) if origins.contains(Origins::OTHER) => KeyOverride::Always,
        _ => KeyOverride::Never,
    })
}

/// Whether a `config_key` block that a merge adds can have an effect.
pub(super) fn block_applies(vite_config_path: &Path, config_key: &str) -> Result<bool, Error> {
    Ok(find_origins(vite_config_path, config_key)?
        .is_none_or(|origins| origins.contains(Origins::BLOCK)))
}

/// Find out where the default export gets the value of `config_key` after a merge. `None` if the
/// file has no config object to edit.
fn find_origins(vite_config_path: &Path, config_key: &str) -> Result<Option<Origins>, Error> {
    let content = std::fs::read_to_string(vite_config_path)?;
    // The same form as the modules that import the Vite config, see `resolve_module`
    let vite_config_path = &std::fs::canonicalize(vite_config_path)?;
    let grep = SupportLang::TypeScript.ast_grep(&content);
    let root = grep.root();
    let ConfigObjects { mut configs, other_values, known, .. } =
        find_config_objects(&root, vite_config_path)?;
    // `upsert_json_config` can also edit objects that a merge cannot.
    configs.extend(other_values.into_iter().filter(is_direct_config_object));
    if configs.is_empty() {
        return Ok(None);
    }

    let mut lookup = KeyLookup::new(config_key, vite_config_path);
    lookup.edited = configs.iter().map(Node::range).collect();
    let exports: Vec<_> = default_export_seed_nodes(&root).iter().map(exported_value).collect();
    let result = if known {
        lookup.one_of(&exports, vite_config_path)
    } else {
        // The default export can also be a value without the block.
        let other = if exports.is_empty() { Origins::NONE } else { Origins::UNKNOWN };
        lookup.one_of(&configs, vite_config_path).or(other)
    };
    Ok(Some(lookup.with_assignments(result, &root, vite_config_path)))
}

/// Whether the function that `callee` refers to can return the argument `index` of `count`.
pub(super) fn returns_argument<D: Doc>(
    callee: &Node<'_, D>,
    index: usize,
    count: usize,
    file: &Path,
) -> bool {
    let mut arguments = vec![Origins::ABSENT; count];
    arguments[index] = Origins::BLOCK;
    // No config has an empty key, so only the argument can set it.
    KeyLookup::new("", file).called(callee, &Usage::Call(arguments), file).contains(Origins::BLOCK)
}

/// The possible origins of the value of a config key. This is a set, because a condition can select
/// the value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Origins(u8);

impl Origins {
    /// The value only refers to itself.
    const NONE: Self = Self(0);
    /// An object does not set the key.
    const ABSENT: Self = Self(1);
    /// The block of the migration sets the key.
    const BLOCK: Self = Self(1 << 1);
    /// Another value sets the key.
    const OTHER: Self = Self(1 << 2);
    /// There is no object, such as for `undefined`.
    const EMPTY: Self = Self(1 << 3);
    /// An object of which this module does not know the keys.
    const UNKNOWN: Self = Self(Self::ABSENT.0 | Self::OTHER.0);

    /// One of two values applies, such as a branch of a condition.
    fn or(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    /// Both values apply, and the keys of `later` replace the ones of `self`.
    fn then(self, later: Self) -> Self {
        let mut result = later.0 & (Self::BLOCK.0 | Self::OTHER.0);
        if later.contains(Self::ABSENT) {
            result |= self.0 & !Self::EMPTY.0;
            if self.contains(Self::EMPTY) {
                result |= Self::ABSENT.0;
            }
        }
        if later.contains(Self::EMPTY) {
            result |= self.0;
        }
        Self(result)
    }

    fn contains(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }

    fn contains_any(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }
}

/// Finds out where values get a config key from.
///
/// The result for a function is the result for the values that it returns, because Vite calls a
/// config function.
struct KeyLookup<'k> {
    key: &'k str,
    vite_config: &'k Path,
    /// The ranges of the objects and variables in `vite_config` that get the block.
    edited: Vec<Range<usize>>,
    /// The calls of the functions around the value that the lookup reads now.
    calls: Vec<Call>,
    visited: Vec<Visited>,
    /// The [`VariableValues::replaced_at`] of the variables by file and offset.
    replaced: Vec<((PathBuf, usize), Option<usize>)>,
}

/// The file and the range of a function, and the results for the arguments.
#[derive(Clone, PartialEq, Eq)]
struct Call {
    function: (PathBuf, Range<usize>),
    arguments: Vec<Origins>,
}

/// What a file does with a declaration.
#[derive(Clone, PartialEq, Eq)]
enum Usage {
    Value,
    Call(Vec<Origins>),
    /// The call can change the argument with this index. The second value is the number of arguments.
    Change(usize, usize),
}

#[derive(PartialEq, Eq)]
enum Target {
    Function(Range<usize>),
    /// Whether the variable can have its initial value
    Variable(Range<usize>, bool),
    Export(String),
}

struct Visited {
    /// The file, the declaration, its usage, and the calls around it.
    id: (PathBuf, Target, Usage, Vec<Call>),
    result: Origins,
    is_done: bool,
    /// Whether the declaration refers to itself.
    is_recursive: bool,
}

impl<'k> KeyLookup<'k> {
    fn new(key: &'k str, vite_config: &'k Path) -> Self {
        Self {
            key,
            vite_config,
            edited: Vec::new(),
            calls: Vec::new(),
            visited: Vec::new(),
            replaced: Vec::new(),
        }
    }

    /// The result for `values` if one of them applies.
    fn one_of<D: Doc>(&mut self, values: &[Node<'_, D>], file: &Path) -> Origins {
        values.iter().fold(Origins::NONE, |result, value| result.or(self.value(value, file)))
    }

    /// The result for the object `value`, or for the variable of a `return config` statement, after
    /// a merge.
    fn edited_value<D: Doc>(&mut self, value: &Node<'_, D>, file: &Path) -> Origins {
        if value.kind() != "object" {
            return Origins::BLOCK.then(self.variable(value, file));
        }
        let properties = named_children(value);
        let block = properties.iter().rposition(|property| property_sets_key(property, self.key));
        let after_block = &properties[block.map_or(0, |index| index + 1)..];
        self.properties(Origins::BLOCK, after_block, file)
    }

    /// The result for an object that has `first` and then `properties`.
    fn properties<D: Doc>(
        &mut self,
        first: Origins,
        properties: &[Node<'_, D>],
        file: &Path,
    ) -> Origins {
        properties.iter().fold(first, |result, property| {
            let key = match property.kind().as_ref() {
                "pair" => property.field("key"),
                "method_definition" => property.field("name"),
                "shorthand_property_identifier" => Some(property.clone()),
                "spread_element" => {
                    let values = named_children(property);
                    return result.then(self.one_of(&values, file));
                }
                _ => return result.then(self.unknown(&[])),
            };
            result.then(match key {
                Some(key) if key.kind() == "computed_property_name" => Origins::UNKNOWN,
                Some(key) if pair_key_matches(&key, self.key) || key.text() == self.key => {
                    Origins::OTHER
                }
                _ => Origins::ABSENT,
            })
        })
    }

    fn value<D: Doc>(&mut self, value: &Node<'_, D>, file: &Path) -> Origins {
        let value = without_wrappers(value);
        if file == self.vite_config && self.edited.contains(&value.range()) {
            return self.edited_value(&value, file);
        }
        let fields =
            |names: &[&str]| names.iter().filter_map(|name| value.field(name)).collect::<Vec<_>>();
        match value.kind().as_ref() {
            "object" => self.properties(Origins::ABSENT, &named_children(&value), file),
            "ternary_expression" => self.one_of(&fields(&["consequence", "alternative"]), file),
            "binary_expression" => match value.field("operator").map(|o| o.text()).as_deref() {
                Some("||" | "??") => self.one_of(&fields(&["left", "right"]), file),
                Some("&&") => self.one_of(&fields(&["right"]), file).or(Origins::EMPTY),
                _ => self.unknown(&[]),
            },
            "assignment_expression" => self.one_of(&fields(&["right"]), file),
            "call_expression" => self.call(&value, file),
            "identifier" => self.variable(&value, file),
            "member_expression" => match find_import(&value) {
                Some(import) => self.export(&import.source, &import.export, &Usage::Value, file),
                None => self.unknown(&[]),
            },
            "arrow_function" | "function_expression" | "function_declaration" => {
                self.function(&value, &Usage::Value, file)
            }
            "null" | "undefined" | "true" | "false" | "number" | "string" => Origins::EMPTY,
            _ => self.unknown(&[]),
        }
    }

    /// The result for a value that this module cannot follow. It can contain each argument.
    fn unknown(&self, arguments: &[Origins]) -> Origins {
        let mut values = self.calls.iter().flat_map(|call| &call.arguments).chain(arguments.iter());
        if values.any(|value| value.contains(Origins::BLOCK)) {
            Origins::UNKNOWN.or(Origins::BLOCK)
        } else {
            Origins::UNKNOWN
        }
    }

    /// The result for the variable, parameter, or import that `identifier` refers to.
    fn variable<D: Doc>(&mut self, identifier: &Node<'_, D>, file: &Path) -> Origins {
        let name = identifier.text();
        let Some(declaration) = find_binding(&name, identifier) else { return self.unknown(&[]) };
        if declaration.kind() == "function_declaration" {
            return self.function(&declaration, &Usage::Value, file);
        }
        // One statement can declare more than one name.
        let binding = import_binding(&declaration, &name)
            .map(|(node, _)| node)
            .or_else(|| destructured(&declaration, &name).map(|(node, _)| node))
            .map_or_else(|| declaration.range(), |node| node.range());
        let id = (file.to_path_buf(), binding.start);
        let mut values = None;
        let cached = self.replaced.iter().find(|(cached, _)| *cached == id);
        let replaced_at = if let Some((_, replaced_at)) = cached {
            *replaced_at
        } else {
            let found = values.insert(variable_values(&declaration, &name));
            let replaced_at = found.as_ref().and_then(|values| values.replaced_at);
            self.replaced.push((id, replaced_at));
            replaced_at
        };
        let has_initial = has_initial(replaced_at, identifier);
        let target = Target::Variable(binding.clone(), has_initial);
        self.once(target, &binding, &Usage::Value, file, |lookup| {
            let values = values.take().unwrap_or_else(|| variable_values(&declaration, &name));
            let Some(VariableValues { assigned, changes, .. }) = values else {
                return lookup.unknown(&[]);
            };
            let variable = lookup.visited.len() - 1;
            let initial = if has_initial {
                lookup.initial(&declaration, identifier, file)
            } else {
                Origins::NONE
            };
            let value = initial.or(lookup.one_of(&assigned, file));
            lookup.changed(value, &changes, Some(variable), file)
        })
    }

    /// The result for the value that `declaration` gives to `identifier`.
    fn initial<D: Doc>(
        &mut self,
        declaration: &Node<'_, D>,
        identifier: &Node<'_, D>,
        file: &Path,
    ) -> Origins {
        if let Some(import) = find_import(identifier) {
            return self.export(&import.source, &import.export, &Usage::Value, file);
        }
        let name = identifier.text();
        let is_variable = declaration.kind() == "variable_declarator";
        match destructured(declaration, &name) {
            Some((_, Destructured::Rest(others))) if others.iter().any(|key| key == self.key) => {
                Origins::ABSENT
            }
            Some((_, Destructured::Property(_))) => self.unknown(&[]),
            None if !declares(declaration, &name) => self.unknown(&[]),
            _ if is_variable => {
                declaration.field("value").map_or(Origins::EMPTY, |value| self.value(&value, file))
            }
            _ => self.argument(declaration, file),
        }
    }

    /// The result for an object with the result `value` after `changes`. `variable` is the index of
    /// the object in `visited`.
    fn changed<D: Doc>(
        &mut self,
        value: Origins,
        changes: &[(Change<'_, D>, bool)],
        variable: Option<usize>,
        file: &Path,
    ) -> Origins {
        changes.iter().fold(value, |result, (change, always)| {
            if let Some(index) = variable {
                // `Object.assign(config, wrap(config))` reads the value before the change.
                self.visited[index].result = result;
            }
            let change = match change {
                Change::Copy(value) => self.value(value, file),
                Change::Call(call, index) => {
                    let usage = Usage::Change(*index, call_arguments(call).len());
                    call.field("function")
                        .map_or(Origins::UNKNOWN, |callee| self.called(&callee, &usage, file))
                }
                Change::UnknownKey => Origins::UNKNOWN,
            };
            if let Some(index) = variable.filter(|index| self.visited[*index].is_recursive) {
                self.visited.truncate(index + 1);
            }
            result.then(if *always { change } else { change.or(Origins::EMPTY) })
        })
    }

    /// The result for the argument that sets `parameter` in the current call.
    fn argument<D: Doc>(&mut self, parameter: &Node<'_, D>, file: &Path) -> Origins {
        let argument = parameter_position(parameter).and_then(|(function, index)| {
            let is_called =
                |call: &&Call| call.function.0 == file && call.function.1.start == function;
            let call = self.calls.iter().rev().find(is_called)?;
            Some(call.arguments.get(index).copied().unwrap_or(Origins::EMPTY))
        });
        match (argument, parameter.field("value")) {
            (None, _) => self.unknown(&[]),
            // The default value replaces `undefined`.
            (Some(argument), Some(default)) if argument.contains(Origins::EMPTY) => {
                Origins(argument.0 & !Origins::EMPTY.0).or(self.value(&default, file))
            }
            (Some(argument), _) => argument,
        }
    }

    fn arguments<D: Doc>(&mut self, call: &Node<'_, D>, file: &Path) -> Vec<Origins> {
        call_arguments(call).iter().map(|argument| self.value(argument, file)).collect()
    }

    fn call<D: Doc>(&mut self, call: &Node<'_, D>, file: &Path) -> Origins {
        let Some(callee) = call.field("function") else { return self.unknown(&[]) };
        if callee.text() == "require"
            && let [source] = call_arguments(call).as_slice()
            && source.kind() == "string"
        {
            return self.export(&string_value(source), "default", &Usage::Value, file);
        }
        let arguments = self.arguments(call, file);
        self.called(&callee, &Usage::Call(arguments), file)
    }

    /// The result for a call of the function that `callee` is or refers to.
    fn called<D: Doc>(&mut self, callee: &Node<'_, D>, usage: &Usage, file: &Path) -> Origins {
        if let Some(function) = find_function(callee) {
            return self.function(&function, usage, file);
        }
        if let Some(import) = find_import(callee) {
            return self.export(&import.source, &import.export, usage, file);
        }
        let is_parameter = |declaration: Node<'_, D>| parameter_position(&declaration).is_some();
        if matches!(usage, Usage::Call(_)) && find_declaration(callee).is_some_and(is_parameter) {
            return self.variable(callee, file);
        }
        self.package_function(config_helper(callee), usage)
    }

    fn package_function(&self, helper: Option<Helper>, usage: &Usage) -> Origins {
        match (helper, usage) {
            (Some(Helper::Define), Usage::Call(arguments)) => {
                arguments.first().copied().unwrap_or(Origins::EMPTY)
            }
            (Some(Helper::Merge), Usage::Call(arguments)) => {
                arguments.iter().fold(Origins::ABSENT, |result, value| result.then(*value))
            }
            (Some(_), Usage::Change(..)) => Origins::ABSENT,
            (None, Usage::Call(arguments)) => self.unknown(arguments),
            (None, Usage::Change(..)) => Origins::UNKNOWN,
            (_, Usage::Value) => self.unknown(&[]),
        }
    }

    fn function<D: Doc>(&mut self, function: &Node<'_, D>, usage: &Usage, file: &Path) -> Origins {
        let range = function.range();
        self.once(Target::Function(range.clone()), &range, usage, file, |lookup| {
            let arguments = match usage {
                Usage::Value => None,
                Usage::Call(arguments) => Some(arguments.clone()),
                Usage::Change(index, count) => {
                    let mut arguments = vec![Origins::UNKNOWN; *count];
                    arguments[*index] = Origins::ABSENT;
                    Some(arguments)
                }
            };
            if let Some(arguments) = arguments {
                let function = (file.to_path_buf(), range.clone());
                lookup.calls.push(Call { function, arguments });
            }
            let result = if let Usage::Change(index, _) = usage {
                lookup.changed_parameter(function, *index, file)
            } else {
                let (results, always_returns) = function_results(function);
                let result = lookup.one_of(&results, file);
                if always_returns { result } else { result.or(Origins::EMPTY) }
            };
            if *usage != Usage::Value {
                lookup.calls.pop();
            }
            result
        })
    }

    /// The result for the changes of the argument `index` in `function`.
    fn changed_parameter<D: Doc>(
        &mut self,
        function: &Node<'_, D>,
        index: usize,
        file: &Path,
    ) -> Origins {
        let Some(parameter) = parameters(function).into_iter().nth(index) else {
            return Origins::ABSENT;
        };
        let name = parameter.field("pattern").unwrap_or_else(|| parameter.clone());
        match variable_values(&parameter, &name.text()) {
            Some(values) if name.kind() == "identifier" => {
                self.changed(Origins::ABSENT, &values.changes, None, file)
            }
            _ => self.unknown(&[]),
        }
    }

    /// Call `find` for the declaration at `range` only once. If the declaration refers to itself,
    /// call it until the result does not change.
    fn once(
        &mut self,
        target: Target,
        range: &Range<usize>,
        usage: &Usage,
        file: &Path,
        mut find: impl FnMut(&mut Self) -> Origins,
    ) -> Origins {
        // The declaration can only read the parameters of the functions around it.
        let is_around = |call: &&Call| {
            let (path, function) = &call.function;
            path == file && function != range && range_in_any(range, std::slice::from_ref(function))
        };
        let calls: Vec<_> = self.calls.iter().filter(is_around).cloned().collect();
        let id = (file.to_path_buf(), target, usage.clone(), calls.clone());
        if let Some(visited) = self.visited.iter_mut().find(|visited| visited.id == id) {
            visited.is_recursive |= !visited.is_done;
            if visited.result == Origins::NONE && matches!(id.1, Target::Export(_)) {
                // Node.js returns an empty object for a module that it loads now.
                return Origins::ABSENT;
            }
            return visited.result;
        }
        let calls = std::mem::replace(&mut self.calls, calls);
        let index = self.visited.len();
        self.visited.push(Visited {
            id,
            result: Origins::NONE,
            is_done: false,
            is_recursive: false,
        });
        loop {
            let previous = self.visited[index].result;
            let result = find(self).or(previous);
            self.visited[index].result = result;
            if !self.visited[index].is_recursive || result == previous {
                break;
            }
            // These results can depend on the previous one.
            self.visited.truncate(index + 1);
        }
        self.calls = calls;
        let is_in_cycle = self.visited[..index].iter().any(|v| v.is_recursive && !v.is_done);
        let visited = &mut self.visited[index];
        if visited.result == Origins::NONE && !is_in_cycle {
            visited.result = Origins::EMPTY;
        }
        visited.is_done = true;
        visited.result
    }

    /// The result for the export `name` of the module `source`.
    fn export(&mut self, source: &str, name: &str, usage: &Usage, file: &Path) -> Origins {
        let Some(module) = resolve_module(file, source) else {
            return self.package_function(helper_of(Some(source), name), usage);
        };
        let Ok(content) = std::fs::read_to_string(&module) else { return self.unknown(&[]) };
        let target = Target::Export(name.to_owned());
        let result = self.once(target, &(0..0), usage, &module, |lookup| {
            let grep = SupportLang::TypeScript.ast_grep(&content);
            let root = grep.root();
            let Some(value) = find_export(&root, name) else {
                return lookup.package_function(None, usage);
            };
            let result = if let Some(source) = reexport_source(&value) {
                lookup.export(&source, &value.text(), usage, &module)
            } else if *usage == Usage::Value {
                lookup.value(&value, &module)
            } else {
                lookup.called(&value, usage, &module)
            };
            lookup.with_assignments(result, &root, &module)
        });
        // The migration can later add a block to another Vite config of the workspace.
        let is_vite_config = module.file_stem().is_some_and(|name| name == "vite.config")
            && !matches!(usage, Usage::Change(..));
        if is_vite_config { result.or(Origins::OTHER) } else { result }
    }

    /// The result after statements that change a property of any object, such as `config.fmt = {}`,
    /// and after `Object.assign(module.exports, shared)`.
    fn with_assignments<D: Doc>(
        &mut self,
        mut result: Origins,
        root: &Node<'_, D>,
        file: &Path,
    ) -> Origins {
        let mut assigns_key = false;
        for node in root.dfs() {
            match node.kind().as_ref() {
                "assignment_expression" | "augmented_assignment_expression" => {
                    assigns_key |= node.field("left").is_some_and(|left| {
                        left.field("property").is_some_and(|property| property.text() == self.key)
                            || left.field("index").is_some_and(|index| {
                                index.text().trim_matches(['\'', '"', '`']) == self.key
                            })
                    });
                }
                "call_expression"
                    if node.field("function").is_some_and(|f| f.text() == "Object.assign") =>
                {
                    if let [target, values @ ..] = call_arguments(&node).as_slice()
                        && target.text() == "module.exports"
                    {
                        for value in values {
                            result = result.then(self.value(value, file).or(Origins::EMPTY));
                        }
                    }
                }
                _ => {}
            }
        }
        if assigns_key { result.or(Origins::OTHER) } else { result }
    }
}

/// The value or the function that a module exports as `name`. For a value of another module, see
/// [`reexport_source`].
fn find_export<'a, D: Doc>(root: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    if name == "default" {
        return match default_export_seed_nodes(root).as_slice() {
            [export] => Some(exported_value(export)),
            _ => None,
        };
    }
    root.children().filter(|statement| statement.kind() == "export_statement").find_map(
        |statement| {
            if let Some(declaration) = statement.field("declaration") {
                if declaration.kind() == "function_declaration" {
                    return declaration
                        .field("name")
                        .is_some_and(|declared| declared.text() == name)
                        .then_some(declaration);
                }
                // The name of the variable is an identifier that refers to it.
                return declaration
                    .children()
                    .filter_map(|declarator| declarator.field("name"))
                    .find(|declared| declared.kind() == "identifier" && declared.text() == name);
            }
            statement
                .dfs()
                .filter(|child| child.kind() == "export_specifier")
                .find(|specifier| export_specifier_name(specifier).as_deref() == Some(name))?
                .field("name")
        },
    )
}

/// The file of a relative import. A TypeScript file can have a JavaScript extension in the import.
///
/// This returns the canonical path, so that modules in different directories that import each other
/// always have the same path.
fn resolve_module(importer: &Path, specifier: &str) -> Option<PathBuf> {
    const EXTENSIONS: [&str; 6] = ["ts", "js", "mts", "mjs", "cts", "cjs"];
    if !specifier.starts_with('.') {
        return None;
    }
    let path = importer.parent()?.join(specifier);
    let typescript = match path.extension().and_then(|extension| extension.to_str()) {
        Some("js") => Some(path.with_extension("ts")),
        Some("mjs") => Some(path.with_extension("mts")),
        Some("cjs") => Some(path.with_extension("cts")),
        _ => None,
    };
    let with_extension = |path: &Path| {
        EXTENSIONS.map(|extension| {
            let mut path = path.as_os_str().to_owned();
            path.push(".");
            path.push(extension);
            PathBuf::from(path)
        })
    };
    let file = [Some(path.clone()), typescript]
        .into_iter()
        .flatten()
        .chain(with_extension(&path))
        .find(|candidate| candidate.is_file());
    // The package file can select another file than the index file.
    let file = if file.is_some() || path.join("package.json").is_file() {
        file
    } else {
        with_extension(&path.join("index")).into_iter().find(|candidate| candidate.is_file())
    };
    std::fs::canonicalize(file?).ok()
}

#[cfg(test)]
mod tests {
    use super::resolve_module;

    #[test]
    fn test_resolve_module_returns_one_path_for_a_file() {
        let directory = tempfile::tempdir().unwrap();
        for name in ["lib", "src"] {
            std::fs::create_dir(directory.path().join(name)).unwrap();
            std::fs::write(directory.path().join(name).join("index.ts"), "").unwrap();
        }
        let first = resolve_module(&directory.path().join("vite.config.ts"), "./lib").unwrap();
        let other = resolve_module(&first, "../src/index").unwrap();
        assert_ne!(first, other);
        assert_eq!(resolve_module(&other, "../lib/index.js").unwrap(), first);
    }
}
