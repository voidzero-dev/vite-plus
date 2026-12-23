mod native_preview;
use std::{ops::Range, path::Path};

use ast_grep_core::{Doc, Node, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};
pub use native_preview::{
    classify_native_preview_pack_config, rewrite_native_preview_pack_config_to_tsc,
};

use crate::vite_config::{
    enclosing_function, is_define_config_call, is_direct_recognized_config_object,
    outermost_wrapper, pair_key_matches, rewrite_pack_dts_generators,
};

type Edit = (Range<usize>, String);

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

/// Upgrade the configuration options removed in tsdown 0.23 and 1.0 without evaluating
/// user code. Only direct pack objects and standalone tsdown configs qualify.
pub(crate) fn rewrite_pack_config(
    content: &str,
    standalone: bool,
    preserve_legacy_defaults: bool,
) -> String {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let mut edits = Vec::new();
    for object in grep.root().dfs().filter(|node| node.kind() == "object") {
        if !is_pack_object(&object, standalone) {
            continue;
        }
        if external_skip_needs_manual_migration(&object) {
            continue;
        }
        let source = object.text();
        let Some(rewritten) = rewrite_options(&object, preserve_legacy_defaults) else {
            continue;
        };
        if rewritten != source {
            let line = content[..object.range().start].rsplit('\n').next().unwrap_or_default();
            let indentation: String =
                line.chars().take_while(|c| matches!(c, ' ' | '\t')).collect();
            edits.push((object.range(), indent_compatibility_defaults(&rewritten, &indentation)));
        }
    }
    // Select the declaration generator after the other option edits.
    rewrite_pack_dts_generators(&apply_edits(content, edits, 0), standalone)
}

