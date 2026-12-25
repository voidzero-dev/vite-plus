use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    ops::Range,
    path::Path,
    sync::LazyLock,
};

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use regex::Regex;
use vp_error::Error;

use crate::ast_grep;

/// Result of merging JSON config into vite config
#[derive(Debug)]
pub struct MergeResult {
    /// The updated vite config content
    pub content: String,
    /// Whether any changes were made
    pub updated: bool,
}

/// Merge a JSON configuration file into vite.config.ts or vite.config.js
///
/// This function reads a JSON configuration file and merges it into the vite
/// configuration file by adding a section with the specified key to the config.
///
/// Note: TypeScript parser is used for both .ts and .js files since TypeScript
/// syntax is a superset of JavaScript.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `json_config_path` - Path to the JSON config file (e.g., .oxlintrc.json, .oxfmtrc.json)
/// * `config_key` - The key to use in the vite config (e.g., "lint", "fmt")
/// * `allow_override` - Merge even if [`is_config_key_overridden`], for a caller that moves the
///   block afterwards
///
/// # Returns
///
/// Returns a `MergeResult` containing:
/// - `content`: The updated vite config content
/// - `updated`: Whether any changes were made
///
/// # Example
///
/// ```ignore
/// use std::path::Path;
/// use vp_migration::merge_json_config;
///
/// // Merge oxlint config with "lint" key
/// let result = merge_json_config(
///     Path::new("vite.config.ts"),
///     Path::new(".oxlintrc"),
///     "lint",
///     false,
/// )?;
/// // Merge oxfmt config with "fmt" key
/// let result = merge_json_config(
///     Path::new("vite.config.ts"),
///     Path::new(".oxfmtrc.json"),
///     "fmt",
///     false,
/// )?;
///
/// if result.updated {
///     std::fs::write("vite.config.ts", &result.content)?;
/// }
/// ```
pub fn merge_json_config(
    vite_config_path: &Path,
    json_config_path: &Path,
    config_key: &str,
    allow_override: bool,
) -> Result<MergeResult, Error> {
    // Read the vite config file
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;
    if !allow_override && is_config_key_overridden(&vite_config_content, config_key)? {
        return Ok(MergeResult { content: vite_config_content, updated: false });
    }

    // Read the JSON/JSONC config file directly
    // JSON/JSONC content is valid JS (comments are valid in JS too)
    let js_config = std::fs::read_to_string(json_config_path)?;

    // Merge the config
    merge_json_config_content(&vite_config_content, &js_config, config_key)
}

/// Prepend the JSON config under `config_key` in each supported Vite config object.
fn merge_json_config_content(
    vite_config_content: &str,
    ts_config: &str,
    config_key: &str,
) -> Result<MergeResult, Error> {
    let mut config = strip_schema_property(ts_config);
    let trimmed = config.trim_end();
    let value_end = value_end_before_line_comments(trimmed).unwrap_or(trimmed.len());
    config.to_mut().insert(value_end, ',');
    // A branch the merge rules cannot rewrite would silently lose the merged config.
    prepend_config_property(vite_config_content, config_key, &config, true)
}

/// Insert `config_key` as the first property of each Vite config object. `value` ends with the
/// comma of the property and can have a line comment after it.
///
/// The insertion keeps the source text of the other properties. A replacement of the whole object
/// would indent it again, which changes the lines of a template literal.
fn prepend_config_property(
    content: &str,
    config_key: &str,
    value: &str,
    require_all_returns: bool,
) -> Result<MergeResult, Error> {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let root = grep.root();
    let unused = unused_declaration_ranges(&root);
    let configs = find_config_objects(&root, &unused)?;
    let mut content = content.to_owned();
    if configs.is_empty() || (require_all_returns && has_unsupported_direct_return(&root, &unused))
    {
        return Ok(MergeResult { content, updated: false });
    }

    let mut edits: Vec<_> = configs
        .iter()
        .flat_map(|config| property_insertion(&content, config, config_key, value))
        .collect();
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    for (range, replacement) in edits {
        content.replace_range(range, &replacement);
    }
    Ok(MergeResult { content, updated: true })
}

/// Find the Vite config objects that `MERGE_CONFIG_RULES` describe: object literals, and the
/// variables of `return config` statements.
fn find_config_objects<'a, D: Doc>(
    root: &Node<'a, D>,
    unused: &[Range<usize>],
) -> Result<Vec<Node<'a, D>>, Error> {
    let mut configs = Vec::new();
    for rule in &ast_grep::load_rules(MERGE_CONFIG_RULES)? {
        for node in root.find_all(&rule.matcher) {
            // The first object is the config. Only `return config` has none.
            let config = node
                .dfs()
                .find(|child| child.kind() == "object")
                .or_else(|| node.children().find(|child| child.kind() == "identifier"));
            configs.extend(config.filter(|config| !range_in_any(&config.range(), unused)));
        }
    }
    // A config inside another one, such as a `test.projects` entry, is not a Vite+ config.
    let ranges: Vec<_> = configs.iter().map(Node::range).collect();
    configs.retain(|config| {
        let range = config.range();
        !ranges
            .iter()
            .any(|outer| *outer != range && range_in_any(&range, std::slice::from_ref(outer)))
            && !config.ancestors().any(|ancestor| {
                ancestor.kind() == "pair"
                    && ancestor.field("key").is_some_and(|key| pair_key_matches(&key, "projects"))
            })
    });
    Ok(configs)
}

/// The edits that put `config_key` first in `config`: an object literal, or the variable of a
/// `return config` statement, which becomes `return { ..., ...config }`.
fn property_insertion<D: Doc>(
    content: &str,
    config: &Node<'_, D>,
    config_key: &str,
    value: &str,
) -> Vec<(Range<usize>, String)> {
    let line_start = content[..config.range().start].rfind('\n').map_or(0, |index| index + 1);
    let line = &content[line_start..];
    let outer = &line[..line.len() - line.trim_start_matches([' ', '\t']).len()];
    let inner = format!("{outer}  ");
    let property = |indent: &str| {
        let lines: Vec<_> = value.trim_end().lines().collect();
        format!("{config_key}: {}", lines.join(&format!("\n{indent}")))
    };

    let children: Vec<_> = config.children().collect();
    let [open, middle @ .., close] = children.as_slice() else {
        let variable = config.text();
        let object = format!("{{\n{inner}{}\n{inner}...{variable},\n{outer}}}", property(&inner));
        return vec![(config.range(), object)];
    };
    let (Some(first), Some(last)) = (middle.first(), middle.last()) else {
        let object = format!("\n{inner}{}\n{outer}", property(&inner));
        return vec![(open.range().end..close.range().start, object)];
    };

    let before = open.range().end..first.range().start;
    if let Some((_, indent)) = content[before.clone()].rsplit_once('\n') {
        return vec![(before.end..before.end, format!("{}\n{indent}", property(indent)))];
    }
    let mut edits = vec![(before, format!("\n{inner}{}\n{inner}", property(&inner)))];
    let after = last.range().end..close.range().start;
    if !content[after.clone()].contains('\n') {
        edits.push((after, format!("\n{outer}")));
    }
    edits
}

/// Set the value of a top-level config key in vite.config.ts/js (upsert).
///
/// Unlike [`merge_json_config`], which *prepends* a new key (and duplicates it
/// when the key already exists), this function targets only **direct** config
/// objects — `defineConfig({...})`, `defineConfig(() => ({...}))`, direct
/// `return {...}` in a `defineConfig` callback, `export default {...}`, and
/// the `satisfies` variants. In each such object it replaces the value of an
/// existing `config_key` (pair or shorthand property) or inserts the key when
/// absent. Objects nested deeper (e.g. a plugin's `config()` return) are never
/// touched, and unrecognized shapes (`module.exports`, `return someVar`)
/// report `updated: false` so the caller can surface the failure instead of
/// writing a key that is dead at runtime.
///
/// This is intended for the case where the JS side wants to write back a fully
/// recomputed key (e.g. regenerate `create:`) and must not corrupt anything
/// else in the file.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `json_config_path` - Path to the JSON config file whose contents become the new value
/// * `config_key` - The top-level key whose value should be set
///
/// # Returns
///
/// Returns a `MergeResult`. `updated` is `true` only when at least one direct
/// config object was found and updated; otherwise the original content is
/// returned unchanged.
pub fn upsert_json_config(
    vite_config_path: &Path,
    json_config_path: &Path,
    config_key: &str,
) -> Result<MergeResult, Error> {
    // Read the vite config file
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;

    // Read the JSON/JSONC config file directly
    // JSON/JSONC content is valid JS (comments are valid in JS too)
    let js_config = std::fs::read_to_string(json_config_path)?;

    upsert_json_config_content(&vite_config_content, &js_config, config_key)
}

/// Set `config_key` to `ts_config` in every direct config object (see
/// [`upsert_json_config`]). Splices are raw byte-range edits; the JS caller is
/// expected to reformat afterwards, so indentation is not handled here.
fn upsert_json_config_content(
    vite_config_content: &str,
    ts_config: &str,
    config_key: &str,
) -> Result<MergeResult, Error> {
    // Strip "$schema" property — it's a JSON Schema annotation not valid in the config type.
    let mut ts_config = strip_schema_property(ts_config);
    if !ts_config.ends_with('\n') && value_end_before_line_comments(&ts_config).is_some() {
        ts_config.to_mut().push('\n');
    }

    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();

    // Byte-range edits: (start, end, replacement). An empty range is an insert.
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    // Direct config objects, keyed by range start, with whether the key exists.
    let mut direct_objects: Vec<(usize, bool)> = Vec::new();

    for node in root.dfs() {
        match node.kind().as_ref() {
            "object" => {
                if is_direct_recognized_config_object(&node) {
                    direct_objects.push((node.range().start, false));
                }
            }
            "pair" => {
                let Some(key_node) = node.field("key") else { continue };
                if !pair_key_matches(&key_node, config_key) {
                    continue;
                }
                let Some(parent_object) = node.parent() else { continue };
                if !mark_direct_object_keyed(&mut direct_objects, &parent_object) {
                    continue;
                }
                let Some(value_node) = node.field("value") else { continue };
                let range = value_node.range();
                edits.push((range.start, range.end, ts_config.to_string()));
            }
            // `{ create }` shorthand: replace the whole identifier with a pair.
            // The caller already evaluated the config, so the recomputed value
            // is the runtime value the shorthand variable held.
            "shorthand_property_identifier" => {
                if node.text() != config_key {
                    continue;
                }
                let Some(parent_object) = node.parent() else { continue };
                if !mark_direct_object_keyed(&mut direct_objects, &parent_object) {
                    continue;
                }
                let range = node.range();
                edits.push((range.start, range.end, format!("{config_key}: {ts_config}")));
            }
            _ => {}
        }
    }

    // Insert the key into direct config objects that do not have it.
    for (object_start, has_key) in &direct_objects {
        if !has_key {
            edits.push((
                object_start + 1,
                object_start + 1,
                format!(" {config_key}: {ts_config},"),
            ));
        }
    }

    if edits.is_empty() {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    edits.sort_by_key(|(start, _, _)| std::cmp::Reverse(*start));
    let mut content = vite_config_content.to_owned();
    for (start, end, replacement) in edits {
        content.replace_range(start..end, &replacement);
    }

    Ok(MergeResult { content, updated: true })
}

/// If `parent_object` is a tracked direct config object, mark it as already
/// containing the key and return `true`; otherwise return `false`.
fn mark_direct_object_keyed<D: Doc>(
    direct_objects: &mut [(usize, bool)],
    parent_object: &Node<'_, D>,
) -> bool {
    if parent_object.kind() != "object" {
        return false;
    }
    let start = parent_object.range().start;
    for entry in direct_objects.iter_mut() {
        if entry.0 == start {
            entry.1 = true;
            return true;
        }
    }
    false
}

fn value_end_before_line_comments(config: &str) -> Option<usize> {
    if !config.lines().next_back()?.contains("//") {
        return None;
    }
    const PREFIX: &str = "export default ";
    let source = format!("{PREFIX}{config}");
    let grep = SupportLang::TypeScript.ast_grep(&source);
    let last = grep.root().dfs().last()?;
    if last.kind() != "comment" || !last.text().starts_with("//") {
        return None;
    }
    let value = grep.root().child(0)?.field("value")?;
    Some(value.range().end - PREFIX.len())
}

/// Regex to match `"$schema": "..."` lines (with optional trailing comma).
static RE_SCHEMA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)^\s*"\$schema"\s*:\s*"[^"]*"\s*,?\s*\n"#).unwrap());

/// Strip the `"$schema"` property from a JSON/JSONC config string.
///
/// JSON config files (`.oxlintrc.json`, `.oxfmtrc.json`) often contain a
/// `"$schema"` annotation that is meaningful only for editor validation.
/// When the JSON content is embedded into `vite.config.ts`, the `$schema`
/// property causes a TypeScript type error because it is not part of
/// `OxlintConfig` / `OxfmtConfig`.
fn strip_schema_property(config: &str) -> Cow<'_, str> {
    RE_SCHEMA.replace_all(config, "")
}

/// Check whether the default export of the Vite config already sets the top-level `config_key`.
///
/// Covers the shapes that the merger understands (see `MERGE_CONFIG_RULES`): `defineConfig({...})`,
/// `defineConfig((p) => ({...}))`, `return {...}` and `return config` inside a `defineConfig`
/// callback, `export default {...}`, and the `satisfies` export variant.
///
/// The key can be a `key: value` pair or a `{ key }` shorthand property (e.g. a template wiring in
/// tooling config with `fmt,` / `lint,`). Comments, string occurrences, nested keys (e.g.
/// `plugins: [{ fmt: ... }]`), and declarations that the default export does not use are ignored.
/// For a key that a spread or `return config` supplies, see [`is_config_key_overridden`].
pub fn has_config_key(vite_config_content: &str, config_key: &str) -> Result<bool, Error> {
    if !vite_config_content.contains(config_key) {
        return Ok(false);
    }
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();
    let unused = unused_declaration_ranges(&root);
    Ok(root.dfs().any(|node| {
        node.kind() == "object"
            && is_recognized_config_object(&node)
            && node.children().any(|property| property_sets_key(&property, config_key))
            && !range_in_any(&node.range(), &unused)
    }))
}

/// Check whether a later value replaces the `config_key` block that [`merge_json_config`] adds.
///
/// This is `true` if every returned config is a variable of this file that sets the key, or spreads
/// one after its own `config_key` property. The value of a function call, an import, a reassigned
/// variable, or a condition with a branch that does not set the key is not known to set it.
pub fn is_config_key_overridden(
    vite_config_content: &str,
    config_key: &str,
) -> Result<bool, Error> {
    if !vite_config_content.contains(config_key) {
        return Ok(false);
    }
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();
    let unused = unused_declaration_ranges(&root);
    let configs = find_config_objects(&root, &unused)?;
    Ok(!configs.is_empty()
        && !has_unsupported_direct_return(&root, &unused)
        && configs.iter().all(|config| {
            if config.kind() != "object" {
                return sets_key(config, config_key, &mut BTreeSet::new());
            }
            let properties: Vec<_> = config.children().collect();
            properties
                .iter()
                .rev()
                .take_while(|property| !property_sets_key(property, config_key))
                .any(|property| spread_sets_key(property, config_key, &mut BTreeSet::new()))
        }))
}

