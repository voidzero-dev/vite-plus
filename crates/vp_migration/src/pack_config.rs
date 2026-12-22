mod build_context;
mod native_preview;
mod workspace_imports;
use std::{
    cell::OnceCell,
    collections::HashSet,
    ops::Range,
    path::{Component, Path, PathBuf},
};

use ast_grep_core::{Doc, Node, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};
use build_context::{build_call_blocker, sets_old_option, used_by_another_package};
pub use native_preview::{
    classify_native_preview_pack_config, rewrite_native_preview_pack_config_to_tsc,
};
use workspace_imports::bundled_workspace_imports;

use crate::vite_config::{
    is_direct_recognized_config_object, is_shadowed_before_module_scope, outermost_wrapper,
    pair_key_matches, rewrite_pack_dts_generators, rewrite_pack_dts_generators_matching,
};

type Edit = (Range<usize>, String);

/// The file that is being migrated, for the rules that depend on its project.
#[derive(Clone, Copy)]
pub(crate) struct PackFile<'a> {
    pub path: &'a Path,
    pub root: &'a Path,
    pub project_dirs: Option<&'a HashSet<PathBuf>>,
    pub preserve_legacy_defaults: bool,
}

impl<'a> PackFile<'a> {
    /// The directory of the package that owns the file, where its scripts run.
    fn package(self) -> &'a Path {
        self.path
            .ancestors()
            .skip(1)
            .take_while(|directory| directory.starts_with(self.root))
            .find(|directory| directory.join("package.json").is_file())
            .unwrap_or(self.root)
    }
}

const RESOLVE_DEP_SUBPATH_DEFAULT: &str = concat!(
    "\n// tsdown <0.23 compatibility: resolve external dependency subpaths.\n",
    "// Remove to preserve subpath imports as written (the new default).\n",
    "// https://tsdown.dev/options/dependencies#deps-resolvedepsubpath\n",
    "resolveDepSubpath: true",
);
const ATTW_PROFILE_DEFAULT: &str = concat!(
    "\n// tsdown <0.23 compatibility: keep all declaration resolution checks.\n",
    "// Remove to use the new 'esm-only' profile.\n",
    "// https://tsdown.dev/options/lint#profiles\n",
    "profile: 'strict'",
);

/// Upgrade the configuration options removed in tsdown 0.23 without evaluating
/// user code. Only direct pack objects and standalone tsdown configs qualify.
pub(crate) fn rewrite_pack_config(content: &str, standalone: bool, file: PackFile<'_>) -> String {
    let rewritten = rewrite_pack_options(content, file, |object| {
        is_pack_object(object, standalone) && !external_skip_needs_manual_migration(object)
    });
    // Select the declaration generator after the other option edits.
    rewrite_pack_dts_generators(&rewritten, standalone)
}

/// Upgrade the same options in object literals passed to the `build()` that a
/// file imports from `vite-plus/pack`.
pub(crate) fn rewrite_pack_build_options(
    content: &str,
    file: PackFile<'_>,
) -> (String, Vec<String>) {
    let mut warnings = Vec::new();
    let shared_script = OnceCell::new();
    let blocker = |object: &Node<'_, StrDoc<SupportLang>>| {
        if external_skip_needs_manual_migration(object) {
            return Some(EXTERNAL_SKIP_WARNING);
        }
        build_call_blocker(object, file).or_else(|| {
            let shared = *shared_script.get_or_init(|| used_by_another_package(file));
            shared.then_some(SHARED_BUILD_WARNING)
        })
    };
    let rewritten = rewrite_pack_options(content, file, |object| {
        if !is_pack_build_object(object) {
            return false;
        }
        let Some(warning) = blocker(object) else { return true };
        if sets_old_option(object) && !warnings.iter().any(|existing| existing == warning) {
            warnings.push(warning.to_owned());
        }
        false
    });
    // tsdown infers a generator that the installed TypeScript supports. Unlike a config, a script
    // gets no compiler check later, so only select one that does not depend on that version.
    let rewritten = rewrite_pack_dts_generators_matching(
        &rewritten,
        |object| is_pack_build_object(object) && blocker(object).is_none(),
        |generator, value| {
            if value.kind() != "object" {
                return generator == "oxc";
            }
            let names_compiler = || find_property(value, "moduleUrl").is_some();
            file.preserve_legacy_defaults && (generator == "oxc" || names_compiler())
        },
    );
    (rewritten, warnings)
}

fn rewrite_pack_options(
    content: &str,
    file: PackFile<'_>,
    mut matches_options: impl FnMut(&Node<'_, StrDoc<SupportLang>>) -> bool,
) -> String {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let mut edits: Vec<Edit> = Vec::new();
    for object in grep.root().dfs().filter(|node| node.kind() == "object") {
        if edits.last().is_some_and(|(range, _)| object.range().start < range.end)
            || !matches_options(&object)
        {
            continue;
        }
        let source = object.text();
        let rewritten = rewrite_options(&object, file);
        if rewritten != source {
            let line = content[..object.range().start].rsplit('\n').next().unwrap_or_default();
            let indentation: String =
                line.chars().take_while(|c| matches!(c, ' ' | '\t')).collect();
            edits.push((object.range(), indent_compatibility_defaults(&rewritten, &indentation)));
        }
    }
    apply_edits(content, edits, 0)
}

/// Read the source toolchain before the migration's final install. Restrict
/// lookup to this workspace so the CLI's own installation cannot supply the
/// version. Unknown versions retain the previous conservative behavior.
pub(crate) fn preserve_legacy_defaults(
    file: &Path,
    root: &Path,
    prefer_standalone: bool,
    original_content: &str,
) -> bool {
    let Some(directory) = file.parent() else { return true };
    // Migration retains tsdown.config.* files imported by vite.config.pack.
    // Their original vite-plus/pack import identifies the bundled toolchain;
    // newly rewritten tsdown imports must not affect this decision.
    let legacy = if prefer_standalone && !imports_bundled_pack(original_content) {
        standalone_legacy_defaults(directory, root)
            .or_else(|| bundled_legacy_defaults(directory, root))
    } else {
        bundled_legacy_defaults(directory, root)
            .or_else(|| standalone_legacy_defaults(directory, root))
    };
    legacy.unwrap_or(true)
}

fn standalone_legacy_defaults(directory: &Path, root: &Path) -> Option<bool> {
    for current in directory.ancestors().take_while(|directory| directory.starts_with(root)) {
        let manifest_path = current.join("node_modules/tsdown/package.json");
        if manifest_path.exists() {
            let content = std::fs::read_to_string(manifest_path).ok()?;
            let package: serde_json::Value = serde_json::from_str(&content).ok()?;
            return legacy_defaults_for_version(package.get("version")?.as_str()?);
        }
    }
    None
}

fn bundled_legacy_defaults(directory: &Path, root: &Path) -> Option<bool> {
    // Use the same manifest reader and tool lookup as `vp --version`.
    // Read the project's installed CLI, never the CLI running migration.
    for current in directory.ancestors().take_while(|directory| directory.starts_with(root)) {
        let package_dir = current.join("node_modules/vite-plus");
        let manifest_path = package_dir.join("dist/toolchain.json");
        if let Ok(manifest_path) = std::fs::canonicalize(&manifest_path)
            && let Some(manifest_path) = vt_path::AbsolutePath::new(&manifest_path)
            && let Ok(manifest) = vp_toolchain::load_manifest(manifest_path)
        {
            let legacy = vp_toolchain::node_by_id(&manifest, "tsdown")
                .and_then(|node| node.version.as_deref())
                .and_then(legacy_defaults_for_version);
            return Some(legacy.unwrap_or(true));
        }
        if package_dir.join("package.json").is_file() {
            // Releases without a toolchain manifest bundle tsdown <0.23.
            // Do not inherit a parent CLI's manifest or a direct tsdown version.
            return Some(true);
        }
    }
    None
}

fn legacy_defaults_for_version(version: &str) -> Option<bool> {
    js_semver::Version::parse(version)
        .ok()
        .map(|version| version < js_semver::Version::new(0, 23, 0))
}

fn imports_bundled_pack(content: &str) -> bool {
    let grep = SupportLang::TypeScript.ast_grep(content);
    grep.root().dfs().any(|node| {
        let source = match node.kind().as_ref() {
            "import_statement" | "export_statement" => node.field("source"),
            "call_expression"
                if node.field("function").is_some_and(|function| {
                    function.kind() == "import" || function.text() == "require"
                }) =>
            {
                node.field("arguments").and_then(|args| {
                    args.children().find(|child| child.is_named() && child.kind() != "comment")
                })
            }
            _ => None,
        };
        source.is_some_and(|source| {
            source.kind() == "string"
                && matches!(source.text().as_ref(), "'vite-plus/pack'" | "\"vite-plus/pack\"")
        })
    })
}

fn indent_compatibility_defaults(source: &str, object_indentation: &str) -> String {
    const PREFIX: &str = "export default ";
    let wrapped = format!("{PREFIX}{source};");
    let grep = SupportLang::TypeScript.ast_grep(&wrapped);
    let mut edits = Vec::new();
    // Match parsed comments so identical text in template literals stays unchanged.
    for comment in grep.root().dfs().filter(|node| node.kind() == "comment") {
        let comment_start = comment.range().start - PREFIX.len();
        let Some(before) = source[..comment_start].strip_suffix('\n') else { continue };
        let start = before.len();
        let Some(property) = [RESOLVE_DEP_SUBPATH_DEFAULT, ATTW_PROFILE_DEFAULT]
            .into_iter()
            .find(|property| source[start..].starts_with(property))
        else {
            continue;
        };
        let indentation: String = if let Some((_, line)) = before.rsplit_once('\n') {
            line.chars().take_while(|c| matches!(c, ' ' | '\t')).collect()
        } else {
            // A new deps object can start on the pack object's first line.
            format!("{object_indentation}  ")
        };
        let indented = property.replace('\n', &format!("\n{indentation}  "));
        edits.push((start..start + property.len(), indented));
    }
    apply_edits(source, edits, 0)
}

pub(crate) fn is_pack_object<D: Doc>(object: &Node<'_, D>, standalone: bool) -> bool {
    let mut value = object.clone();
    loop {
        // The recognizer needs the object *inside* a concise arrow's parentheses.
        if standalone && is_top_config_value(&value) {
            return true;
        }
        let Some(parent) = value.parent() else { break };
        match parent.kind().as_ref() {
            "array"
            | "parenthesized_expression"
            | "satisfies_expression"
            | "as_expression"
            | "type_assertion"
            | "non_null_expression" => {
                value = parent;
            }
            _ => break,
        }
    }
    value.parent().is_some_and(|pair| {
        pair.kind() == "pair"
            && pair.field("key").is_some_and(|key| pair_key_matches(&key, "pack"))
            && pair.parent().is_some_and(|object| is_top_config_value(&object))
    })
}

/// The function name in a call that has `object` as an argument.
fn argument_callee<'a, D: Doc>(object: &Node<'a, D>) -> Option<Node<'a, D>> {
    outermost_wrapper(object)
        .parent()
        .filter(|parent| parent.kind() == "arguments")
        .and_then(|args| args.parent())
        .filter(|call| call.kind() == "call_expression")
        .and_then(|call| call.field("function"))
        .filter(|callee| callee.kind() == "identifier")
}

