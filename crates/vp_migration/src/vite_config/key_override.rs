//! Find out whether other values of a Vite config replace a config block.

use std::{
    ops::Range,
    path::{Path, PathBuf},
};

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use oxc_resolver::{ResolveOptions, Resolver, TsconfigDiscovery};
use vp_error::Error;

use super::{
    collect_pattern_bound_names,
    config_objects::{
        Change, ConfigObjects, Destructured, Helper, Loader, Source, VariableValues, accessed_key,
        call_arguments, config_helper, declares, destructured, exported_value, find_binding,
        find_config_objects, find_declaration, find_function, find_import, function_results,
        global_method, has_initial, helper_of, import_binding, module_source, named_children,
        namespace_source, parameter_position, parameters, reexport_source, string_value,
        variable_values, without_wrappers,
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
    let content = std::fs::read_to_string(vite_config_path)?;
    Ok(match find_origins(vite_config_path, &content, config_key)? {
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

/// Whether the `config_key` block in `content`, which a merge added, can have an effect.
pub(super) fn block_applies(
    vite_config_path: &Path,
    content: &str,
    config_key: &str,
) -> Result<bool, Error> {
    Ok(find_origins(vite_config_path, content, config_key)?
        .is_none_or(|origins| origins.contains(Origins::BLOCK)))
}

/// Whether TypeScript can reject the `config_key` block in `content`, which a merge added. It reports
/// `TS2783` if the type of a later spread requires the key. This does not read the types, so each
/// spread that can set the key counts.
pub(super) fn block_can_be_type_error(
    vite_config_path: &Path,
    content: &str,
    config_key: &str,
) -> Result<bool, Error> {
    let vite_config_path = &std::fs::canonicalize(vite_config_path)?;
    if !has_type_check(vite_config_path, content) {
        return Ok(false);
    }
    let grep = SupportLang::TypeScript.ast_grep(content);
    let root = grep.root();
    let configs = find_config_objects(&root, vite_config_path)?.configs;
    let mut lookup = KeyLookup::new(config_key, vite_config_path);
    lookup.edited = configs.iter().map(Node::range).collect();
    lookup.trusts_packages = true;
    Ok(configs.iter().any(|config| {
        let properties = named_children(config);
        let block = properties.iter().rposition(|property| property_sets_key(property, config_key));
        let spreads: Vec<_> = properties
            .into_iter()
            .skip(block.map_or(usize::MAX, |index| index + 1))
            .filter(|property| property.kind() == "spread_element")
            .collect();
        if spreads.is_empty() {
            return false;
        }
        let result = lookup.properties(Origins::ABSENT, &spreads, vite_config_path);
        lookup.with_assignments(result, &root, vite_config_path).contains(Origins::OTHER)
    }))
}

/// Whether TypeScript can check the types of the config. By default, it does not check JavaScript.
fn has_type_check(vite_config_path: &Path, content: &str) -> bool {
    let is_typescript = vite_config_path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| matches!(extension, "ts" | "mts" | "cts"));
    is_typescript
        || content.contains("@ts-check")
        || vite_config_path
            .ancestors()
            .skip(1)
            .flat_map(|directory| {
                ["tsconfig.json", "jsconfig.json"].map(|name| directory.join(name))
            })
            .find(|path| path.is_file())
            .is_some_and(|path| checks_javascript(&path))
}

/// Whether `tsconfig`, or a project that it references, has `checkJs`.
fn checks_javascript(tsconfig: &Path) -> bool {
    let tsconfig_discovery = Some(TsconfigDiscovery::Auto);
    let resolver =
        Resolver::new(ResolveOptions { tsconfig: tsconfig_discovery, ..ResolveOptions::default() });
    resolver.resolve_tsconfig(tsconfig).is_ok_and(|tsconfig| {
        std::iter::once(&tsconfig)
            .chain(&tsconfig.references_resolved)
            .any(|project| project.compiler_options.check_js == Some(true))
    })
}

/// Find out where the default export gets the value of `config_key` after a merge. `None` if the
/// file has no config object to edit.
fn find_origins(
    vite_config_path: &Path,
    content: &str,
    config_key: &str,
) -> Result<Option<Origins>, Error> {
    // The same form as the modules that import the Vite config, see `resolve_module`
    let vite_config_path = &std::fs::canonicalize(vite_config_path)?;
    let grep = SupportLang::TypeScript.ast_grep(content);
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
    /// An object that can set the key.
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

    fn without(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    fn contains(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }

    fn contains_any(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }
}

/// The lookup does not follow the functions of larger files in packages. The time for a function
/// increases faster than the size of the file, and a shared config is usually small.
const MAX_FUNCTION_FILE_SIZE: u64 = 8 * 1024;

/// The name of the export for the property `default` of `module.exports`. The export `default` of a
/// CommonJS module is `module.exports`.
const DEFAULT_PROPERTY: &str = "module.exports.default";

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
    /// Whether the lookup reads a file of a package now.
    in_package: bool,
    /// Whether Vite adds the file that the lookup reads now to the bundle of the config. Node.js
    /// loads the other files.
    in_bundle: bool,
    /// Whether the keys of the installed packages are enough. Another version can have other keys.
    trusts_packages: bool,
    /// How many more bytes of packages the lookup reads: the size of the file for each declaration,
    /// but not more than [`MAX_FUNCTION_FILE_SIZE`]. Without this limit, a lookup can take minutes.
    package_budget: u64,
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
    /// The file, whether it is in the bundle, the declaration, its usage, and the calls around it.
    id: (PathBuf, bool, Target, Usage, Vec<Call>),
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
            in_package: false,
            in_bundle: true,
            trusts_packages: false,
            package_budget: 64 * 1024,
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
            "identifier" | "shorthand_property_identifier" => self.variable(&value, file),
            "member_expression" => {
                if let Some(import) = find_import(&value) {
                    return self.export(&import.source, &import.export, &Usage::Value, file);
                }
                // `exports.default = exports.shared`
                let is_export = value.field("object").is_some_and(|o| is_module_exports(&o));
                match accessed_key(&value).filter(|_| is_export).as_deref() {
                    Some("default") => {
                        self.module_export(file.to_path_buf(), DEFAULT_PROPERTY, &Usage::Value)
                    }
                    Some(name) => self.module_export(file.to_path_buf(), name, &Usage::Value),
                    None => self.unknown(&[]),
                }
            }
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
        if self.in_package && (self.package_budget == 0 || find_function(identifier).is_some()) {
            return self.unknown(&[]);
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
        if let Some(source) = namespace_source(identifier) {
            return self.namespace(&source, file);
        }
        let name = identifier.text();
        let is_variable = declaration.kind() == "variable_declarator";
        match destructured(declaration, &name) {
            Some((_, Destructured::Rest(others)))
                if others.iter().flatten().any(|key| key == self.key) =>
            {
                Origins::ABSENT
            }
            Some((_, Destructured::Property(_))) => self.unknown(&[]),
            None if !declares(declaration, &name) => self.unknown(&[]),
            rest if is_variable => {
                let value = declaration.field("value");
                let result = value.map_or(Origins::EMPTY, |value| self.value(&value, file));
                match rest {
                    // `const { [key]: _, ...rest } = config`
                    Some((_, Destructured::Rest(others))) if others.contains(&None) => {
                        result.or(Origins::ABSENT)
                    }
                    _ => result,
                }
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
                Change::Set(key) if key == self.key => Origins::OTHER,
                Change::Set(_) => return result,
                Change::UnknownKey => Origins::UNKNOWN,
                Change::Delete(key) => {
                    let is_key = key.as_ref().is_none_or(|key| key == self.key);
                    return if is_key { result.or(Origins::ABSENT) } else { result };
                }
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
                argument.without(Origins::EMPTY).or(self.value(&default, file))
            }
            (Some(argument), _) => argument,
        }
    }

    fn arguments<D: Doc>(&mut self, call: &Node<'_, D>, file: &Path) -> Vec<Origins> {
        call_arguments(call).iter().map(|argument| self.value(argument, file)).collect()
    }

    fn call<D: Doc>(&mut self, call: &Node<'_, D>, file: &Path) -> Origins {
        let Some(callee) = call.field("function") else { return self.unknown(&[]) };
        if let Some(source) = module_source(call) {
            return self.namespace(&source, file);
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
        if self.in_package && (*usage == Usage::Value || file_size(file) > MAX_FUNCTION_FILE_SIZE) {
            return self.package_function(None, usage);
        }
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
        let id = (file.to_path_buf(), self.in_bundle, target, usage.clone(), calls.clone());
        if let Some(visited) = self.visited.iter_mut().find(|visited| visited.id == id) {
            visited.is_recursive |= !visited.is_done;
            if visited.result == Origins::NONE && matches!(id.2, Target::Export(_)) {
                // Node.js returns an empty object for a module that it loads now.
                return Origins::ABSENT;
            }
            return visited.result;
        }
        // Only functions can take a long time.
        if self.in_package && (*usage != Usage::Value || !self.calls.is_empty()) {
            if self.package_budget == 0 {
                return self.package_function(None, usage);
            }
            let cost = file_size(file).min(MAX_FUNCTION_FILE_SIZE);
            self.package_budget = self.package_budget.saturating_sub(cost);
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
    fn export(&mut self, source: &Source, name: &str, usage: &Usage, file: &Path) -> Origins {
        // In a CommonJS config, Vite changes an import to `require`. As in Node.js, `default` is then
        // the result of `require` in an ES module, also for a package that is an ES module.
        let is_namespace = source.loader == Loader::Import
            && self.in_bundle
            && !is_es_module(self.vite_config)
            && is_es_module(file);
        // In another file, `default` is `exports.default` if the CommonJS module has `__esModule`.
        let has_interop = source.loader == Loader::Import && self.in_bundle && !is_es_module(file);
        let has_package_interop = has_interop && !is_es_module(self.vite_config);
        let find = |lookup: &mut Self, module: PathBuf, is_package: bool| {
            if name != "default" {
                return lookup.module_export(module, name, usage);
            }
            let is_common_js = is_common_js(&module);
            if is_package && is_namespace && !is_common_js {
                return lookup.package_function(None, usage);
            }
            let has_interop = if is_package { has_package_interop } else { has_interop };
            let is_property = is_common_js
                && (source.loader == Loader::Require
                    || (has_interop
                        && std::fs::read_to_string(&module)
                            .is_ok_and(|content| content.contains("__esModule"))));
            lookup.module_export(module, if is_property { DEFAULT_PROPERTY } else { name }, usage)
        };
        if let Some(module) = relative_module(source, file) {
            return find(self, module, false);
        }
        let helper = helper_of(Some(&source.module), name);
        match usage {
            Usage::Value | Usage::Call(_) if helper.is_none() => {
                self.package_value(source, usage, file, |lookup, module| find(lookup, module, true))
            }
            _ => self.package_function(helper, usage),
        }
    }

    /// The result for a value from a package. Another version of the package can have other keys, so
    /// this trusts only a certain result: each file that `source` can load always sets the key. A
    /// function that gets the block can also use its settings in another way, such as for a deep
    /// merge.
    fn package_value(
        &mut self,
        source: &Source,
        usage: &Usage,
        file: &Path,
        mut find: impl FnMut(&mut Self, PathBuf) -> Origins,
    ) -> Origins {
        let unknown = self.package_function(None, usage);
        let Some(modules) = self.package_modules(source, file) else { return unknown };
        // Vite bundles the files of subpath imports, such as `#shared`.
        let in_bundle = self.in_bundle && source.module.starts_with('#');
        let in_bundle = std::mem::replace(&mut self.in_bundle, in_bundle);
        let in_package = std::mem::replace(&mut self.in_package, true);
        let result =
            modules.into_iter().fold(Origins::NONE, |result, module| result.or(find(self, module)));
        self.in_package = in_package;
        self.in_bundle = in_bundle;
        let gets_block = matches!(
            usage,
            Usage::Call(arguments) if arguments.iter().any(|value| value.contains(Origins::BLOCK))
        );
        if self.trusts_packages || (result == Origins::OTHER && !gets_block) {
            result
        } else {
            unknown
        }
    }

    /// The files of a package that `source` can load in `importer`. `None` if the package is not
    /// installed or a file is too large for a shared config.
    fn package_modules(&self, source: &Source, importer: &Path) -> Option<Vec<PathBuf>> {
        const MAX_SIZE: u64 = 256 * 1024;
        // Node.js uses the first order, and Vite uses the second one.
        const EXTENSIONS: [[&str; 5]; 2] =
            [[".js", ".mjs", ".cjs", ".ts", ".mts"], [".mjs", ".js", ".mts", ".ts", ".cjs"]];
        let conditions: &[&str] = match source.loader {
            _ if source.module.starts_with('.') => return None,
            Loader::OtherRequire => return None,
            Loader::Require => &["require"],
            // Vite changes `import` to `require` here, but TypeScript still reads the types for
            // `import`.
            Loader::Import if self.in_bundle && !is_es_module(self.vite_config) => {
                &["import", "require"]
            }
            Loader::Import | Loader::DynamicImport => &["import"],
        };
        let importer = std::path::absolute(importer).ok()?;
        let mut files = Vec::new();
        for condition in conditions {
            for extensions in EXTENSIONS {
                let resolver = Resolver::new(ResolveOptions {
                    condition_names: [condition, "node", "module-sync", "default"]
                        .map(Into::into)
                        .into(),
                    extensions: extensions.map(Into::into).into(),
                    ..ResolveOptions::default()
                });
                if let Ok(file) = resolver.resolve(importer.parent()?, &source.module) {
                    files.push(file.into_path_buf());
                }
            }
        }
        files.sort();
        files.dedup();
        let is_small = |file: &PathBuf| file_size(file) <= MAX_SIZE;
        (!files.is_empty() && files.iter().all(is_small)).then_some(files)
    }

    /// The result for the export `name` of the file `module`.
    fn module_export(&mut self, module: PathBuf, name: &str, usage: &Usage) -> Origins {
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

    /// The result for the object that has the exports of the module `source`. `require` returns this
    /// object for an ES module, and `module.exports` for a CommonJS module.
    fn namespace(&mut self, source: &Source, file: &Path) -> Origins {
        let is_require = source.loader == Loader::Require;
        match relative_module(source, file) {
            Some(module) => self.module_namespace(module, is_require),
            None => self.package_value(source, &Usage::Value, file, |lookup, module| {
                lookup.module_namespace(module, is_require)
            }),
        }
    }

    /// The result for the object that has the exports of the file `module`.
    fn module_namespace(&mut self, module: PathBuf, is_require: bool) -> Origins {
        let Ok(content) = std::fs::read_to_string(&module) else { return self.unknown(&[]) };
        let grep = SupportLang::TypeScript.ast_grep(&content);
        match exported_names(&grep.root()) {
            Some((names, _)) if names.iter().any(|name| name == self.key) => Origins::OTHER,
            Some((_, true)) => Origins::ABSENT,
            None if is_require => self.module_export(module, "default", &Usage::Value),
            _ => self.unknown(&[]),
        }
    }

    /// The result after statements that change a property of any object, such as `config.fmt = {}`,
    /// and after changes of `module.exports`, such as `Object.assign(module.exports, shared)`.
    fn with_assignments<D: Doc>(
        &mut self,
        mut result: Origins,
        root: &Node<'_, D>,
        file: &Path,
    ) -> Origins {
        let mut assigns_key = false;
        for node in root.dfs() {
            match node.kind().as_ref() {
                // `delete module.exports.fmt`. The value of a variable has its own changes.
                "unary_expression"
                    if node
                        .field("operator")
                        .is_some_and(|operator| operator.text() == "delete") =>
                {
                    let Some(target) = node.field("argument") else { continue };
                    let target = without_wrappers(&target);
                    let Some(object) = target.field("object") else { continue };
                    let is_exports = is_module_exports(&object);
                    let is_key = accessed_key(&target).map_or(is_exports, |key| key == self.key);
                    if is_key && (is_exports || object.kind() != "identifier") {
                        result = result.or(Origins::ABSENT);
                    }
                }
                "assignment_expression" | "augmented_assignment_expression" => {
                    let Some(left) = node.field("left") else { continue };
                    let index = left.field("index");
                    assigns_key |=
                        left.field("property").is_some_and(|property| property.text() == self.key)
                            || index.as_ref().is_some_and(|index| {
                                index.text().trim_matches(['\'', '"', '`']) == self.key
                            });
                    // `module.exports[key] = value`
                    if index.is_some_and(|index| index.kind() != "string")
                        && left.field("object").is_some_and(|object| is_module_exports(&object))
                    {
                        result = result.then(Origins::UNKNOWN);
                    }
                }
                // `const config = (module.exports = {});`
                "variable_declarator"
                    if node.field("value").is_some_and(|value| is_module_exports(&value)) =>
                {
                    let values =
                        node.field("name").and_then(|name| variable_values(&node, &name.text()));
                    result = match values {
                        Some(VariableValues { mut changes, .. }) => {
                            // The variable can be in a function that no code calls.
                            changes.iter_mut().for_each(|(_, always)| *always = false);
                            self.changed(result, &changes, None, file)
                        }
                        None => result.then(Origins::UNKNOWN),
                    };
                }
                "call_expression" => {
                    let arguments = call_arguments(&node);
                    let Some(index) = arguments.iter().position(is_module_exports) else {
                        continue;
                    };
                    let Some(callee) = node.field("function") else { continue };
                    if let Some(method) = global_method(&callee, "Object") {
                        for value in arguments.iter().skip(1).filter(|_| method == "assign") {
                            result = result.then(self.value(value, file).or(Origins::EMPTY));
                        }
                    } else if global_method(&callee, "JSON").is_none()
                        && global_method(&callee, "console").is_none()
                    {
                        let changes = [(Change::Call(node.clone(), index), false)];
                        result = self.changed(result, &changes, None, file);
                    }
                }
                _ => {}
            }
        }
        if assigns_key { result.or(Origins::OTHER) } else { result }
    }
}

/// Whether `value` is `module.exports` or `exports`, also in an assignment such as
/// `module.exports = {}`.
fn is_module_exports<D: Doc>(value: &Node<'_, D>) -> bool {
    let value = without_wrappers(value);
    match value.kind().as_ref() {
        "assignment_expression" => {
            ["left", "right"].iter().filter_map(|name| value.field(name)).any(|side| {
                // The right side can only be `module.exports` in a chain of assignments.
                is_module_exports(&side)
            })
        }
        "member_expression" => value.text() == "module.exports",
        "identifier" => value.text() == "exports" && find_binding("exports", &value).is_none(),
        _ => false,
    }
}

/// The names that an ES module exports, and whether these are all of them. `None` for a CommonJS
/// module.
fn exported_names<D: Doc>(root: &Node<'_, D>) -> Option<(Vec<String>, bool)> {
    let mut names = Vec::new();
    let mut is_module = false;
    let mut is_complete = true;
    for statement in root.children() {
        let has_child = |kind| statement.children().any(|child| child.kind() == kind);
        if statement.kind() != "export_statement" || has_child("=") {
            continue;
        }
        is_module = true;
        if has_child("type") {
            continue;
        }
        // `export * from 'module'`
        is_complete &= !has_child("*");
        for node in statement.children() {
            match node.kind().as_ref() {
                "export_clause" => names.extend(
                    node.children()
                        .filter(|child| child.kind() == "export_specifier")
                        .filter(|specifier| !specifier.children().any(|c| c.kind() == "type"))
                        .filter_map(|specifier| export_specifier_name(&specifier)),
                ),
                "namespace_export" => {
                    names.extend(named_children(&node).first().map(string_value));
                }
                _ => {}
            }
        }
        if let Some(declaration) = statement.field("declaration").filter(|declaration| {
            !matches!(
                declaration.kind().as_ref(),
                "interface_declaration" | "type_alias_declaration"
            )
        }) {
            let declarators = declaration
                .children()
                .filter(|child| child.kind() == "variable_declarator")
                .chain(std::iter::once(declaration.clone()));
            for name in declarators.filter_map(|node| node.field("name")) {
                if name.kind() == "type_identifier" {
                    names.push(name.text().into_owned());
                } else {
                    collect_pattern_bound_names(&name, &mut names);
                }
            }
        }
    }
    // Node.js returns this export instead of the object with the exports.
    is_complete &= !names.iter().any(|name| name == "module.exports");
    is_module.then_some((names, is_complete))
}

/// The value or the function that a module exports as `name`. For a value of another module, see
/// [`reexport_source`].
fn find_export<'a, D: Doc>(root: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    if name == DEFAULT_PROPERTY {
        return common_js_property(root, "default");
    }
    if name == "default" {
        return match default_export_seed_nodes(root).as_slice() {
            // An import of `exports.default` gets this value or `module.exports`.
            [export]
                if export
                    .parent()
                    .and_then(|assignment| assignment.field("left"))
                    .is_some_and(|left| left.text() != "module.exports") =>
            {
                None
            }
            [export] => Some(exported_value(export)).filter(|value| {
                // An import of `module.exports = { default: shared }` can also get `shared`.
                export.kind() == "export_statement"
                    || value.kind() != "object"
                    || !["default", "__esModule"].iter().any(|key| {
                        named_children(value).iter().any(|child| property_sets_key(child, key))
                    })
            }),
            _ => None,
        };
    }
    let export =
        root.children().filter(|node| node.kind() == "export_statement").find_map(|statement| {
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
        });
    export.or_else(|| common_js_property(root, name))
}

/// The value of the property `name` that a CommonJS module gives to `module.exports`. `None` if this
/// is not certain.
fn common_js_property<'a, D: Doc>(root: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    let mut property = None;
    for node in root.dfs() {
        let value = match node.kind().as_ref() {
            "assignment_expression" | "augmented_assignment_expression" => {
                let left = node.field("left")?;
                // `exports.default = exports.shared = value`
                let mut value = without_wrappers(&node.field("right")?);
                while value.kind() == "assignment_expression" {
                    value = without_wrappers(&value.field("right")?);
                }
                let is_property = left.field("object").is_some_and(|o| is_module_exports(&o));
                if is_property && accessed_key(&left).is_none_or(|key| key == name) {
                    // TypeScript first sets each export to `void 0`.
                    if value.text() == "void 0" {
                        continue;
                    }
                    accessed_key(&left)?;
                    value
                } else if is_module_exports(&left) {
                    let mut around = node.ancestors();
                    // esbuild adds `0 && (module.exports = { shared })` for Node.js.
                    if around.any(|n| n.field("left").is_some_and(|left| left.text() == "0"))
                        || is_call_of(&value, "__toCommonJS")
                    {
                        continue;
                    }
                    object_property(&value, name)?
                } else {
                    continue;
                }
            }
            // `__export(index_exports, { shared: () => shared })` of esbuild
            "call_expression" if is_call_of(&node, "__export") => {
                object_property(call_arguments(&node).get(1)?, name)?.field("body")?
            }
            "call_expression" if call_arguments(&node).iter().any(is_module_exports) => {
                if sets_other_properties(&node, name) {
                    continue;
                }
                return None;
            }
            _ => continue,
        };
        let statement = node.ancestors().find(|node| {
            !matches!(node.kind().as_ref(), "assignment_expression" | "parenthesized_expression")
        })?;
        let is_first = property.replace(value).is_none();
        let always = is_call_of(&node, "__export") || statement.kind() == "expression_statement";
        if !is_first || !always || statement.parent()?.kind() != "program" {
            return None;
        }
    }
    property
}

/// Whether `call` is `Object.defineProperty` or `Object.defineProperties`, and it does not set the
/// property `name`.
fn sets_other_properties<D: Doc>(call: &Node<'_, D>, name: &str) -> bool {
    let method = call.field("function").and_then(|callee| global_method(&callee, "Object"));
    let Some(properties) = call_arguments(call).into_iter().nth(1) else { return false };
    match method.as_deref() {
        Some("defineProperty") => string_value(&properties) != name,
        Some("defineProperties") => {
            properties.kind() == "object"
                && named_children(&properties).iter().all(|property| {
                    property.field("key").is_some_and(|key| {
                        !pair_key_matches(&key, name)
                            && (key.kind() != "computed_property_name"
                                || key.text() == "[Symbol.toStringTag]")
                    })
                })
        }
        _ => false,
    }
}

fn is_call_of<D: Doc>(value: &Node<'_, D>, name: &str) -> bool {
    value.field("function").is_some_and(|callee| callee.text() == name)
}

/// The value of the property `name` in the object literal `object`. `None` if this is not certain.
fn object_property<'a, D: Doc>(object: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    if object.kind() != "object" {
        return None;
    }
    let property = named_children(object).into_iter().rfind(|property| {
        property.kind() == "spread_element" || property_sets_key(property, name)
    })?;
    match property.kind().as_ref() {
        "pair" if property.field("key")?.kind() != "computed_property_name" => {
            property.field("value")
        }
        "shorthand_property_identifier" => Some(property),
        _ => None,
    }
}

/// The file of a relative import in `file`.
fn relative_module(source: &Source, file: &Path) -> Option<PathBuf> {
    (source.loader != Loader::OtherRequire).then(|| resolve_module(file, &source.module)).flatten()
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

fn file_size(file: &Path) -> u64 {
    std::fs::metadata(file).map_or(u64::MAX, |metadata| metadata.len())
}

/// Whether `module` has no `export` statement.
fn is_common_js(module: &Path) -> bool {
    std::fs::read_to_string(module).is_ok_and(|content| {
        exported_names(&SupportLang::TypeScript.ast_grep(&content).root()).is_none()
    })
}

/// Whether Vite loads `file` as an ES module.
fn is_es_module(file: &Path) -> bool {
    match file.extension().and_then(|extension| extension.to_str()) {
        Some("mjs" | "mts") => true,
        Some("cjs" | "cts") => false,
        _ => file
            .ancestors()
            .skip(1)
            .find_map(|directory| std::fs::read(directory.join("package.json")).ok())
            .and_then(|manifest| serde_json::from_slice::<serde_json::Value>(&manifest).ok())
            .is_some_and(|manifest| manifest["type"] == "module"),
    }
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