/// Match both `key: value` pairs and `{ key }` shorthand properties. A custom template that wires
/// tooling config in via shorthand (`fmt,` / `lint,`) still declares the key, so it must not get a
/// duplicate inline key injected by `vp create` / `vp lint --init`. See #1836.
fn property_sets_key<D: Doc>(property: &Node<'_, D>, config_key: &str) -> bool {
    match property.kind().as_ref() {
        "pair" => property.field("key").is_some_and(|key| pair_key_matches(&key, config_key)),
        "shorthand_property_identifier" => property.text() == config_key,
        _ => false,
    }
}

/// Whether `value` is an object that always sets `config_key`, directly or through a spread.
/// Follows the variables of this file. `visited` stops at a variable that refers to itself.
fn sets_key<D: Doc>(value: &Node<'_, D>, config_key: &str, visited: &mut BTreeSet<usize>) -> bool {
    match value.kind().as_ref() {
        "object" => value.children().any(|property| {
            property_sets_key(&property, config_key)
                || spread_sets_key(&property, config_key, visited)
        }),
        "parenthesized_expression"
        | "as_expression"
        | "satisfies_expression"
        | "type_assertion"
        | "non_null_expression" => {
            value.children().any(|child| sets_key(&child, config_key, visited))
        }
        "ternary_expression" => ["consequence", "alternative"].iter().all(|branch| {
            value.field(branch).is_some_and(|branch| sets_key(&branch, config_key, visited))
        }),
        "call_expression" if is_define_config_call(value) => value
            .field("arguments")
            .is_some_and(|list| list.children().any(|child| sets_key(&child, config_key, visited))),
        "identifier" => variable_value(value).is_some_and(|value| {
            let start = value.range().start;
            let sets_key = visited.insert(start) && sets_key(&value, config_key, visited);
            visited.remove(&start);
            sets_key
        }),
        _ => false,
    }
}

fn spread_sets_key<D: Doc>(
    property: &Node<'_, D>,
    config_key: &str,
    visited: &mut BTreeSet<usize>,
) -> bool {
    property.kind() == "spread_element"
        && property.children().any(|child| sets_key(&child, config_key, visited))
}

/// The value of the variable that `identifier` refers to, if this file declares it and assigns no
/// other value.
fn variable_value<'a, D: Doc>(identifier: &Node<'a, D>) -> Option<Node<'a, D>> {
    let name = identifier.text();
    for scope in identifier.ancestors() {
        if matches!(
            scope.kind().as_ref(),
            "program" | "statement_block" | "switch_case" | "switch_default"
        ) && let Some(declaration) = scope
            .children()
            .map(|statement| statement.field("declaration").unwrap_or(statement))
            .find(|declaration| decl_binds_name(declaration, &name))
        {
            let assigns_name = |node: Node<'_, D>| {
                matches!(node.kind().as_ref(), "assignment_expression" | "for_in_statement")
                    && node.field("left").is_some_and(|left| pattern_binds_name(&left, &name))
            };
            let is_const = declaration.field("kind").is_some_and(|kind| kind.text() == "const");
            if !is_const && identifier.ancestors().last()?.dfs().any(assigns_name) {
                return None;
            }
            return declaration
                .children()
                .find(|child| child.field("name").is_some_and(|n| n.text() == name))?
                .field("value");
        }
        if scope_binds_name(&scope, identifier, &name) {
            return None;
        }
    }
    None
}

/// Remove a top-level key from each recognized Vite config object.
///
/// Unrecognized config shapes are left untouched. The returned content may
/// retain whitespace where the property was removed; callers format generated
/// configs after migration.
pub fn remove_config_key(
    vite_config_content: &str,
    config_key: &str,
) -> Result<MergeResult, Error> {
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();
    let mut edits = Vec::new();

    for node in root.dfs() {
        let matches_key = match node.kind().as_ref() {
            "pair" => node.field("key").is_some_and(|key| pair_key_matches(&key, config_key)),
            "shorthand_property_identifier" => node.text() == config_key,
            _ => continue,
        };
        if !matches_key {
            continue;
        }
        let Some(parent_object) = node.parent() else { continue };
        if parent_object.kind() != "object" || !is_direct_recognized_config_object(&parent_object) {
            continue;
        }

        let range = node.range();
        edits.push((range.start, range.end));
        if let Some(next) = node.next_all().find(|sibling| sibling.kind() != "comment")
            && next.kind() == ","
        {
            let comma = next.range();
            edits.push((comma.start, comma.end));
        }
    }

    edits.sort_by_key(|(start, _)| std::cmp::Reverse(*start));
    let updated = !edits.is_empty();
    let mut content = vite_config_content.to_owned();
    for (start, end) in edits {
        content.replace_range(start..end, "");
    }

    Ok(MergeResult { content, updated })
}

/// Wrap safe inline Vite plugin arrays with `lazyPlugins(() => [...])`.
///
/// This transform is intentionally conservative: it only touches direct
/// `plugins: [...]` pairs inside recognized Vite config objects and skips
/// CommonJS configs rather than injecting ESM imports into them.
pub fn wrap_lazy_plugins(vite_config_path: &Path) -> Result<MergeResult, Error> {
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;
    wrap_lazy_plugins_content(&vite_config_content, Some(vite_config_path))
}

fn wrap_lazy_plugins_content(
    vite_config_content: &str,
    vite_config_path: Option<&Path>,
) -> Result<MergeResult, Error> {
    if is_commonjs_config(vite_config_content, vite_config_path)
        || has_conflicting_lazy_plugins_binding(vite_config_content)
    {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();
    let mut replacements = Vec::new();

    for node in root.dfs() {
        if node.kind() != "pair" {
            continue;
        }
        let Some(key_node) = node.field("key") else { continue };
        if !pair_key_matches(&key_node, "plugins") {
            continue;
        }
        let Some(parent_object) = node.parent() else { continue };
        if parent_object.kind() != "object" {
            continue;
        }
        if !is_direct_recognized_config_object(&parent_object) {
            continue;
        }
        let Some(value_node) = node.field("value") else { continue };
        if value_node.kind() != "array" {
            continue;
        }

        let callback = if node_has_descendant_kind(&value_node, "await_expression") {
            "async () =>"
        } else {
            "() =>"
        };
        let range = value_node.range();
        replacements.push((
            range.start,
            range.end,
            format!("lazyPlugins({callback} {})", value_node.text()),
        ));
    }

    if replacements.is_empty() {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    replacements.sort_by_key(|(start, _, _)| std::cmp::Reverse(*start));
    let mut content = vite_config_content.to_owned();
    for (start, end, replacement) in replacements {
        content.replace_range(start..end, &replacement);
    }
    content = ensure_lazy_plugins_import(&content);

    Ok(MergeResult { content, updated: true })
}

pub(crate) fn pair_key_matches<D: Doc>(key_node: &Node<'_, D>, config_key: &str) -> bool {
    let text = key_node.text();
    match key_node.kind().as_ref() {
        "property_identifier" => text == config_key,
        "string" => text.trim_matches(|c| c == '"' || c == '\'' || c == '`') == config_key,
        _ => false,
    }
}

/// Make declaration-generator selection explicit for tsdown 0.23.
/// Only inspect config objects, leaving plugin options and computed values alone.
pub(crate) fn rewrite_pack_dts_generators(content: &str, standalone: bool) -> String {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let root = grep.root();
    let mut edits = Vec::new();
    for node in root.dfs() {
        if node.kind() != "pair"
            || !node.field("key").is_some_and(|key| pair_key_matches(&key, "dts"))
        {
            continue;
        }
        let Some(config) = node.parent() else { continue };
        if !crate::pack_config::is_pack_object(&config, standalone)
            || !crate::pack_config::can_edit_object(&config)
            || crate::pack_config::external_skip_needs_manual_migration(&config)
        {
            continue;
        }
        let Some(options) = node.field("value").filter(|value| value.kind() == "object") else {
            continue;
        };
        if !crate::pack_config::can_edit_object(&options) {
            continue;
        }
        let children: Vec<_> = options.children().collect();
        // A spread, computed key, or dynamic selector can affect precedence.
        if children.iter().any(|child| {
            child.kind() == "spread_element"
                || child.kind() == "method_definition"
                || child.kind() == "shorthand_property_identifier"
                    && matches!(child.text().as_ref(), "tsgo" | "oxc")
                || child.field("key").is_some_and(|key| key.kind() == "computed_property_name")
                || (child.field("key").is_some_and(|key| {
                    pair_key_matches(&key, "tsgo") || pair_key_matches(&key, "oxc")
                }) && child.field("value").is_some_and(|value| {
                    !matches!(value.kind().as_ref(), "true" | "false" | "object")
                }))
        }) {
            continue;
        }
        let has_generator = children.iter().any(|child| {
            child.field("key").is_some_and(|key| pair_key_matches(&key, "generator"))
                || child.kind() == "shorthand_property_identifier" && child.text() == "generator"
        });
        let mut generator = None;
        let mut boolean_options = Vec::new();
        for (index, child) in children.iter().enumerate() {
            let Some(key) = child.field("key") else { continue };
            let name = if pair_key_matches(&key, "tsgo") {
                "tsgo"
            } else if pair_key_matches(&key, "oxc") {
                "oxc"
            } else {
                continue;
            };
            let Some(value) = child.field("value") else { continue };
            if !matches!(value.kind().as_ref(), "true" | "false" | "object") {
                continue;
            }
            if value.kind() != "false" && (generator.is_none() || name == "tsgo") {
                generator = Some((index, name));
            }
            if value.kind() != "object" {
                boolean_options.push(index);
            }
        }
        if !has_generator
            && let Some((index, name)) = generator
            && children[index].field("value").is_some_and(|value| value.kind() == "object")
        {
            let start = options.range().start + 1;
            edits.push((start..start, format!(" generator: '{name}',")));
        }
        for index in boolean_options {
            let child = &children[index];
            if !has_generator
                && let Some((selected, name)) = generator
                && selected == index
            {
                if let (Some(key), Some(value)) = (child.field("key"), child.field("value")) {
                    edits.push((key.range(), "generator".to_owned()));
                    edits.push((value.range(), format!("'{name}'")));
                }
                continue;
            }
            edits.push((child.range(), crate::pack_config::property_comments(child)));
            if let Some(comma) = children[index + 1..].iter().find(|n| n.kind() != "comment")
                && comma.kind() == ","
            {
                edits.push((comma.range(), String::new()));
            }
        }
    }
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    let mut result = content.to_owned();
    for (range, replacement) in edits {
        result.replace_range(range, &replacement);
    }
    result
}

fn is_commonjs_config(content: &str, path: Option<&Path>) -> bool {
    if path.is_some_and(|p| {
        p.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| matches!(ext, "cjs" | "cts"))
    }) {
        return true;
    }
    content.contains("module.exports") || RE_REQUIRE_CALL.is_match(content)
}

static RE_REQUIRE_CALL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\brequire\s*\("#).unwrap());

static RE_LOCAL_LAZY_PLUGINS_BINDING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?m)^\s*(?:export\s+(?:default\s+)?)?(?:(?:const|let|var|class)\s+lazyPlugins\b|(?:async\s+)?function\s+lazyPlugins\b)"#,
    )
    .unwrap()
});

static RE_DESTRUCTURED_LAZY_PLUGINS_BINDING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?ms)^\s*(?:export\s+)?(?:const|let|var)\s+[\{\[][^;]*\blazyPlugins\b[^;]*[\}\]]\s*="#,
    )
    .unwrap()
});

static RE_MULTI_DECLARATOR_LAZY_PLUGINS_BINDING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?ms)^\s*(?:export\s+)?(?:const|let|var)\s+[^;]*,\s*lazyPlugins\b"#).unwrap()
});

fn has_conflicting_lazy_plugins_binding(content: &str) -> bool {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let root = grep.root();

    for node in root.dfs() {
        if node.kind() != "import_statement" {
            continue;
        }
        let text = node.text();
        if imports_from_vite_plus(&text) {
            continue;
        }
        if import_binds_lazy_plugins(&text) {
            return true;
        }
    }

    RE_LOCAL_LAZY_PLUGINS_BINDING.is_match(content)
        || RE_DESTRUCTURED_LAZY_PLUGINS_BINDING.is_match(content)
        || RE_MULTI_DECLARATOR_LAZY_PLUGINS_BINDING.is_match(content)
}

fn import_binds_lazy_plugins(import_statement: &str) -> bool {
    let statement = strip_import_comments(import_statement);
    if RE_DEFAULT_LAZY_PLUGINS_IMPORT.is_match(&statement)
        || RE_NAMESPACE_LAZY_PLUGINS_IMPORT.is_match(&statement)
    {
        return true;
    }

    let Some(open_brace) = statement.find('{') else { return false };
    let Some(close_brace) = statement.rfind('}') else { return false };
    statement[open_brace + 1..close_brace].split(',').any(|specifier| {
        let specifier = specifier.trim();
        specifier == "lazyPlugins" || specifier.ends_with(" as lazyPlugins")
    })
}

static RE_DEFAULT_LAZY_PLUGINS_IMPORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\s*import\s+lazyPlugins\b"#).unwrap());

static RE_NAMESPACE_LAZY_PLUGINS_IMPORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\s*import\s+\*\s+as\s+lazyPlugins\b"#).unwrap());

/// A **direct** config object: the object literal that *is* the config —
/// `defineConfig({...})`'s argument, an `export default {...}`, a
/// `defineConfig` arrow body, or a direct `return` in a `defineConfig`
/// callback. Parentheses and type wrappers around the object and the callback
/// are transparent. Unlike [`is_recognized_config_object`], returns inside
/// nested functions (e.g. an inline plugin's `config()` hook) do NOT match, so
/// destructive edits never touch them. Used by transforms that rewrite in
/// place (`wrap_lazy_plugins`, `upsert_json_config`).
pub(crate) fn is_direct_recognized_config_object<D: Doc>(object_node: &Node<'_, D>) -> bool {
    let outer = outermost_wrapper(object_node);
    let Some(parent) = outer.parent() else { return false };
    match parent.kind().as_ref() {
        "export_statement" => true,
        "arguments" => parent.parent().is_some_and(|c| is_define_config_call(&c)),
        "arrow_function" => {
            parent.field("body").is_some_and(|body| body.range() == outer.range())
                && is_define_config_callback(&parent)
        }
        "return_statement" => is_direct_return_in_define_config_callback(&parent),
        _ => false,
    }
}