fn is_pack_build_object<D: Doc>(object: &Node<'_, D>) -> bool {
    let Some(callee) = argument_callee(object) else { return false };
    let name = callee.text();
    if is_shadowed_before_module_scope(&callee, &name) {
        return false;
    }
    callee.root().root().children().any(|stmt| {
        stmt.kind() == "import_statement"
            && stmt.field("source").is_some_and(|source| {
                matches!(source.text().as_ref(), "'vite-plus/pack'" | "\"vite-plus/pack\"")
            })
            && stmt.dfs().any(|node| {
                node.kind() == "import_specifier"
                    && node.field("name").is_some_and(|imported| imported.text() == "build")
                    && node
                        .field("alias")
                        .or_else(|| node.field("name"))
                        .is_some_and(|local| local.text() == name)
            })
    })
}

fn is_top_config_value<D: Doc>(node: &Node<'_, D>) -> bool {
    is_direct_recognized_config_object(node)
        && !node.ancestors().any(|ancestor| ancestor.kind() == "object")
}

pub(crate) fn property_comments<D: Doc>(node: &Node<'_, D>) -> String {
    let mut comments = String::new();
    for child in node.children().filter(|child| child.kind() == "comment") {
        comments.push_str(&child.text());
        comments.push('\n');
    }
    comments
}

fn apply_edits(content: &str, mut edits: Vec<Edit>, offset: usize) -> String {
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    let mut result = content.to_owned();
    for (range, replacement) in edits {
        result.replace_range(range.start - offset..range.end - offset, &replacement);
    }
    result
}

fn find_property<'a, D: Doc>(node: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    node.children().find(|child| {
        child
            .field("key")
            .or_else(|| child.field("name"))
            .is_some_and(|key| pair_key_matches(&key, name))
            || child.kind() == "shorthand_property_identifier" && child.text() == name
    })
}

fn property_value<'a, D: Doc>(node: &Node<'a, D>, name: &str) -> Option<Node<'a, D>> {
    let property = find_property(node, name)?;
    property
        .field("value")
        .or_else(|| (property.kind() == "shorthand_property_identifier").then_some(property))
}

fn build_directory<D: Doc>(options: &Node<'_, D>, file: PackFile<'_>) -> Option<PathBuf> {
    let mut path = file.package().to_path_buf();
    let Some(cwd) = find_property(options, "cwd") else { return Some(path) };
    let value = cwd.field("value").filter(|value| value.kind() == "string")?.text();
    for part in Path::new(value.trim_matches(['\'', '"'])).components() {
        if part == Component::ParentDir {
            path.pop();
        } else {
            path.push(part);
        }
    }
    Some(path)
}

/// Edits only direct properties. Spreads, duplicate keys and computed keys make
/// property precedence unknown, so leave such objects for manual migration.
struct ObjectEditor<'a, D: Doc> {
    node: Node<'a, D>,
    edits: Vec<Edit>,
    additions: Vec<String>,
}

impl<'a, D: Doc> ObjectEditor<'a, D> {
    fn property(&self, name: &str) -> Option<Node<'a, D>> {
        find_property(&self.node, name)
    }

    fn value(&self, name: &str) -> Option<Node<'a, D>> {
        property_value(&self.node, name)
    }

    fn remove(&mut self, name: &str) {
        let Some(property) = self.property(name) else { return };
        self.edits.push((property.range(), property_comments(&property)));
        if let Some(next) = property.next_all().find(|node| node.kind() != "comment")
            && next.kind() == ","
        {
            self.edits.push((next.range(), String::new()));
        }
    }

    fn rename(&mut self, old: &str, new: &str) {
        let Some(property) = self.property(old) else { return };
        if self.property(new).is_some() {
            return;
        }
        if let Some(key) = property.field("key").or_else(|| property.field("name")) {
            self.edits.push((key.range(), new.to_owned()));
        } else if property.kind() == "shorthand_property_identifier" {
            self.edits.push((property.range(), format!("{new}: {old}")));
        }
    }

    fn set_default(&mut self, name: &str, property: &str) {
        if self.property(name).is_none() {
            self.additions.push(property.to_owned());
        }
    }

    fn replace_value(&mut self, name: &str, replacement: String) {
        let Some(value) = self.value(name) else { return };
        self.edits.push((value.range(), replacement));
    }

    fn finish(mut self) -> String {
        if !self.additions.is_empty() {
            let start = self.node.range().start + 1;
            self.edits.push((start..start, format!(" {},", self.additions.join(", "))));
        }
        apply_edits(&self.node.text(), self.edits, self.node.range().start)
    }
}

