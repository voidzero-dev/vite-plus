use std::{borrow::Cow, ops::Range, path::Path, sync::LazyLock};

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use regex::Regex;
use vp_error::Error;

mod config_objects;

use config_objects::{ConfigObjects, can_remove_key, is_key_in_all_results, is_object};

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
/// )?;
/// // Merge oxfmt config with "fmt" key
/// let result = merge_json_config(
///     Path::new("vite.config.ts"),
///     Path::new(".oxfmtrc.json"),
///     "fmt",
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
) -> Result<MergeResult, Error> {
    // Read the vite config file
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;

    // Read the JSON/JSONC config file directly
    // JSON/JSONC content is valid JS (comments are valid in JS too)
    let js_config = std::fs::read_to_string(json_config_path)?;

    // Merge the config
    merge_json_config_content(&vite_config_content, &js_config, config_key)
}

/// Add the JSON config under `config_key` to each supported Vite config object.
fn merge_json_config_content(
    vite_config_content: &str,
    ts_config: &str,
    config_key: &str,
) -> Result<MergeResult, Error> {
    let mut config = strip_schema_property(ts_config);
    let trimmed = config.trim_end();
    let value_end = value_end_before_line_comments(trimmed).unwrap_or(trimmed.len());
    config.to_mut().insert(value_end, ',');

    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let objects = ConfigObjects::find(&grep.root());
    // A result that the merge cannot edit, or code that deletes the key, would silently lose the merged
    // config.
    if !objects.is_complete || can_remove_key(&grep.root(), config_key) {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }
    let content = insert_config_property(vite_config_content, &objects, config_key, &config);
    Ok(MergeResult { content, updated: true })
}

/// Add `config_key` to each config object, after its last spread, so that the spread cannot replace
/// it. `value` ends with the comma of the property and can have a line comment after it.
///
/// The insertion keeps the source text of the other properties.
fn insert_config_property<D: Doc>(
    vite_config_content: &str,
    config: &ConfigObjects<'_, D>,
    config_key: &str,
    value: &str,
) -> String {
    let mut edits: Vec<_> = config
        .objects
        .iter()
        .flat_map(|object| property_insertion(vite_config_content, object, config_key, value))
        .collect();
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    let mut content = vite_config_content.to_owned();
    for (range, replacement) in edits {
        content.replace_range(range, &replacement);
    }
    content
}

/// The edits that add `config_key` to `object`: an object literal, or the variable of a
/// `return config` statement.
fn property_insertion<D: Doc>(
    content: &str,
    object: &Node<'_, D>,
    config_key: &str,
    value: &str,
) -> Vec<(Range<usize>, String)> {
    let line_start = content[..object.range().start].rfind('\n').map_or(0, |index| index + 1);
    let line = &content[line_start..];
    let outer = &line[..line.len() - line.trim_start_matches([' ', '\t']).len()];
    let children: Vec<_> = object.children().collect();
    let first_line = children
        .get(1)
        .and_then(|first| content[children[0].range().end..first.range().start].rsplit_once('\n'));
    let indent = match first_line {
        Some((_, indent)) if children.len() > 2 => indent.to_owned(),
        _ => format!("{outer}  "),
    };
    let lines: Vec<_> = value.trim_end().lines().collect();
    let property = format!("{config_key}: {}", lines.join(&format!("\n{indent}")));
    let [open, properties @ .., close] = children.as_slice() else {
        let variable = object.text();
        let spread = if is_object(object) {
            format!("...{variable},")
        } else {
            format!("...(await {variable}),")
        };
        let literal = format!("{{\n{indent}{spread}\n{indent}{property}\n{outer}}}");
        return vec![(object.range(), literal)];
    };

    let mut edits = Vec::new();
    let mut comma_edit = None;
    let spread = properties.iter().rposition(|child| child.kind() == "spread_element");
    let mut previous = open;
    let mut following = &properties[spread.map_or(0, |spread| spread + 1)..];
    if let Some(spread) = spread {
        previous = &properties[spread];
        let comma = following.iter().position(|child| child.kind() != "comment");
        if let Some(comma) = comma {
            previous = &following[comma];
            following = &following[comma + 1..];
        } else {
            comma_edit = Some((previous.range().end..previous.range().end, ",".to_owned()));
        }
    }
    // Keep a comment on the line of the spread or of the opening brace.
    while let [comment, rest @ ..] = following
        && comment.kind() == "comment"
        && !content[previous.range().end..comment.range().start].contains('\n')
    {
        previous = comment;
        following = rest;
    }
    let next = following.first().unwrap_or(close);
    let gap = previous.range().end..next.range().start;
    let next_indent = match content[gap.clone()].rsplit_once('\n') {
        Some((_, next_indent)) => next_indent,
        None if following.is_empty() => outer,
        None => &indent,
    };
    edits.push((gap, format!("\n{indent}{property}\n{next_indent}")));
    if let Some(last) = following.last() {
        let gap = last.range().end..close.range().start;
        if !content[gap.clone()].contains('\n') {
            edits.push((gap, format!("\n{outer}")));
        }
    }
    // The property can start at the same offset. The comma comes first if this is the last edit.
    edits.extend(comma_edit);
    edits
}