/// The outermost parenthesized or type-asserted expression around `node`.
pub(crate) fn outermost_wrapper<'a, D: Doc>(node: &Node<'a, D>) -> Node<'a, D> {
    let mut outer = node.clone();
    while let Some(parent) = outer.parent().filter(|parent| {
        matches!(
            parent.kind().as_ref(),
            "parenthesized_expression"
                | "as_expression"
                | "satisfies_expression"
                | "type_assertion"
                | "non_null_expression"
        )
    }) {
        outer = parent;
    }
    outer
}

/// Whether `function` is a callback passed to `defineConfig`, looking through
/// parentheses and type wrappers.
fn is_define_config_callback<D: Doc>(function: &Node<'_, D>) -> bool {
    matches!(function.kind().as_ref(), "arrow_function" | "function_expression")
        && outermost_wrapper(function)
            .parent()
            .filter(|node| node.kind() == "arguments")
            .and_then(|node| node.parent())
            .is_some_and(|call| is_define_config_call(&call))
}

fn is_recognized_config_object<D: Doc>(object_node: &Node<'_, D>) -> bool {
    let Some(parent) = object_node.parent() else { return false };
    match parent.kind().as_ref() {
        "export_statement" => true,
        // `export default { ... } satisfies T` — hop past the satisfies wrapper.
        "satisfies_expression" => parent.parent().is_some_and(|p| p.kind() == "export_statement"),
        "arguments" => parent.parent().is_some_and(|c| is_define_config_call(&c)),
        "parenthesized_expression" => is_define_config_arrow_body(&parent),
        "return_statement" => is_inside_define_config_callback(&parent),
        _ => false,
    }
}

pub(crate) fn is_define_config_call<D: Doc>(call_node: &Node<'_, D>) -> bool {
    call_node.kind() == "call_expression"
        && call_node.field("function").is_some_and(|f| f.text() == "defineConfig")
}

fn is_define_config_arrow_body<D: Doc>(paren_node: &Node<'_, D>) -> bool {
    paren_node
        .parent()
        .filter(|n| n.kind() == "arrow_function")
        .and_then(|n| n.parent())
        .filter(|n| n.kind() == "arguments")
        .and_then(|n| n.parent())
        .is_some_and(|c| is_define_config_call(&c))
}

fn is_inside_define_config_callback<D: Doc>(node: &Node<'_, D>) -> bool {
    let mut current = node.parent();
    while let Some(n) = current {
        if is_define_config_call(&n) {
            return true;
        }
        current = n.parent();
    }
    false
}

/// Whether a direct `defineConfig` callback returns something other than an
/// object literal or an identifier, which the merge return rules cannot rewrite.
fn has_unsupported_direct_return<D: Doc>(root: &Node<'_, D>, unused: &[Range<usize>]) -> bool {
    root.dfs().any(|node| {
        node.kind() == "return_statement"
            && !range_in_any(&node.range(), unused)
            && is_direct_return_in_define_config_callback(&node)
            && !node
                .children()
                .find(|child| child.is_named() && child.kind() != "comment")
                .is_some_and(|value| matches!(value.kind().as_ref(), "object" | "identifier"))
    })
}

fn range_in_any(range: &Range<usize>, containers: &[Range<usize>]) -> bool {
    containers.iter().any(|container| container.start <= range.start && range.end <= container.end)
}

/// Byte ranges of the top-level declarations that do not affect the default export, such as another
/// named export. Neither the default export nor a top-level statement refers to them. Empty if the
/// default export has an unknown form.
fn unused_declaration_ranges<D: Doc>(root: &Node<'_, D>) -> Vec<Range<usize>> {
    let mut seeds = default_export_seed_nodes(root);
    if seeds.is_empty() {
        return Vec::new();
    }
    let mut declarations = Vec::new();
    for statement in root.children() {
        let declaration = statement.field("declaration").unwrap_or_else(|| statement.clone());
        match declaration.kind().as_ref() {
            "lexical_declaration" | "variable_declaration" => declarations.extend(
                declaration.children().filter(|child| child.kind() == "variable_declarator"),
            ),
            "function_declaration" | "generator_function_declaration" | "class_declaration" => {
                declarations.push(declaration);
            }
            "import_statement" | "export_statement" => {}
            // `Object.assign(config, base)` or `if (ci) { config = base; }`
            _ => seeds.push(statement),
        }
    }
    let reachable = reachable_ranges(root, seeds);
    // `const config = (module.exports = {})` contains the default export.
    let is_used = |range: &Range<usize>| {
        reachable.iter().any(|used| used.start < range.end && range.start < used.end)
    };
    declarations.iter().map(Node::range).filter(|range| !is_used(range)).collect()
}

/// Byte ranges of `seeds` and of the top-level bindings/assignments that they refer to.
fn reachable_ranges<'a, D: Doc>(root: &Node<'a, D>, seeds: Vec<Node<'a, D>>) -> Vec<Range<usize>> {
    let bindings = collect_module_bindings(root);
    let mut visited_bindings = BTreeSet::new();
    let mut visited_ranges = BTreeSet::new();
    let mut worklist = Vec::new();
    let mut ranges = Vec::new();

    for seed in seeds {
        let range = seed.range();
        if visited_ranges.insert((range.start, range.end)) {
            ranges.push(range);
            worklist.push(seed);
        }
    }

    while let Some(node) = worklist.pop() {
        for desc in node.dfs() {
            if !matches!(desc.kind().as_ref(), "identifier" | "shorthand_property_identifier") {
                continue;
            }
            let name = desc.text();
            if visited_bindings.contains(name.as_ref()) || !bindings.contains_key(name.as_ref()) {
                continue;
            }
            if !is_value_reference(&desc) || is_shadowed_before_module_scope(&desc, name.as_ref()) {
                continue;
            }
            let name_owned = name.into_owned();
            visited_bindings.insert(name_owned.clone());
            if let Some(targets) = bindings.get(&name_owned) {
                for target in targets {
                    let range = target.range();
                    if visited_ranges.insert((range.start, range.end)) {
                        ranges.push(range);
                        worklist.push(target.clone());
                    }
                }
            }
        }
    }

    ranges
}

fn default_export_seed_nodes<'a, D: Doc>(root: &Node<'a, D>) -> Vec<Node<'a, D>> {
    let mut seeds = Vec::new();
    for statement in root.children() {
        if statement.kind() != "export_statement" {
            continue;
        }
        if statement.children().any(|child| child.kind() == "type") {
            continue;
        }
        if statement.children().any(|child| matches!(child.kind().as_ref(), "default" | "=")) {
            seeds.push(statement);
            continue;
        }
        if statement.field("source").is_some() {
            continue;
        }
        for clause in statement.children().filter(|child| child.kind() == "export_clause") {
            for specifier in clause.children().filter(|child| child.kind() == "export_specifier") {
                if specifier.children().any(|child| child.kind() == "type") {
                    continue;
                }
                if specifier
                    .field("alias")
                    .is_some_and(|alias| alias.text().trim_matches(['\'', '"']) == "default")
                    && let Some(name) = specifier.field("name")
                {
                    seeds.push(name);
                }
            }
        }
    }
    if !seeds.is_empty() {
        return seeds;
    }

    // CommonJS fallback: `module.exports = ...` or `exports.default = ...` at module scope.
    let mut stack: Vec<_> = root.children().collect();
    while let Some(node) = stack.pop() {
        match node.kind().as_ref() {
            "assignment_expression" => {
                if node.children().any(|child| child.kind() == "=")
                    && node.field("left").is_some_and(|left| is_cjs_default_export_lhs(&left))
                    && let Some(right) = node.field("right")
                {
                    seeds.push(right);
                } else {
                    stack.extend(node.children());
                }
            }
            "arrow_function"
            | "function_expression"
            | "function_declaration"
            | "generator_function"
            | "generator_function_declaration"
            | "method_definition"
            | "class"
            | "class_declaration" => {}
            _ => stack.extend(node.children()),
        }
    }
    seeds
}

fn is_cjs_default_export_lhs<D: Doc>(node: &Node<'_, D>) -> bool {
    if node.kind() != "member_expression" {
        return false;
    }
    let Some(object) = node.field("object") else { return false };
    let Some(property) = node.field("property") else { return false };
    matches!(
        (object.text().as_ref(), property.text().as_ref()),
        ("module", "exports") | ("exports" | "module.exports", "default")
    )
}

fn collect_module_bindings<'a, D: Doc>(root: &Node<'a, D>) -> BTreeMap<String, Vec<Node<'a, D>>> {
    let mut bindings: BTreeMap<String, Vec<Node<'a, D>>> = BTreeMap::new();

    for statement in root.children() {
        let decl = if statement.kind() == "export_statement" {
            if statement.children().any(|child| child.kind() == "type") {
                continue;
            }
            let Some(declaration) = statement.field("declaration") else { continue };
            declaration
        } else {
            statement
        };

        match decl.kind().as_ref() {
            "lexical_declaration" => add_variable_declarators(&decl, &mut bindings),
            "function_declaration" | "generator_function_declaration" | "class_declaration" => {
                if let Some(name) = decl.field("name") {
                    bindings.entry(name.text().into_owned()).or_default().push(decl);
                }
            }
            _ => {}
        }
    }

    collect_hoisted_vars(root, &mut bindings);

    // Track reassignments / property assignments to module-level bindings.
    if !bindings.is_empty() {
        for node in root.dfs() {
            if node.kind() != "assignment_expression"
                || !node.children().any(|child| child.kind() == "=")
            {
                continue;
            }
            let Some(left) = node.field("left") else { continue };
            let Some(right) = node.field("right") else { continue };
            let Some(target) = assignment_target_root_identifier(&left) else { continue };
            let name = target.text();
            if bindings.contains_key(name.as_ref())
                && !is_shadowed_before_module_scope(&target, name.as_ref())
            {
                bindings.entry(name.into_owned()).or_default().push(right);
            }
        }
    }

    bindings
}

fn add_variable_declarators<'a, D: Doc>(
    declaration: &Node<'a, D>,
    bindings: &mut BTreeMap<String, Vec<Node<'a, D>>>,
) {
    for declarator in declaration.children().filter(|child| child.kind() == "variable_declarator") {
        let Some(pattern) = declarator.field("name") else { continue };
        let mut names = Vec::new();
        collect_pattern_bound_names(&pattern, &mut names);
        for name in names {
            bindings.entry(name).or_default().push(declarator.clone());
        }
    }
}

fn collect_hoisted_vars<'a, D: Doc>(
    root: &Node<'a, D>,
    bindings: &mut BTreeMap<String, Vec<Node<'a, D>>>,
) {
    let mut stack: Vec<_> = root.children().collect();
    while let Some(current) = stack.pop() {
        match current.kind().as_ref() {
            "variable_declaration" => add_variable_declarators(&current, bindings),
            "for_in_statement"
                if current.field("kind").is_some_and(|kind| kind.text() == "var") =>
            {
                if let Some(left) = current.field("left") {
                    let mut names = Vec::new();
                    collect_pattern_bound_names(&left, &mut names);
                    for name in names {
                        bindings.entry(name).or_default().push(current.clone());
                    }
                }
            }
            "arrow_function"
            | "function_expression"
            | "function_declaration"
            | "generator_function"
            | "generator_function_declaration"
            | "method_definition"
            | "class"
            | "class_declaration" => {}
            _ => stack.extend(current.children()),
        }
    }
}

fn assignment_target_root_identifier<'a, D: Doc>(node: &Node<'a, D>) -> Option<Node<'a, D>> {
    let mut current = node.clone();
    loop {
        match current.kind().as_ref() {
            "identifier" => return Some(current),
            "member_expression" | "subscript_expression" => {
                current = current.field("object")?;
            }
            "parenthesized_expression" | "non_null_expression" => {
                let next = current.children().find(|c| c.is_named() && c.kind() != "comment")?;
                current = next;
            }
            _ => return None,
        }
    }
}

fn collect_pattern_bound_names<D: Doc>(pattern: &Node<'_, D>, out: &mut Vec<String>) {
    match pattern.kind().as_ref() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            out.push(pattern.text().into_owned());
        }
        "pair_pattern" => {
            if let Some(value) = pattern.field("value") {
                collect_pattern_bound_names(&value, out);
            }
        }
        "object_assignment_pattern" | "assignment_pattern" => {
            if let Some(left) = pattern.field("left") {
                collect_pattern_bound_names(&left, out);
            }
        }
        "required_parameter" | "optional_parameter" => {
            if let Some(inner) = pattern.field("pattern") {
                collect_pattern_bound_names(&inner, out);
            }
        }
        "object_pattern" | "array_pattern" | "rest_pattern" | "formal_parameters" => {
            for child in pattern.children() {
                if child.is_named() && child.kind() != "comment" {
                    collect_pattern_bound_names(&child, out);
                }
            }
        }
        _ => {}
    }
}

fn pattern_binds_name<D: Doc>(pattern: &Node<'_, D>, name: &str) -> bool {
    match pattern.kind().as_ref() {
        "identifier" | "shorthand_property_identifier_pattern" => pattern.text() == name,
        "pair_pattern" => {
            pattern.field("value").is_some_and(|value| pattern_binds_name(&value, name))
        }
        "object_assignment_pattern" | "assignment_pattern" => {
            pattern.field("left").is_some_and(|left| pattern_binds_name(&left, name))
        }
        "required_parameter" | "optional_parameter" => {
            pattern.field("pattern").is_some_and(|inner| pattern_binds_name(&inner, name))
        }
        "object_pattern" | "array_pattern" | "rest_pattern" | "formal_parameters" => pattern
            .children()
            .filter(|child| child.is_named() && child.kind() != "comment")
            .any(|child| pattern_binds_name(&child, name)),
        _ => false,
    }
}

fn is_value_reference<D: Doc>(node: &Node<'_, D>) -> bool {
    if node.kind() == "shorthand_property_identifier" {
        return true;
    }
    if node.kind() != "identifier" {
        return false;
    }
    if node.ancestors().any(|ancestor| {
        matches!(
            ancestor.kind().as_ref(),
            "type_annotation"
                | "type_arguments"
                | "type_query"
                | "type_alias_declaration"
                | "interface_declaration"
                | "ambient_declaration"
        )
    }) {
        return false;
    }

    let mut current = node.clone();
    while let Some(parent) = current.parent() {
        match parent.kind().as_ref() {
            "object_pattern" | "array_pattern" | "rest_pattern" => {
                current = parent;
            }
            "pair_pattern"
                if parent.field("value").is_some_and(|value| value.range() == current.range()) =>
            {
                current = parent;
            }
            "assignment_pattern" | "object_assignment_pattern"
                if parent.field("left").is_some_and(|left| left.range() == current.range()) =>
            {
                current = parent;
            }
            "variable_declarator" => {
                return !parent.field("name").is_some_and(|n| n.range() == current.range());
            }
            "required_parameter" | "optional_parameter" => {
                return !parent.field("pattern").is_some_and(|p| p.range() == current.range());
            }
            "arrow_function" => {
                return !parent.field("parameter").is_some_and(|p| p.range() == current.range());
            }
            "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "class_declaration"
            | "class" => {
                return !parent.field("name").is_some_and(|n| n.range() == current.range());
            }
            "catch_clause" => {
                return !parent.field("parameter").is_some_and(|p| p.range() == current.range());
            }
            "for_in_statement" => {
                return !(parent.field("kind").is_some()
                    && parent.field("left").is_some_and(|l| l.range() == current.range()));
            }
            "labeled_statement" | "break_statement" | "continue_statement" | "import_specifier"
            | "import_clause" | "namespace_import" => return false,
            "export_specifier" => {
                return parent.field("name").is_some_and(|n| n.range() == current.range())
                    && parent
                        .ancestors()
                        .find(|ancestor| ancestor.kind() == "export_statement")
                        .is_none_or(|stmt| stmt.field("source").is_none());
            }
            _ => break,
        }
    }
    true
}