/// Read the source toolchain before the migration's final install. Restrict
/// lookup to this workspace so the CLI's own installation cannot supply the
/// version. Unknown versions retain the previous conservative behavior.
pub(crate) fn preserve_legacy_defaults(
    file: &Path,
    root: &Path,
    is_tsdown_config: bool,
    original_content: &str,
) -> bool {
    let Some(directory) = file.parent() else { return true };
    // Migration retains tsdown.config.* files imported by vite.config.pack.
    // Their original vite-plus/pack import identifies the bundled toolchain;
    // newly rewritten tsdown imports must not affect this decision.
    let legacy = if is_tsdown_config && !imports_bundled_pack(original_content) {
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
    let mut value = outermost_wrapper(object);
    while let Some(array) = value.parent().filter(|parent| parent.kind() == "array") {
        value = outermost_wrapper(&array);
    }
    if standalone {
        return is_top_config_value(&value);
    }

    // Follow only the callback that returns this config. Never cross a nested plugin hook.
    let Some(parent) = value.parent() else { return false };
    match parent.kind().as_ref() {
        "arrow_function"
            if parent.field("body").is_some_and(|body| body.range() == value.range()) =>
        {
            value = outermost_wrapper(&parent);
        }
        "return_statement" => {
            let Some(function) = enclosing_function(&parent) else { return false };
            match function.kind().as_ref() {
                "arrow_function" | "function_expression" => value = outermost_wrapper(&function),
                "method_definition" => {
                    return function
                        .field("name")
                        .is_some_and(|key| pair_key_matches(&key, "pack"))
                        && function.parent().is_some_and(|config| is_top_config_value(&config));
                }
                _ => return false,
            }
        }
        _ => {}
    }
    // A pack config or callback can itself be wrapped in defineConfig().
    if let Some(args) = value.parent().filter(|parent| parent.kind() == "arguments")
        && args.children().filter(|child| child.is_named() && child.kind() != "comment").count()
            == 1
        && let Some(call) = args.parent().filter(is_define_config_call)
    {
        value = outermost_wrapper(&call);
    }
    value.parent().is_some_and(|pair| {
        pair.kind() == "pair"
            && pair.field("key").is_some_and(|key| pair_key_matches(&key, "pack"))
            && pair.parent().is_some_and(|object| is_top_config_value(&object))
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
    let mut names = std::collections::HashSet::new();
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

pub(crate) const EXTERNAL_SKIP_WARNING: &str = concat!(
    "Cannot safely combine external with skipNodeModulesBundle. ",
    "Migrate this pack config manually; its options were left unchanged. ",
    "See https://tsdown.dev/options/dependencies#migration-from-deprecated-options",
);

const TSC_OPTIONS: [&str; 6] = ["build", "incremental", "parallel", "eager", "newContext", "vue"];
const DTS_ONLY_ALIASES: [&str; 2] = ["dtsInput", "emitDtsOnly"];
const REMOVED_OPTIONS_WARNING: &str = concat!(
    "Some pack options removed in tsdown 1.0 could not be migrated safely. ",
    "Review the dependency and declaration options in this config. ",
    "See https://github.com/rolldown/tsdown/issues/1153",
);
const CJS_DEFAULT_WARNING: &str = concat!(
    "Review the top-level cjsDefault option. Remove cjsDefault: true. ",
    "For cjsDefault: false, set outputOptions.exports to 'named'. ",
    "Set dts.cjsDefault to false only if declarations are enabled.",
);

fn has_removed_options<D: Doc>(config: &Node<'_, D>) -> bool {
    find_property(config, "external").is_some()
        || find_property(config, "noExternal").is_some()
        || property_value(config, "dts").is_some_and(|dts| {
            dts.kind() == "object"
                && DTS_ONLY_ALIASES
                    .into_iter()
                    .chain(TSC_OPTIONS)
                    .any(|name| find_property(&dts, name).is_some())
        })
}

fn any_format<D: Doc>(config: &Node<'_, D>, matches: impl Fn(&Node<'_, D>) -> bool) -> bool {
    matches(config)
        || property_value(config, "format").is_some_and(|format| {
            format.kind() == "object"
                && format.children().any(|property| {
                    property
                        .field("value")
                        .is_some_and(|value| value.kind() == "object" && matches(&value))
                })
        })
}

/// Run after rewriting so a remaining deprecated key indicates a conflict or dynamic config.
pub(crate) fn pack_config_warnings(content: &str, standalone: bool) -> Vec<String> {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let mut warnings = Vec::new();
    for config in
        grep.root().dfs().filter(|node| node.kind() == "object" && is_pack_object(node, standalone))
    {
        if any_format(&config, |node| find_property(node, "cjsDefault").is_some())
            && !warnings.iter().any(|warning| warning == CJS_DEFAULT_WARNING)
        {
            warnings.push(CJS_DEFAULT_WARNING.to_owned());
        }
        let warning = if external_skip_needs_manual_migration(&config) {
            EXTERNAL_SKIP_WARNING
        } else if any_format(&config, has_removed_options) {
            REMOVED_OPTIONS_WARNING
        } else {
            continue;
        };
        if !warnings.iter().any(|existing| existing == warning) {
            warnings.push(warning.to_owned());
        }
    }
    warnings
}

/// tsdown 0.23 removed this option and ignores it without a message.
const REMOVED_SKIP: &str = "skipNodeModulesBundle";

/// Migration upgrades the option in pack configs only. A script passes it to `build()`, and
/// what the build then bundles depends on where the script runs and which config it loads.
pub(crate) fn removed_skip_warning(
    content: &str,
    is_tsdown_config: bool,
    is_vite_config: bool,
) -> Option<String> {
    if !content.contains(REMOVED_SKIP) {
        return None;
    }
    let is_pack_file = is_tsdown_config || imports_bundled_pack(content);
    if !is_pack_file && !is_vite_config {
        return None;
    }
    let grep = SupportLang::TypeScript.ast_grep(content);
    // Other parts of a Vite config, such as plugins, can have an option of this name.
    let options = if is_pack_file { vec![grep.root()] } else { pack_options(&grep.root()) };
    let found = options
        .iter()
        .flat_map(|node| node.dfs())
        .any(|node| node.kind() == "object" && find_property(&node, REMOVED_SKIP).is_some());
    found.then(|| {
        "Vite+ ignores skipNodeModulesBundle, so the build can bundle different packages than before. \
         Replace it with deps.neverBundle: \
         https://viteplus.dev/guide/migrate-rules#replace-skipnodemodulesbundle-by-hand"
            .to_owned()
    })
}

/// Every `pack` property, and the local constants it references.
fn pack_options<'a, D: Doc>(root: &Node<'a, D>) -> Vec<Node<'a, D>> {
    let mut options: Vec<_> = root
        .dfs()
        .filter(|node| node.kind() == "object")
        .filter_map(|object| find_property(&object, "pack"))
        .collect();
    let mut index = 0;
    while let Some(option) = options.get(index).cloned() {
        for reference in option.dfs().filter(|node| {
            matches!(node.kind().as_ref(), "identifier" | "shorthand_property_identifier")
        }) {
            let Some(mut value) = constant_initializer(&reference) else { continue };
            // `shared.deps` uses only this option of `shared`.
            if let Some(member) = reference.parent().and_then(|parent| parent.field("property"))
                && let Some(member_value) = property_value(&value, &member.text())
            {
                value = member_value;
            }
            if !options.iter().any(|known| known.range() == value.range()) {
                options.push(value);
            }
        }
        index += 1;
    }
    options
}

fn has_external_skip<D: Doc>(config: &Node<'_, D>) -> bool {
    if find_property(config, "external").is_none() {
        return false;
    }
    property_value(config, "skipNodeModulesBundle").is_some_and(|value| value.kind() == "true")
        || property_value(config, "deps").is_some_and(|deps| {
            deps.kind() == "object"
                && property_value(&deps, "skipNodeModulesBundle")
                    .is_some_and(|value| value.kind() == "true")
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

fn rewrite_dts_options<D: Doc>(options: &mut ObjectEditor<'_, D>) {
    if options
        .value("cjsReexport")
        .is_some_and(|value| matches!(value.kind().as_ref(), "true" | "false"))
    {
        options.remove("cjsReexport");
    }
    // The old plugin combined both aliases with dtsOnly. Don't pick one over another.
    let mut aliases = DTS_ONLY_ALIASES.into_iter().filter(|name| options.property(name).is_some());
    if let (Some(alias), None) = (aliases.next(), aliases.next()) {
        options.rename(alias, "dtsOnly");
    }

    let tsc = options.value("tsc");
    if options.property("tsc").is_some()
        && tsc.as_ref().is_none_or(|value| value.kind() != "object" || !can_edit_object(value))
    {
        return;
    }
    let mut moved = Vec::new();
    for name in TSC_OPTIONS {
        let Some(value) = options.value(name) else { continue };
        if tsc.as_ref().is_some_and(|tsc| find_property(tsc, name).is_some()) {
            continue;
        }
        // A false legacy value inherited tsconfig. An explicit tsc.incremental: false
        // disables it, so only move true and leave dynamic values for manual review.
        if name == "incremental" && value.kind() != "true" {
            if value.kind() == "false" {
                options.remove(name);
            }
            continue;
        }
        moved.push(format!("{name}: {}", value.text()));
        options.remove(name);
    }
    if !moved.is_empty() {
        if let Some(tsc) = tsc {
            let updated = edit_object(&tsc.text(), |nested| nested.additions.extend(moved));
            options.replace_value("tsc", updated);
        } else {
            options.additions.push(format!("tsc: {{ {} }}", moved.join(", ")));
        }
    }
}

// tsdown deep-merges each format into its base before reading deprecated options.
// Moving a key at only one level can turn an override into a conflict. Check both
// levels together, including overrides that inherit all of the base's options.
fn can_migrate_format<'a, D: Doc>(base: &Node<'a, D>, overrides: &Node<'a, D>) -> bool {
    let mut dts_only_key = None;
    for (config, other) in [(base, overrides), (overrides, base)] {
        if config.kind() != "object"
            || !can_edit_object(config)
            || find_property(config, "skipNodeModulesBundle").is_some()
        {
            return false;
        }
        // A format can override either half of the legacy CJS setting after the merge.
        if find_property(config, "cjsDefault").is_some()
            && ["cjsDefault", "dts", "outputOptions"]
                .iter()
                .any(|key| find_property(other, key).is_some())
        {
            return false;
        }
        if find_property(config, "deps").is_some() {
            let Some(deps) = property_value(config, "deps") else { return false };
            if deps.kind() != "object"
                || !can_edit_object(&deps)
                || find_property(&deps, "skipNodeModulesBundle").is_some()
                || [("external", "neverBundle"), ("noExternal", "alwaysBundle")].iter().any(
                    |(old, new)| {
                        find_property(&deps, new).is_some()
                            && [config, other].iter().any(|node| find_property(node, old).is_some())
                    },
                )
            {
                return false;
            }
        }
        if find_property(config, "dts").is_none() {
            continue;
        }
        let Some(dts) = property_value(config, "dts") else { return false };
        if matches!(dts.kind().as_ref(), "true" | "false" | "string") {
            continue;
        }
        if dts.kind() != "object" || !can_edit_object(&dts) {
            return false;
        }
        // Different aliases are ORed after the merge, unlike two values for the same key.
        for name in ["dtsOnly", "dtsInput", "emitDtsOnly"] {
            if find_property(&dts, name).is_some()
                && dts_only_key.replace(name).is_some_and(|old| old != name)
            {
                return false;
            }
        }
        let other_dts = property_value(other, "dts");
        if let Some(incremental) = property_value(&dts, "incremental") {
            // Dropping false in an override would restore an inherited true.
            if !matches!(incremental.kind().as_ref(), "true" | "false")
                || (incremental.kind() == "false"
                    && config.range() == overrides.range()
                    && other_dts
                        .as_ref()
                        .is_some_and(|options| find_property(options, "incremental").is_some()))
            {
                return false;
            }
        }
        if find_property(&dts, "tsc").is_some() {
            let Some(tsc) = property_value(&dts, "tsc") else { return false };
            if tsc.kind() != "object"
                || !can_edit_object(&tsc)
                || TSC_OPTIONS.iter().any(|name| {
                    find_property(&tsc, name).is_some()
                        && (find_property(&dts, name).is_some()
                            || other_dts
                                .as_ref()
                                .is_some_and(|other| find_property(other, name).is_some()))
                })
            {
                return false;
            }
        }
    }
    true
}

fn rewrite_options<D: Doc>(object: &Node<'_, D>, preserve_legacy_defaults: bool) -> Option<String> {
    let mut edits = Vec::new();
    let needs_migration = |config: &Node<'_, D>| {
        has_removed_options(config) || find_property(config, "cjsDefault").is_some()
    };
    if let Some(property) = find_property(object, "format")
        && any_format(object, needs_migration)
    {
        let format = property.field("value")?;
        if !matches!(format.kind().as_ref(), "array" | "string") {
            if format.kind() != "object" || !can_edit_object(&format) {
                return None;
            }
            for field in
                format.children().filter(|field| field.is_named() && field.kind() != "comment")
            {
                let overrides = field.field("value")?;
                if !can_migrate_format(object, &overrides) {
                    return None;
                }
                if needs_migration(&overrides) {
                    // Compatibility defaults belong to the base and are inherited.
                    edits
                        .push((overrides.range(), rewrite_single_config(&overrides.text(), false)));
                }
            }
        }
    }
    let source = apply_edits(&object.text(), edits, object.range().start);
    // Rolldown can retain the original static matcher while tsdown's deps
    // plugin handles neverBundle: true. Avoid overriding DTS-specific matchers
    // or user inputOptions; those combinations are reported for manual review.
    let source = if has_external_skip(object) {
        move_option(
            &source,
            "external",
            "inputOptions",
            "external",
            false,
            preserve_legacy_defaults,
        )
    } else {
        source
    };
    Some(rewrite_single_config(&source, preserve_legacy_defaults))
}

fn rewrite_cjs_default<D: Doc>(config: &mut ObjectEditor<'_, D>) {
    let Some(value) = config.value("cjsDefault") else { return };
    if value.kind() == "true" {
        config.remove("cjsDefault");
        return;
    }
    if value.kind() != "false" {
        return;
    }

    // Check both destinations before changing either. An omitted dts is inferred
    // from the project, so adding an object could turn declarations on.
    let Some(dts) = config.value("dts") else { return };
    let output = config.value("outputOptions");
    if config.property("outputOptions").is_some()
        && output.as_ref().is_none_or(|options| {
            options.kind() != "object"
                || !can_edit_object(options)
                || find_property(options, "exports").is_some()
        })
    {
        return;
    }
    match dts.kind().as_ref() {
        "false" => {}
        "true" => config.replace_value("dts", "{ cjsDefault: false }".to_owned()),
        "object" if can_edit_object(&dts) && find_property(&dts, "cjsDefault").is_none() => {
            config.replace_value(
                "dts",
                edit_object(&dts.text(), |options| {
                    options.additions.push("cjsDefault: false".to_owned());
                }),
            );
        }
        _ => return,
    }
    if let Some(output) = output {
        config.replace_value(
            "outputOptions",
            edit_object(&output.text(), |options| {
                options.additions.push("exports: 'named'".to_owned());
            }),
        );
    } else {
        config.additions.push("outputOptions: { exports: 'named' }".to_owned());
    }
    config.remove("cjsDefault");
}

fn rewrite_single_config(source: &str, preserve_legacy_defaults: bool) -> String {
    // First update nested namespaces; subsequent moves see the new keys and
    // cannot create duplicate deps/css objects or overwrite explicit settings.
    let source = edit_object(source, |config| {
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
                "dts" => rewrite_dts_options(options),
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
        rewrite_cjs_default(config);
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
        ("external", "deps", "neverBundle", false),
    ] {
        source = move_option(&source, old, group, new, boolean_only, preserve_legacy_defaults);
    }
    if preserve_legacy_defaults {
        edit_object(&source, |config| {
            config.set_default("deps", &format!("deps: {{ {RESOLVE_DEP_SUBPATH_DEFAULT} }}"));
        })
    } else {
        source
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
        // Both static skip forms have already been handled. A dynamic skip may
        // also need neverBundle, so don't claim that key for external.
        if old == "external"
            && group == "deps"
            && (config.property("skipNodeModulesBundle").is_some()
                || config
                    .value("deps")
                    .is_some_and(|deps| find_property(&deps, "skipNodeModulesBundle").is_some()))
        {
            return;
        }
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
        let replacement = if let Some(value) = value {
            format!("{new}: {}", value.text())
        } else if property.kind() == "method_definition"
            && !property.children().any(|child| matches!(child.kind().as_ref(), "get" | "set"))
        {
            let Some(name) = property.field("name") else { return };
            apply_edits(
                &property.text(),
                vec![(name.range(), new.to_owned())],
                property.range().start,
            )
        } else {
            return;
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
    fn migrates_external_without_overriding_dependency_rules() {
        for (option, expected) in [
            ("external: ['foo', /^virtual:/]", "neverBundle: ['foo', /^virtual:/]"),
            ("external", "neverBundle: external"),
            ("external(id) { return match(id); }", "neverBundle(id) { return match(id); }"),
        ] {
            let actual = migrate(&format!(
                "{{ {option}, noExternal: ['bar'], deps: {{ skipNodeModulesBundle: false }} }}"
            ));
            assert!(actual.contains(expected), "{actual}");
            assert!(actual.contains("alwaysBundle: ['bar']"), "{actual}");
            assert!(!actual.contains("skipNodeModulesBundle"), "{actual}");
            assert!(pack_config_warnings(&actual, false).is_empty());
        }
    }

    #[test]
    fn migrates_format_overrides_together_with_the_base() {
        let actual = migrate(
            r#"{
            external: ['a'], noExternal: ['x'], dts: { parallel: false, dtsInput: true },
            format: {
                esm: { external: ['b'], noExternal: ['y'], dts: { parallel: true, dtsInput: false } },
                cjs: {},
            },
        }"#,
        );
        for expected in [
            "neverBundle: ['a']",
            "neverBundle: ['b']",
            "alwaysBundle: ['x']",
            "alwaysBundle: ['y']",
            "tsc: { parallel: false }",
            "tsc: { parallel: true }",
            "dtsOnly: true",
            "dtsOnly: false",
            "cjs: {}",
        ] {
            assert!(actual.contains(expected), "missing {expected}: {actual}");
        }
        assert_eq!(actual.matches("resolveDepSubpath: true").count(), 1, "{actual}");
        assert!(pack_config_warnings(&actual, false).is_empty());

        let input = "export default { format: { esm: { dts: { emitDtsOnly: true } }, cjs: { external: ['foo'] } } };";
        let actual = rewrite_pack_config(input, true, false);
        assert!(actual.contains("dtsOnly: true"), "{actual}");
        assert!(actual.contains("neverBundle: ['foo']"), "{actual}");
        assert_eq!(rewrite_pack_config(&actual, true, false), actual);
    }

    #[test]
    fn preserves_ambiguous_format_overrides_without_partially_migrating_the_base() {
        for config in [
            "external: ['a'], format: elsewhere",
            "external: ['a'], format: { esm: elsewhere }",
            "external: ['a'], format: { esm: { ...shared } }",
            "external: ['a'], format: { esm: { deps: { neverBundle: ['b'] } } }",
            "deps: { alwaysBundle: ['a'] }, format: { esm: { noExternal: ['b'] } }",
            "dts: { parallel: false }, format: { esm: { dts: { tsc: { parallel: true } } } }",
            "dts: { incremental: true }, format: { esm: { dts: { incremental: false } } }",
            "dts: { dtsInput: true }, format: { esm: { dts: { emitDtsOnly: false } } }",
            "dts: { dtsOnly: false }, format: { esm: { dts: { dtsInput: true } } }",
            "format: { esm: { ...common, dts: { parallel: true } } }",
        ] {
            let input = format!("export default {{ pack: {{ {config} }} }};");
            assert_eq!(rewrite_pack_config(&input, false, true), input);
            assert_eq!(pack_config_warnings(&input, false), [REMOVED_OPTIONS_WARNING]);
        }
    }

    #[test]
    fn migrates_cjs_default_without_enabling_declarations() {
        let actual = migrate("{ format: 'cjs', cjsDefault: true, dts: { cjsDefault: false } }");
        assert_eq!(actual.matches("cjsDefault").count(), 1);
        assert!(actual.contains("dts: { cjsDefault: false }"));
        assert!(!actual.contains("outputOptions"));
        assert!(pack_config_warnings(&actual, false).is_empty());

        for (options, expected) in [
            ("cjsDefault: false, dts: false", "dts: false"),
            ("cjsDefault: false, dts: true", "dts: { cjsDefault: false }"),
            ("cjsDefault: false, dts: { parallel: true }", "tsc: { parallel: true }"),
            ("format: { cjs: { cjsDefault: false, dts: true } }", "dts: { cjsDefault: false }"),
            ("cjsDefault: false, dts: true, outputOptions: { sourcemap: true }", "sourcemap: true"),
        ] {
            let actual = migrate(&format!("{{ {options} }}"));
            assert!(actual.contains("exports: 'named'"), "{actual}");
            assert!(actual.contains(expected), "{actual}");
            assert_eq!(
                actual.matches("cjsDefault: false").count(),
                usize::from(expected != "dts: false")
            );
            assert!(pack_config_warnings(&actual, false).is_empty(), "{actual}");
        }
    }

    #[test]
    fn ambiguous_cjs_default_keeps_both_output_and_declarations() {
        for options in [
            "cjsDefault: false",
            "cjsDefault: dynamic, dts: true",
            "cjsDefault: false, dts: condition",
            "cjsDefault: false, dts: { ...shared }",
            "cjsDefault: false, dts: { cjsDefault: true }",
            "cjsDefault: false, dts: true, outputOptions: { exports: 'auto' }",
            "cjsDefault: false, dts: true, outputOptions: () => ({})",
            "cjsDefault: false, dts: true, outputOptions() {}",
            "cjsDefault: false, dts: true, format: { cjs: { cjsDefault: true } }",
            "cjsDefault: false, dts: true, format: { cjs: { dts: false } }",
            "outputOptions: { exports: 'auto' }, format: { cjs: { cjsDefault: false, dts: true } }",
        ] {
            let input = format!("export default {{ {options} }};");
            assert_eq!(rewrite_pack_config(&input, true, false), input);
            assert_eq!(pack_config_warnings(&input, true), [CJS_DEFAULT_WARNING]);
        }
    }

    #[test]
    fn migrates_declaration_options_and_preserves_tsconfig_inheritance() {
        for alias in DTS_ONLY_ALIASES {
            let actual = migrate(&format!(
                "{{ dts: {{ {alias}: true, build: true, incremental: false, parallel: true, eager: false, newContext: true, vue: {{ extensions: ['.vue'] }}, tsc: {{ custom: true }} }} }}"
            ));
            assert!(actual.contains("dtsOnly: true"), "{actual}");
            assert!(actual.contains("tsc: { build: true, parallel: true, eager: false, newContext: true, vue: { extensions: ['.vue'] }, custom: true }"), "{actual}");
            assert!(!actual.contains("incremental"), "{actual}");
            assert!(pack_config_warnings(&actual, false).is_empty());
        }
        let input = "export default [{ dts: { incremental: true, vue } }, { dts: { incremental: false } }];";
        let actual = rewrite_pack_config(input, true, false);
        assert!(actual.contains("tsc: { incremental: true, vue: vue }"), "{actual}");
        assert_eq!(actual.matches("tsc:").count(), 1, "{actual}");
        assert_eq!(rewrite_pack_config(&actual, true, false), actual);
    }

    #[test]
    fn leaves_ambiguous_removed_options_for_manual_review() {
        for options in [
            "external: ['foo'], deps: { neverBundle: ['bar'] }",
            "external: ['foo'], deps: customDeps",
            "external: ['foo'], skipNodeModulesBundle: skip",
            "external: ['foo'], deps: { skipNodeModulesBundle: skip }",
            "dts: { dtsInput: true, emitDtsOnly: false }",
            "dts: { emitDtsOnly: true, dtsOnly: false }",
            "dts: { incremental: useCache }",
            "dts: { build: true, tsc: { build: false } }",
            "dts: { vue: true, tsc: { ...shared } }",
            "dts: { parallel: true, tsc: shared }",
            "dts: { ...defaults, dtsInput: true }",
        ] {
            let input = format!("export default {{ pack: {{ {options} }} }};");
            assert_eq!(rewrite_pack_config(&input, false, false), input);
            assert_eq!(pack_config_warnings(&input, false), [REMOVED_OPTIONS_WARNING]);
        }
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
            let actual = rewrite_pack_config(input, false, false);
            assert!(pack_config_warnings(&actual, false).is_empty());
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
    fn migrates_direct_pack_callback_results_only() {
        for config in [
            "pack: () => ({ external: ['peer'] })",
            "pack: async () => [{ external: ['peer'] } as PackConfig]",
            "pack: function () { return { external: ['peer'] }; }",
            "async pack() { return [{ external: ['peer'] }]; }",
            "pack: defineConfig({ external: ['peer'] })",
            "pack: defineConfig(() => ({ external: ['peer'] }))",
        ] {
            let input = format!("export default {{ {config} }};");
            let actual = rewrite_pack_config(&input, false, false);
            assert!(actual.contains("neverBundle: ['peer']"), "{actual}");
            assert_eq!(rewrite_pack_config(&actual, false, false), actual);
        }
        for config in [
            "pack: () => () => ({ external: ['plugin'] })",
            "pack: () => ({ plugins: [{ config() { return { external: ['plugin'] }; } }] })",
            "pack: (flags = { external: ['plugin'] }) => flags",
            "pack: wrap({ external: ['plugin'] })",
            "pack: defineConfig({}, { external: ['plugin'] })",
            "plugins: [{ pack() { return { external: ['plugin'] }; } }]",
        ] {
            let input = format!("export default {{ {config} }};");
            assert_eq!(rewrite_pack_config(&input, false, false), input);
        }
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
}