fn edit_object(
    source: &str,
    edit: impl FnOnce(&mut ObjectEditor<'_, StrDoc<SupportLang>>),
) -> String {
    let wrapped = format!("({source})");
    let grep = SupportLang::TypeScript.ast_grep(&wrapped);
    let root = grep.root();
    let Some(node) = root.dfs().find(|node| node.kind() == "object") else {
        return source.to_owned();
    };
    if !can_edit_object(&node) {
        return source.to_owned();
    }
    let mut editor = ObjectEditor { node, edits: Vec::new(), additions: Vec::new() };
    edit(&mut editor);
    editor.finish()
}

pub(crate) fn can_edit_object<D: Doc>(node: &Node<'_, D>) -> bool {
    let mut names = HashSet::new();
    for child in node.children() {
        if child.kind() == "spread_element" {
            return false;
        }
        if let Some(key) = child.field("key").or_else(|| child.field("name")) {
            if key.kind() == "computed_property_name"
                || !names.insert(key.text().trim_matches(['\'', '"']).to_owned())
            {
                return false;
            }
        } else if child.kind() == "shorthand_property_identifier"
            && !names.insert(child.text().into_owned())
        {
            return false;
        }
    }
    true
}

const LOADED_CONFIG_WARNING: &str = concat!(
    "Kept the build() options because the call can load a tsdown config. ",
    "Rename them in both places, because tsdown can reject a mix of old and new names. ",
    "See https://tsdown.dev/options/dependencies#migration-from-deprecated-options",
);
const UNKNOWN_PACKAGES_WARNING: &str = concat!(
    "Kept the build() options because migration could not determine what the call builds or bundles. ",
    "Check the build directory and dependencies before migrating the options manually. ",
    "See https://tsdown.dev/options/dependencies#migration-from-deprecated-options",
);
const SHARED_BUILD_WARNING: &str = concat!(
    "Kept the build() options because a script in another workspace package uses this file. ",
    "Check each package that uses it when migrating the options manually. ",
    "See https://tsdown.dev/options/dependencies#migration-from-deprecated-options",
);
const EXTERNAL_SKIP_WARNING: &str = concat!(
    "Cannot safely combine external with skipNodeModulesBundle. ",
    "Migrate this pack config manually; its options were left unchanged. ",
    "See https://tsdown.dev/options/dependencies#migration-from-deprecated-options",
);

pub(crate) fn pack_config_warnings(content: &str, standalone: bool) -> Vec<String> {
    let grep = SupportLang::TypeScript.ast_grep(content);
    if grep.root().dfs().any(|node| {
        node.kind() == "object"
            && is_pack_object(&node, standalone)
            && external_skip_needs_manual_migration(&node)
    }) {
        vec![EXTERNAL_SKIP_WARNING.to_owned()]
    } else {
        Vec::new()
    }
}

fn has_external_skip<D: Doc>(config: &Node<'_, D>) -> bool {
    find_property(config, "external").is_some() && skips_node_modules(config)
}

fn skips_node_modules<D: Doc>(config: &Node<'_, D>) -> bool {
    property_value(config, "skipNodeModulesBundle").is_some_and(|value| value.kind() == "true")
        || property_value(config, "deps").is_some_and(|deps| {
            deps.kind() == "object"
                && property_value(&deps, "skipNodeModulesBundle")
                    .is_some_and(|value| value.kind() == "true")
        })
}

/// Whether `deps.dts` can hold rules that decide which packages the declarations bundle, in a form
/// that `keep_workspace_packages_bundled` cannot extend.
fn has_unknown_dts_rules<D: Doc>(options: &Node<'_, D>) -> bool {
    let Some(dts) = property_value(options, "deps").and_then(|deps| find_property(&deps, "dts"))
    else {
        return false;
    };
    let Some(dts) = dts.field("value").filter(|dts| dts.kind() == "object" && can_edit_object(dts))
    else {
        return true;
    };
    let never_bundles =
        property_value(&dts, "neverBundle").is_some_and(|value| value.kind() == "true");
    !never_bundles
        && find_property(&dts, "alwaysBundle").is_some_and(|list| {
            list.field("value").is_none_or(|list| {
                !matches!(list.kind().as_ref(), "array" | "string" | "regex" | "undefined" | "null")
            })
        })
}

pub(crate) fn external_skip_needs_manual_migration<D: Doc>(config: &Node<'_, D>) -> bool {
    if !has_external_skip(config) {
        return false;
    }
    if !can_edit_object(config)
        || property_value(config, "external").is_none_or(|value| !is_static_external(&value))
    {
        return true;
    }
    for (namespace, conflicts) in
        [("deps", &["neverBundle", "dts"][..]), ("inputOptions", &["external"][..])]
    {
        if find_property(config, namespace).is_some() {
            let Some(value) = property_value(config, namespace) else { return true };
            if value.kind() != "object"
                || !can_edit_object(&value)
                || conflicts.iter().any(|name| find_property(&value, name).is_some())
            {
                return true;
            }
        }
    }
    false
}

fn is_static_external<D: Doc>(value: &Node<'_, D>) -> bool {
    match value.kind().as_ref() {
        // tsdown interprets a top-level '/pattern/' string as a regular
        // expression. Leave that form, and dynamic matchers, for manual review.
        "string" => {
            let text = value.text();
            let regex_string = text.as_bytes().get(1) == Some(&b'/')
                && text.as_bytes().get(text.len() - 2) == Some(&b'/');
            !(text.contains('\\') || regex_string)
        }
        "regex" => true,
        // Array entries pass through tsdown without string-to-regexp conversion.
        "array" => value.children().all(|child| {
            matches!(child.kind().as_ref(), "[" | "]" | "," | "comment" | "string" | "regex")
        }),
        "identifier" | "shorthand_property_identifier" => {
            constant_initializer(value).is_some_and(|initializer| is_static_external(&initializer))
        }
        "as_expression" | "satisfies_expression" | "parenthesized_expression" => value
            .children()
            .find(|child| !matches!(child.kind().as_ref(), "(" | "comment"))
            .is_some_and(|inner| is_static_external(&inner)),
        _ => false,
    }
}

/// Follow a local const binding without replacing the reference or evaluating
/// its initializer. Stop at shadowing bindings and unsupported lexical scopes.
pub(crate) fn constant_initializer<'a, D: Doc>(reference: &Node<'a, D>) -> Option<Node<'a, D>> {
    let name = reference.text();
    let mentions_name = |pattern: &Node<'_, D>| pattern.dfs().any(|node| node.text() == name);
    for scope in reference.ancestors() {
        match scope.kind().as_ref() {
            "program" | "statement_block" => {
                for statement in scope.children() {
                    let declaration = statement.field("declaration").unwrap_or(statement);
                    if matches!(
                        declaration.kind().as_ref(),
                        "lexical_declaration" | "variable_declaration"
                    ) {
                        for declarator in declaration
                            .children()
                            .filter(|node| node.kind() == "variable_declarator")
                        {
                            let Some(binding) = declarator.field("name") else { continue };
                            if !mentions_name(&binding) {
                                continue;
                            }
                            // Only earlier bindings qualify. This also prevents
                            // cycles when following aliases between constants.
                            return (binding.kind() == "identifier"
                                && declaration
                                    .field("kind")
                                    .is_some_and(|kind| kind.text() == "const")
                                && declarator.range().end < reference.range().start)
                                .then(|| declarator.field("value"))
                                .flatten();
                        }
                    } else if declaration
                        .field("name")
                        .is_some_and(|binding| mentions_name(&binding))
                    {
                        return None;
                    }
                }
            }
            "arrow_function"
            | "function_expression"
            | "function_declaration"
            | "generator_function"
            | "generator_function_declaration"
            | "method_definition" => {
                if ["parameter", "parameters", "name"]
                    .iter()
                    .any(|field| scope.field(field).is_some_and(|pattern| mentions_name(&pattern)))
                {
                    return None;
                }
                // A var declaration can shadow an outer constant even when it
                // appears in a nested block of the callback.
                if scope.dfs().filter(|node| node.kind() == "variable_declaration").any(
                    |declaration| {
                        declaration.children().any(|declarator| {
                            declarator.field("name").is_some_and(|binding| mentions_name(&binding))
                        })
                    },
                ) {
                    return None;
                }
            }
            "catch_clause" | "for_statement" | "for_in_statement" | "switch_body"
            | "with_statement" | "class" | "class_declaration" | "internal_module" => return None,
            _ => {}
        }
    }
    None
}