fn is_shadowed_before_module_scope<D: Doc>(node: &Node<'_, D>, name: &str) -> bool {
    node.ancestors()
        .take_while(|scope| scope.kind() != "program")
        .any(|scope| scope_binds_name(&scope, node, name))
}

/// Whether `scope`, an ancestor of `node`, declares `name` for `node`.
fn scope_binds_name<D: Doc>(scope: &Node<'_, D>, node: &Node<'_, D>, name: &str) -> bool {
    match scope.kind().as_ref() {
        "statement_block" => block_binds_name(scope, name),
        "switch_body" => scope.children().any(|case| block_binds_name(&case, name)),
        "arrow_function"
        | "function_expression"
        | "function_declaration"
        | "generator_function"
        | "generator_function_declaration"
        | "method_definition" => {
            ["parameter", "parameters"]
                .iter()
                .any(|field| scope.field(field).is_some_and(|p| pattern_binds_name(&p, name)))
                || (matches!(scope.kind().as_ref(), "function_expression" | "generator_function")
                    && scope.field("name").is_some_and(|n| n.text() == name))
                || scope.field("body").is_some_and(|body| {
                    range_in_any(&node.range(), &[body.range()])
                        && function_body_var_binds_name(&body, name)
                })
        }
        "catch_clause" => scope.field("parameter").is_some_and(|p| pattern_binds_name(&p, name)),
        "for_statement" => {
            scope.field("initializer").is_some_and(|init| decl_binds_name(&init, name))
        }
        "for_in_statement" => {
            scope.field("kind").is_some()
                && scope.field("left").is_some_and(|left| pattern_binds_name(&left, name))
        }
        "class" => scope.field("name").is_some_and(|n| n.text() == name),
        _ => false,
    }
}

fn block_binds_name<D: Doc>(block: &Node<'_, D>, name: &str) -> bool {
    block.children().any(|stmt| decl_binds_name(&stmt, name))
}

fn decl_binds_name<D: Doc>(node: &Node<'_, D>, name: &str) -> bool {
    match node.kind().as_ref() {
        "lexical_declaration" | "variable_declaration" => node
            .children()
            .filter(|child| child.kind() == "variable_declarator")
            .filter_map(|declarator| declarator.field("name"))
            .any(|pattern| pattern_binds_name(&pattern, name)),
        "function_declaration" | "generator_function_declaration" | "class_declaration" => {
            node.field("name").is_some_and(|n| n.text() == name)
        }
        _ => false,
    }
}

fn function_body_var_binds_name<D: Doc>(body: &Node<'_, D>, name: &str) -> bool {
    let mut stack: Vec<_> = body.children().collect();
    while let Some(node) = stack.pop() {
        match node.kind().as_ref() {
            "variable_declaration" => {
                if decl_binds_name(&node, name) {
                    return true;
                }
            }
            "for_in_statement"
                if node.field("kind").is_some_and(|kind| kind.text() == "var")
                    && node.field("left").is_some_and(|left| pattern_binds_name(&left, name)) =>
            {
                return true;
            }
            "arrow_function"
            | "function_expression"
            | "function_declaration"
            | "generator_function"
            | "generator_function_declaration"
            | "method_definition"
            | "class"
            | "class_declaration" => {}
            _ => stack.extend(node.children()),
        }
    }
    false
}

/// Whether the nearest enclosing function of `return_node` is a `defineConfig`
/// callback. Mirrors the function boundary and wrapper rules of
/// `merge-json-config-return`.
pub(crate) fn is_direct_return_in_define_config_callback<D: Doc>(
    return_node: &Node<'_, D>,
) -> bool {
    return_node
        .ancestors()
        .find(|node| {
            matches!(
                node.kind().as_ref(),
                "arrow_function"
                    | "function_expression"
                    | "function_declaration"
                    | "generator_function"
                    | "generator_function_declaration"
                    | "method_definition"
            )
        })
        .is_some_and(|function| is_define_config_callback(&function))
}

fn node_has_descendant_kind<D: Doc>(node: &Node<'_, D>, kind: &str) -> bool {
    node.dfs().any(|child| child.kind() == kind)
}

fn ensure_lazy_plugins_import(content: &str) -> String {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let root = grep.root();
    let mut import_insert_at = None;
    let mut value_import_replacement = None;

    for node in root.dfs() {
        if node.kind() != "import_statement" {
            continue;
        }
        import_insert_at =
            Some(import_insert_at.map_or(node.range().end, |end: usize| end.max(node.range().end)));

        let text = node.text();
        if !imports_from_vite_plus(&text) || text.trim_start().starts_with("import type") {
            continue;
        }
        let Some(open_brace) = text.find('{') else { continue };
        let Some(close_brace) = text.rfind('}') else { continue };
        let specifiers = &text[open_brace + 1..close_brace];
        if has_lazy_plugins_specifier(specifiers) {
            return content.to_owned();
        }
        if value_import_replacement.is_some() || import_specifiers_contain_comments(specifiers) {
            continue;
        }

        let replacement = if specifiers.contains('\n') {
            let specifiers = specifiers.trim_end();
            let comma = if specifiers.ends_with(',') { "" } else { "," };
            format!(
                "{}{specifiers}{comma}\n  lazyPlugins,\n{}",
                &text[..=open_brace],
                &text[close_brace..]
            )
        } else if specifiers.trim().is_empty() {
            format!("{} lazyPlugins {}", &text[..=open_brace], &text[close_brace..])
        } else {
            let specifiers = specifiers.trim().trim_end_matches(',').trim_end();
            format!("{} {}, lazyPlugins {}", &text[..=open_brace], specifiers, &text[close_brace..])
        };
        let range = node.range();
        value_import_replacement = Some((range.start, range.end, replacement));
    }

    if let Some((start, end, replacement)) = value_import_replacement {
        let mut updated = content.to_owned();
        updated.replace_range(start..end, &replacement);
        return updated;
    }

    let import_stmt = "import { lazyPlugins } from 'vite-plus';";
    if let Some(insert_at) = import_insert_at {
        let mut updated = content.to_owned();
        updated.insert_str(insert_at, &format!("\n{import_stmt}"));
        updated
    } else {
        format!("{import_stmt}\n\n{content}")
    }
}

fn imports_from_vite_plus(import_statement: &str) -> bool {
    import_statement.contains("from 'vite-plus'") || import_statement.contains("from \"vite-plus\"")
}

fn has_lazy_plugins_specifier(specifiers: &str) -> bool {
    strip_import_comments(specifiers).split(',').any(|specifier| specifier.trim() == "lazyPlugins")
}

fn import_specifiers_contain_comments(specifiers: &str) -> bool {
    specifiers.contains("//") || specifiers.contains("/*")
}

fn strip_import_comments(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut output = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            if i < chars.len() {
                output.push('\n');
            }
        } else if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
        } else {
            output.push(chars[i]);
            i += 1;
        }
    }
    output
}

/// Rules that find these Vite config shapes. `prepend_config_property` adds a property to each:
/// 1. For object literal: `defineConfig({ ... })`
/// 2. For arrow function with direct return: `defineConfig((env) => ({ ... }))`, also `async`
///    and with any parameters
/// 3. For return object literal inside defineConfig callback: `return { ... }`
/// 4. For return variable inside defineConfig callback: `return configObj` -> `return { ..., ...configObj }`
/// 5. For plain object export: `export default { ... }`
/// 6. For satisfies pattern: `export default { ... } satisfies Type`
///
/// The property is placed first to avoid trailing comma issues.
const MERGE_CONFIG_RULES: &str = r"---
id: merge-json-config-object
language: TypeScript
rule:
  pattern: |
    defineConfig({
      $$$CONFIG
    })
---
id: merge-json-config-function
language: TypeScript
rule:
  pattern: |
    ({
      $$$CONFIG
    })
  inside:
    kind: arrow_function
    inside:
      kind: arguments
      inside:
        pattern: defineConfig($$$ARGS)
---
id: merge-json-config-return
language: TypeScript
rule:
  pattern: |
    return {
      $$$CONFIG
    }
  inside:
    stopBy:
      any:
        - kind: arrow_function
        - kind: function_expression
        - kind: function_declaration
        - kind: generator_function
        - kind: generator_function_declaration
        - kind: method_definition
    any:
      - kind: arrow_function
      - kind: function_expression
    inside:
      kind: arguments
      stopBy:
        not:
          any:
            - kind: parenthesized_expression
            - kind: as_expression
            - kind: satisfies_expression
            - kind: type_assertion
            - kind: non_null_expression
      inside:
        pattern: defineConfig($$$ARGS)
---
id: merge-json-config-return-var
language: TypeScript
rule:
  pattern: return $VAR
  has:
    pattern: $VAR
    kind: identifier
  inside:
    stopBy:
      any:
        - kind: arrow_function
        - kind: function_expression
        - kind: function_declaration
        - kind: generator_function
        - kind: generator_function_declaration
        - kind: method_definition
    any:
      - kind: arrow_function
      - kind: function_expression
    inside:
      kind: arguments
      stopBy:
        not:
          any:
            - kind: parenthesized_expression
            - kind: as_expression
            - kind: satisfies_expression
            - kind: type_assertion
            - kind: non_null_expression
      inside:
        pattern: defineConfig($$$ARGS)
---
id: merge-json-config-plain-export
language: TypeScript
rule:
  pattern: |
    export default {
      $$$CONFIG
    }
---
id: merge-json-config-satisfies
language: TypeScript
rule:
  pattern: |
    export default {
      $$$CONFIG
    } satisfies $TYPE
";

/// Merge tsdown config into vite.config.ts by importing it
///
/// This function adds an import statement for the tsdown config file
/// and adds `pack: tsdownConfig` to the defineConfig.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `tsdown_config_path` - Path to the tsdown.config.ts file (relative path like "./tsdown.config.ts")
///
/// # Returns
///
/// Returns a `MergeResult` with the updated content
pub fn merge_tsdown_config(
    vite_config_path: &Path,
    tsdown_config_path: &str,
) -> Result<MergeResult, Error> {
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;
    merge_tsdown_config_content(&vite_config_content, tsdown_config_path)
}