/// Set the value of a top-level config key in vite.config.ts/js (upsert).
///
/// Unlike [`merge_json_config`], which adds a new key (and duplicates it when the
/// key already exists), this function replaces the value of an existing
/// `config_key` (pair or shorthand property) or inserts the key when absent. It
/// edits each object that the default export evaluates to. Objects nested deeper
/// (e.g. a plugin's `config()` return) are never touched, and unrecognized shapes
/// (such as an imported config) report `updated: false` so the caller can surface
/// the failure instead of writing a key that is dead at runtime.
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
    let config = ConfigObjects::find(&grep.root());
    if !config.is_complete || config.objects.iter().any(|object| object.kind() != "object") {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    // Byte-range edits: (start, end, replacement). An empty range is an insert.
    let mut edits: Vec<(usize, usize, String)> = Vec::new();

    for object in &config.objects {
        let mut has_key = false;
        for property in object.children().filter(|property| sets_key(property, config_key)) {
            has_key = true;
            if property.kind() == "pair" {
                let Some(value) = property.field("value") else { continue };
                edits.push((value.range().start, value.range().end, ts_config.to_string()));
            } else {
                // `{ create }` shorthand: replace the whole identifier with a pair.
                // The caller already evaluated the config, so the recomputed value
                // is the runtime value the shorthand variable held.
                let range = property.range();
                edits.push((range.start, range.end, format!("{config_key}: {ts_config}")));
            }
        }
        if !has_key {
            let start = object.range().start + 1;
            edits.push((start, start, format!(" {config_key}: {ts_config},")));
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

/// Whether a config object of the default export sets the top-level `config_key`.
///
/// The key can be a `key: value` pair or a `{ key }` shorthand property. A custom template that
/// wires tooling config in via shorthand (`fmt,` / `lint,`) still declares the key, so it must not
/// get a duplicate inline key injected by `vp create` / `vp lint --init`. See #1836.
///
/// Comments, string occurrences, nested keys (e.g. `plugins: [{ fmt: ... }]`), and objects that the
/// default export does not use are ignored. For a key that a spread can set, see
/// [`is_plain_vite_config`].
pub fn has_config_key(vite_config_content: &str, config_key: &str) -> Result<bool, Error> {
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let config = ConfigObjects::find(&grep.root());
    let mut objects = config.objects.iter().chain(&config.read_only);
    Ok(objects.any(|object| object.children().any(|property| sets_key(&property, config_key))))
}

/// Whether the config objects of the default export set all properties of the config.
///
/// If not, a spread, a computed key, a function around the config, or a later change of its variable
/// can set or replace a property. This reads only the syntax of the file, so it does not know which
/// properties such code sets. A config that a merge cannot edit is not plain.
pub fn is_plain_vite_config(vite_config_content: &str) -> bool {
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    ConfigObjects::find(&grep.root()).is_plain
}

/// Whether each result of the default export sets the top-level `config_key`.
///
/// This is `false` if a condition selects a config without the key, if the file can delete the key, or
/// if one of the results is unknown.
pub fn is_config_key_in_all_results(vite_config_content: &str, config_key: &str) -> bool {
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let root = grep.root();
    !can_remove_key(&root, config_key) && is_key_in_all_results(&root, config_key)
}

/// Whether TypeScript can reject a block such as `lint` in this config.
///
/// `vite-plus` and `vite-plus/config` add these blocks to `UserConfig`. A config with this type can see
/// them only if a file imports one of the two, and this reads only the file of the config.
pub fn needs_vite_plus_types(vite_config_content: &str) -> bool {
    let has_types = ["'vite-plus'", "\"vite-plus\"", "'vite-plus/config'", "\"vite-plus/config\""]
        .iter()
        .flat_map(|source| vite_config_content.match_indices(source))
        .any(|(index, _)| {
            // `/// <reference types="vite-plus" />`, but not the plugin name in a `lint` block
            let before = vite_config_content[..index].trim_end();
            ["from", "import", "import(", "types="].iter().any(|text| before.ends_with(text))
        });
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    !has_types && ConfigObjects::find(&grep.root()).has_config_type
}

fn sets_key<D: Doc>(property: &Node<'_, D>, config_key: &str) -> bool {
    let key = match property.kind().as_ref() {
        "shorthand_property_identifier" => return property.text() == config_key,
        "pair" => property.field("key"),
        // `get fmt() { ... }`
        "method_definition" => property.field("name"),
        _ => None,
    };
    key.is_some_and(|key| {
        // `['fmt']: { ... }`
        let name = if key.kind() == "computed_property_name" { key.child(1) } else { Some(key) };
        name.is_some_and(|name| pair_key_matches(&name, config_key))
    })
}

/// Remove a top-level key from each config object of the default export.
///
/// Unrecognized config shapes are left untouched. The returned content may
/// retain whitespace where the property was removed; callers format generated
/// configs after migration.
pub fn remove_config_key(
    vite_config_content: &str,
    config_key: &str,
) -> Result<MergeResult, Error> {
    let grep = SupportLang::TypeScript.ast_grep(vite_config_content);
    let config = ConfigObjects::find(&grep.root());
    let mut edits = Vec::new();
    for object in &config.objects {
        for property in object.children().filter(|property| sets_key(property, config_key)) {
            edits.push(property.range());
            if let Some(next) = property.next_all().find(|sibling| sibling.kind() != "comment")
                && next.kind() == ","
            {
                edits.push(next.range());
            }
        }
    }

    edits.sort_by_key(|range| std::cmp::Reverse(range.start));
    let updated = !edits.is_empty();
    let mut content = vite_config_content.to_owned();
    for range in edits {
        content.replace_range(range, "");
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
/// are transparent. Returns inside nested functions (e.g. an inline plugin's
/// `config()` hook) do NOT match, so destructive edits never touch them. Used by
/// transforms that rewrite in place (`wrap_lazy_plugins`).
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

pub(crate) fn is_define_config_call<D: Doc>(call_node: &Node<'_, D>) -> bool {
    call_node.kind() == "call_expression"
        && call_node.field("function").is_some_and(|f| f.text() == "defineConfig")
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
    object.kind() == "identifier"
        && property.kind() == "property_identifier"
        && ((object.text() == "module" && property.text() == "exports")
            || (object.text() == "exports" && property.text() == "default"))
}

/// Whether the nearest enclosing function of `return_node` is a `defineConfig`
/// callback.
pub(crate) fn is_direct_return_in_define_config_callback<D: Doc>(
    return_node: &Node<'_, D>,
) -> bool {
    enclosing_function(return_node).is_some_and(|function| is_define_config_callback(&function))
}

fn enclosing_function<'a, D: Doc>(node: &Node<'a, D>) -> Option<Node<'a, D>> {
    node.ancestors().find(|node| {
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
    let grep = SupportLang::TypeScript.ast_grep(&content_with_import);
    let objects = ConfigObjects::find(&grep.root());
    if objects.objects.is_empty() {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }
    let content = insert_config_property(&content_with_import, &objects, "pack", "tsdownConfig,");
    Ok(MergeResult { content, updated: true })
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
            "module.exports = createConfig({ lint: {} });",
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
    fn test_has_config_key_that_a_merge_cannot_edit() {
        let config = "const config = defineConfig({ fmt: {} });\n";
        let untyped = "const config = { fmt: {} };\n";
        for (source, has_key) in [
            (format!("export default defineConfig(() => {{ {untyped} return config; }});"), true),
            (format!("{untyped}export default defineConfig(config);"), true),
            (format!("{untyped}export default withPreset(config);"), true),
            (format!("{config}export default mergeConfig(config, defineConfig({{}}));"), true),
            (format!("{config}export default mergeConfig(config, vitestConfig);"), true),
            (format!("{config}export default defineConfig(() => mergeConfig(config, {{}}));"), true),
            ("export default mergeConfig(base, { fmt: {} });".into(), true),
            ("const make = () => ({ fmt: {} });\nexport default make();".into(), true),
            (
                "let config = { fmt: {} };\nif (ci) config = mergeConfig(config, ciConfig);\nexport default config;".into(),
                true,
            ),
            ("export default ci ? { fmt: {} } : load();".into(), true),
            ("export default defineConfig(() => ({ get fmt() { return {}; } }));".into(), true),
            ("export default defineConfig({ get 'fmt'() { return {}; } });".into(), true),
            ("export default defineConfig({ ['fmt']: {} });".into(), true),
            ("export default defineConfig({ get lint() { return { fmt: {} }; } });".into(), false),
            ("export default defineConfig({ [fmt]: {} });".into(), false),
            (
                "const withPreset = (config) => mergeConfig(base, config);\nexport default withPreset(defineConfig({ fmt: {} }));".into(),
                true,
            ),
            (
                format!("export default defineConfig(() => {{ const config = ci ? defineConfig({{ fmt: {{}} }}) : load(); return config; }});"),
                true,
            ),
            // The default export does not use these objects.
            (format!("{config}export default mergeConfig(base, defineConfig({{}}));"), false),
            (format!("{config}export default {{ test: {{ projects: [config] }} }};"), false),
            ("export default withPreset(defineConfig({}), { fmt: {} });".into(), false),
            (
                "function noise() { let config; config = { fmt: {} }; }\nlet config;\nconfig = defineConfig({});\nexport default config;".into(),
                false,
            ),
        ] {
            assert_eq!(has_config_key(&source, "fmt").unwrap(), has_key, "{source}");
        }
    }

    #[test]
    fn test_is_config_key_in_all_results() {
        for (source, expected) in [
            ("export default defineConfig({ staged: {} });", true),
            ("export default defineConfig({ ...shared, staged });", true),
            ("module.exports = { staged: {} };", true),
            // `vp staged` finds no config in one of the branches.
            ("export default { staged: ci ? { '*': 'vp check' } : undefined };", false),
            ("export default { staged: (ci && {}) as StagedConfig };", false),
            ("export default { staged: load() ?? null };", false),
            ("const staged = ci ? {} : undefined;\nexport default { staged };", false),
            ("export default { ...{ staged: {} }, staged: ci ? {} : undefined };", false),
            ("export default { staged: ci ? {} : undefined, ...{ staged: {} } };", true),
            ("let staged;\nif (ci) staged = {};\nexport default { staged };", false),
            (
                "let staged;\nif (ci) staged = {}; else staged = {};\nexport default { staged };",
                true,
            ),
            ("let staged;\nstaged = {};\nexport default { staged };", true),
            ("let config;\nif (ci) config = { staged: {} };\nexport default config;", false),
            (
                "let config;\nif (ci) config = { staged: {} }; else config = { staged: {} };\nexport default config;",
                true,
            ),
            ("let staged = {};\nif (ci) staged = undefined;\nexport default { staged };", false),
            ("let staged = {};\nif (ci) staged = load();\nexport default { staged };", true),
            ("export default { staged: ci ? {} : { '*': 'vp check' } };", true),
            ("export default { staged: load() || {} };", true),
            ("const staged = staged ? staged : {};\nexport default { staged };", true),
            ("export default ci ? { staged: {} } : defineConfig({ staged: {} });", true),
            ("export default defineConfig(async () => { return { staged: {} }; });", true),
            ("export default withPreset(defineConfig({ staged: {} }));", false),
            ("export default mergeConfig({ staged: {} }, load());", true),
            (
                "export default defineConfig(async () => mergeConfig(await a, { staged: {} }));",
                true,
            ),
            ("const make = () => ({ staged: {} });\nexport default make();", true),
            (
                "const base = { staged: {} };\nexport default mergeConfig(base, defineConfig({}));",
                true,
            ),
            (
                "let config = { staged: {} };\nif (ci) config = withCi(config);\nexport default config;",
                false,
            ),
            (
                "let config = { staged: {} };\nif (ci) config = { ...config, base: '/' };\nexport default config;",
                true,
            ),
            (
                "const make = (m) => { if (m) return make(0); return { staged: {} }; };\nexport default make(1);",
                true,
            ),
            (
                "const make = (m) => { if (m) return make(0); return {}; };\nexport default make(1);",
                false,
            ),
            ("const make = createFactory({ staged: {} });\nexport default make();", false),
            ("export default select(ci, { staged: {} }, {});", false),
            (
                "const select = (a, b) => ci ? a : b;\nexport default select({ staged: {} }, {});",
                false,
            ),
            ("export default mergeConfig(shared, defineConfig({ staged: {} }));", true),
            ("export default ci ? { staged: {} } : {};", false),
            ("export default ci ? { staged: {} } : { ...shared };", false),
            ("export default ci ? { staged: {} } : load();", false),
            ("export default mergeConfig(base, ci ? { staged: {} } : {});", false),
            ("export default () => { if (ci) return { staged: {} }; return {}; };", false),
            ("export default () => { if (ci) return { staged: {} }; return; };", false),
            ("let config = {};\nif (ci) config = { staged: {} };\nexport default config;", false),
            ("const a = {};\nexport default ci ? mergeConfig(a, a) : { staged: {} };", false),
            ("const a = { staged: {} };\nexport default (a) => { return a; };", false),
            ("export default defineConfig(() => { const a = () => { return {}; }; });", false),
            ("const config = config;\nexport default config;", true),
            ("export default load();", false),
            ("const staged = {};", false),
            // Each branch must assign the variable.
            ("let staged;\nif (ci) log(); else staged = {};\nexport default { staged };", false),
            (
                "let staged;\nif (ci) { staged = {}; } else { if (a) staged = {}; }\nexport default { staged };",
                false,
            ),
            (
                "let staged;\nif (ci) { log(); staged = {}; } else if (a) staged = {}; else { staged = {}; }\nexport default { staged };",
                true,
            ),
            (
                "let staged;\nif (ci) { throw new Error(); } else { staged = {}; }\nexport default { staged };",
                true,
            ),
            // The file deletes the key, or sets it to an empty value.
            (
                "const config = { staged: {} };\nif (ci) delete config.staged;\nexport default config;",
                false,
            ),
            (
                "const config = { staged: {} };\ndelete (config as any)?.['staged'];\nexport default config;",
                false,
            ),
            ("const config = { staged: {} };\ndelete config[key];\nexport default config;", false),
            (
                "const config = { staged: {} };\nconfig.staged = ci ? {} : undefined;\nexport default config;",
                false,
            ),
            ("const config = { staged: {} };\nconfig.staged = {};\nexport default config;", true),
            ("const config = { staged: {} };\ndelete config.lint;\nexport default config;", true),
            ("delete process.env[key];\nexport default { staged: {} };", true),
            // A later spread can replace the key with an empty value.
            (
                "const a = ci ? { staged: undefined } : {};\nexport default { staged: {}, ...a };",
                false,
            ),
            ("export default { staged: {}, ...(ci && { staged: null }) };", false),
            ("export default { staged: {}, ...{ ...{ staged: undefined } } };", false),
            (
                "const get = () => ({ staged: undefined });\nexport default { staged: {}, ...get() };",
                false,
            ),
            ("const a = { staged: undefined };\nexport default { ...a, staged: {} };", true),
            ("export default { staged: {}, ...(ci ? { staged: {} } : {}) };", true),
            ("export default { staged: {}, ...{ test: { staged: undefined } } };", true),
            ("export default { staged: {}, ...shared };", true),
            // The file shows the property or the function that the value comes from.
            (
                "const a = { staged: ci ? undefined : {} };\nexport default { ...a, staged: a.staged };",
                false,
            ),
            ("const a = { staged: {} };\nexport default { ...a, staged: a.staged };", true),
            ("const a = { base: '/' };\nexport default { staged: a['staged'] };", false),
            ("const a = { ...shared };\nexport default { staged: a.staged };", true),
            ("const a = { ...{ staged: null } };\nexport default { staged: a?.staged! };", false),
            (
                "const a = { ...{ base: '/' }, staged: {} };\nexport default { staged: a.staged };",
                true,
            ),
            (
                "const a = { b: ci ? { staged: {} } : {} };\nexport default { staged: a.b.staged };",
                false,
            ),
            ("const get = () => (ci ? undefined : {});\nexport default { staged: get() };", false),
            ("const get = () => ({});\nexport default { staged: get() };", true),
            (
                "function get() { if (ci) return; return {}; }\nexport default { staged: get() };",
                false,
            ),
            ("function get() { if (ci) { return {}; } }\nexport default { staged: get() };", false),
            (
                "function get() { if (ci) return {}; else return {}; }\nexport default { staged: get() };",
                true,
            ),
            (
                "async function get() { return null; }\nexport default async () => ({ staged: await get() });",
                false,
            ),
            ("import { get } from './a';\nexport default { staged: get() };", true),
            ("import a from './a';\nexport default { staged: a.staged };", true),
            // `?.` gives `undefined` if its object is empty.
            (
                "const a = ci ? undefined : { staged: {} };\nexport default { staged: a?.staged };",
                false,
            ),
            (
                "const get = () => { if (ci) return { staged: {} }; };\nexport default { staged: get()?.staged };",
                false,
            ),
            (
                "const a = ci ? undefined : { b: { staged: {} } };\nexport default { staged: a?.b.staged };",
                false,
            ),
            (
                "const get = ci ? undefined : () => ({});\nexport default { staged: get?.() };",
                false,
            ),
            ("import a from './a';\nexport default { staged: a?.staged };", false),
            ("import a from './a';\nexport default { staged: a?.staged ?? {} };", true),
            // The check does not follow these values of the file.
            ("const { staged } = { staged: undefined };\nexport default { staged };", false),
            ("const make = (staged) => ({ staged });\nexport default make();", false),
            ("export default { staged: void 0 };", false),
            ("export default { get staged() { return ci ? undefined : {}; } };", false),
            ("export default { get staged() { return {}; } };", true),
            ("const a = { get: () => undefined };\nexport default { staged: a.get() };", false),
            ("const a = { get: () => ({}) };\nexport default { staged: a.get() };", true),
            (
                "const a = { b: 1, staged: {}, c: null };\nexport default { staged: a.b ? a.staged : a.c };",
                false,
            ),
            (
                "const a = { b: { staged: undefined } };\nexport default { staged: {}, ...a.b };",
                false,
            ),
            ("const a = a.b;\nexport default { staged: a };", false),
            ("export default { staged: ['a', 'b'].map(createConfig) };", true),
            // Code that writes to another object.
            (
                "names.forEach((name) => { alias[name] = resolve(name); });\nexport default { staged: {} };",
                true,
            ),
            (
                "for (const [key, value] of env) define[key] = value;\nexport default { staged: {} };",
                true,
            ),
            // Vite rejects a config function without a result.
            (
                "export default defineConfig(({ mode }) => { switch (mode) { case 'lib': return { staged: {} }; default: return { staged: {} }; } });",
                true,
            ),
            (
                "export default defineConfig(({ mode }) => { if (mode) { return { staged: {} }; } else if (ci) { return { staged: {} }; } });",
                true,
            ),
            (
                "const get = (m) => { switch (m) { case 'a': case 'b': return { staged: {} }; default: throw new Error(); } };\nexport default get();",
                true,
            ),
            (
                "const get = () => { try { return { staged: {} }; } catch { return { staged: {} }; } };\nexport default get();",
                true,
            ),
            (
                "const get = (m) => { switch (m) { case 'a': return {}; } };\nexport default { staged: get() };",
                false,
            ),
            (
                "const get = () => { try { return load(); } catch {} };\nexport default { staged: get() };",
                false,
            ),
            ("export default function config({ mode }) { return { staged: {} }; }", true),
            (
                "function config() { return { staged: {} }; }\nexport default defineConfig(config);",
                true,
            ),
            // A property of an import.
            ("import a from './a';\nconst { staged } = a;\nexport default { staged };", true),
            ("const { a: { staged } } = require('./a');\nmodule.exports = { staged };", true),
            (
                "export default async () => { const { default: a } = await import('./a'); return { staged: a.staged }; };",
                true,
            ),
            ("const a = { staged: {} };\na.staged = a.empty;\nexport default a;", false),
        ] {
            assert_eq!(is_config_key_in_all_results(source, "staged"), expected, "{source}");
        }
        let reassigned = format!(
            "let config = {{ staged: {{}} }};\n{}export default config;",
            "if (ci) config = mergeConfig(config, preset);\n".repeat(30)
        );
        assert!(is_config_key_in_all_results(&reassigned, "staged"));
        let reassigned = format!(
            "let staged = {{}};\n{}export default {{ staged }};",
            "if (ci) staged = select() ? staged : { ...staged };\n".repeat(30)
        );
        assert!(is_config_key_in_all_results(&reassigned, "staged"));
    }

    #[test]
    fn test_merge_skips_a_key_that_the_config_deletes() {
        let source = "const config: UserConfig = { ...shared };\ndelete config.lint;\nexport default config;\n";
        for (key, updated) in [("lint", false), ("fmt", true)] {
            let result = merge_json_config_content(source, "{}", key).unwrap();
            assert_eq!(result.updated, updated, "{key}");
        }
    }

    #[test]
    fn test_merge_next_to_code_that_writes_to_another_object() {
        for code in [
            "names.forEach((name) => { input[name] = name; });",
            "const alias = entries.reduce((all, [key, value]) => { all[key] = value; return all; }, {});",
            "for (const key of keys) define[key] = '\"' + key + '\"';",
        ] {
            let source = format!("{code}\nexport default defineConfig({{}});");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
        }
    }

    #[test]
    fn test_merge_config_into_a_returned_variable() {
        for (value, spread) in [
            ("{ base: '/' }", "...config,"),
            ("ci ? mergeConfig(a, b) : {}", "...config,"),
            ("await load()", "...config,"),
            ("load()", "...(await config),"),
            ("Promise.resolve({ base: '/' })", "...(await config),"),
            ("ci ? { base: '/' } : load()", "...(await config),"),
            ("defineConfig(load())", "...(await config),"),
        ] {
            let source =
                format!("export default async () => {{ const config = {value}; return config; }};");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(
                result.content.contains(&format!("return {{\n  {spread}\n  fmt: {{}},\n}};")),
                "{}",
                result.content
            );
        }
    }

    #[test]
    fn test_merge_config_into_a_config_with_a_type() {
        let types = "import * as presets from './presets';
import type { ProjectConfig, UserConfig as Preset } from './presets';
import type { UserConfig as ViteConfig } from 'vite';
import type { UserConfig as OldConfig } from '@voidzero-dev/vite-plus';
type Server = Pick<UserConfig, 'server'>;
interface Base { base: string }
interface Test extends UserConfig { test: object }
type Loop = Loop;
type Create = (env: ConfigEnv) => UserConfig;
";
        for (ty, updated) in [
            ("UserConfig", true),
            ("ViteConfig", true),
            ("OldConfig", true),
            ("vite.UserConfigExport", true),
            ("import('vite').UserConfig", true),
            ("UserConfig & { plugins: Array<Pick<Plugin, 'name'>> }", true),
            ("Partial<UserConfig>", true),
            ("Record<string, any>", true),
            ("{ base: string; [key: string]: unknown }", true),
            ("Test", true),
            ("any", true),
            ("ProjectConfig & UserConfig", true),
            // This file does not show the properties of these types.
            ("ProjectConfig", false),
            ("Partial<ProjectConfig>", false),
            ("Preset", false),
            ("presets.UserConfig", false),
            ("import('./presets').UserConfig", false),
            ("typeof base", false),
            ("ReturnType<typeof defineConfig>", false),
            ("Loop", false),
            ("Record<'server', any>", false),
            ("{ [key in 'server']: unknown }", false),
            ("Pick<UserConfig, 'server'>", false),
            ("Omit<UserConfig, 'plugins'>", true),
            ("Omit<UserConfig, | 'plugins' | \"test\">", true),
            ("Omit<UserConfig, 'fmt'>", false),
            ("Omit<UserConfig, 'plugins' | \"fmt\">", false),
            ("Omit<UserConfig, Keys>", false),
            ("Omit<Server, 'port'>", false),
            ("Partial<Pick<UserConfig, 'server'>>", false),
            ("{ base: string }", false),
            ("Server", false),
            ("Base", false),
            ("Server & Base", false),
        ] {
            for (config, updated) in [
                (format!("const config: {ty} = {{}};\nexport default config;"), updated),
                (format!("export default {{}} satisfies {ty};"), updated),
                (format!("export default defineConfig((): {ty} => ({{}}));"), updated),
                (format!("export default async (): Promise<{ty}> => ({{}});"), updated),
                (format!("export default defineConfig(() => ({{}}) as {ty});"), true),
                (
                    format!("const config: () => {ty} = () => ({{}});\nexport default config;"),
                    updated,
                ),
            ] {
                let source = format!("{types}{config}");
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert_eq!(result.updated, updated, "{source}");
            }
        }
    }

    #[test]
    fn test_needs_vite_plus_types() {
        for (source, expected) in [
            ("import { UserConfig } from 'vite';\nexport default {} satisfies UserConfig;", true),
            (
                "import { UserConfig } from 'vite-plus';\nexport default {} satisfies UserConfig;",
                false,
            ),
            // `vite-plus/test` does not add the blocks to `UserConfig`.
            (
                "import { UserConfig } from 'vite';\nimport { playwright } from \"vite-plus/test\";\nexport default {} satisfies UserConfig;",
                true,
            ),
            ("export default {} satisfies import('vite-plus').UserConfig;", false),
            (
                "import { UserConfig } from 'vite';\nimport { mergeConfig } from \"vite-plus/config\";\nexport default {} satisfies UserConfig;",
                false,
            ),
            (
                "/// <reference types=\"vite-plus\" />\nimport { UserConfig } from 'vite';\nexport default {} satisfies UserConfig;",
                false,
            ),
            (
                "import { UserConfig } from 'vite';\nexport default { lint: { jsPlugins: ['vite-plus'] } } satisfies UserConfig;",
                true,
            ),
            ("const config: Record<string, any> = {};\nexport default config;", false),
            ("export default (): UserConfig => ({});", true),
            (
                "import { UserConfig as Config } from 'vite';\nexport default (): Config => ({});",
                true,
            ),
            ("import { UserConfig } from 'vite';\nexport default {} as UserConfig;", false),
            ("const config: any = {};\nexport default config;", false),
            ("const config: UserConfig = {};\nexport default defineConfig({ base: '/' });", false),
            ("import { defineConfig } from 'vite';\nexport default defineConfig({});", false),
        ] {
            assert_eq!(needs_vite_plus_types(source), expected, "{source}");
        }
    }

    #[test]
    fn test_merge_config_into_a_returned_variable_with_a_type() {
        for (ty, updated) in [("UserConfig", true), ("Promise<UserConfig>", false)] {
            let source =
                format!("export default () => {{ const config: {ty} = load(); return config; }};");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert_eq!(result.updated, updated, "{ty}");
            assert_eq!(result.content.contains("...config,"), updated, "{ty}");
        }
    }

    #[test]
    fn test_merge_config_of_a_variable_in_scope() {
        for (source, expected) in [
            // The merge edits the config that `mergeConfig` gets.
            (
                "const config = defineConfig({});\nexport default mergeConfig(config, vitestConfig);",
                "const config = defineConfig({\n  fmt: {},\n});\nexport default mergeConfig(config, vitestConfig);",
            ),
            // Another function has a variable with the same name.
            (
                "function preview() { const config: UserConfig = {}; }\nexport default defineConfig(async () => { const { config } = load(); return config; });",
                "function preview() { const config: UserConfig = {}; }\nexport default defineConfig(async () => { const { config } = load(); return {\n  ...(await config),\n  fmt: {},\n}; });",
            ),
            (
                "const config: UserConfig = {};\nexport default defineConfig(async (config) => { return config; });",
                "const config: UserConfig = {};\nexport default defineConfig(async (config) => { return {\n  ...(await config),\n  fmt: {},\n}; });",
            ),
            (
                "function preview() { const config: UserConfig = {}; }\nexport default defineConfig(() => { const config: UserConfig = {}; return config; });",
                "function preview() { const config: UserConfig = {}; }\nexport default defineConfig(() => { const config: UserConfig = {\n  fmt: {},\n}; return config; });",
            ),
        ] {
            let result = merge_json_config_content(source, "{}", "fmt").unwrap();
            assert_eq!(result.content, expected);
        }
        // These functions and types have their own `config`.
        for source in [
            "type Extend = (config: UserConfig) => UserConfig;",
            "interface Preset { extend(config: UserConfig): UserConfig }",
            "const plugin = () => { let config; return { configResolved(value) { config = value; } }; };",
            "const plugin = { config(config) { config.base = '/'; } };",
        ] {
            let source =
                format!("{source}\nconst config = defineConfig({{}});\nexport default config;");
            assert!(is_plain_vite_config(&source), "{source}");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(
                result.content.contains("config = defineConfig({\n  fmt: {},\n});"),
                "{source}"
            );
        }
        let reassigned = format!(
            "let config = defineConfig({{}});\n{}export default config;",
            "if (ci) config = withPreset(config);\n".repeat(30)
        );
        assert!(!has_config_key(&reassigned, "fmt").unwrap());
        let imported = "import config from './config';\nfunction preview() { const config: UserConfig = {}; }\nexport default config;";
        assert!(!merge_json_config_content(imported, "{}", "fmt").unwrap().updated);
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
    fn test_merge_json_config_content_adds_the_block_after_spreads() {
        for (config, expected) in [
            ("{}", "{\n  fmt: {},\n}"),
            ("{ base: '/' }", "{\n  fmt: {},\n  base: '/'\n}"),
            ("{\n\n  base: '/',\n}", "{\n  fmt: {},\n  base: '/',\n}"),
            ("{ ...shared }", "{ ...shared,\n  fmt: {},\n}"),
            ("{ ...shared, }", "{ ...shared,\n  fmt: {},\n}"),
            ("{ ...shared, base: '/' }", "{ ...shared,\n  fmt: {},\n  base: '/'\n}"),
            (
                "{ ...first, base: '/', ...second, build: {} }",
                "{ ...first, base: '/', ...second,\n  fmt: {},\n  build: {}\n}",
            ),
            ("{\n  ...shared\n}", "{\n  ...shared,\n  fmt: {},\n}"),
            (
                "{\n    ...shared,\n    base: '/',\n}",
                "{\n    ...shared,\n    fmt: {},\n    base: '/',\n}",
            ),
            (
                "{\n  ...shared, // Shared by the apps\n  // The base\n  base: '/',\n}",
                "{\n  ...shared, // Shared by the apps\n  fmt: {},\n  // The base\n  base: '/',\n}",
            ),
            (
                "{\n  ...shared // Shared by the apps\n}",
                "{\n  ...shared, // Shared by the apps\n  fmt: {},\n}",
            ),
            ("{ // The config\n  base: '/',\n}", "{ // The config\n  fmt: {},\n  base: '/',\n}"),
            ("() => {\n  return load();\n}", "() => {\n  return load();\n}"),
            (
                "async (env) => {\n  return env;\n}",
                "async (env) => {\n  return {\n    ...(await env),\n    fmt: {},\n  };\n}",
            ),
        ] {
            let source = format!("export default defineConfig({config});\n");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert_eq!(result.content, format!("export default defineConfig({expected});\n"));
            assert_eq!(result.updated, config != expected);
        }
    }

    #[test]
    fn test_plain_vite_config() {
        // The number of blocks that a merge adds, and whether nothing else can set the key.
        for (source, count, is_plain) in [
            ("export default { base: '/' };", 1, true),
            ("export default { base: '/' } satisfies UserConfig;", 1, true),
            ("export default defineConfig({ base: '/' });", 1, true),
            ("export default defineConfig(async ({ mode }) => ({ base: '/' }));", 1, true),
            ("export default () => ({ base: '/' });", 1, true),
            ("module.exports = { base: '/' };", 1, true),
            ("const config: UserConfig = {};\nexport default defineConfig(config);", 1, true),
            ("const config = {} satisfies UserConfig;\nexport default config;", 1, true),
            ("const config = defineConfig({});\nexport { config as default };", 1, true),
            ("export default defineConfig((env) => env.isPreview ? {} : { base: '/' });", 2, true),
            (
                "export default defineConfig(() => { log(); if (ci) { return {}; } return {}; });",
                2,
                true,
            ),
            ("let config: UserConfig;\nconfig = {};\nexport default config;", 1, true),
            // Other code can set the key.
            ("export default defineConfig({ ...shared });", 1, false),
            ("export default defineConfig({ [key]: {} });", 1, false),
            (
                "export default defineConfig(() => { if (ci) return {}; return { ...a }; });",
                2,
                false,
            ),
            ("export default withPreset(defineConfig({}));", 1, false),
            ("export default mergeConfig(defineConfig({}), defineConfig({}));", 1, false),
            (
                "const config: UserConfig = {};\nconfig.fmt = load();\nexport default config;",
                1,
                false,
            ),
            (
                "const config: UserConfig = {};\nassign(config, base);\nexport default config;",
                1,
                false,
            ),
            ("module.exports = {};\nmodule.exports.fmt = load();", 1, false),
            ("module.exports = {};\nObject.assign(module.exports, base);", 1, false),
            ("export default defineConfig(async () => { const a = load(); return a; });", 1, false),
            (
                "export default defineConfig(() => { const a = mergeConfig(b, c); return a; });",
                1,
                false,
            ),
            ("export default defineConfig(() => { const a = {}; return a; });", 1, false),
            (
                "const config = {} as const;\nexport default defineConfig(() => { return config; });",
                1,
                false,
            ),
            // A merge cannot edit each result.
            ("const config = {} as const;\nexport default defineConfig(config);", 0, false),
            ("export default defineConfig({} as const);", 0, false),
            ("export default defineConfig(<const>{});", 0, false),
            ("const config = load();\nexport default () => { return config; };", 0, false),
            (
                "export default defineConfig(() => { const a = Promise.resolve({}); return a; });",
                0,
                false,
            ),
            (
                "export default defineConfig(() => { const a = ci ? {} : load(); return a; });",
                0,
                false,
            ),
            ("import a from './a';\nexport default defineConfig(() => { return a; });", 0, false),
            ("const config = {};\nexport default defineConfig(config);", 0, false),
            ("export default load();", 0, false),
            ("export default withPreset({});", 0, false),
            ("export default defineConfig(withPreset({}));", 0, false),
            ("import config from './config';\nexport default config;", 0, false),
            ("export { default } from './config';", 0, false),
            ("export default defineConfig(() => { if (ci) return load(); return {}; });", 0, false),
            ("export default ci ? defineConfig({}) : load();", 0, false),
            ("const config = { ...config };", 0, false),
            ("const a = b;\nconst b = a;\nexport default a;", 0, false),
        ] {
            let result = merge_json_config_content(source, "{}", "fmt").unwrap();
            assert_eq!(result.content.matches("fmt: {}").count(), count, "{}", result.content);
            assert_eq!(result.updated, count > 0, "{source}");
            assert_eq!(is_plain_vite_config(source), is_plain, "{source}");
        }
    }

    #[test]
    fn test_config_objects_ignore_other_configs() {
        let unit = "const unit = defineConfig({ lint: {} });";
        let preview = "export const preview = defineConfig(() => ({ lint: {} }));";
        for config in ["{ test: { projects: [unit] } }", "{ environments: { ssr: unit } }"] {
            for (before, after) in [
                ("export default defineConfig(", ");"),
                ("const config: UserConfig = ", ";\nexport default defineConfig(config);"),
                ("export default mergeConfig(base, defineConfig(", "));"),
            ] {
                let source = format!("{unit}\n{preview}\n{before}{config}{after}\n");
                assert!(!has_config_key(&source, "lint").unwrap(), "{source}");
                assert!(!remove_config_key(&source, "lint").unwrap().updated, "{source}");
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert!(result.content.starts_with(&format!("{unit}\n{preview}\n")));
                assert_eq!(result.content.matches("fmt: {}").count(), 1, "{}", result.content);
            }
        }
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
  const config = mergeConfig(createConfig(), {{}});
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
    ...configObject,
    lint: {
      rules: {
        'no-console': 'warn',
      },
    },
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
        let result = merge_json_config(&vite_config_path, &oxlint_config_path, "lint").unwrap();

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
        let result = merge_json_config(&vite_config_path, &jsonc_config_path, "fmt").unwrap();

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

        let result = merge_json_config(&vite_config_path, &jsonc_config_path, "lint").unwrap();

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
const base = {};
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
const base = {};
export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return {
      ...base,
      lint: {
        // costs $200
        "message": "$$$CONFIG __VITE_PLUS_CONFIG___"
      },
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
        for ending in [" // note", " // note\n", "\n// note\r\n", " // first\n// note"] {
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
            "const options = createConfig();\nexport default options;",
            "module.exports = createConfig({ server: { port: 3000 } });",
            "import { defineConfig } from 'vite-plus';\nimport { config } from './config';\nexport default defineConfig(config);",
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
        // No config object for each result — the caller must handle `updated:
        // false` (warn and point at a manual edit) instead of corrupting these.
        for vite_config in [
            // The argument of another function.
            "module.exports = createConfig({\n  create: { defaultTemplate: \"@a\" },\n});",
            // The object is in another file.
            "import config from './config';\nexport default config;",
            // `return someVar` from a defineConfig callback.
            "export default defineConfig(() => {\n  const cfg = createConfig();\n  return cfg;\n});",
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