fn rewrite_options<D: Doc>(object: &Node<'_, D>, file: PackFile<'_>) -> String {
    let preserve_legacy_defaults = file.preserve_legacy_defaults;
    // Rolldown can retain the original static matcher while tsdown's deps
    // plugin handles neverBundle: true. Avoid overriding DTS-specific matchers
    // or user inputOptions; those combinations are reported for manual review.
    let source = if has_external_skip(object) {
        move_option(
            &object.text(),
            "external",
            "inputOptions",
            "external",
            false,
            preserve_legacy_defaults,
        )
    } else {
        object.text().into_owned()
    };
    // First update nested namespaces; subsequent moves see the new keys and
    // cannot create duplicate deps/css objects or overwrite explicit settings.
    let source = edit_object(&source, |config| {
        for name in ["deps", "dts", "attw"] {
            let Some(value) = config.value(name) else { continue };
            if value.kind() != "object" {
                continue;
            }
            let updated = edit_object(&value.text(), |options| match name {
                "deps" => {
                    options.rename("onlyAllowBundle", "onlyBundle");
                    if let Some(skip) = options.value("skipNodeModulesBundle") {
                        if skip.kind() == "false" {
                            options.remove("skipNodeModulesBundle");
                        } else if skip.kind() == "true" && options.property("neverBundle").is_none()
                        {
                            options.rename("skipNodeModulesBundle", "neverBundle");
                        }
                    }
                    if preserve_legacy_defaults {
                        options.set_default("resolveDepSubpath", RESOLVE_DEP_SUBPATH_DEFAULT);
                    }
                }
                "dts" => {
                    if options
                        .value("cjsReexport")
                        .is_some_and(|value| matches!(value.kind().as_ref(), "true" | "false"))
                    {
                        options.remove("cjsReexport");
                    }
                }
                "attw" => {
                    if preserve_legacy_defaults
                        && options.value("enabled").is_none_or(|value| value.kind() != "false")
                    {
                        options.set_default("profile", ATTW_PROFILE_DEFAULT);
                    }
                }
                _ => unreachable!(),
            });
            config.replace_value(name, updated);
        }
    });
    let mut source = edit_object(&source, |config| {
        config.rename("outExtension", "outExtensions");
        config.rename("publicDir", "copy");
        for (old, new, replacement) in
            [("bundle", "unbundle", "true"), ("removeNodeProtocol", "nodeProtocol", "'strip'")]
        {
            let Some(value) = config.value(old) else { continue };
            let active = if old == "bundle" { "false" } else { "true" };
            if value.kind() == active && config.property(new).is_none() {
                config.rename(old, new);
                config.replace_value(old, replacement.to_owned());
            } else if matches!(value.kind().as_ref(), "true" | "false")
                && (value.kind() != active || old == "bundle")
            {
                config.remove(old);
            }
        }
        if preserve_legacy_defaults
            && config.value("attw").is_some_and(|value| value.kind() == "true")
        {
            config.replace_value("attw", format!("{{ {ATTW_PROFILE_DEFAULT} }}"));
        }
    });
    for (old, group, new, boolean_only) in [
        ("injectStyle", "css", "inject", false),
        ("inlineOnly", "deps", "onlyBundle", false),
        ("noExternal", "deps", "alwaysBundle", false),
        ("skipNodeModulesBundle", "deps", "neverBundle", true),
    ] {
        source = move_option(&source, old, group, new, boolean_only, preserve_legacy_defaults);
    }
    if skips_node_modules(object) {
        source = keep_workspace_packages_bundled(&source, object, file);
    }
    if preserve_legacy_defaults {
        edit_object(&source, |config| {
            config.set_default("deps", &format!("deps: {{ {RESOLVE_DEP_SUBPATH_DEFAULT} }}"));
        })
    } else {
        source
    }
}

/// `skipNodeModulesBundle` only kept packages in `node_modules` external.
/// `neverBundle: true` also keeps workspace packages external, so bundle them explicitly.
/// A config with `workspace` builds several packages, which can need different lists.
fn keep_workspace_packages_bundled<D: Doc>(
    source: &str,
    options: &Node<'_, D>,
    file: PackFile<'_>,
) -> String {
    let Some(directory) = build_directory(options, file) else { return source.to_owned() };
    edit_object(source, |config| {
        if config.property("workspace").is_some() {
            return;
        }
        let Some(deps) = config.value("deps").filter(|deps| deps.kind() == "object") else {
            return;
        };
        let updated = edit_object(&deps.text(), |deps| {
            if deps.value("neverBundle").is_none_or(|value| value.kind() != "true") {
                return;
            }
            let patterns = bundled_workspace_imports(&directory, file.root, file.project_dirs);
            if patterns.is_empty() {
                return;
            }
            let patterns: Vec<_> = patterns.iter().map(|pattern| format!("'{pattern}'")).collect();
            let patterns = patterns.join(", ");
            deps.set_default("alwaysBundle", &format!("alwaysBundle: [{patterns}]"));
            if let Some(dts) = deps.value("dts").filter(|dts| dts.kind() == "object") {
                let dts = edit_object(&dts.text(), |dts| {
                    // An own `alwaysBundle` replaces the one of `deps`, and either one wins over
                    // `neverBundle: true`.
                    if dts.value("neverBundle").is_some_and(|value| value.kind() == "true") {
                        dts.set_default("alwaysBundle", "alwaysBundle: []");
                    } else if let Some(list) = dts.value("alwaysBundle")
                        && let Some(list) = extend_list(&list, &patterns)
                    {
                        dts.replace_value("alwaysBundle", list);
                    }
                });
                deps.replace_value("dts", dts);
            }
        });
        config.replace_value("deps", updated);
    })
}

/// Add `items` to a list that can also be written as a single string or regular expression.
fn extend_list<D: Doc>(list: &Node<'_, D>, items: &str) -> Option<String> {
    let text = list.text();
    match list.kind().as_ref() {
        "string" | "regex" => Some(format!("[{text}, {items}]")),
        "array" => {
            let last = list.children().filter(|node| node.is_named() && node.kind() != "comment");
            let (position, items) = match last.last() {
                Some(last) => (last.range().end, format!(", {items}")),
                None => (list.range().start + 1, items.to_owned()),
            };
            Some(apply_edits(&text, vec![(position..position, items)], list.range().start))
        }
        _ => None,
    }
}