/// Merge tsdown config into vite config content
///
/// This adds:
/// 1. An import statement: `import tsdownConfig from './tsdown.config.ts'`
/// 2. The pack config in defineConfig: `pack: tsdownConfig`
///
/// This function is idempotent - running it multiple times will not create duplicates.
fn merge_tsdown_config_content(
    vite_config_content: &str,
    tsdown_config_path: &str,
) -> Result<MergeResult, Error> {
    // Check if already migrated (idempotency check)
    if vite_config_content.contains("import tsdownConfig from") {
        return Ok(MergeResult { content: vite_config_content.to_string(), updated: false });
    }

    // Step 1: Add import statement at the beginning
    // Use JavaScript extensions for TypeScript files (TypeScript module resolution convention)
    // .ts → .js, .mts → .mjs, .cts → .cjs
    let import_path = if tsdown_config_path.ends_with(".mts") {
        tsdown_config_path.replace(".mts", ".mjs")
    } else if tsdown_config_path.ends_with(".cts") {
        tsdown_config_path.replace(".cts", ".cjs")
    } else if tsdown_config_path.ends_with(".ts") {
        tsdown_config_path.replace(".ts", ".js")
    } else {
        tsdown_config_path.to_string()
    };
    let content_with_import =
        format!("import tsdownConfig from '{import_path}';\n\n{vite_config_content}");

    // Step 2: Add pack: tsdownConfig to defineConfig reachable from the default export
    let result = prepend_config_property(&content_with_import, "pack", "tsdownConfig,", false)?;
    if !result.updated || is_config_key_overridden(vite_config_content, "pack")? {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_rewrite_pack_dts_generators() {
        for (input, standalone, expected) in [
            (
                "export default defineConfig({ dts: { tsgo: true, sourcemap: true } });",
                true,
                "export default defineConfig({ dts: { generator: 'tsgo', sourcemap: true } });",
            ),
            (
                "export default { pack: [{ dts: { 'oxc': true } }, { dts: { tsgo: false } }] };",
                false,
                "export default { pack: [{ dts: { generator: 'oxc' } }, { dts: {  } }] };",
            ),
            (
                "export default { pack: { dts: { generator: 'tsc', tsgo: true, oxc: false } } };",
                false,
                "export default { pack: { dts: { generator: 'tsc',   } } };",
            ),
            (
                "export default defineConfig([{ dts: { oxc: true, tsgo: true } }]);",
                true,
                "export default defineConfig([{ dts: {  generator: 'tsgo' } }]);",
            ),
            (
                "export default { pack: { dts: { tsgo: true /* keep */, sourcemap: true } } };",
                false,
                "export default { pack: { dts: { generator: 'tsgo' /* keep */, sourcemap: true } } };",
            ),
        ] {
            let actual = super::rewrite_pack_dts_generators(input, standalone);
            assert_eq!(actual, expected);
            assert_eq!(super::rewrite_pack_dts_generators(&actual, standalone), actual);
        }
    }

    #[test]
    fn test_rewrite_pack_dts_generators_preserves_other_options() {
        for input in [
            "export default { plugins: [plugin({ dts: { tsgo: true } })] };",
            "export default { test: { pack: { dts: { tsgo: true } } } };",
            "export default { pack: { dts: { tsgo: enabled } } };",
            "export default { pack: { dts: { tsgo: enabled, oxc: true } } };",
            "export default { pack: { dts: { tsgo, oxc: true } } };",
            "export default { pack: { dts: { tsgo: true, oxc } } };",
            "export default { pack: { dts: { ...options, tsgo: true } } };",
            "export default { pack: { dts: { [key]: value, tsgo: true } } };",
        ] {
            assert_eq!(super::rewrite_pack_dts_generators(input, false), input);
        }
    }

    use std::io::Write;

    use tempfile::tempdir;

    use super::*;

    // ── has_config_key ────────────────────────────────────────────────────

    #[test]
    fn test_has_config_key_top_level_in_defineconfig() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { singleQuote: true },
  lint: { rules: {} },
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(has_config_key(cfg, "lint").unwrap());
        assert!(!has_config_key(cfg, "pack").unwrap());
        assert!(!has_config_key(cfg, "staged").unwrap());
    }

    // ── remove_config_key ─────────────────────────────────────────────────

    #[test]
    fn test_remove_config_key_from_define_config() {
        let cfg = r#"export default defineConfig({
  pack: { exports: true },
  lint: { options: { typeAware: true, typeCheck: true } },
  fmt: {},
});
"#;
        let result = remove_config_key(cfg, "lint").unwrap();

        assert!(result.updated);
        assert!(!result.content.contains("lint:"));
        assert!(result.content.contains("pack: { exports: true }"));
        assert!(result.content.contains("fmt: {}"));
    }

    #[test]
    fn test_remove_config_key_ignores_nested_and_unrecognized_objects() {
        for cfg in [
            "export default defineConfig({ plugin: { lint: {} } });",
            "export default defineConfig(() => ({ plugin: { config() { return { lint: {} } } } }));",
            "export default defineConfig(() => config);",
            "module.exports = { lint: {} };",
        ] {
            let result = remove_config_key(cfg, "lint").unwrap();
            assert!(!result.updated);
            assert_eq!(result.content, cfg);
        }
    }

    #[test]
    fn test_has_config_key_quoted_key() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  'fmt': { singleQuote: true },
  "lint": {},
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_ignores_comment_mentions() {
        // The regex check was a false positive on these — AST check ignores them.
        let cfg = r#"import { defineConfig } from 'vite-plus';

// fmt: configure formatter here
/* lint: TODO wire this up */
export default defineConfig({
  plugins: [],
});
"#;
        assert!(!has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_ignores_string_literal_mentions() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
  description: 'has fmt: foo and lint: bar inside',
});
"#;
        assert!(!has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_ignores_nested_keys() {
        // `fmt:` is a nested property inside `plugins[0].options`, not top-level.
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [
    somePlugin({
      fmt: 'auto',
      lint: { enabled: true },
    }),
  ],
});
"#;
        assert!(!has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_arrow_callback() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig((env) => ({
  fmt: { singleQuote: env.mode === 'production' },
}));
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_return_block_callback() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig(({ mode }) => {
  return {
    fmt: { singleQuote: true },
  };
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_async_return_block_callback() {
        let cfg = r#"
export default defineConfig(async ({ command, mode }) => {
  const data = await asyncFunction();
  return {
    lint: { rules: {} },
  };
});
"#;
        assert!(has_config_key(cfg, "lint").unwrap());
        assert!(!has_config_key(cfg, "fmt").unwrap());
    }

    #[test]
    fn test_has_config_key_plain_export() {
        let cfg = r#"export default {
  fmt: { singleQuote: true },
};
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_satisfies_export() {
        let cfg = r#"import type { UserConfig } from 'vite-plus';

export default {
  lint: { rules: {} },
} satisfies UserConfig;
"#;
        assert!(has_config_key(cfg, "lint").unwrap());
        assert!(!has_config_key(cfg, "fmt").unwrap());
    }

    #[test]
    fn test_has_config_key_return_variable() {
        // The variable supplies the key, so the config object that the merger adds has none.
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig(({ mode }) => {
  const configObject = { fmt: { singleQuote: true } };
  return configObject;
});
"#;
        assert!(!has_config_key(cfg, "fmt").unwrap());
        assert!(is_config_key_overridden(cfg, "fmt").unwrap());
        assert!(!is_config_key_overridden(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_arrow_wrapper_around_defineconfig() {
        // export default () => defineConfig({ ... }) — the wrapper is irrelevant;
        // detection follows the defineConfig argument object.
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default () =>
  defineConfig({
    fmt: { singleQuote: true },
  });
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
    }

    #[test]
    fn test_has_config_key_shorthand_property() {
        // A custom template that keeps tooling config in separate modules wires
        // them in with shorthand properties (`fmt,` / `lint,`). The key is
        // present even though there is no explicit value, so `vp create` /
        // `vp lint --init` must not inject a duplicate inline key. See #1836.
        let cfg = r#"import { defineConfig } from 'vite-plus';

import { fmt } from './tooling/format';
import { lint } from './tooling/lint';

export default defineConfig(({ mode }) => {
  return {
    server: { port: 3000 },
    fmt,
    lint,
  };
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(has_config_key(cfg, "lint").unwrap());
        assert!(!has_config_key(cfg, "pack").unwrap());
        assert!(!has_config_key(cfg, "staged").unwrap());
    }

    #[test]
    fn test_has_config_key_shorthand_object_export() {
        let cfg = r#"import { defineConfig } from 'vite-plus';

const fmt = { singleQuote: true };

export default defineConfig({
  fmt,
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(!has_config_key(cfg, "lint").unwrap());
    }

    #[test]
    fn test_has_config_key_ignores_nested_shorthand() {
        // `fmt` shorthand is nested inside a plugin's options object, not a
        // top-level config key, so it must not count as present.
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [somePlugin({ fmt })],
});
"#;
        assert!(!has_config_key(cfg, "fmt").unwrap());
    }

    #[test]
    fn test_has_config_key_fate_template_shape() {
        // Mirrors create-fate's drizzle template — the bug that motivated this fix.
        let cfg = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    experimentalSortImports: { newlinesBetween: false },
    ignorePatterns: ['coverage/', 'dist/'],
    singleQuote: true,
  },
  lint: {
    extends: [nkzw],
    options: { typeAware: true, typeCheck: true },
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  staged: { '*': 'vp check --fix' },
});
"#;
        assert!(has_config_key(cfg, "fmt").unwrap());
        assert!(has_config_key(cfg, "lint").unwrap());
        assert!(has_config_key(cfg, "staged").unwrap());
        assert!(!has_config_key(cfg, "pack").unwrap());
    }

    #[test]
    fn test_merge_json_config_content_simple() {
        let vite_config = r#"import { defineConfig } from 'vite';

export default defineConfig({});"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite';

export default defineConfig({
  lint: {
    rules: {
      'no-console': 'warn',
    },
  },
});"#
        );
        assert!(result.updated);
    }

    #[test]
    fn test_merge_json_config_content_with_existing_config() {
        let vite_config = r#"import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
  },
});"#;

        let oxlint_config = r#"{
  rules: {
    'no-unused-vars': 'error',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("plugins: [react()]"));
        assert!(result.content.contains("port: 3000"));
        assert!(result.content.contains("lint:"));
        assert!(result.content.contains("'no-unused-vars': 'error'"));
    }

    #[test]
    fn test_merge_json_config_content_function_callback() {
        let vite_config = r#"import { defineConfig } from 'vite';

export default defineConfig((env) => ({
  plugins: [],
}));"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        // Function callbacks are now supported
        assert!(result.updated);
        assert!(result.content.contains("lint:"));
        assert!(result.content.contains("'no-console': 'warn'"));
        // Verify the function callback structure is preserved
        assert!(result.content.contains("(env) =>"));
        println!("result: {}", result.content);
    }

    #[test]
    fn test_merge_json_config_content_arrow_function_parameters() {
        for callback in [
            "() =>",
            "env =>",
            "(env) =>",
            "({ mode }) =>",
            "(env: ConfigEnv) =>",
            "(): UserConfig =>",
            "async () =>",
            "async env =>",
            "async ({ mode }) =>",
        ] {
            let vite_config = format!(
                r#"import {{ defineConfig }} from 'vite-plus';

export default defineConfig({callback} ({{
  server: {{ port: 3000 }},
}}));"#
            );

            let result =
                merge_json_config_content(&vite_config, "{\n  semi: false,\n}", "fmt").unwrap();
            assert!(result.updated, "{vite_config}");
            assert_eq!(
                result.content,
                format!(
                    r#"import {{ defineConfig }} from 'vite-plus';

export default defineConfig({callback} ({{
  fmt: {{
    semi: false,
  }},
  server: {{ port: 3000 }},
}}));"#
                )
            );
            // A later run must find the block, or it adds a second one.
            assert!(has_config_key(&result.content, "fmt").unwrap(), "{}", result.content);
        }
    }

    #[test]
    fn test_merge_json_config_content_single_line_arrow_function() {
        let vite_config = "export default defineConfig(() => ({ server: { port: 3000 } }));";

        let result = merge_json_config_content(vite_config, "{ semi: false }", "fmt").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"export default defineConfig(() => ({
  fmt: { semi: false },
  server: { port: 3000 }
}));"#
        );
    }

    #[test]
    fn test_merge_json_config_content_ignores_other_arrow_functions() {
        for argument in [
            "{ plugins: [{ name: 'a', config: () => ({ base: '/' }) }] }",
            "() => ({ plugins: [{ name: 'a', config: () => ({ base: '/' }) }] })",
        ] {
            let source = format!("export default defineConfig({argument});");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
            assert!(result.content.contains("config: () => ({ base: '/' })"), "{}", result.content);
            assert_eq!(result.content.matches("fmt:").count(), 1, "{}", result.content);
        }

        for argument in ["wrap(() => ({ base: '/' }))", "() => wrap({ base: '/' })"] {
            let source = format!("export default defineConfig({argument});");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(!result.updated, "{}", result.content);
            assert_eq!(result.content, source);
        }
    }

    #[test]
    fn test_is_config_key_overridden() {
        let shared = "const shared = { fmt: { printWidth: 120 } };";
        for (declaration, argument) in [
            (shared, "() => ({ ...shared, base: '/' })"),
            (shared, "{ base: '/', ...shared }"),
            (shared, "{ fmt: {}, ...shared }"),
            (shared, "() => { return { ...shared }; }"),
            (shared, "() => { return shared; }"),
            (shared, "({ mode }) => { if (mode === 'a') return shared; return { ...shared }; }"),
            (shared, "({ mode }) => ({ ...(mode === 'a' ? shared : { fmt: {} }) })"),
            ("export const shared = { 'fmt': {} } as const;", "() => ({ ...shared })"),
            ("const fmt = {}; const shared = { fmt };", "() => ({ ...shared })"),
            ("const base = { fmt: {} }; const shared = { ...base };", "() => ({ ...shared })"),
            ("let shared = { fmt: {} }; shared.base = '/';", "() => ({ ...shared })"),
            ("", "() => { const shared = { fmt: {} }; return { ...shared }; }"),
            ("", "() => { switch (1) { case 1: const config = { fmt: {} }; return config; } }"),
            ("", "() => ({ ...{ fmt: {} } })"),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({argument});\n");
            assert!(is_config_key_overridden(&source, "fmt").unwrap(), "{source}");
            assert_eq!(has_config_key(&source, "fmt").unwrap(), argument.starts_with("{ fmt"));
        }
    }

    #[test]
    fn test_is_config_key_overridden_only_if_certain() {
        let shared = "const shared = { fmt: {} };";
        for (declaration, argument) in [
            ("const shared = { server: { fmt: {} } };", "() => ({ ...shared })"),
            ("const shared = { ...shared, fmtOptions: {} };", "() => ({ ...shared })"),
            ("import { shared } from './fmt';", "() => ({ ...shared })"),
            (shared, "() => ({ plugins: [plugin({ ...shared })] })"),
            (shared, "{ test: { projects: [defineConfig({ ...shared })] } }"),
            // The merged block applies whenever the condition is false.
            (shared, "({ mode }) => ({ ...(mode === 'a' ? shared : {}) })"),
            (shared, "({ mode }) => ({ ...(mode === 'a' && shared) })"),
            (shared, "({ mode }) => { if (mode === 'a') return shared; return {}; }"),
            // Another variable has the same name.
            (shared, "(shared) => ({ ...shared })"),
            (shared, "() => { const shared = {}; return { ...shared }; }"),
            (shared, "() => { for (const shared of list) return shared; }"),
            (shared, "() => { try { load(); } catch (shared) { return shared; } }"),
            (shared, "() => { switch (1) { case 1: const shared = {}; return shared; } }"),
            (shared, "() => { if (ci) { var shared = {}; } return shared; }"),
            // The variable can have another value.
            ("let shared = { fmt: {} }; if (ci) { shared = {}; }", "{ ...shared }"),
            ("var shared = { fmt: {} }; ({ shared } = load());", "{ ...shared }"),
            ("", "() => { let config = { fmt: {} }; config = load(config); return config; }"),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({argument});\n");
            assert!(!is_config_key_overridden(&source, "fmt").unwrap(), "{source}");
            assert!(!has_config_key(&source, "fmt").unwrap(), "{source}");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
        }

        for argument in [
            // The own property replaces the spread.
            "{ ...shared, fmt: {} }",
            // The value of the last return is not known.
            "({ mode }) => { if (mode === 'a') return { ...shared }; return load(); }",
            "({ mode }) => { if (mode === 'a') return shared; return mode ? {} : { base: '/' }; }",
        ] {
            let source = format!("{shared}\nexport default defineConfig({argument});\n");
            assert!(!is_config_key_overridden(&source, "fmt").unwrap(), "{source}");
        }
    }

    #[test]
    fn test_merge_json_config_keeps_an_overridden_key() {
        let directory = tempfile::tempdir().unwrap();
        let vite_config = directory.path().join("vite.config.ts");
        let json_config = directory.path().join(".oxfmtrc.json");
        let source = "const shared = { fmt: {} };\nexport default defineConfig({ ...shared });\n";
        std::fs::write(&vite_config, source).unwrap();
        std::fs::write(&json_config, "{}").unwrap();

        let result = merge_json_config(&vite_config, &json_config, "fmt", false).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, source);

        let result = merge_json_config(&vite_config, &json_config, "fmt", true).unwrap();
        assert!(result.updated);
        assert!(result.content.contains("fmt: {},\n  ...shared"), "{}", result.content);
    }

    #[test]
    fn test_merge_tsdown_config_content_keeps_an_overridden_pack() {
        let source = "const shared = { pack: {} };\nexport default defineConfig({ ...shared });\n";
        let result = merge_tsdown_config_content(source, "./tsdown.config.ts").unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, source);
    }

    #[test]
    fn test_merge_json_config_content_ignores_unused_declarations() {
        // The default export has no object that the merge can change.
        let source = "export const preview = defineConfig(() => ({ base: '/' }));
const shared = { base: '/' };
export default defineConfig(() => shared);
";
        let result = merge_json_config_content(source, "{}", "fmt").unwrap();
        assert!(!result.updated, "{}", result.content);
        assert_eq!(result.content, source);

        for unused in [
            "export const preview = defineConfig(() => ({ fmt: {} }));",
            "export const preview = defineConfig(() => { return load(); });",
            "export function preview() { return defineConfig({ base: '/' }); }",
            "const base = defineConfig({ base: '/' }); export const preview = base;",
        ] {
            for (used, expected) in [
                ("export default defineConfig(CONFIG);", 1),
                ("const config = defineConfig(CONFIG);\nexport { config as default };", 1),
                ("module.exports = defineConfig(CONFIG);", 1),
                ("module.exports.default = defineConfig(CONFIG);", 1),
                ("const config = (module.exports = defineConfig(CONFIG));", 1),
                ("var _default = exports.default = defineConfig(CONFIG);", 1),
                (
                    "const config = {};\nconst part = defineConfig(CONFIG);\nObject.assign(config, part);\nexport default config;",
                    1,
                ),
                (
                    "let config = defineConfig(CONFIG);\nif (ci) {\n  const local = defineConfig(CONFIG);\n  config = local;\n}\nexport default config;",
                    2,
                ),
                (
                    "let config = ci ? defineConfig(CONFIG) : undefined;\nconfig ??= defineConfig(CONFIG);\nexport default config;",
                    2,
                ),
            ] {
                let source = format!("{unused}\n{}\n", used.replace("CONFIG", "{ root: '.' }"));
                assert!(!has_config_key(&source, "fmt").unwrap(), "{source}");
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert_eq!(
                    result.content.matches("fmt: {},").count(),
                    expected,
                    "{}",
                    result.content
                );
                assert!(has_config_key(&result.content, "fmt").unwrap(), "{}", result.content);
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_skips_nested_configs() {
        let projects = "{ test: { projects: [defineConfig({ base: '/a' }), defineConfig(() => ({ base: '/b' }))] } }";
        for (before, after) in [("", ""), ("() => (", ")"), ("() => { return ", "; }")] {
            let source = format!("export default defineConfig({before}{projects}{after});");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            let merged = projects.replacen("{ ", "{\n  fmt: {},\n  ", 1);
            let merged = format!("{}\n}}", merged.strip_suffix(" }").unwrap());
            assert_eq!(
                result.content,
                format!("export default defineConfig({before}{merged}{after});")
            );
        }
    }

    #[test]
    fn test_merge_json_config_content_skips_projects_of_unknown_configs() {
        let projects = "{ test: { projects: [defineConfig({ base: '/a' })] } }";
        for source in [
            format!("module.exports = {projects};"),
            format!("export default mergeConfig(base, {projects});"),
            format!("const config = {projects};\nexport default defineConfig(config);"),
        ] {
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(!result.updated, "{}", result.content);
            assert_eq!(result.content, source);
        }

        let source =
            "const configs = { dev: defineConfig({ base: '/a' }) };\nexport default configs[mode];";
        let result = merge_json_config_content(source, "{}", "fmt").unwrap();
        assert!(result.updated);
    }

    #[test]
    fn test_merge_json_config_content_keeps_existing_source_text() {
        // The second line of the template literal starts at column 0.
        let object = "{
    define: { __MSG__: JSON.stringify(`Hello
World`) },
  }";
        for (before, after) in [
            ("export default defineConfig(\n  (env) => (", "),\n);\n"),
            ("export default defineConfig(() => {\n  return ", ";\n});\n"),
            ("export default () =>\n  defineConfig(", ");\n"),
        ] {
            let source = format!("{before}{object}{after}");
            let merged = object.replacen('{', "{\n    fmt: {\n      semi: false\n    },", 1);

            let result = merge_json_config_content(&source, "{\n  semi: false\n}", "fmt").unwrap();
            assert_eq!(result.content, format!("{before}{merged}{after}"));

            let result = merge_tsdown_config_content(&source, "./tsdown.config.ts").unwrap();
            let merged = object.replacen('{', "{\n    pack: tsdownConfig,", 1);
            assert_eq!(
                result.content,
                format!(
                    "import tsdownConfig from './tsdown.config.js';\n\n{before}{merged}{after}"
                )
            );
        }
    }

    #[test]
    fn test_merge_json_config_content_complex_function_callback() {
        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;
        // Complex function callback with conditional returns
        // https://vite.dev/config/#conditional-config
        let vite_config = r#"import { defineConfig } from 'vite';

export default defineConfig(({ command, mode, isSsrBuild, isPreview }) => {
  if (command === 'serve') {
    return {
      // dev specific config
    }
  } else {
    // command === 'build'
    return {
      // build specific config
    }
  }
});"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        // Now can be auto-migrated using return statement matching
        assert!(result.updated);
        // Both return statements should have lint config added
        assert_eq!(
            result.content.matches("lint: {").count(),
            2,
            "Expected 2 lint configs, one for each return statement"
        );
        assert!(result.content.contains("'no-console': 'warn'"));

        // https://vite.dev/config/#using-environment-variables-in-config
        let vite_config = r#"
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  // Load env file based on `mode` in the current working directory.
  // Set the third parameter to '' to load all env regardless of the
  // `VITE_` prefix.
  const env = loadEnv(mode, process.cwd(), '')
  return {
    define: {
      // Provide an explicit app-level constant derived from an env var.
      __APP_ENV__: JSON.stringify(env.APP_ENV),
    },
    // Example: use an env var to set the dev server port conditionally.
    server: {
      port: env.APP_PORT ? Number(env.APP_PORT) : 5173,
    },
  }
})
"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        // Now can be auto-migrated using return statement matching
        assert!(result.updated);
        assert!(result.content.contains("'no-console': 'warn'"));

        // https://vite.dev/config/#async-config
        let vite_config = r#"
export default defineConfig(async ({ command, mode }) => {
  const data = await asyncFunction()
  return {
    // vite config
  }
})
"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        // Now can be auto-migrated using return statement matching
        assert!(result.updated);
        assert!(result.content.contains("'no-console': 'warn'"));
    }

    #[test]
    fn test_merge_json_config_content_preserves_nested_returns() {
        for callback in [
            "name(id) { const c = id.includes('node_modules') ? 'vendor' : null; return c; }",
            "name: (id) => { const c = 'vendor'; return c; }",
            "name: function(id) { const c = 'vendor'; return c; }",
            "name(id) { function helper() { return { value: 1 }; } return 'vendor'; }",
            "name: () => { return { value: 1 }; }",
            "name: function() { return { value: 1 }; }",
            "name(id) { function helper() { const c = 'vendor'; return c; } return helper(); }",
            "name(id) { function* helper() { return { value: 1 }; } return 'vendor'; }",
            "name: function*() { const c = 'vendor'; return c; }",
            "*name() { return { value: 1 }; }",
        ] {
            let config = format!(
                "{{ build: {{ rolldownOptions: {{ output: {{ codeSplitting: {{ groups: [{{ {callback} }}] }} }} }} }} }}"
            );
            for argument in [
                config.clone(),
                format!("() => {{ return {config}; }}"),
                format!("((() => {{ return {config}; }}) as UserConfigFn) satisfies UserConfigFn"),
                format!("<UserConfigFn>(() => {{ return {config}; }})!"),
            ] {
                let source = format!("export default defineConfig({argument});");
                let result = merge_json_config_content(&source, "{}", "lint").unwrap();
                assert!(result.updated);
                assert!(result.content.contains(callback), "{}", result.content);
                assert_eq!(result.content.matches("lint:").count(), 1, "{}", result.content);
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_direct_callback_returns() {
        for callback in ["(env) =>", "async (env) =>", "function(env)", "async function(env)"] {
            let callback = format!(
                "{callback} {{
  const config = {{ server: {{ port: 3000 }} }};
  if (env.command === 'serve') {{ return config; }}
  return {{ server: {{ port: 4000 }} }};
}}"
            );
            for argument in [
                callback.clone(),
                format!("({callback})"),
                format!("({callback}) as UserConfigFn"),
                format!("({callback}) satisfies UserConfigFn"),
                format!("<UserConfigFn>({callback})"),
                format!("({callback})!"),
                format!("<UserConfigFn>((({callback}) as UserConfigFn) satisfies UserConfigFn)!"),
            ] {
                let source = format!("export default defineConfig({argument});");
                let result = merge_json_config_content(&source, "{}", "lint").unwrap();
                assert!(result.updated, "{source}");
                assert_eq!(result.content.matches("lint:").count(), 2, "{}", result.content);
                assert!(result.content.contains("...config"));
                assert!(result.content.contains("port: 4000"));
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_rejects_partial_direct_returns() {
        for unsupported in ["devConfig()", "command === 'serve' ? a : b", "await load()"] {
            let callback = format!(
                "async ({{ command }}) => {{
  function devConfig() {{
    return {{ server: {{ port: 3000 }} }};
  }}
  if (command === 'serve') return {unsupported};
  return {{ build: {{ sourcemap: true }} }};
}}"
            );
            for argument in [
                callback.clone(),
                format!("({callback}) as UserConfigFn"),
                format!("({callback}) satisfies UserConfigFn"),
                format!("<UserConfigFn>({callback})!"),
            ] {
                let source = format!("export default defineConfig({argument});");
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert!(!result.updated, "{}", result.content);
                assert_eq!(result.content, source);
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_ignores_indirect_callbacks() {
        let callback =
            "(() => { const config = {}; if (condition) { return config; } return {}; })";
        for argument in [
            format!("wrap({callback})"),
            format!("{callback}()"),
            format!("condition ? {callback} : otherConfig"),
            format!("<UserConfigFn>wrap({callback})!"),
        ] {
            let source = format!("export default defineConfig({argument});");
            let result = merge_json_config_content(&source, "{}", "lint").unwrap();
            assert!(!result.updated, "{}", result.content);
            assert_eq!(result.content, source);
        }
    }

    #[test]
    fn test_merge_json_config_content_arrow_wrapper() {
        // Arrow function that wraps defineConfig
        let vite_config = r#"import { defineConfig } from "vite";

export default () =>
  defineConfig({
    root: "./",
    build: {
      outDir: "./build/app",
    },
  });"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        assert!(result.updated);
        assert!(result.content.contains("lint: {"));
        assert!(result.content.contains("'no-console': 'warn'"));
    }

    #[test]
    fn test_merge_json_config_content_plain_export() {
        // Plain object export without defineConfig
        // https://vite.dev/config/#config-intellisense
        let vite_config = r#"export default {
  server: {
    port: 5173,
  },
}"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        assert!(result.updated);
        assert!(result.content.contains("lint: {"));
        assert!(result.content.contains("'no-console': 'warn'"));
        assert!(result.content.contains("server: {"));

        let vite_config = r#"
import type { UserConfig } from 'vite'

export default {
  server: {
    port: 5173,
  },
} satisfies UserConfig
        "#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        assert!(result.updated);
        assert!(result.content.contains("lint: {"));
        assert!(result.content.contains("'no-console': 'warn'"));
        assert!(result.content.contains("server: {"));
    }

    #[test]
    fn test_merge_json_config_content_return_variable() {
        // Return a variable instead of object literal
        let vite_config = r#"import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const configObject = {
    define: {
      __APP_ENV__: JSON.stringify(env.APP_ENV),
    },
    server: {
      port: env.APP_PORT ? Number(env.APP_PORT) : 5173,
    },
  }

  return configObject
})"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        assert_eq!(
            result.content,
            r#"import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const configObject = {
    define: {
      __APP_ENV__: JSON.stringify(env.APP_ENV),
    },
    server: {
      port: env.APP_PORT ? Number(env.APP_PORT) : 5173,
    },
  }

  return {
    lint: {
      rules: {
        'no-console': 'warn',
      },
    },
    ...configObject,
  }
})"#
        );
        assert!(result.updated);
    }

    #[test]
    fn test_merge_json_config_content_with_format_key() {
        // Test merge_json_config_content with "format" key (for oxfmt)
        let vite_config = r#"import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [],
});"#;

        let format_config = r#"{
  indentWidth: 2,
  lineWidth: 100,
}"#;

        let result = merge_json_config_content(vite_config, format_config, "format").unwrap();
        println!("result: {}", result.content);
        assert!(result.updated);
        assert!(result.content.contains("format: {"));
        assert!(result.content.contains("indentWidth: 2"));
        assert!(result.content.contains("lineWidth: 100"));
        assert!(!result.content.contains("lint:"));
    }

    #[test]
    fn test_merge_json_config_with_files() {
        // Create temporary directory (automatically cleaned up when dropped)
        let temp_dir = tempdir().unwrap();

        let vite_config_path = temp_dir.path().join("vite.config.ts");
        let oxlint_config_path = temp_dir.path().join(".oxlintrc");

        // Write test vite config
        let mut vite_file = std::fs::File::create(&vite_config_path).unwrap();
        write!(
            vite_file,
            r#"import {{ defineConfig }} from 'vite';

export default defineConfig({{
  plugins: [],
}});"#
        )
        .unwrap();

        // Write test oxlint config
        let mut oxlint_file = std::fs::File::create(&oxlint_config_path).unwrap();
        write!(
            oxlint_file,
            r#"{{
  "rules": {{
    "no-unused-vars": "error",
    "no-console": "warn"
  }},
  "ignorePatterns": ["dist", "node_modules"]
}}"#
        )
        .unwrap();

        // Run the merge
        let result =
            merge_json_config(&vite_config_path, &oxlint_config_path, "lint", false).unwrap();

        // Verify the result - JSON content is used directly (double quotes preserved)
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite';

export default defineConfig({
  lint: {
    "rules": {
      "no-unused-vars": "error",
      "no-console": "warn"
    },
    "ignorePatterns": ["dist", "node_modules"]
  },
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_merge_json_config_with_jsonc_file() {
        // Test JSONC support with single-line and block comments
        let temp_dir = tempdir().unwrap();

        let vite_config_path = temp_dir.path().join("vite.config.ts");
        let jsonc_config_path = temp_dir.path().join(".oxfmtrc.jsonc");

        // Write test vite config
        let mut vite_file = std::fs::File::create(&vite_config_path).unwrap();
        write!(
            vite_file,
            r#"import {{ defineConfig }} from 'vite';

export default defineConfig({{
  plugins: [],
}});"#
        )
        .unwrap();

        // Write test JSONC config with comments
        let mut jsonc_file = std::fs::File::create(&jsonc_config_path).unwrap();
        write!(
            jsonc_file,
            r#"{{
  // Formatting options
  "indentWidth": 2,
  /*
   * Line width configuration
   */
  "lineWidth": 100
}}"#
        )
        .unwrap();

        // Run the merge
        let result =
            merge_json_config(&vite_config_path, &jsonc_config_path, "fmt", false).unwrap();

        // Verify the result - JSONC content used directly (comments preserved)
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite';

export default defineConfig({
  fmt: {
    // Formatting options
    "indentWidth": 2,
    /*
     * Line width configuration
     */
    "lineWidth": 100
  },
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_merge_json_config_with_inline_comments() {
        // Test JSONC with inline comments
        let temp_dir = tempdir().unwrap();

        let vite_config_path = temp_dir.path().join("vite.config.ts");
        let jsonc_config_path = temp_dir.path().join(".oxlintrc.jsonc");

        let mut vite_file = std::fs::File::create(&vite_config_path).unwrap();
        write!(
            vite_file,
            r#"import {{ defineConfig }} from 'vite';

export default defineConfig({{
  plugins: [],
}});"#
        )
        .unwrap();

        // JSONC with inline comments
        let mut jsonc_file = std::fs::File::create(&jsonc_config_path).unwrap();
        write!(
            jsonc_file,
            r#"{{
  "rules": {{
    "no-console": "warn" // warn about console.log usage
  }}
}}"#
        )
        .unwrap();

        let result =
            merge_json_config(&vite_config_path, &jsonc_config_path, "lint", false).unwrap();

        // Verify the result - JSONC content used directly (comments preserved)
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite';

export default defineConfig({
  lint: {
    "rules": {
      "no-console": "warn" // warn about console.log usage
    }
  },
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_strip_schema_property() {
        // With trailing comma
        let input = r#"{
  "$schema": "https://raw.githubusercontent.com/nicolo-ribaudo/tc39-proposal-json-schema/refs/heads/main/schema.json",
  "rules": {
    "no-console": "warn"
  }
}"#;
        let result = strip_schema_property(input);
        assert!(!result.contains("$schema"));
        assert!(result.contains(r#""no-console": "warn""#));

        // Without trailing comma
        let input = r#"{
  "$schema": "https://example.com/schema.json"
}"#;
        let result = strip_schema_property(input);
        assert!(!result.contains("$schema"));

        // No $schema - unchanged
        let input = r#"{
  "rules": {}
}"#;
        assert_eq!(strip_schema_property(input), input);
    }

    #[test]
    fn test_merge_json_config_content_strips_schema() {
        let vite_config = r#"import { defineConfig } from 'vite';

export default defineConfig({});"#;

        let oxlint_config = r#"{
  "$schema": "https://raw.githubusercontent.com/nicolo-ribaudo/tc39-proposal-json-schema/refs/heads/main/schema.json",
  "rules": {
    "no-console": "warn"
  }
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        assert!(result.updated);
        assert!(!result.content.contains("$schema"));
        assert!(result.content.contains(r#""no-console": "warn""#));
    }

    #[test]
    fn test_merge_json_config_content_inserts_config_verbatim() {
        for value in ["$OUT_DIR $200 $$$CONFIG", "a\u{2028}b\u{2029}c\u{85}d"] {
            let config = format!(r#"{{"a":"{value}"}}"#);
            let result =
                merge_json_config_content("export default defineConfig({});", &config, "fmt")
                    .unwrap();
            assert!(result.content.contains(&config), "{value:?}");
        }
    }

    #[test]
    fn test_merge_literal_config_into_each_return() {
        let source = r"const label = '__VITE_PLUS_CONFIG__';
export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return base;
  }
  return { root: label };
});";
        let config = r#"{
  // costs $200
  "message": "$$$CONFIG __VITE_PLUS_CONFIG___"
}
"#
        .replace('\n', "\r\n");
        let result = merge_json_config_content(source, &config, "lint").unwrap();
        assert_eq!(
            result.content,
            r#"const label = '__VITE_PLUS_CONFIG__';
export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return {
      lint: {
        // costs $200
        "message": "$$$CONFIG __VITE_PLUS_CONFIG___"
      },
      ...base,
    };
  }
  return {
    lint: {
      // costs $200
      "message": "$$$CONFIG __VITE_PLUS_CONFIG___"
    },
    root: label
  };
});"#
        );
    }

    #[test]
    fn test_merge_single_line_json_config_with_trailing_line_endings() {
        let vite_config = "export default defineConfig({ plugins: [] });";
        for ending in ["", "\n", "\r\n"] {
            let oxfmt_config = format!("{{\"singleQuote\":true}}{ending}");
            let result = merge_json_config_content(vite_config, &oxfmt_config, "fmt").unwrap();
            assert!(result.updated);
            assert_eq!(
                result.content,
                "export default defineConfig({\n  fmt: {\"singleQuote\":true},\n  plugins: []\n});"
            );
        }
    }

    #[test]
    fn slashes_in_strings_and_block_comments_do_not_move_the_comma() {
        for config in [r#"{"url":"https://example.com"}"#, "{} /* // note */"] {
            let result = merge_json_config_content("export default {};", config, "fmt").unwrap();
            assert!(result.content.contains(&format!("fmt: {config},")));
        }
    }

    #[test]
    fn trailing_jsonc_line_comments_do_not_hide_following_properties() {
        for ending in [
            " // note",
            " // note\n",
            "\n// note\r\n",
            " // first\n// note",
            "\n// note\n\n",
            "// note\n ",
        ] {
            let config = format!("{{\"semi\":false}}{ending}");
            let merged = merge_json_config_content(
                "export default defineConfig({ plugins: [] });",
                &config,
                "fmt",
            )
            .unwrap();
            assert!(merged.content.contains(r#"fmt: {"semi":false},"#));
            let replaced = upsert_json_config_content(
                "export default { fmt: {}, plugins: []\n};",
                &config,
                "fmt",
            )
            .unwrap();
            for result in [merged, replaced] {
                assert!(result.content.contains("// note"));
                crate::analyze_migration_source("vite.config.ts", &result.content).unwrap();
                assert!(has_config_key(&result.content, "plugins").unwrap(), "{}", result.content);
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_no_trailing_comma() {
        // Config WITHOUT trailing comma - lint is placed first to avoid comma issues
        let vite_config = r#"import { defineConfig } from 'vite';
export default defineConfig({
  plugins: []
});"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            "import { defineConfig } from 'vite';
export default defineConfig({
  lint: {
    rules: {
      'no-console': 'warn',
    },
  },
  plugins: []
});"
        );
    }

    #[test]
    fn test_merge_json_config_content_with_trailing_comma() {
        // Config WITH trailing comma - no issues since lint is placed first
        let vite_config = r#"import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [],
})"#;

        let oxlint_config = r#"{
  rules: {
    'no-console': 'warn',
  },
}"#;

        let result = merge_json_config_content(vite_config, oxlint_config, "lint").unwrap();
        println!("result: {}", result.content);
        assert!(result.updated);
        assert_eq!(
            result.content,
            "import { defineConfig } from 'vite'

export default defineConfig({
  lint: {
    rules: {
      'no-console': 'warn',
    },
  },
  plugins: [],
})"
        );
    }

    #[test]
    fn test_merge_json_config_content_empty_object() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: { options: { typeAware: true, typeCheck: true } },
});"#;

        let result = merge_json_config_content(vite_config, "{}", "fmt").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: { options: { typeAware: true, typeCheck: true } },
});"#
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_simple_adds_import() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), nitro()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig, lazyPlugins } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: lazyPlugins(() => [react(), nitro()]),
});"#
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_handles_single_line_trailing_import_comma() {
        let vite_config = r#"import { defineConfig, } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig, lazyPlugins } from 'vite-plus';

export default defineConfig({
  plugins: lazyPlugins(() => [react()]),
});"#
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_local_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const lazyPlugins = [react()];

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_multi_declarator_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const other = 0, lazyPlugins = makeHelper();

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_multiline_multi_declarator_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const other = 0,
  lazyPlugins = makeHelper();

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_destructured_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const { lazyPlugins } = helpers;

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_destructured_alias_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const { pluginFactory: lazyPlugins } = helpers;

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_exported_local_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export const lazyPlugins = [react()];

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_exported_function_binding() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export async function lazyPlugins() {
  return [react()];
}

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_conflicting_import_binding() {
        let vite_config = r#"import { lazyPlugins } from './helpers';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_handles_satisfies_inside_define_config() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
} satisfies UserConfig);"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig, lazyPlugins } from 'vite-plus';