fn move_option(
    source: &str,
    old: &str,
    group: &str,
    new: &str,
    boolean_only: bool,
    preserve_legacy_defaults: bool,
) -> String {
    edit_object(source, |config| {
        let Some(property) = config.property(old) else { return };
        let value = config.value(old);
        if boolean_only {
            let Some(value) = &value else { return };
            match value.kind().as_ref() {
                "false" => {
                    config.remove(old);
                    return;
                }
                "true" => {}
                _ => return,
            }
        }
        if property.children().any(|child| matches!(child.kind().as_ref(), "get" | "set")) {
            return;
        }
        // Replace only the key so comments before the value stay.
        let replacement =
            if let Some(key) = property.field("key").or_else(|| property.field("name")) {
                apply_edits(
                    &property.text(),
                    vec![(key.range(), new.to_owned())],
                    property.range().start,
                )
            } else {
                format!("{new}: {}", property.text())
            };
        if let Some(namespace) = config.value(group) {
            if namespace.kind() != "object" {
                return;
            }
            let mut moved = false;
            let updated = edit_object(&namespace.text(), |options| {
                if options.property(new).is_none() {
                    options.additions.push(replacement.clone());
                    moved = true;
                }
            });
            if moved {
                config.replace_value(group, updated);
                config.remove(old);
            }
        } else if config.property(group).is_none() {
            let defaults = if preserve_legacy_defaults && group == "deps" {
                format!(", {RESOLVE_DEP_SUBPATH_DEFAULT}")
            } else {
                String::new()
            };
            // Replace in place so comments on the old option stay attached.
            config
                .edits
                .push((property.range(), format!("{group}: {{ {replacement}{defaults} }}")));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack_file(preserve_legacy_defaults: bool) -> PackFile<'static> {
        PackFile {
            path: Path::new("missing/x.ts"),
            root: Path::new("missing"),
            project_dirs: None,
            preserve_legacy_defaults,
        }
    }

    fn rewrite_pack_config(content: &str, standalone: bool, legacy: bool) -> String {
        super::rewrite_pack_config(content, standalone, pack_file(legacy))
    }

    fn rewrite_pack_build_options(content: &str, legacy: bool) -> (String, Vec<String>) {
        super::rewrite_pack_build_options(content, pack_file(legacy))
    }

    #[test]
    fn modern_toolchains_rename_options_without_inserting_legacy_defaults() {
        for (options, expected) in [
            ("{ noExternal: ['foo'], attw: true }", "alwaysBundle: ['foo']"),
            ("{ inlineOnly: false, attw: {} }", "onlyBundle: false"),
            ("{ skipNodeModulesBundle: true }", "neverBundle: true"),
            ("{ deps: { onlyAllowBundle: false }, attw: { enabled: true } }", "onlyBundle: false"),
            ("{ publicDir: 'public', bundle: false }", "copy: 'public'"),
        ] {
            for standalone in [false, true] {
                let input = if standalone {
                    format!("export default {options};")
                } else {
                    format!("export default {{ pack: {options} }};")
                };
                let actual = rewrite_pack_config(&input, standalone, false);
                assert!(actual.contains(expected), "{actual}");
                assert!(!actual.contains("resolveDepSubpath"), "{actual}");
                assert!(!actual.contains("profile:"), "{actual}");
                assert_eq!(rewrite_pack_config(&actual, standalone, false), actual);
            }
        }
    }

    #[test]
    fn modern_toolchains_preserve_explicit_compatibility_settings() {
        for options in [
            "{ deps: { resolveDepSubpath: true }, attw: { profile: 'strict' } }",
            "{ deps: { resolveDepSubpath: false }, attw: { profile: 'esm-only' } }",
        ] {
            let input = format!("export default {{ pack: {options} }};");
            assert_eq!(rewrite_pack_config(&input, false, false), input);
        }
    }

    fn migrate(options: &str) -> String {
        let input = format!("export default defineConfig({{ pack: {options} }});");
        let actual = rewrite_pack_config(&input, false, true);
        assert_eq!(
            rewrite_pack_config(&actual, false, true),
            actual,
            "migration must be idempotent"
        );
        let grep = SupportLang::TypeScript.ast_grep(&actual);
        assert!(!grep.root().dfs().any(|node| node.kind() == "ERROR"), "{actual}");
        actual
    }

    #[test]
    fn migrates_static_external_with_both_skip_forms() {
        for external in
            ["['foo']", "['foo', /^virtual:/, './local.js']", "'foo'", "/^virtual:/", "[]"]
        {
            for skip in ["skipNodeModulesBundle: true", "deps: { skipNodeModulesBundle: true }"] {
                let actual = migrate(&format!("{{ external: {external}, {skip} }}"));
                assert!(
                    actual.contains(&format!("inputOptions: {{ external: {external} }}")),
                    "{actual}"
                );
                assert!(actual.contains("neverBundle: true"), "{actual}");
                assert!(!actual.contains("skipNodeModulesBundle"), "{actual}");
                assert!(pack_config_warnings(&actual, false).is_empty());
            }
        }
        let actual = migrate(
            "{ external: ['foo'], skipNodeModulesBundle: true, inputOptions: { treeshake: false } }",
        );
        assert!(actual.contains("external: ['foo'], treeshake: false"), "{actual}");
    }

    #[test]
    fn migrates_no_external_values_without_evaluation() {
        for value in [
            "['foo', /^@vendor\\//]",
            "'foo'",
            "/^@vendor\\//",
            "bundlePatterns",
            "getBundlePatterns()",
            "production ? ['foo'] : []",
            "(id) => id === 'foo'",
            "function (id) { return id === 'foo'; }",
        ] {
            for deps in ["", ", deps: { onlyBundle: ['foo'] }", ", deps: { neverBundle: true }"] {
                let actual = migrate(&format!("{{ noExternal: {value}{deps} }}"));
                assert!(actual.contains(&format!("alwaysBundle: {value}")), "{actual}");
                assert!(!actual.contains("noExternal"), "{actual}");
                assert!(actual.contains("resolveDepSubpath: true"), "{actual}");
                assert!(pack_config_warnings(&actual, false).is_empty());
            }
        }
        let actual = migrate("{ noExternal }");
        assert!(actual.contains("alwaysBundle: noExternal"), "{actual}");
    }

    #[test]
    fn migrates_no_external_methods_in_standalone_callbacks() {
        for deps in ["", ", deps: { onlyBundle: ['foo'] }"] {
            let input = format!(
                "export default defineConfig(() => ({{ noExternal(id) {{ /* match */ return id === 'foo'; }}{deps} }}));"
            );
            let actual = rewrite_pack_config(&input, true, true);
            assert!(
                actual.contains("alwaysBundle(id) { /* match */ return id === 'foo'; }"),
                "{actual}"
            );
            assert!(!actual.contains("noExternal"), "{actual}");
            assert!(pack_config_warnings(&actual, true).is_empty());
            assert_eq!(rewrite_pack_config(&actual, true, true), actual);
        }
    }

    #[test]
    fn preserves_no_external_conflicts_and_unknown_deps() {
        for deps in [
            "customDeps",
            "{ ...customDeps }",
            "{ alwaysBundle: ['bar'] }",
            "{ alwaysBundle(id) { return id === 'bar'; } }",
        ] {
            for option in ["noExternal: bundlePatterns", "noExternal(id) { return id === 'foo'; }"]
            {
                let actual = migrate(&format!("{{ {option}, deps: {deps} }}"));
                assert!(actual.contains(option), "{actual}");
                assert!(!actual.contains("alwaysBundle: bundlePatterns"), "{actual}");
                assert!(!actual.contains("alwaysBundle(id) { return id === 'foo'; }"), "{actual}");
            }
        }
    }

    #[test]
    fn migrates_constant_external_references_without_warnings() {
        for declarations in [
            "const externalOptions = ['foo', './external.js'];",
            "const externalOptions: string[] = (['foo']);",
            "export const externalOptions = ['foo', './external.js'] as const;",
            "const externalOptions = ['foo'] satisfies string[];",
            "const patterns = ['foo']; const externalOptions = patterns;",
            "const patterns = ['foo'], externalOptions = patterns;",
            "const externalOptions = /^virtual:/;",
            "const externalOptions = 'foo';",
        ] {
            for skip in ["skipNodeModulesBundle: true", "deps: { skipNodeModulesBundle: true }"] {
                for (standalone, config) in [
                    (
                        false,
                        format!(
                            "export default {{ pack: {{ external: externalOptions, {skip} }} }};"
                        ),
                    ),
                    (
                        false,
                        format!(
                            "export default defineConfig(() => ({{ pack: {{ external: externalOptions, {skip} }} }}));"
                        ),
                    ),
                    (
                        true,
                        format!(
                            "export default defineConfig({{ external: externalOptions, {skip} }});"
                        ),
                    ),
                ] {
                    let input = format!("{declarations}\n{config}");
                    let actual = rewrite_pack_config(&input, standalone, true);
                    assert!(actual.starts_with(declarations), "{actual}");
                    assert!(
                        actual.contains("inputOptions: { external: externalOptions }"),
                        "{actual}"
                    );
                    assert!(actual.contains("neverBundle: true"), "{actual}");
                    assert!(!actual.contains("skipNodeModulesBundle"), "{actual}");
                    assert!(pack_config_warnings(&actual, standalone).is_empty());
                    assert_eq!(rewrite_pack_config(&actual, standalone, true), actual);
                }
            }
        }
        let input = "export default defineConfig(() => { const external = ['foo']; return { pack: { external, skipNodeModulesBundle: true } }; });";
        let actual = rewrite_pack_config(input, false, true);
        assert!(actual.contains("inputOptions: { external: external }"), "{actual}");
        assert!(!actual.contains("skipNodeModulesBundle"), "{actual}");
        assert!(pack_config_warnings(&actual, false).is_empty());
    }

    #[test]
    fn does_not_confuse_unknown_or_shadowed_external_references_with_constants() {
        for input in [
            "let externalOptions = ['foo']; export default { pack: { external: externalOptions, skipNodeModulesBundle: true } };",
            "const externalOptions = getExternal(); export default { pack: { external: externalOptions, skipNodeModulesBundle: true } };",
            "const externalOptions = '/foo/'; export default { pack: { external: externalOptions, skipNodeModulesBundle: true } };",
            "const externalOptions = other; const other = externalOptions; export default { pack: { external: externalOptions, skipNodeModulesBundle: true } };",
            "const externalOptions = ['foo']; export default defineConfig((externalOptions) => ({ pack: { external: externalOptions, skipNodeModulesBundle: true } }));",
            "const externalOptions = ['foo']; export default defineConfig(({ externalOptions }) => ({ pack: { external: externalOptions, skipNodeModulesBundle: true } }));",
            "const externalOptions = ['foo']; export default defineConfig(() => { let externalOptions = getExternal(); return { pack: { external: externalOptions, skipNodeModulesBundle: true } }; });",
            "const externalOptions = ['foo']; export default defineConfig(() => { const externalOptions = '/foo/'; return { pack: { external: externalOptions, skipNodeModulesBundle: true } }; });",
            "const externalOptions = ['foo']; export default defineConfig(() => { if (custom) { var externalOptions = getExternal(); } return { pack: { external: externalOptions, skipNodeModulesBundle: true } }; });",
        ] {
            assert_eq!(rewrite_pack_config(input, false, true), input);
            assert_eq!(pack_config_warnings(input, false), [EXTERNAL_SKIP_WARNING]);
        }
    }

    #[test]
    fn unsafe_external_combinations_stay_unchanged_and_warn() {
        for options in [
            "external: dynamicExternal",
            "external",
            "external: (id) => id === 'foo'",
            "external: '/foo/'",
            "external: ['foo'], inputOptions: customOptions",
            "external: ['foo'], inputOptions: { ...customOptions }",
            "external: ['foo'], inputOptions: { external: ['bar'] }",
            "external: ['foo'], inputOptions: { external() {} }",
            "external: ['foo'], ...otherOptions",
        ] {
            for skip in ["skipNodeModulesBundle: true", "deps: { skipNodeModulesBundle: true }"] {
                let input = format!(
                    "export default {{ pack: {{ {options}, {skip}, bundle: false, dts: {{ tsgo: true }} }} }};"
                );
                assert_eq!(rewrite_pack_config(&input, false, true), input);
                assert_eq!(pack_config_warnings(&input, false), [EXTERNAL_SKIP_WARNING]);
            }
        }
        let input = "export default { pack: { external: ['foo'], deps: { skipNodeModulesBundle: true, dts: { neverBundle: ['types'] } } } };";
        assert_eq!(rewrite_pack_config(input, false, true), input);
        assert_eq!(pack_config_warnings(input, false), [EXTERNAL_SKIP_WARNING]);
        for input in [
            "export default { pack: { external: ['foo'], skipNodeModulesBundle: false } };",
            "export default { plugins: [plugin({ external, skipNodeModulesBundle: true })] };",
        ] {
            assert!(pack_config_warnings(input, false).is_empty());
        }
    }

    #[test]
    fn standalone_concise_arrows_migrate_unbundle_and_generator() {
        for input in [
            "export default defineConfig(() => ({ bundle: false, dts: { tsgo: true } }));",
            "export default defineConfig(async () => ({ bundle: false, dts: { tsgo: true } }));",
            "export default defineConfig(() => ([{ bundle: false, dts: { tsgo: true } }]));",
            "export default defineConfig(() => (({ bundle: false, dts: { tsgo: true } }) satisfies UserConfig));",
            "export default defineConfig(() => { return { bundle: false, dts: { tsgo: true } }; });",
            "export default defineConfig(() => ({ bundle: false, dts: { tsgo: true } }) as UserConfig);",
            "export default defineConfig((() => ({ bundle: false, dts: { tsgo: true } })) as UserConfigFn);",
            "export default defineConfig(<UserConfigFn>(() => ({ bundle: false, dts: { tsgo: true } })));",
            "export default defineConfig((() => ({ bundle: false, dts: { tsgo: true } }))!);",
            "export default defineConfig((() => { return { bundle: false, dts: { tsgo: true } }; }) satisfies UserConfigFn);",
        ] {
            let actual = rewrite_pack_config(input, true, true);
            assert!(actual.contains("unbundle: true"), "{actual}");
            assert!(actual.contains("generator: 'tsgo'"), "{actual}");
            assert!(!actual.contains("tsgo: true"), "{actual}");
            assert_eq!(rewrite_pack_config(&actual, true, true), actual);
        }
    }

    #[test]
    fn renames_method_options_without_changing_bodies() {
        let input = "export default defineConfig({ outExtension() { return { js: '.custom.js' }; }, async 'publicDir'() { /* assets */ return ['assets']; } });";
        let actual = rewrite_pack_config(input, true, true);
        assert!(actual.contains("outExtensions() { return { js: '.custom.js' }; }"), "{actual}");
        assert!(actual.contains("async copy() { /* assets */ return ['assets']; }"), "{actual}");
        assert_eq!(rewrite_pack_config(&actual, true, true), actual);
    }

    #[test]
    fn removed_options_and_previous_defaults() {
        let actual = migrate(
            r#"{
            bundle: false,
            outExtension: ({ format }) => ({ js: `.${format}.js` }),
            publicDir: ['public'],
            removeNodeProtocol: true,
            injectStyle: false,
            inlineOnly: [/^allowed/],
            skipNodeModulesBundle: true,
            dts: { tsgo: true, cjsReexport: false, sourcemap: true },
            attw: true,
        }"#,
        );
        for expected in [
            "unbundle: true",
            "outExtensions: ({ format })",
            "copy: ['public']",
            "nodeProtocol: 'strip'",
            "inject: false",
            "onlyBundle: [/^allowed/]",
            "neverBundle: true",
            "resolveDepSubpath: true",
            "generator: 'tsgo'",
            "sourcemap: true",
            "profile: 'strict'",
        ] {
            assert!(actual.contains(expected), "missing {expected}: {actual}");
        }
        for removed in [
            "bundle:",
            "outExtension:",
            "publicDir",
            "removeNodeProtocol",
            "injectStyle",
            "inlineOnly",
            "skipNodeModulesBundle",
            "cjsReexport",
            "tsgo:",
        ] {
            // unbundle contains bundle as a substring.
            assert!(!actual.contains(&format!(" {removed}")), "{actual}");
        }
    }

    #[test]
    fn comments_inside_removed_properties_remain_valid() {
        let actual =
            migrate("{ dts: { cjsReexport: // removed option\ntrue, tsgo: /* compiler */ true } }");
        assert!(actual.contains("// removed option\n"), "{actual}");
        assert!(actual.contains("/* compiler */"), "{actual}");
    }

    #[test]
    fn nested_define_config_calls_are_not_pack_configs() {
        let input = "export default defineConfig({ plugins: [defineConfig({ bundle: false, dts: { tsgo: true } })] });";
        let actual = rewrite_pack_config(input, true, true);
        assert!(actual.contains("plugins: [defineConfig({ bundle: false, dts: { tsgo: true } })]"));
        assert_eq!(actual.matches("resolveDepSubpath").count(), 1);
        assert_eq!(rewrite_pack_config(&actual, true, true), actual);
        assert_eq!(rewrite_pack_config(input, false, true), input);
    }

    #[test]
    fn nested_options_and_explicit_defaults() {
        let actual = migrate(
            r#"{
            bundle: true, removeNodeProtocol: false,
            deps: { onlyAllowBundle: false, skipNodeModulesBundle: true, resolveDepSubpath: false },
            css: { modules: true }, injectStyle: true,
            dts: { oxc: true, cjsReexport: true },
            attw: { profile: 'node16', enabled: false },
        }"#,
        );
        for expected in [
            "onlyBundle: false",
            "neverBundle: true",
            "resolveDepSubpath: false",
            "modules: true",
            "inject: true",
            "generator: 'oxc'",
            "profile: 'node16'",
            "enabled: false",
        ] {
            assert!(actual.contains(expected), "{actual}");
        }
        assert!(!actual.contains("skipNodeModulesBundle"));
        assert!(!actual.contains("cjsReexport"));
        assert!(!actual.contains("unbundle"));
        assert!(!actual.contains("nodeProtocol"));
    }

    #[test]
    fn preserves_method_conflicts() {
        let actual = migrate(
            "{ outExtension: extensions, outExtensions() { return {}; }, publicDir: 'public', copy() { return []; }, deps: { onlyBundle() { return false; } }, inlineOnly: false }",
        );
        for expected in [
            "outExtension: extensions",
            "outExtensions()",
            "publicDir: 'public'",
            "copy()",
            "onlyBundle()",
            "inlineOnly: false",
        ] {
            assert!(actual.contains(expected), "{actual}");
        }
    }

    #[test]
    fn shorthand_and_comments() {
        let actual = migrate(
            "{ publicDir, outExtension, inlineOnly, deps: { /* deps */ }, dts: { cjsReexport: true /* keep */ }, /* tail */ }",
        );
        for expected in [
            "copy: publicDir",
            "outExtensions: outExtension",
            "onlyBundle: inlineOnly",
            "/* deps */",
            "/* keep */",
            "/* tail */",
        ] {
            assert!(actual.contains(expected), "{actual}");
        }
    }

    #[test]
    fn skips_ambiguous_objects_and_conflicts() {
        for options in [
            "{ ...shared, bundle: false }",
            "{ [key]: value, bundle: false }",
            "{ bundle: false, 'bundle': true }",
            "{ ...shared, dts: { tsgo: true } }",
            "{ dts: { tsgo: true, tsgo: false }, deps: { resolveDepSubpath: true } }",
        ] {
            let input = format!("export default {{ pack: {options} }};");
            assert_eq!(rewrite_pack_config(&input, false, true), input);
        }
        let actual = migrate(
            "{ publicDir: 'old', copy: 'new', injectStyle: true, css: cssOptions, inlineOnly: ['x'], deps: { onlyBundle: ['y'], resolveDepSubpath: false }, dts: { ...dtsOptions, cjsReexport: true }, attw: attwOptions }",
        );
        for expected in [
            "publicDir: 'old'",
            "copy: 'new'",
            "injectStyle: true",
            "css: cssOptions",
            "inlineOnly: ['x']",
            "onlyBundle: ['y']",
            "cjsReexport: true",
            "attw: attwOptions",
        ] {
            assert!(actual.contains(expected), "{actual}");
        }
    }

    #[test]
    fn scope_arrays_callbacks_and_json() {
        for (input, standalone) in [
            ("export default defineConfig([{ bundle: false }, { publicDir: 'public' }]);", true),
            ("export default defineConfig(() => ({ pack: [{ bundle: false }] }));", false),
            (
                "export default defineConfig(async () => { return { pack: { bundle: false } }; });",
                false,
            ),
            ("export default { pack: ({ bundle: false } satisfies PackConfig) };", false),
            ("export default { pack: { \"bundle\": false, \"dts\": { \"tsgo\": true } } };", false),
            ("export default defineConfig({ pack: { bundle: false } } as UserConfig);", false),
            ("export default defineConfig(({ pack: { bundle: false } }));", false),
            ("export default defineConfig(<UserConfig>{ pack: { bundle: false } });", false),
            ("export default defineConfig({ pack: <PackConfig>{ bundle: false } });", false),
            (
                "export default defineConfig(() => ({ pack: { bundle: false } }) as UserConfig);",
                false,
            ),
            (
                "export default defineConfig(() => ({ pack: { bundle: false } } satisfies UserConfig));",
                false,
            ),
            (
                "export default defineConfig((() => ({ pack: { bundle: false } })) as UserConfigFn);",
                false,
            ),
            (
                "export default defineConfig(() => { return { pack: { bundle: false } } as UserConfig; });",
                false,
            ),
            (
                "export default defineConfig(() => { return ({ pack: { bundle: false } }); });",
                false,
            ),
            (
                "export default defineConfig(<UserConfigFn>((() => { return { pack: { bundle: false } }; }) satisfies UserConfigFn)!);",
                false,
            ),
        ] {
            let actual = rewrite_pack_config(input, standalone, true);
            assert!(!actual.contains("bundle: false"), "{actual}");
            assert!(actual.contains("resolveDepSubpath: true"), "{actual}");
            assert_eq!(rewrite_pack_config(&actual, standalone, true), actual);
        }
        for input in [
            "export default { publicDir: 'vite-public', plugins: [plugin({ bundle: false })] };",
            "export default { test: { pack: { bundle: false } } };",
            "export default defineConfig({ plugins: [{ config() { return { pack: { bundle: false } }; } }] });",
            "const config = { bundle: false }; export default config;",
            "export default defineConfig(() => { function* pack() { return { pack: { bundle: false } }; } return pack().next().value; });",
            "export default defineConfig(wrap((() => ({ pack: { bundle: false } })) as Fn));",
        ] {
            assert_eq!(rewrite_pack_config(input, false, true), input);
        }
    }

    #[test]
    fn generator_objects_keep_their_options() {
        for (options, generator, expected) in [
            (
                "{ dts: { tsgo: { path: './tsgo' }, oxc: true } }",
                "tsgo",
                "tsgo: { path: './tsgo' }",
            ),
            (
                "{ dts: { oxc: { stripInternal: true }, tsgo: false } }",
                "oxc",
                "oxc: { stripInternal: true }",
            ),
            (
                "{ dts: { generator: 'tsc', tsgo: { path: './tsgo' }, oxc: true } }",
                "tsc",
                "tsgo: { path: './tsgo' }",
            ),
        ] {
            let actual = migrate(options);
            assert!(actual.contains(&format!("generator: '{generator}'")), "{actual}");
            assert!(actual.contains(expected), "{actual}");
            assert!(!actual.contains("oxc: true"), "{actual}");
            assert!(!actual.contains("tsgo: false"), "{actual}");
        }
    }

    #[test]
    fn preserve_old_defaults_without_removed_options() {
        let actual = migrate("{ entry: 'src/index.ts', attw: { enabled: true } }");
        assert!(actual.contains("resolveDepSubpath: true"));
        assert!(actual.contains("profile: 'strict'"));
        let actual = migrate("{ deps: { resolveDepSubpath: false }, attw: { enabled: false } }");
        assert!(!actual.contains("'strict'"));
        assert!(actual.contains("resolveDepSubpath: false"));
    }

    #[test]
    fn documents_inserted_compatibility_defaults() {
        for options in [
            "{ attw: true }",
            "{ deps: {}, attw: { enabled: true } }",
            "{ noExternal: ['foo'], attw: {} }",
            "{ inlineOnly: ['foo'], attw: { enabled: 'ci-only' } }",
            "{ skipNodeModulesBundle: true, attw: true }",
        ] {
            for standalone in [false, true] {
                let input = if standalone {
                    format!("export default defineConfig(() => ({options}));")
                } else {
                    format!("export default {{ pack: {options} }};")
                };
                let actual = rewrite_pack_config(&input, standalone, true);
                assert!(
                    actual
                        .contains("https://tsdown.dev/options/dependencies#deps-resolvedepsubpath"),
                    "{actual}"
                );
                assert!(actual.contains("https://tsdown.dev/options/lint#profiles"), "{actual}");
                assert_eq!(actual.matches("// tsdown <0.23 compatibility:").count(), 2, "{actual}");
                assert_eq!(rewrite_pack_config(&actual, standalone, true), actual);
                let grep = SupportLang::TypeScript.ast_grep(&actual);
                assert!(!grep.root().dfs().any(|node| node.kind() == "ERROR"), "{actual}");
            }
        }
    }

    #[test]
    fn does_not_annotate_explicit_or_disabled_settings() {
        for options in [
            "{ deps: { resolveDepSubpath: true }, attw: { profile: 'strict' } }",
            "{ deps: { resolveDepSubpath: false }, attw: { profile: 'esm-only' } }",
            "{ deps: { resolveDepSubpath: resolveSubpaths }, attw: { profile } }",
            "{ deps: { resolveDepSubpath: true }, attw: false }",
            "{ deps: { resolveDepSubpath: true }, attw: { enabled: false } }",
            "{ deps: { resolveDepSubpath: true } }",
        ] {
            let input = format!("export default {{ pack: {options} }};");
            assert_eq!(rewrite_pack_config(&input, false, true), input);
        }
    }

    #[test]
    fn indents_guidance_without_changing_matching_string_values() {
        let banner = format!("banner: `{RESOLVE_DEP_SUBPATH_DEFAULT}`");
        let actual = migrate(&format!("{{\n    deps: {{}},\n    {banner},\n    attw: true,\n}}"));
        assert!(actual.contains("\n      // tsdown <0.23 compatibility:"), "{actual}");
        assert!(actual.contains("\n      resolveDepSubpath: true"), "{actual}");
        assert!(actual.contains("\n      profile: 'strict'"), "{actual}");
        assert!(actual.contains(&banner), "{actual}");

        let input = "export default {\n  pack: [\n    { entry: 'src/index.ts' },\n  ],\n};";
        let actual = rewrite_pack_config(input, false, true);
        assert!(actual.contains("\n        // tsdown <0.23 compatibility:"), "{actual}");
        assert_eq!(rewrite_pack_config(&actual, false, true), actual);
    }

    #[test]
    fn migrates_pack_build_call_options() {
        let direct = "import { build } from 'vite-plus/pack';\nawait build({ skipNodeModulesBundle: true });";
        let expected = "import { build } from 'vite-plus/pack';\nawait build({ deps: { neverBundle: true } });";
        assert_eq!(rewrite_pack_build_options(direct, false), (expected.to_owned(), vec![]));

        let alias = r#"import { build as tsdownBuild } from "vite-plus/pack";
await tsdownBuild(({ skipNodeModulesBundle: true, external: ['cloudflare:workers'], dts: { tsgo: true, cjsReexport: false } }) as InlineConfig);"#;
        let (actual, warnings) = rewrite_pack_build_options(alias, false);
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(actual.contains("neverBundle: true"), "{actual}");
        assert!(actual.contains("inputOptions: { external: ['cloudflare:workers'] }"), "{actual}");
        assert!(!actual.contains("cjsReexport"), "{actual}");
    }

    #[test]
    fn selects_only_generators_that_work_with_every_typescript_in_build_calls() {
        for (dts, modern, legacy) in [
            ("{ tsgo: {} }", "{ tsgo: {} }", "{ tsgo: {} }"),
            (
                "{ tsgo: { moduleUrl } }",
                "{ tsgo: { moduleUrl } }",
                "{ generator: 'tsgo', tsgo: { moduleUrl } }",
            ),
            ("{ tsgo: true }", "{  }", "{  }"),
            ("{ oxc: {} }", "{ oxc: {} }", "{ generator: 'oxc', oxc: {} }"),
            ("{ oxc: true }", "{ generator: 'oxc' }", "{ generator: 'oxc' }"),
            ("{ generator: 'tsgo' }", "{ generator: 'tsgo' }", "{ generator: 'tsgo' }"),
        ] {
            for (is_legacy, expected) in [(false, modern), (true, legacy)] {
                let input = format!(
                    "import {{ build }} from 'vite-plus/pack';\nawait build({{ deps: {{ resolveDepSubpath: true }}, dts: {dts} }});"
                );
                assert_eq!(
                    rewrite_pack_build_options(&input, is_legacy).0,
                    input.replace(&format!("dts: {dts}"), &format!("dts: {expected}")),
                );
            }
        }
    }

    #[test]
    fn keeps_comments_before_moved_values() {
        let options = "{ skipNodeModulesBundle: /* no Node deps */ true, external: /* Worker runtime */ ['cloudflare:workers'], injectStyle: /* consumers need it */ true }";
        let build = format!("import {{ build }} from 'vite-plus/pack';\nawait build({options});");
        let (script, _) = rewrite_pack_build_options(&build, false);
        let config = rewrite_pack_config(&format!("export default {options};"), true, false);
        for actual in [script, config] {
            assert!(actual.contains("neverBundle: /* no Node deps */ true"), "{actual}");
            assert!(
                actual.contains("external: /* Worker runtime */ ['cloudflare:workers']"),
                "{actual}"
            );
            assert!(actual.contains("inject: /* consumers need it */ true"), "{actual}");
        }
    }

    #[test]
    fn nested_pack_build_call_remains_valid_code() {
        let input = "import { build } from 'vite-plus/pack';\nawait build({ skipNodeModulesBundle: true, hooks: { 'build:done': async () => { await build({ publicDir: 'extra' }); } } });";
        let (actual, _) = rewrite_pack_build_options(input, true);
        assert!(actual.contains("neverBundle: true"), "{actual}");
        let grep = SupportLang::TypeScript.ast_grep(&actual);
        assert!(!grep.root().dfs().any(|node| node.kind() == "ERROR"), "{actual}");
    }

    #[test]
    fn leaves_other_build_calls_unchanged() {
        for input in [
            "import * as tsdown from 'vite-plus/pack';\nawait tsdown.build({ skipNodeModulesBundle: true });",
            "import { build } from 'vite';\nawait build({ skipNodeModulesBundle: true });",
            "import { build } from 'vite-plus';\nawait build({ skipNodeModulesBundle: true });",
            "import { build } from 'esbuild';\nawait build({ skipNodeModulesBundle: true });",
            "import { build } from 'tsup';\nawait build({ skipNodeModulesBundle: true });",
            "import { build } from 'rolldown';\nawait build({ skipNodeModulesBundle: true });",
            "function build(options: unknown) { return options; }\nbuild({ skipNodeModulesBundle: true });",
            "import { build } from 'vite-plus/pack';\nconst run = (build: Runner) => build({ skipNodeModulesBundle: true });",
            "import { build } from 'vite-plus/pack';\nfunction run() { function build(options: unknown) { return options; } build({ skipNodeModulesBundle: true }); }",
            "import { build as tsdownBuild } from 'vite-plus/pack';\nbuild({ skipNodeModulesBundle: true });",
            "import { defineConfig as build } from 'vite-plus/pack';\nbuild({ skipNodeModulesBundle: true });",
            "import { build } from 'vite-plus/pack';\nconst options = { skipNodeModulesBundle: true };\nawait build(options);",
            "import { build } from 'vite-plus/pack';\nawait build({ cwd, entry: 'index.ts', dts: { generator: 'oxc', oxc: { sourcemap: true } } });",
            "import { build } from 'vite-plus/pack';\nawait build({ config: './tsdown.base.ts', deps: { neverBundle: true } });",
            "import { build } from 'vite-plus/pack';\nawait build({ ...shared, entry: 'index.ts' });",
        ] {
            assert_eq!(
                rewrite_pack_build_options(input, true),
                (input.to_owned(), vec![]),
                "{input}"
            );
        }
    }

    #[test]
    fn keeps_options_when_a_build_call_config_or_directory_is_unknown() {
        for property in ["...shared", "[key]: true", "cwd", r"cwd: './build-\u006d'"] {
            let input = format!(
                "import {{ build }} from 'vite-plus/pack';\nawait build({{ {property}, skipNodeModulesBundle: true }});"
            );
            assert_eq!(
                rewrite_pack_build_options(&input, true),
                (input, vec![UNKNOWN_PACKAGES_WARNING.to_owned()]),
            );
        }
    }
}