export default defineConfig({
  plugins: lazyPlugins(() => [react()]),
} satisfies UserConfig);"#
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_adds_separate_value_import_for_type_import() {
        let vite_config = r#"import type { UserConfig } from 'vite-plus';

export default {
  plugins: [react()],
} satisfies UserConfig;"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import type { UserConfig } from 'vite-plus';
import { lazyPlugins } from 'vite-plus';

export default {
  plugins: lazyPlugins(() => [react()]),
} satisfies UserConfig;"#
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_handles_multiline_imports() {
        let vite_config = r#"import {
  defineConfig
} from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert!(
            result
                .content
                .contains("import {\n  defineConfig,\n  lazyPlugins,\n} from 'vite-plus';")
        );
    }

    #[test]
    fn test_wrap_lazy_plugins_adds_separate_import_for_commented_imports() {
        let vite_config = r#"import {
  defineConfig // keep this comment
} from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert!(result.content.contains("import {\n  defineConfig // keep this comment\n} from 'vite-plus';\nimport { lazyPlugins } from 'vite-plus';"));
        assert!(result.content.contains("plugins: lazyPlugins(() => [react()])"));
    }

    #[test]
    fn test_wrap_lazy_plugins_detects_commented_existing_lazy_plugins_import() {
        let vite_config = r#"import {
  lazyPlugins, // keep this comment
} from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(result.content.matches("from 'vite-plus'").count(), 1);
        assert!(result.content.contains("plugins: lazyPlugins(() => [react()])"));
    }

    #[test]
    fn test_wrap_lazy_plugins_reuses_later_lazy_plugins_import() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';
import { lazyPlugins } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(result.content.matches("lazyPlugins } from 'vite-plus'").count(), 1);
        assert_eq!(result.content.matches("lazyPlugins").count(), 2);
    }

    #[test]
    fn test_wrap_lazy_plugins_callback_returns() {
        let vite_config = r#"import { defineConfig, loadEnv } from 'vite-plus';

export default defineConfig(({ mode }) => {
  function helper() {
    return { plugins: [helperPlugin()] };
  }
  return {
    plugins: [react()],
    nested: { plugins: [nestedPlugin()] },
  };
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert_eq!(result.content.matches("lazyPlugins(() =>").count(), 1);
        assert!(result.content.contains("import { defineConfig, loadEnv, lazyPlugins }"));
        assert!(result.content.contains("plugins: lazyPlugins(() => [react()])"));
        assert!(result.content.contains("return { plugins: [helperPlugin()] };"));
        assert!(result.content.contains("nested: { plugins: [nestedPlugin()] }"));
    }

    #[test]
    fn test_wrap_lazy_plugins_uses_async_callback_for_await() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig(async () => ({
  plugins: [await makePlugin()],
}));"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();

        assert!(result.updated);
        assert!(result.content.contains("plugins: lazyPlugins(async () => [await makePlugin()])"));
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_unsupported_and_is_idempotent() {
        let vite_config = r#"import { defineConfig, lazyPlugins } from 'vite-plus';

const plugins = [react()];

export default defineConfig({
  plugins,
  a: { plugins: [nested()] },
});"#;

        let result = wrap_lazy_plugins_content(vite_config, None).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, vite_config);

        let already_wrapped = r#"import { defineConfig, lazyPlugins } from 'vite-plus';

export default defineConfig({
  plugins: lazyPlugins(() => [react()]),
});"#;
        let result = wrap_lazy_plugins_content(already_wrapped, None).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, already_wrapped);
    }

    #[test]
    fn test_wrap_lazy_plugins_skips_commonjs() {
        let vite_config = r#"const { defineConfig } = require('vite');

module.exports = defineConfig({
  plugins: [react()],
});"#;

        let result =
            wrap_lazy_plugins_content(vite_config, Some(Path::new("vite.config.cjs"))).unwrap();

        assert!(!result.updated);
        assert_eq!(result.content, vite_config);
    }

    #[test]
    fn test_wrap_lazy_plugins_idempotent_after_transform() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});"#;

        let first = wrap_lazy_plugins_content(vite_config, None).unwrap();
        assert!(first.updated);
        let second = wrap_lazy_plugins_content(&first.content, None).unwrap();
        assert!(!second.updated);
        assert_eq!(second.content, first.content);
    }

    #[test]
    fn test_merge_tsdown_config_content_simple() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        // TypeScript files use .js extension in imports
        assert_eq!(
            result.content,
            r#"import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: tsdownConfig,
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_merge_tsdown_config_content_with_existing_imports() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  pack: tsdownConfig,
  plugins: [react()],
});"#
        );
    }

    #[test]
    fn test_merge_tsdown_config_content_function_callback() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig((env) => ({
  plugins: [],
}));"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';

export default defineConfig((env) => ({
  pack: tsdownConfig,
  plugins: [],
}));"#
        );
    }

    #[test]
    fn test_merge_tsdown_config_content_idempotent() {
        // Already migrated config - import at the beginning
        let already_migrated = r#"import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: tsdownConfig,
  plugins: [],
});"#;

        let result = merge_tsdown_config_content(already_migrated, "./tsdown.config.ts").unwrap();
        assert!(!result.updated, "Should not update already migrated config");
        assert_eq!(result.content, already_migrated);

        // Run migration twice and verify no duplicates
        let fresh_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});"#;

        let expected_migrated = r#"import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: tsdownConfig,
  plugins: [],
});"#;

        let first_result = merge_tsdown_config_content(fresh_config, "./tsdown.config.ts").unwrap();
        assert!(first_result.updated);
        assert_eq!(first_result.content, expected_migrated);

        // Run again on the result - should return unchanged
        let second_result =
            merge_tsdown_config_content(&first_result.content, "./tsdown.config.ts").unwrap();
        assert!(!second_result.updated, "Second migration should not update");
        assert_eq!(second_result.content, expected_migrated);
    }

    #[test]
    fn test_merge_tsdown_config_content_no_imports() {
        // vite.config.ts without any import statements
        let vite_config = r#"export default {
  server: { port: 3000 }
}"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import tsdownConfig from './tsdown.config.js';

export default {
  pack: tsdownConfig,
  server: { port: 3000 }
}"#
        );
    }

    #[test]
    fn test_merge_tsdown_config_content_no_false_positive_stdlib() {
        // "stdlib:" should not be detected as "pack:" key
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  stdlib: 'some-value',
});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js'"));
        assert!(result.content.contains("pack: tsdownConfig"));
        assert!(result.content.contains("stdlib: 'some-value'"));
    }

    #[test]
    fn test_merge_tsdown_config_content_mts_extension() {
        // .mts files should use .mjs extension in imports
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.mts").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.mjs'"));
    }

    #[test]
    fn test_merge_tsdown_config_content_cts_extension() {
        // .cts files should use .cjs extension in imports
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.cts").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.cjs'"));
    }

    #[test]
    fn test_merge_tsdown_config_content_js_extension_unchanged() {
        // .js, .mjs, .cjs files should keep their extensions unchanged
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.js").unwrap();
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js'"));

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.mjs").unwrap();
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.mjs'"));

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.cjs").unwrap();
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.cjs'"));
    }

    #[test]
    fn test_merge_tsdown_config_content_merges_partial_direct_returns() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig(({ command }) => {
  function devConfig() {
    return { server: { port: 3000 } };
  }
  if (command === 'serve') return devConfig();
  return { build: { sourcemap: true } };
});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated, "{}", result.content);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js';"));
        assert!(
            result
                .content
                .contains("function devConfig() {\n    return { server: { port: 3000 } };\n  }"),
            "{}",
            result.content
        );
        assert!(result.content.contains("if (command === 'serve') return devConfig();"));
        assert_eq!(result.content.matches("pack: tsdownConfig").count(), 1, "{}", result.content);
        assert!(
            result
                .content
                .contains("return {\n    pack: tsdownConfig,\n    build: { sourcemap: true }\n  }"),
            "{}",
            result.content
        );
    }

    #[test]
    fn test_merge_tsdown_config_content_unmatched_shape_unchanged() {
        for vite_config in [
            "const options = { server: { port: 3000 } };\nexport default options;",
            "module.exports = { server: { port: 3000 } };",
            "import { defineConfig } from 'vite-plus';\nconst config = { plugins: [] };\nexport default defineConfig(config);",
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig(({ command }) => command === 'build' ? createBuildConfig() : { server: { port: 3000 } });",
        ] {
            let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
            assert!(!result.updated, "should not update: {vite_config}");
            assert_eq!(result.content, vite_config);
            assert!(!result.content.contains("import tsdownConfig from"));
        }
    }

    #[test]
    fn test_merge_tsdown_config_content_conditional_object_returns() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig(({ command }) => {
  if (command === 'build') {
    return { build: { sourcemap: true } };
  }
  return { server: { port: 3000 } };
});"#;

        let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js';"));
        assert_eq!(result.content.matches("pack: tsdownConfig").count(), 2, "{}", result.content);
        assert!(result.content.contains("build: { sourcemap: true }"));
        assert!(result.content.contains("server: { port: 3000 }"));
    }

    #[test]
    fn test_merge_tsdown_config_content_ignores_unrelated_named_export_callbacks() {
        let preview_decl =
            "export const preview = defineConfig(() => {\n  return makePreview();\n});";
        let vite_config = format!(
            "import {{ defineConfig }} from 'vite-plus';\n\n{preview_decl}\nexport default defineConfig({{}});"
        );

        let result = merge_tsdown_config_content(&vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated, "{}", result.content);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js';"));
        assert!(result.content.contains(preview_decl), "{}", result.content);
        assert_eq!(result.content.matches("pack: tsdownConfig").count(), 1, "{}", result.content);
        assert!(
            result.content.contains("export default defineConfig({\n  pack: tsdownConfig,"),
            "{}",
            result.content
        );

        // Unrelated named exports with object or partial returns must stay untouched too.
        for unrelated in [
            "export const preview = defineConfig({ server: { port: 3000 } });",
            "export const preview = defineConfig(({ command }) => {\n  if (command === 'build') return makePreview();\n  return { server: { port: 3000 } };\n});",
        ] {
            let source = format!(
                "import {{ defineConfig }} from 'vite-plus';\n\n{unrelated}\nexport default defineConfig({{}});"
            );
            let result = merge_tsdown_config_content(&source, "./tsdown.config.ts").unwrap();
            assert!(result.updated, "{source}");
            assert!(result.content.contains(unrelated), "{}", result.content);
            assert_eq!(
                result.content.matches("pack: tsdownConfig").count(),
                1,
                "{}",
                result.content
            );
            assert!(
                result.content.contains("export default defineConfig({\n  pack: tsdownConfig,"),
                "{}",
                result.content
            );
        }

        // Same-named property keys or shadowed callback parameters must not link to `preview`.
        for default_export in [
            "export default defineConfig({\n  preview: { port: 4173 },\n});",
            "export default defineConfig((preview) => {\n  return { server: { port: preview.mode === 'dev' ? 3000 : 4000 } };\n});",
        ] {
            let source = format!(
                "import {{ defineConfig }} from 'vite-plus';\n\n{preview_decl}\n{default_export}"
            );
            let result = merge_tsdown_config_content(&source, "./tsdown.config.ts").unwrap();
            assert!(result.updated, "{source}");
            assert!(result.content.contains(preview_decl), "{}", result.content);
            assert_eq!(
                result.content.matches("pack: tsdownConfig").count(),
                1,
                "{}",
                result.content
            );
        }
    }

    #[test]
    fn test_merge_tsdown_config_content_follows_default_export_bindings() {
        // Default export via local bindings or immediately-invoked wrapper functions should receive `pack: tsdownConfig`.
        for vite_config in [
            "import { defineConfig } from 'vite-plus';\n\nconst cfg = defineConfig({\n  server: { port: 3000 },\n});\nexport default cfg;",
            "import { defineConfig } from 'vite-plus';\n\nlet cfg;\ncfg = defineConfig({\n  server: { port: 3000 },\n});\nexport default cfg;",
            "import { defineConfig } from 'vite-plus';\n\nexport default (() => defineConfig({\n  server: { port: 3000 },\n}))();",
        ] {
            let result = merge_tsdown_config_content(vite_config, "./tsdown.config.ts").unwrap();
            assert!(result.updated, "should update: {vite_config}");
            assert!(result.content.contains("import tsdownConfig from './tsdown.config.js';"));
            assert_eq!(
                result.content.matches("pack: tsdownConfig").count(),
                1,
                "{}",
                result.content
            );
            assert!(
                result.content.contains("defineConfig({\n  pack: tsdownConfig,"),
                "{}",
                result.content
            );
        }

        // Default export via `export { preview, cfg as default }` should update `cfg` while
        // leaving unrelated `preview` untouched.
        let preview_decl = "const preview = defineConfig({\n  server: { port: 4173 },\n});";
        let vite_config = format!(
            "import {{ defineConfig }} from 'vite-plus';\n\n{preview_decl}\nconst cfg = defineConfig({{\n  server: {{ port: 3000 }},\n}});\nexport {{ preview, cfg as default }};"
        );
        let result = merge_tsdown_config_content(&vite_config, "./tsdown.config.ts").unwrap();
        assert!(result.updated, "{}", result.content);
        assert!(result.content.contains("import tsdownConfig from './tsdown.config.js';"));
        assert!(result.content.contains(preview_decl), "{}", result.content);
        assert_eq!(result.content.matches("pack: tsdownConfig").count(), 1, "{}", result.content);
        assert!(
            result.content.contains("const cfg = defineConfig({\n  pack: tsdownConfig,"),
            "{}",
            result.content
        );
    }

    // ── upsert_json_config_content ────────────────────────────────────────

    #[test]
    fn test_upsert_json_config_content_replaces_existing_value() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: { defaultTemplate: "@a" },
  plugins: [],
});"#;

        let new_value = r#"{ defaultTemplate: "@b", generators: ["./gen"] }"#;

        let result = upsert_json_config_content(vite_config, new_value, "create").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: { defaultTemplate: "@b", generators: ["./gen"] },
  plugins: [],
});"#
        );
        // Rest of the file is untouched.
        assert!(result.content.contains("plugins: []"));
        assert!(!result.content.contains(r#""@a""#));
    }

    #[test]
    fn test_upsert_json_config_content_inserts_missing_key() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});"#;

        let result = upsert_json_config_content(vite_config, "{ foo: 1 }", "create").unwrap();
        assert!(result.updated);
        assert_eq!(
            result.content,
            r#"import { defineConfig } from 'vite-plus';

export default defineConfig({ create: { foo: 1 },
  plugins: [],
});"#
        );
    }

    #[test]
    fn test_upsert_json_config_content_inserts_into_empty_object() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({});"#;

        let result = upsert_json_config_content(vite_config, "{ foo: 1 }", "create").unwrap();
        assert!(result.updated);
        assert!(result.content.contains("defineConfig({ create: { foo: 1 },})"));
    }

    #[test]
    fn test_upsert_json_config_content_unrecognized_shapes_unchanged() {
        // No direct config object at all — the caller must handle `updated:
        // false` (warn and point at a manual edit) instead of corrupting these.
        for vite_config in [
            // CommonJS export.
            "module.exports = {\n  create: { defaultTemplate: \"@a\" },\n};",
            // `export default someVar` — the object is behind a variable.
            "const config = { create: { defaultTemplate: \"@a\" } };\nexport default config;",
            // `return someVar` from a defineConfig callback.
            "export default defineConfig(() => {\n  const cfg = { create: { defaultTemplate: \"@a\" } };\n  return cfg;\n});",
        ] {
            let result =
                upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                    .unwrap();
            assert!(!result.updated, "should not update: {vite_config}");
            assert_eq!(result.content, vite_config);
        }
    }

    #[test]
    fn test_upsert_json_config_content_ignores_nested_create_key() {
        // `create:` here is nested inside a plugin call argument, NOT a direct
        // member of the recognized defineConfig object. It must not be touched;
        // the key is inserted at the top level instead.
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [
    somePlugin({
      create: { defaultTemplate: "@nested" },
    }),
  ],
});"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@new" }"#, "create")
                .unwrap();
        assert!(result.updated);
        // The nested value is preserved verbatim.
        assert!(result.content.contains(r#"create: { defaultTemplate: "@nested" }"#));
        // The new value lands in the defineConfig object itself.
        assert!(result.content.contains(r#"defineConfig({ create: { defaultTemplate: "@new" },"#));
    }

    #[test]
    fn test_upsert_json_config_content_replaces_only_top_level_not_nested() {
        // A top-level `create` exists AND a nested `create` exists. Only the
        // top-level (recognized config object) value is replaced.
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: { defaultTemplate: "@a" },
  plugins: [
    somePlugin({
      create: { defaultTemplate: "@nested" },
    }),
  ],
});"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                .unwrap();
        assert!(result.updated);
        assert!(result.content.contains(r#"create: { defaultTemplate: "@b" }"#));
        // Nested create is untouched.
        assert!(result.content.contains(r#"create: { defaultTemplate: "@nested" }"#));
        assert!(!result.content.contains(r#""@a""#));
    }

    #[test]
    fn test_upsert_json_config_content_ignores_nested_function_return() {
        // A `create` key inside an inline plugin's `config()` hook return is
        // NOT the top-level config key, even though the hook sits inside the
        // defineConfig call. The loose `is_recognized_config_object` matches
        // this shape (mirroring the merge rules); the upsert must not.
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [
    {
      name: 'my-plugin',
      config() {
        return { create: { custom: 1 } };
      },
    },
  ],
  create: { defaultTemplate: "@a" },
});"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                .unwrap();
        assert!(result.updated);
        // The plugin's return is preserved verbatim.
        assert!(result.content.contains("return { create: { custom: 1 } };"));
        // The top-level value is replaced.
        assert!(result.content.contains(r#"create: { defaultTemplate: "@b" }"#));
        assert!(!result.content.contains(r#""@a""#));
    }

    #[test]
    fn test_upsert_json_config_content_through_wrappers() {
        for argument in [
            "{ base: '/' } as UserConfig",
            "<UserConfig>{ base: '/' }",
            "({ base: '/' })!",
            "() => ({ base: '/' }) as UserConfig",
            "(() => ({ base: '/' })) as UserConfigFn",
            "<UserConfigFn>(() => { return { base: '/' }; })",
            "(function () { return { base: '/' } satisfies UserConfig; })!",
        ] {
            let source = format!("export default defineConfig({argument});");
            let result = upsert_json_config_content(&source, "{}", "create").unwrap();
            assert!(result.updated, "{source}");
            assert_eq!(result.content.matches("create: {}").count(), 1, "{}", result.content);
        }

        // A generator nested in the callback is a function boundary.
        let source = "export default defineConfig(() => { function* g() { return { base: '/' }; } return g().next().value; });";
        let result = upsert_json_config_content(source, "{}", "create").unwrap();
        assert!(!result.updated, "{}", result.content);
    }

    #[test]
    fn test_upsert_json_config_content_replaces_shorthand_property() {
        // `{ create }` shorthand: the recomputed value replaces the variable
        // reference, so the written key is live (a prepended duplicate would be
        // overridden by the later shorthand at runtime).
        let vite_config = r#"import { defineConfig } from 'vite-plus';

const create = { defaultTemplate: "@a" };

export default defineConfig({
  create,
  plugins: [],
});"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                .unwrap();
        assert!(result.updated);
        assert!(result.content.contains(r#"create: { defaultTemplate: "@b" },"#));
        // No duplicate key was introduced.
        assert_eq!(result.content.matches("create:").count(), 1);
        // The original variable declaration is untouched.
        assert!(result.content.contains(r#"const create = { defaultTemplate: "@a" };"#));
    }

    #[test]
    fn test_upsert_json_config_content_conditional_returns() {
        // Both direct returns get the key, mirroring the merge rules.
        let vite_config = r#"export default defineConfig(({ command }) => {
  if (command === 'serve') {
    return { create: { defaultTemplate: "@dev" } };
  }
  return { plugins: [] };
});"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                .unwrap();
        assert!(result.updated);
        assert!(result.content.contains(r#"return { create: { defaultTemplate: "@b" } };"#));
        assert!(
            result
                .content
                .contains(r#"return { create: { defaultTemplate: "@b" }, plugins: [] };"#)
        );
        assert!(!result.content.contains(r#""@dev""#));
    }

    #[test]
    fn test_upsert_json_config_content_callback_shape() {
        // `defineConfig((env) => ({ ... }))` arrow-body object literal.
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig((env) => ({
  create: { defaultTemplate: "@a" },
  plugins: [],
}));"#;

        let result =
            upsert_json_config_content(vite_config, r#"{ defaultTemplate: "@b" }"#, "create")
                .unwrap();
        assert!(result.updated);
        assert!(result.content.contains(r#"create: { defaultTemplate: "@b" }"#));
        assert!(!result.content.contains(r#""@a""#));
        assert!(result.content.contains("(env) =>"));
    }

    #[test]
    fn test_upsert_json_config_content_strips_schema() {
        let vite_config = r#"import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: { defaultTemplate: "@a" },
});"#;

        let new_value = r#"{
  "$schema": "https://example.com/schema.json",
  "defaultTemplate": "@b"
}"#;

        let result = upsert_json_config_content(vite_config, new_value, "create").unwrap();
        assert!(result.updated);
        assert!(!result.content.contains("$schema"));
        assert!(result.content.contains(r#""defaultTemplate": "@b""#));
    }

    #[test]
    fn test_upsert_json_config_with_files() {
        let temp_dir = tempdir().unwrap();

        let vite_config_path = temp_dir.path().join("vite.config.ts");
        let json_config_path = temp_dir.path().join("create.json");

        let mut vite_file = std::fs::File::create(&vite_config_path).unwrap();
        write!(
            vite_file,
            r#"import {{ defineConfig }} from 'vite-plus';

export default defineConfig({{
  create: {{ defaultTemplate: "@a" }},
}});"#
        )
        .unwrap();

        let mut json_file = std::fs::File::create(&json_config_path).unwrap();
        write!(json_file, r#"{{ "defaultTemplate": "@b" }}"#).unwrap();

        let result = upsert_json_config(&vite_config_path, &json_config_path, "create").unwrap();
        assert!(result.updated);
        assert!(result.content.contains(r#"create: { "defaultTemplate": "@b" }"#));
        assert!(!result.content.contains(r#""@a""#));
    }
}
