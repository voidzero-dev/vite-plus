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

mod config_objects;
mod key_override;

use config_objects::{ConfigObjects, find_config_objects};
pub use key_override::{KeyOverride, config_key_override};
use key_override::{block_applies, block_can_be_type_error};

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
/// * `after_spreads` - Put the block after the last spread of each config object, so that the spread
///   cannot replace it. This also replaces an existing block. Without this option, the block is the
///   first property, so that a spread or another property can replace it.
///
/// # Returns
///
/// Returns a `MergeResult` containing:
/// - `content`: The updated vite config content
/// - `updated`: Whether any changes were made. The merge does not add a block that another object
///   always replaces, or that TypeScript can reject because the type of a later spread has the key.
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
    after_spreads: bool,
) -> Result<MergeResult, Error> {
    // Read the vite config file
    let vite_config_content = std::fs::read_to_string(vite_config_path)?;

    // Read the JSON/JSONC config file directly
    // JSON/JSONC content is valid JS (comments are valid in JS too)
    let js_config = std::fs::read_to_string(json_config_path)?;

    let position = if after_spreads { Position::AfterSpreads } else { Position::First };
    let result = merge_json_config_content(
        vite_config_path,
        &vite_config_content,
        &js_config,
        config_key,
        position,
    )?;
    // Another value can replace the whole object with the block, such as in a function around it.
    if result.updated
        && (!block_applies(vite_config_path, &result.content, config_key)?
            || (!after_spreads
                && config_key_override(vite_config_path, config_key)? == KeyOverride::Possible
                && block_can_be_type_error(vite_config_path, &result.content, config_key)?))
    {
        return Ok(MergeResult { content: vite_config_content, updated: false });
    }
    Ok(result)
}

/// Where a merge puts a block in a config object.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Position {
    First,
    /// After the last spread, or first if the object has no spread
    AfterSpreads,
}

/// Add the JSON config under `config_key` to each supported Vite config object.
fn merge_json_config_content(
    vite_config_path: &Path,
    vite_config_content: &str,
    ts_config: &str,
    config_key: &str,
    position: Position,
) -> Result<MergeResult, Error> {
    let mut config = strip_schema_property(ts_config);
    let trimmed = config.trim_end();
    let value_end = value_end_before_line_comments(trimmed).unwrap_or(trimmed.len());
    config.to_mut().insert(value_end, ',');
    // A branch the merge rules cannot rewrite would silently lose the merged config.
    insert_config_property(
        vite_config_path,
        vite_config_content,
        config_key,
        &config,
        position,
        true,
    )
}

/// Insert `config_key` at `position` in each Vite config object. `value` ends with the comma of the
/// property and can have a line comment after it.
///
/// The insertion keeps the source text of the other properties. A replacement of the whole object
/// would indent it again, which changes the lines of a template literal.
fn insert_config_property(
    vite_config_path: &Path,
    content: &str,
    config_key: &str,
    value: &str,
    position: Position,
    require_complete: bool,
) -> Result<MergeResult, Error> {
    let grep = SupportLang::TypeScript.ast_grep(content);
    let ConfigObjects { configs, complete, .. } =
        find_config_objects(&grep.root(), vite_config_path)?;
    let mut content = content.to_owned();
    if configs.is_empty() || (require_complete && !complete) {
        return Ok(MergeResult { content, updated: false });
    }

    let mut edits: Vec<_> = configs
        .iter()
        .flat_map(|config| property_insertion(&content, config, config_key, value, position))
        .collect();
    edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
    for (range, replacement) in edits {
        content.replace_range(range, &replacement);
    }
    Ok(MergeResult { content, updated: true })
}

/// Whether `node` is in the `projects` or `workspace` list, which holds Vitest projects.
fn is_in_projects<D: Doc>(node: &Node<'_, D>) -> bool {
    ["projects", "workspace"].iter().any(|list| {
        (node.kind() == "shorthand_property_identifier" && node.text() == *list)
            || node.ancestors().any(|ancestor| {
                ancestor.kind() == "pair"
                    && ancestor.field("key").is_some_and(|key| pair_key_matches(&key, list))
            })
    })
}

/// The edits that put `config_key` at `position` in `config`: an object literal, or the variable of a
/// `return config` statement, which becomes `return { ..., ...config }`.
fn property_insertion<D: Doc>(
    content: &str,
    config: &Node<'_, D>,
    config_key: &str,
    value: &str,
    position: Position,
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
        let mut lines = [property(&inner), format!("...{},", config.text())];
        if position == Position::AfterSpreads {
            lines.reverse();
        }
        let [first, last] = lines;
        let object = format!("{{\n{inner}{first}\n{inner}{last}\n{outer}}}");
        return vec![(config.range(), object)];
    };
    let (Some(first), Some(last)) = (middle.first(), middle.last()) else {
        let object = format!("\n{inner}{}\n{outer}", property(&inner));
        return vec![(open.range().end..close.range().start, object)];
    };

    let before = open.range().end..first.range().start;
    let after = last.range().end..close.range().start;
    let indent = content[before.clone()].rsplit_once('\n').map(|(_, indent)| indent);
    let close_line =
        (!content[after.clone()].contains('\n')).then(|| (after, format!("\n{outer}")));

    if position == Position::AfterSpreads {
        // The start of the next property or comment, without the comma after `index`
        let next = |index: usize| {
            let comma = middle[index + 1..]
                .iter()
                .position(|child| child.kind() != "comment")
                .map(|offset| index + 1 + offset)
                .filter(|comma| middle[*comma].kind() == ",");
            (comma, middle.get(comma.unwrap_or(index) + 1).unwrap_or(close).range().start)
        };
        let spread = middle.iter().rposition(|child| child.kind() == "spread_element");
        let existing = middle.iter().rposition(|child| property_sets_key(child, config_key));
        if let Some(existing) = existing.filter(|existing| spread.is_none_or(|s| s < *existing)) {
            let (comma, _) = next(existing);
            let range = middle[existing].range();
            let end = comma.map_or(range.end, |comma| middle[comma].range().end);
            // A comment at the end of the value must not hide the code after it.
            let last_line = value.trim_end().lines().next_back();
            let has_comment = last_line.is_some_and(|line| line.contains("//"));
            let line_break = if has_comment { "\n" } else { "" };
            return vec![(range.start..end, format!("{}{line_break}", property(&inner)))];
        }
        if let Some(spread) = spread {
            let indent = indent.unwrap_or(&inner);
            let mut edits = Vec::new();
            if let Some(existing) = existing {
                edits.push((middle[existing].range().start..next(existing).1, String::new()));
            }
            if !content[before.clone()].contains('\n') {
                edits.push((before, format!("\n{indent}")));
            }
            let (comma, mut following) = next(spread);
            let mut end =
                comma.map_or(middle[spread].range().end, |comma| middle[comma].range().end);
            let mut separator = if comma.is_some() { "" } else { "," };
            // `...shared, // comment`. On one line, a comment can also be for the next property.
            let line_end = content[end..].find('\n').map_or(content.len(), |offset| end + offset);
            let is_on_line = |child: &&Node<'_, D>| (end..line_end).contains(&child.range().start);
            let on_line: Vec<_> =
                middle[comma.unwrap_or(spread) + 1..].iter().take_while(is_on_line).collect();
            if on_line.iter().all(|child| child.kind() == "comment")
                && let Some(comment) = on_line.first()
            {
                if comma.is_none() {
                    edits.push((end..end, separator.to_owned()));
                    separator = "";
                }
                end = comment.range().end;
                following = middle
                    .iter()
                    .find(|child| child.range().start >= end)
                    .unwrap_or(close)
                    .range()
                    .start;
            }
            let block = format!("{separator}\n{indent}{}", property(indent));
            let is_last = following == close.range().start;
            if content[end..following].contains('\n') {
                edits.push((end..end, block));
            } else {
                let line_break = if is_last { &outer } else { &indent };
                edits.push((end..following, format!("{block}\n{line_break}")));
            }
            if !is_last {
                edits.extend(close_line);
            }
            return edits;
        }
    }

    if let Some(indent) = indent {
        return vec![(before.end..before.end, format!("{}\n{indent}", property(indent)))];
    }
    let mut edits = vec![(before, format!("\n{inner}{}\n{inner}", property(&inner)))];
    edits.extend(close_line);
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
/// writing a key that is dead at runtime. The file also stays unchanged if the
/// default export has another result, such as `ci ? defineConfig({...}) : load()`.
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

    upsert_json_config_content(vite_config_path, &vite_config_content, &js_config, config_key)
}

/// Set `config_key` to `ts_config` in every direct config object (see
/// [`upsert_json_config`]). Splices are raw byte-range edits; the JS caller is
/// expected to reformat afterwards, so indentation is not handled here.
fn upsert_json_config_content(
    vite_config_path: &Path,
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
    let (configs, complete) = find_direct_config_objects(&root, vite_config_path)?;
    if !complete {
        return Ok(MergeResult { content: vite_config_content.to_owned(), updated: false });
    }

    // Byte-range edits: (start, end, replacement). An empty range is an insert.
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    // Direct config objects, keyed by range start, with whether the key exists.
    let mut direct_objects: Vec<(usize, bool)> = Vec::new();

    for node in root.dfs() {
        match node.kind().as_ref() {
            "object" => {
                if configs.contains(&node.range()) {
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
/// `plugins: [{ fmt: ... }]`), Vitest projects, and declarations that the default export does not use
/// are ignored.
/// For a key that a spread or `return config` supplies, see [`config_key_override`].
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
            && !is_in_projects(&node)
    }))
}

fn export_specifier_name<D: Doc>(specifier: &Node<'_, D>) -> Option<String> {
    let name = specifier.field("alias").or_else(|| specifier.field("name"))?;
    Some(name.text().trim_matches(['\'', '"']).to_owned())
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

/// The ranges of the object literals that the default export evaluates to, and whether they are its
/// only results.
fn find_direct_config_objects<'a, D: Doc>(
    root: &Node<'a, D>,
    vite_config_path: &'a Path,
) -> Result<(Vec<Range<usize>>, bool), Error> {
    let ConfigObjects { configs, other_values, known, .. } =
        find_config_objects(root, vite_config_path)?;
    if known {
        let count = configs.len() + other_values.len();
        let objects: Vec<_> = configs
            .iter()
            .chain(&other_values)
            .filter(|config| is_direct_config_object(config))
            .map(Node::range)
            .collect();
        let complete = objects.len() == count;
        return Ok((objects, complete));
    }
    let unused = unused_declaration_ranges(root);
    let objects = root
        .dfs()
        .filter(|node| {
            is_direct_config_object(node)
                && !range_in_any(&node.range(), &unused)
                && !is_in_projects(node)
        })
        .map(|node| node.range())
        .collect();
    Ok((objects, true))
}

fn is_direct_config_object<D: Doc>(node: &Node<'_, D>) -> bool {
    node.kind() == "object" && is_direct_recognized_config_object(node)
}

/// Remove a top-level key from each direct config object that the default export evaluates to.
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
    let (configs, _) = find_direct_config_objects(&root, Path::new(""))?;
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
        if !configs.contains(&parent_object.range()) {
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
            if !is_value_reference(&desc)
                || is_shadowed_before_module_scope(&desc, name.as_ref())
                || is_in_projects(&desc)
            {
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
        for clause in statement.children().filter(|child| child.kind() == "export_clause") {
            for specifier in clause.children().filter(|child| child.kind() == "export_specifier") {
                if specifier.children().any(|child| child.kind() == "type") {
                    continue;
                }
                if export_specifier_name(&specifier).as_deref() == Some("default")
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

/// Rules that find these Vite config shapes. `insert_config_property` adds a property to each:
/// 1. For object literal: `defineConfig({ ... })`
/// 2. For arrow function with direct return: `defineConfig((env) => ({ ... }))`, also `async`
///    and with any parameters
/// 3. For return object literal inside defineConfig callback: `return { ... }`
/// 4. For return variable inside defineConfig callback: `return configObj` -> `return { ..., ...configObj }`
/// 5. For plain object export: `export default { ... }`
/// 6. For satisfies pattern: `export default { ... } satisfies Type`
///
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
    let position = match config_key_override(vite_config_path, "pack")? {
        KeyOverride::Always => {
            return Ok(MergeResult { content: vite_config_content, updated: false });
        }
        KeyOverride::Possible => Position::AfterSpreads,
        KeyOverride::Never => Position::First,
    };
    merge_tsdown_config_content(
        vite_config_path,
        &vite_config_content,
        tsdown_config_path,
        position,
    )
}

/// Merge tsdown config into vite config content
///
/// This adds:
/// 1. An import statement: `import tsdownConfig from './tsdown.config.ts'`
/// 2. The pack config in defineConfig: `pack: tsdownConfig`
///
/// This function is idempotent - running it multiple times will not create duplicates.
fn merge_tsdown_config_content(
    vite_config_path: &Path,
    vite_config_content: &str,
    tsdown_config_path: &str,
    position: Position,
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
    let result = insert_config_property(
        vite_config_path,
        &content_with_import,
        "pack",
        "tsdownConfig,",
        position,
        false,
    )?;
    if !result.updated {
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

    /// Call the functions that need a path without one, so they resolve no relative imports.
    fn merge_json_config_content(
        content: &str,
        config: &str,
        config_key: &str,
    ) -> Result<MergeResult, Error> {
        super::merge_json_config_content(
            Path::new(""),
            content,
            config,
            config_key,
            Position::First,
        )
    }

    fn upsert_json_config_content(
        content: &str,
        config: &str,
        config_key: &str,
    ) -> Result<MergeResult, Error> {
        super::upsert_json_config_content(Path::new(""), content, config, config_key)
    }

    fn merge_tsdown_config_content(content: &str, tsdown: &str) -> Result<MergeResult, Error> {
        super::merge_tsdown_config_content(Path::new(""), content, tsdown, Position::First)
    }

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
        assert_eq!(key_override(cfg, "fmt"), KeyOverride::Always);
        assert_eq!(key_override(cfg, "lint"), KeyOverride::Never);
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

    fn key_override(vite_config: &str, config_key: &str) -> KeyOverride {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("vite.config.ts");
        std::fs::write(&path, vite_config).unwrap();
        config_key_override(&path, config_key).unwrap()
    }

    #[test]
    fn test_config_key_override_always() {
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
            (shared, "{ ...Object.assign({}, shared) }"),
            ("const app = {}; const ref = app; Object.assign(app, { fmt: {} });", "{ ...ref }"),
            (shared, "{ ...mergeConfig(shared, {}) }"),
            ("", "() => { const shared = { fmt: {} }; return { ...shared }; }"),
            ("", "() => { switch (1) { case 1: const config = { fmt: {} }; return config; } }"),
            ("", "() => ({ ...{ fmt: {} } })"),
            ("", "() => ({ ...{ get 'fmt'() { return {}; } } })"),
            ("function load() { return { fmt: {} }; }", "() => ({ ...load() })"),
            ("const load = async () => ({ fmt: {} });", "async () => ({ ...(await load()) })"),
            ("const load = (shared) => shared;", "() => ({ ...load({ fmt: {} }) })"),
            ("const load = (shared = { fmt: {} }) => ({ ...shared });", "() => ({ ...load() })"),
            (
                "const load = (shared = { fmt: {} }) => ({ ...shared });",
                "() => ({ ...load(undefined) })",
            ),
            // The copy contains the settings that the variable already has.
            (
                shared,
                "() => { const config = { ...shared }; Object.assign(config, mergeConfig(config, {})); return config; }",
            ),
            (
                shared,
                "() => { const config = { ...shared }; Object.assign(config, { ...config, base: '/' }); return config; }",
            ),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({argument});\n");
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Always, "{source}");
            assert_eq!(has_config_key(&source, "fmt").unwrap(), argument.starts_with("{ fmt"));
        }

        let declarations = "import { mergeConfig as merge } from 'vite';
import { defineConfig as defineVitest } from 'vitest/config';
const base = { fmt: {} };
const config = defineConfig({});
const withBase = (config) => mergeConfig(config, base);
function withFmt(config) { const next = config; return { ...next, fmt: {} }; }";
        for export in [
            "mergeConfig(defineConfig({}), base)",
            "defineConfig(() => mergeConfig(defineConfig({}), base))",
            "merge(defineConfig({}), base)",
            "vite.mergeConfig(defineConfig({}), base)",
            "mergeConfig(defineConfig({}), defineVitest(base))",
            "Object.assign(config as object, base)",
            "((config) => ({ ...config, fmt: {} }))(config)",
            "withBase(config)",
            "withBase(defineConfig({ fmt: {} }))",
            "withFmt(defineConfig(() => ({})))",
        ] {
            let source = format!("{declarations}\nexport default {export};");
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Always, "{source}");
        }
        // `upsert_json_config` can edit this object, but a merge cannot.
        let source = format!(
            "{declarations}\nexport default defineConfig(() => {{ return {{ fmt: {{}}, ...base }} satisfies object; }});"
        );
        assert_eq!(key_override(&source, "fmt"), KeyOverride::Always);
        let source = format!(
            "{declarations}\nObject.assign(config as object, base);\nexport default config;"
        );
        assert_eq!(key_override(&source, "fmt"), KeyOverride::Always);
    }

    #[test]
    fn test_config_key_override_possible() {
        let shared = "const shared = { fmt: {} };";
        for (declaration, argument) in [
            ("import shared from 'preset';", "() => ({ ...shared })"),
            ("import { shared } from './missing';", "() => ({ ...shared })"),
            ("", "() => ({ ...load() })"),
            ("", "() => ({ ...presets.base })"),
            ("", "() => ({ [name]: {} })"),
            // The merged block applies whenever the condition is false.
            (shared, "({ mode }) => ({ ...(mode === 'a' ? shared : {}) })"),
            (shared, "({ mode }) => ({ ...(mode === 'a' && shared) })"),
            (shared, "({ mode }) => { if (mode === 'a') return shared; return {}; }"),
            // Another variable has the same name.
            (shared, "(shared) => ({ ...shared })"),
            (shared, "() => { for (const shared of list) return shared; }"),
            (shared, "() => { try { load(); } catch (shared) { return shared; } }"),
            (shared, "() => { if (ci) { var shared = {}; } return shared; }"),
            // The variable can have another value.
            ("let shared = { fmt: {} }; if (ci) { shared = {}; }", "{ ...shared }"),
            ("let shared; if (ci) { shared = { fmt: {} }; }", "{ ...shared }"),
            ("const shared = {}; shared[key] = {};", "{ ...shared }"),
            ("var shared = { fmt: {} }; ({ shared } = load());", "{ ...shared }"),
            ("const shared = {}; Object.assign(shared, load());", "{ ...shared }"),
            ("const shared = {}; if (ci) shared.fmt = {};", "{ ...shared }"),
            ("const shared = {}; shared['fmt'] ??= {};", "{ ...shared }"),
            ("", "() => { let config = { fmt: {} }; config = load(config); return config; }"),
            // Another function can change the variable.
            (
                "import { shared } from 'preset';",
                "() => { const config = {}; merge(config, shared); return config; }",
            ),
            (shared, "async () => { const config = {}; await apply(config); return config; }"),
            (
                "const shared = { fmt: {} }; const apply = (config) => { Object.assign(config, shared); };",
                "() => { const config = {}; apply(config); return config; }",
            ),
            ("const shared = {}; copy(shared, { fmt: {} });", "{ ...shared }"),
            ("function load() { if (ci) return { fmt: {} }; }", "{ ...load() }"),
            (
                "const load = (shared = { fmt: {} }) => ({ ...shared });",
                "() => ({ ...load(ci ? {} : undefined) })",
            ),
            // The function can change the variable through another object.
            ("", "() => { const config = {}; apply({ config, mode }); return config; }"),
            (
                "",
                "async () => { const config = {}; await apply({ vite: config }); return config; }",
            ),
            ("const shared = {}; apply([shared]);", "{ ...shared }"),
            (
                "const shared = { fmt: {} }; const apply = (config) => { Object.assign(config, shared); };",
                "() => { const config = {}; ci && apply(config); return config; }",
            ),
            ("", "() => { const config = {}; const result = apply(config); return config; }"),
            (
                "",
                "() => { const config = {}; [apply].forEach((change) => change(config)); return config; }",
            ),
            // The file changes the variable through another name.
            (
                "const app = {}; const lib = {}; for (const config of [app, lib]) { Object.assign(config, { fmt: {} }); }",
                "(env) => ({ ...(env.mode === 'lib' ? lib : app) })",
            ),
            (
                "const app = {}; let config; for (config of [app]) { Object.assign(config, load()); }",
                "{ ...app }",
            ),
            ("const app = {}; const ref = app; Object.assign(ref, { fmt: {} });", "{ ...app }"),
            (
                "const app = {}; const first = app, ref = first as object; Object.assign(ref, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const first = app, other = app; Object.assign(first, { fmt: {} });",
                "{ ...other }",
            ),
            ("const app = {}; let ref; ref = app; Object.assign(ref, { fmt: {} });", "{ ...app }"),
            ("const app = {}; const ref = ci ? app : {}; ref[key] = {};", "{ ...app }"),
            ("const app = {}; const ref = app; apply(ref);", "{ ...app }"),
            (
                "const app = {}; const ref = Object.assign(app, {}); Object.assign(ref, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; [app].forEach((config) => Object.assign(config, { fmt: {} }));",
                "{ ...app }",
            ),
            (
                "const app = {}; const add = (config) => Object.assign(config, { fmt: {} }); [app].map(add);",
                "{ ...app }",
            ),
            ("import { add } from 'preset'; const app = {}; [app].forEach(add);", "{ ...app }"),
            (
                "const app = {}; const configs = { app }; Object.assign(configs.app, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const configs = { app }; for (const name in configs) { configs[name][key] = {}; }",
                "{ ...app }",
            ),
            (
                "const app = {}; for (const [, config] of Object.entries({ app })) { Object.assign(config, { fmt: {} }); }",
                "{ ...app }",
            ),
            (
                "const app = {}; const { app: ref } = { app }; Object.assign(ref, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const configs = []; configs.push(app); for (const config of configs) { Object.assign(config, { fmt: {} }); }",
                "{ ...app }",
            ),
            (
                "const app = {}; const configs = new Map([['app', app]]); Object.assign(configs.get('app'), { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const registry = {}; registry.app = app; Object.assign(registry.app, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; function find() { return app; } Object.assign(find(), { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const apply = (config) => { const ref = config; Object.assign(ref, { fmt: {} }); }; apply(app);",
                "{ ...app }",
            ),
            (
                "const app = {}; Object.values({ app }).forEach((config) => Object.assign(config, { fmt: {} }));",
                "{ ...app }",
            ),
            (
                "const app = {}; for (const [, config] of Object.entries({ app }).filter(isUsed)) { Object.assign(config, { fmt: {} }); }",
                "{ ...app }",
            ),
            (
                "const app = {}; Object.keys(shared).reduce((result, key) => { result[key] = shared[key]; return result; }, app);",
                "{ ...app }",
            ),
            (
                "const app = {}; const lib = {}; const same = (config) => config; for (const config of [same(lib), same(app)]) { Object.assign(config, { fmt: {} }); }",
                "{ ...app }",
            ),
            ("const app = {}; const apply = create(); [app].forEach(apply);", "{ ...app }"),
            (
                "const app = {}; const helpers = { apply }; [app].forEach(helpers.apply);",
                "{ ...app }",
            ),
            (
                "const app = {}; function apply({ config }) { Object.assign(config, { fmt: {} }); return []; } const plugins = apply({ config: app });",
                "{ ...app }",
            ),
            ("const app = {}; ci && apply({ app });", "{ ...app }"),
            ("const app = {}; ci ? apply({ app }) : undefined;", "{ ...app }"),
            ("const app = {}; void apply({ app });", "{ ...app }"),
            ("const app = {}; apply({ app }).then(done);", "{ ...app }"),
            ("const app = {}; await Promise.all([apply({ app })]);", "{ ...app }"),
            ("const app = {}; steps.forEach((step) => step({ app }));", "{ ...app }"),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({argument});\n");
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Possible, "{source}");
            assert!(!has_config_key(&source, "fmt").unwrap(), "{source}");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
        }

        // A merge cannot edit the second result.
        let source = "const shared = { fmt: {} };\nexport default defineConfig(() => { if (ci) return { ...shared }; return load(); });";
        assert_eq!(key_override(source, "fmt"), KeyOverride::Always);
        assert!(!merge_json_config_content(source, "{}", "fmt").unwrap().updated);
        let source = "const config = defineConfig({});\nconfig.fmt = {};\nexport default config;";
        assert_eq!(key_override(source, "fmt"), KeyOverride::Always);
        for source in [
            "export default mergeConfig(defineConfig({}), load());",
            // The override applies in one case.
            "const base = defineConfig({});\nexport default ci ? mergeConfig(base, { fmt: {} }) : base;",
            "let config = defineConfig({});\nif (ci) { config = mergeConfig(config, { fmt: {} }); }\nexport default config;",
            "const config = defineConfig({});\nif (ci) { config.fmt = {}; }\nexport default config;",
            "const config = defineConfig({});\nfor (const key in shared) { config[key] = shared[key]; }\nexport default config;",
            "const config = defineConfig({});\nif (ci) { Object.assign(config, { fmt: {} }); }\nexport default config;",
            "export default mergeConfig(defineConfig({}), ci ? defineConfig({ fmt: {} }) : undefined);",
            "module.exports = defineConfig({});\nObject.assign(module.exports, { fmt: {} });",
            // The file does not show what these functions return.
            "export default wrap(defineConfig({}));",
            "export default defineConfig(() => { return wrap(defineConfig({})); });",
            "import { defineConfig } from '@repo/vite-config';\nexport default defineConfig({});",
            "import * as shared from '@repo/vite-config';\nexport default shared.defineConfig(defineConfig({}));",
            "const { defineConfig } = require('@repo/vite-config');\nmodule.exports = defineConfig({});",
            "const { defineConfig } = await import('@repo/vite-config');\nexport default defineConfig({});",
            "const { create: defineConfig } = require('vite');\nmodule.exports = defineConfig({});",
            // The function gets the config in an option.
            "export default create({ name: 'app', vite: defineConfig({}) });",
            "const create = (fmt) => (config) => ({ ...config, fmt });\nconst wrap = create({});\nexport default wrap(defineConfig({}));",
            "const wrap = ({ vite }) => vite;\nexport default wrap(defineConfig({}));",
            "const wrap = (...configs) => configs.at(-1);\nexport default defineConfig(() => ({ ...wrap(defineConfig({})), ...load() }));",
            // The default export can be a config without the merged block.
            "const configs = { a: defineConfig({}), b: {} };\nexport default configs[mode];",
        ] {
            assert_eq!(key_override(source, "fmt"), KeyOverride::Possible, "{source}");
        }
    }

    #[test]
    fn test_config_key_override_never() {
        let shared = "const shared = { fmt: {} };";
        for (declaration, argument) in [
            ("const shared = { server: { fmt: {} } };", "() => ({ ...shared })"),
            ("const shared = { ...shared, fmtOptions: {} };", "() => ({ ...shared })"),
            (shared, "() => ({ plugins: [plugin({ ...shared })] })"),
            (shared, "{ test: { projects: [defineConfig({ ...shared })] } }"),
            (shared, "() => { const shared = {}; return { ...shared }; }"),
            (shared, "() => { switch (1) { case 1: const shared = {}; return shared; } }"),
            ("let shared = {}; if (ci) { shared = { ...shared, base: '/' }; }", "{ ...shared }"),
            ("const base = {};", "{ ...(ci && base), ...(ci ? { base: '/' } : undefined) }"),
            ("function load() { return { base: '/' }; }", "() => ({ ...load() })"),
            ("const load = () => ({ ...load() });", "() => ({ ...load() })"),
            (
                "const load = (shared) => ({ ...shared });",
                "() => ({ ...load({ base: '/' }), ...load() })",
            ),
            ("const shared = {}; console.log(shared);", "() => ({ ...shared })"),
            // The call uses the config to create plugins.
            ("", "() => { const config = {}; const plugins = load({ config }); return config; }"),
            ("const { fmt, ...shared } = { fmt: {} };", "() => ({ ...shared })"),
            (
                "const apply = (config) => { config.base = '/'; };",
                "() => { const config = {}; apply(config); return config; }",
            ),
            // The own property replaces the spread.
            (shared, "{ ...shared, fmt: {} }"),
            // The statement changes another object, or adds other keys.
            (
                "const app = {}; for (const config of [app]) { Object.assign(config, { base: '/' }); }",
                "{ ...app }",
            ),
            (
                "const app = {}; const ref = { ...app }; Object.assign(ref, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const ref = mergeConfig(app, {}); Object.assign(ref, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = { build: {} }; const build = app.build; Object.assign(build, { fmt: {} });",
                "{ ...app }",
            ),
            (
                "const app = {}; const other = {}; for (const config of [other]) { Object.assign(config, { fmt: {} }); }",
                "{ ...app }",
            ),
            (
                "const app = {}; function load(app) { const ref = app; Object.assign(ref, { fmt: {} }); }",
                "{ ...app }",
            ),
            ("const app = {}; const names = [app].map((config) => config.name);", "{ ...app }"),
            (
                "const app = {}; const names = [app].map((config) => config.name); for (const name of names) { join('dist', name); }",
                "{ ...app }",
            ),
            (
                "const app = { build: {} }; for (const [name, config] of Object.entries({ app })) { config.build.outDir = join('dist', name); }",
                "{ ...app }",
            ),
            (
                "const app = {}; Object.entries({ app }).filter(([name]) => name).forEach(([name, config]) => { config.base = join('/', name); });",
                "{ ...app }",
            ),
            (
                "const app = {}; for (const config of Object.values({ app })) { config.base = join('/', config.name); }",
                "{ ...app }",
            ),
            ("const app = {}; writeFileSync('app.json', JSON.stringify(app));", "{ ...app }"),
            (
                "const app = {}; const define = { app: JSON.stringify(app) }; define[key] = '';",
                "{ ...app }",
            ),
            ("const app = {}; const used = [app].filter(Boolean);", "{ ...app }"),
            ("const app = {}; const env = load({ app });", "{ ...app }"),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({argument});\n");
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Never, "{source}");
        }

        for source in [
            "export default mergeConfig(load(), defineConfig({}));",
            "import * as vite from 'vite';\nexport default vite.mergeConfig(defineConfig({}), vite.defineConfig({}));",
            "const vite = require('vite');\nmodule.exports = vite.mergeConfig(defineConfig({}), { base: '/' });",
            "import { defineConfig, mergeConfig } from 'vite-plus';\nexport default mergeConfig(defineConfig({}), {});",
            "const { defineConfig: define, mergeConfig } = require('vite');\nmodule.exports = mergeConfig(define({}), {});",
            "const { defineConfig } = await import('vite');\nexport default defineConfig({});",
            "const { defineConfig } = await import(resolve('vite'));\nexport default defineConfig({});",
            // The own settings replace the default ones.
            "const wrap = (config) => ({ fmt: {}, ...config });\nexport default wrap(defineConfig({}));",
            "const wrap = (config) => mergeConfig({ fmt: {} }, config);\nexport default wrap(defineConfig({}));",
            "const create = (name, overrides = {}) => defineConfig({ base: name, ...overrides });\nexport default create('a');",
            "const create = (overrides) => mergeConfig(defineConfig({}), overrides);\nexport default create({ build: {} });",
            "export default defineConfig(() => { if (ci) return {}; });",
            "import { defineConfig as defineVitest } from 'vitest/config';\nexport default mergeConfig(defineConfig({}), defineVitest({ test: {} }));",
            "export default mergeConfig(defineConfig({}), defineProject({ test: {} }));",
            // A plugin has a variable with the same name.
            "const config = defineConfig({ plugins: [plugin()] });\nfunction plugin() { let config; return { configResolved(resolved) { config = resolved; } }; }\nexport default config;",
            "export default mergeConfig(defineConfig({}), { base: '/' });",
            "const withTest = (config) => ({ ...config, test: {} });\nexport default withTest(defineConfig({ fmt: {} }));",
        ] {
            assert_eq!(key_override(source, "fmt"), KeyOverride::Never, "{source}");
        }
    }

    #[test]
    fn test_config_key_override_follows_relative_imports() {
        let directory = tempfile::tempdir().unwrap();
        let write = |name: &str, content: &str| {
            let path = directory.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, content).unwrap();
            path
        };
        write("with-fmt.ts", "export default { fmt: {} };\nexport const base = { base: '/' };\n");
        write("cycle.ts", "import { config } from './cycle.ts';\nexport { config };\n");
        write("with/index.mts", "const config = { fmt: {} };\nexport { config as shared };\n");
        write("nested/without.ts", "import { base } from '../with-fmt';\nexport default base;\n");
        write("mutated.ts", "export const shared = {};\nshared.fmt = {};\n");
        write("common.cts", "module.exports = { fmt: {} };\n");
        write("interop.cjs", "exports.fmt = {};\nexports.default = {};\n");
        write("marked.cjs", "module.exports = { __esModule: true, default: { fmt: {} } };\n");
        write(
            "alias.cjs",
            "const config = (module.exports = {});\nObject.assign(config, { fmt: {} });\n",
        );
        write("same-alias.cjs", "const config = (module.exports = {});\nconfig.base = '/';\n");
        write("escaped.cjs", "module.exports = {};\nrequire('./apply').apply(module.exports);\n");
        write(
            "loop.cjs",
            "module.exports = {};\nfor (const key of keys) { module.exports[key] = load(key); }\n",
        );
        write(
            "chain.cjs",
            "exports = module.exports = {};\nObject.assign(exports, { fmt: {} });\n",
        );
        write(
            "types.ts",
            "export const base = '/';
export type { fmt } from './other';
export { type fmt } from './other';
export interface fmt {}
",
        );
        write("named.mjs", "export const fmt = {};\nexport default { base: '/' };\n");
        write("star.mjs", "export * from './named.mjs';\nexport default {};\n");
        write(
            "create.ts",
            "export function createBase() { return { base: '/' }; }
export const createFmt = () => ({ fmt: {} });
export default defineConfig(() => ({ fmt: {} }));
",
        );
        write(
            "barrel.ts",
            "export { createFmt, createBase as create } from './create';
export { base } from './with-fmt';
",
        );
        write("other.ts", "export { default } from './with-fmt';\nexport function shared() {}\n");
        write(
            "wrap.ts",
            "import { defineConfig as defineVite } from 'vite';
export { mergeConfig } from 'vite';
export { defineVite };
export const withBase = (config) => ({ ...config, base: '/' });
export const withDefaults = (config) => ({ fmt: {}, ...config });
export const withCallback = (create) => async (env) => ({ ...(await create(env)), fmt: {} });
export const createWrapper = (options) => (config) => ({ ...config, fmt: options });
export const withFmt = (config) => mergeConfig(config, { fmt: {} });
export const defineConfig = (config) => defineVite({ ...config, fmt: {} });
export function apply(config) { Object.assign(config, { fmt: {} }); }
",
        );
        for (import, expected) in [
            ("shared from './with-fmt'", KeyOverride::Always),
            ("shared from './with-fmt.ts'", KeyOverride::Always),
            ("shared from './with-fmt.js'", KeyOverride::Always),
            ("{ default as shared } from './with-fmt'", KeyOverride::Always),
            ("{ base as shared } from './with-fmt'", KeyOverride::Never),
            ("{ shared } from './with'", KeyOverride::Always),
            ("shared from './nested/without.js'", KeyOverride::Never),
            ("shared from './common.cjs'", KeyOverride::Always),
            ("{ shared } from './mutated'", KeyOverride::Always),
            // The value refers to itself.
            ("{ config as shared } from './cycle'", KeyOverride::Never),
            ("{ missing as shared } from './with-fmt'", KeyOverride::Possible),
            ("shared from './other'", KeyOverride::Always),
            // The function itself has no config keys.
            ("{ shared } from './other'", KeyOverride::Never),
        ] {
            let source =
                format!("import {import};\nexport default defineConfig({{ ...shared }});\n");
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }

        for (import, properties, expected) in [
            // One statement declares both names.
            ("shared, { base } from './with-fmt'", "...base, ...shared", KeyOverride::Always),
            ("shared, { base } from './with-fmt'", "...shared, ...base", KeyOverride::Always),
            (
                "shared, { base } from './with-fmt'",
                "...(ci ? base : shared)",
                KeyOverride::Possible,
            ),
            ("{ createBase } from './create'", "...createBase()", KeyOverride::Never),
            ("{ createFmt } from './create'", "...createFmt()", KeyOverride::Always),
            ("create from './create'", "...create(env)", KeyOverride::Always),
            ("{ base } from './barrel'", "...base", KeyOverride::Never),
            ("{ create } from './barrel'", "...create()", KeyOverride::Never),
            ("{ createFmt } from './barrel'", "...createFmt()", KeyOverride::Always),
        ] {
            let source =
                format!("import {import};\nexport default defineConfig({{ {properties} }});\n");
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }

        for (import, export, expected) in [
            ("{ withBase }", "withBase(defineConfig({}))", KeyOverride::Never),
            ("{ withFmt }", "withFmt(defineConfig({}))", KeyOverride::Always),
            ("{ withFmt }", "withFmt(defineConfig({ fmt: {} }))", KeyOverride::Always),
            ("{ defineConfig }", "defineConfig({})", KeyOverride::Always),
            ("{ defineVite as defineConfig }", "defineConfig({})", KeyOverride::Never),
            ("{ withDefaults }", "withDefaults(defineConfig({}))", KeyOverride::Never),
            ("{ withCallback }", "withCallback(defineConfig(() => ({})))", KeyOverride::Always),
            ("{ createWrapper }", "createWrapper({})(defineConfig({}))", KeyOverride::Possible),
            ("* as shared", "shared.withFmt(defineConfig({}))", KeyOverride::Always),
            ("* as shared", "shared.withBase(defineConfig({}))", KeyOverride::Never),
            ("{ mergeConfig }", "mergeConfig(defineConfig({}), { fmt: {} })", KeyOverride::Always),
            (
                "{ apply }",
                "defineConfig(() => { const config = {}; apply(config); return config; })",
                KeyOverride::Possible,
            ),
        ] {
            let source = format!("import {import} from './wrap';\nexport default {export};\n");
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }

        for (declaration, properties, expected) in [
            ("const shared = require('./common.cjs');", "...shared", KeyOverride::Always),
            ("const shared = require('./marked.cjs').default;", "...shared", KeyOverride::Always),
            ("import shared from './marked.cjs';", "...shared", KeyOverride::Always),
            ("import shared from './alias.cjs';", "...shared", KeyOverride::Possible),
            ("import shared from './same-alias.cjs';", "...shared", KeyOverride::Never),
            ("import shared from './escaped.cjs';", "...shared", KeyOverride::Possible),
            ("import shared from './loop.cjs';", "...shared", KeyOverride::Possible),
            ("import shared from './chain.cjs';", "...shared", KeyOverride::Possible),
            (
                "let shared = await import('./named.mjs'); if (ci) shared = await import('./with-fmt');",
                "...shared.default",
                KeyOverride::Possible,
            ),
            (
                "let { base } = require('./with-fmt.ts'); if (ci) base = load();",
                "...base",
                KeyOverride::Possible,
            ),
            ("import * as shared from './types.ts';", "...shared", KeyOverride::Never),
            // `require` returns the exports of an ES module, and not its default export.
            ("const shared = require('./named.mjs');", "...shared", KeyOverride::Always),
            ("const shared = require('./named.mjs');", "...shared.default", KeyOverride::Never),
            ("const shared = require('./with-fmt.ts');", "...shared", KeyOverride::Never),
            ("const shared = require('./with-fmt.ts');", "...shared.default", KeyOverride::Always),
            ("const shared = require('./star.mjs');", "...shared", KeyOverride::Possible),
            ("", "...require('./named.mjs')", KeyOverride::Always),
            ("const shared = await import('./named.mjs');", "...shared", KeyOverride::Always),
            ("const shared = await import('./common.cjs');", "...shared", KeyOverride::Possible),
            ("import shared from './named.mjs';", "...shared", KeyOverride::Never),
            ("import shared from './interop.cjs';", "...shared", KeyOverride::Possible),
            ("const shared = require('./interop.cjs');", "...shared", KeyOverride::Possible),
            ("import * as shared from './named.mjs';", "...shared", KeyOverride::Always),
            ("import * as shared from './with-fmt';", "...shared", KeyOverride::Never),
            ("import * as shared from './star.mjs';", "...shared", KeyOverride::Possible),
            ("import * as shared from './with-fmt';", "...shared.base", KeyOverride::Never),
            ("import * as shared from './with-fmt';", "...shared.default", KeyOverride::Always),
            ("import shared from './with-fmt';", "...shared.base", KeyOverride::Possible),
            ("const { base } = await import('./with-fmt');", "...base", KeyOverride::Never),
            (
                "const { default: shared } = await import('./with-fmt');",
                "...shared",
                KeyOverride::Always,
            ),
            (
                "const { createFmt } = await import('./barrel');",
                "...createFmt()",
                KeyOverride::Always,
            ),
            (
                "const { missing } = await import('./with-fmt');",
                "...missing",
                KeyOverride::Possible,
            ),
            (
                "import base from './nested/without';\nconst { build, ...shared } = base;",
                "...shared, build: { ...build }",
                KeyOverride::Never,
            ),
            (
                "import base from './with-fmt';\nconst { build, ...shared } = base;",
                "...shared",
                KeyOverride::Always,
            ),
        ] {
            let source =
                format!("{declaration}\nexport default defineConfig({{ {properties} }});\n");
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }

        // The functions call each other from two directories.
        write(
            "lib/resolve.ts",
            "import { extend } from '../src/extend';\nexport const resolve = (config) => config.preset ? extend(config.preset, config) : config;\n",
        );
        write(
            "src/extend.ts",
            "import { resolve } from '../lib/resolve';\nexport const extend = (preset, config) => mergeConfig(resolve(preset), config);\n",
        );
        let source =
            "import { resolve } from './lib/resolve';\nexport default resolve(defineConfig({}));\n";
        let vite_config = write("vite.config.ts", source);
        assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), KeyOverride::Never);

        // Node.js can load modules that refer to each other.
        for (first, second, with_fmt) in [
            (
                "module.exports = { base: '/', ...require('./second.cjs') };",
                "module.exports = { ...require('./first.cjs') };",
                KeyOverride::Always,
            ),
            (
                "module.exports = {};\nObject.assign(module.exports, require('./second.cjs'));",
                "module.exports = {};\nObject.assign(module.exports, require('./first.cjs'));",
                KeyOverride::Possible,
            ),
        ] {
            for (fmt, expected) in [("", KeyOverride::Never), ("fmt: {}, ", with_fmt)] {
                write("first.cjs", first);
                write("second.cjs", &second.replacen('{', &format!("{{ {fmt}"), 1));
                let source = "import shared from './first.cjs';\nexport default defineConfig({ ...shared });\n";
                let vite_config = write("vite.config.ts", source);
                let actual = config_key_override(&vite_config, "fmt").unwrap();
                assert_eq!(actual, expected, "{first} {second}");
            }
        }

        // An installed package can prove that it sets the key, but not that it never does.
        write(
            "node_modules/@app/config/package.json",
            r#"{ "name": "@app/config", "exports": { ".": "./index.js", "./cjs": "./common.cjs" } }"#,
        );
        write(
            "node_modules/@app/config/index.js",
            "import { fmt } from './fmt.js';
const shared = { fmt };
export { fmt, shared as default };
export const base = { base: '/' };
export const inCi = process.env.CI ? shared : {};
export const create = () => shared;
",
        );
        write("node_modules/@app/config/fmt.js", "export const fmt = {};\n");
        write("node_modules/@app/config/common.cjs", "module.exports = { fmt: {} };\n");
        for (declaration, value, expected) in [
            ("import shared from '@app/config';", "shared", KeyOverride::Always),
            ("import * as shared from '@app/config';", "shared", KeyOverride::Always),
            ("import shared from '@app/config/cjs';", "shared", KeyOverride::Always),
            ("const shared = require('@app/config/cjs');", "shared", KeyOverride::Always),
            ("import { base } from '@app/config';", "base", KeyOverride::Possible),
            ("import { inCi } from '@app/config';", "inCi", KeyOverride::Possible),
            ("import { create } from '@app/config';", "create()", KeyOverride::Always),
            ("import shared from '@app/missing';", "shared", KeyOverride::Possible),
        ] {
            let source = format!("{declaration}\nexport default defineConfig({{ ...{value} }});\n");
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }

        // The package file selects the module.
        write("package/package.json", r#"{ "main": "./config.js" }"#);
        write("package/index.js", "export default {};\n");
        // The migration can add a block to another Vite config.
        write("app/vite.config.ts", "export default defineConfig({});\n");
        let source = "import root from './app/vite.config';\nexport default defineConfig((env) => ({ ...root(env) }));\n";
        let vite_config = write("vite.config.ts", source);
        assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), KeyOverride::Possible);
        // Vite prefers JavaScript to `.mts` files.
        write("both.js", "export default { fmt: {} };\n");
        write("both.mts", "export default {};\n");
        for (module, expected) in [
            ("./package", KeyOverride::Possible),
            ("./app/vite.config", KeyOverride::Possible),
            ("./both", KeyOverride::Always),
        ] {
            let source = format!(
                "import shared from '{module}';\nexport default defineConfig({{ ...shared }});\n"
            );
            let vite_config = write("vite.config.ts", &source);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }
    }

    /// Write an installed package with these files.
    fn write_package(root: &Path, name: &str, files: &[(&str, &str)]) {
        let directory = root.join("node_modules").join(name);
        std::fs::create_dir_all(&directory).unwrap();
        for (file, content) in files {
            std::fs::write(directory.join(file), content).unwrap();
        }
    }

    #[test]
    fn test_config_key_override_selects_the_loaded_package_entry() {
        let with_fmt =
            "export const fmt = {};\nexport const shared = { fmt };\nexport default shared;\n";
        let without_fmt = "export const shared = { base: '/' };\nexport default shared;\n";
        let common_with_fmt = "module.exports = { fmt: {} };\n";
        let common_without_fmt = "module.exports = { base: '/' };\n";
        let exports = r#"{ "exports": { "import": "./index.mjs", "require": "./index.cjs" } }"#;
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        for (name, module, common) in [
            ("esm-fmt", with_fmt, common_without_fmt),
            ("cjs-fmt", without_fmt, common_with_fmt),
            ("both-fmt", with_fmt, common_with_fmt),
        ] {
            write_package(
                root,
                name,
                &[("package.json", exports), ("index.mjs", module), ("index.cjs", common)],
            );
        }
        write_package(
            root,
            "esm-only",
            &[
                ("package.json", r#"{ "exports": { "import": "./index.mjs" } }"#),
                ("index.mjs", with_fmt),
            ],
        );
        // A package loads another package without the bundler.
        write_package(
            root,
            "nested",
            &[
                ("package.json", exports),
                ("index.mjs", "export { default } from 'esm-fmt';\n"),
                ("index.cjs", "module.exports = require('cjs-fmt');\n"),
            ],
        );

        let import = |name: &str| format!("import shared from '{name}';");
        let require = |name: &str| format!("const shared = require('{name}');");
        let dynamic = |name: &str| format!("const shared = await import('{name}');");
        for (file, package_type, declaration, expected) in [
            // `require` loads another file than `import`.
            ("vite.config.cjs", "", require("esm-fmt"), KeyOverride::Possible),
            ("vite.config.cjs", "", require("cjs-fmt"), KeyOverride::Always),
            ("vite.config.ts", "module", require("esm-fmt"), KeyOverride::Possible),
            ("vite.config.ts", "module", require("cjs-fmt"), KeyOverride::Always),
            ("vite.config.ts", "", dynamic("esm-fmt"), KeyOverride::Always),
            ("vite.config.ts", "", dynamic("cjs-fmt"), KeyOverride::Possible),
            // Vite changes `import` to `require` in a config that is not an ES module.
            ("vite.config.mts", "", import("esm-fmt"), KeyOverride::Always),
            ("vite.config.ts", "module", import("esm-fmt"), KeyOverride::Always),
            ("vite.config.ts", "module", import("cjs-fmt"), KeyOverride::Possible),
            ("vite.config.ts", "commonjs", import("esm-fmt"), KeyOverride::Possible),
            ("vite.config.ts", "", import("cjs-fmt"), KeyOverride::Possible),
            ("vite.config.cts", "module", import("esm-fmt"), KeyOverride::Possible),
            ("vite.config.ts", "", import("both-fmt"), KeyOverride::Always),
            ("vite.config.ts", "", import("esm-only"), KeyOverride::Always),
            ("vite.config.ts", "module", import("nested"), KeyOverride::Always),
            ("vite.config.cjs", "", require("nested"), KeyOverride::Always),
        ] {
            let manifest = if package_type.is_empty() {
                "{}".to_owned()
            } else {
                format!(r#"{{ "type": "{package_type}" }}"#)
            };
            std::fs::write(root.join("package.json"), manifest).unwrap();
            let vite_config = root.join(file);
            let source = format!("{declaration}\nexport default defineConfig({{ ...shared }});\n");
            std::fs::write(&vite_config, &source).unwrap();
            let actual = config_key_override(&vite_config, "fmt").unwrap();
            assert_eq!(actual, expected, "{file} {package_type} {source}");
        }
    }

    #[test]
    fn test_config_key_override_with_an_uncertain_package_entry() {
        let with_fmt = "module.exports = { fmt: {} };\n";
        let without_fmt = "module.exports = { base: '/' };\n";
        let esm_with_fmt = "export default { fmt: {} };\n";
        let conditional = r#"{ "exports": { "import": "./index.mjs", "require": "./index.cjs" } }"#;
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        // Vite tries `.mjs` before `.js`, and Node.js does not.
        write_package(
            root,
            "extensions",
            &[
                ("package.json", r#"{ "main": "index" }"#),
                ("index.mjs", "export default { base: '/' };\n"),
                ("index.js", with_fmt),
                ("shared.mjs", esm_with_fmt),
                ("shared.js", with_fmt),
            ],
        );
        write_package(
            root,
            "dual",
            &[("package.json", conditional), ("index.mjs", esm_with_fmt), ("index.cjs", with_fmt)],
        );
        write_package(
            root,
            "esm-fmt",
            &[
                ("package.json", conditional),
                ("index.mjs", esm_with_fmt),
                ("index.cjs", without_fmt),
            ],
        );
        write_package(
            root,
            "esm-only",
            &[
                ("package.json", r#"{ "type": "module", "exports": "./index.js" }"#),
                ("index.js", esm_with_fmt),
            ],
        );
        for (file, content) in [
            ("package.json", r##"{ "imports": { "#shared": "./shared.ts" } }"##),
            ("shared.ts", "export { default } from 'esm-fmt';\n"),
            ("helper.ts", "import shared from 'esm-only';\nexport default shared;\n"),
            ("helper.mts", "import shared from 'esm-only';\nexport default shared;\n"),
            ("common.cjs", with_fmt),
        ] {
            std::fs::write(root.join(file), content).unwrap();
        }

        let create_require = |base: &str| {
            format!(
                "import {{ createRequire }} from 'node:module';\nconst require = createRequire({base});\nconst shared = require('dual');"
            )
        };
        for (file, declaration, expected) in [
            ("vite.config.mts", "import shared from 'extensions';", KeyOverride::Possible),
            ("vite.config.cjs", "const shared = require('extensions');", KeyOverride::Possible),
            ("vite.config.mts", "import shared from 'extensions/shared';", KeyOverride::Always),
            // `require` does not return `module.exports` as `default`.
            ("vite.config.cjs", "const shared = require('dual');", KeyOverride::Always),
            (
                "vite.config.cjs",
                "const { default: shared } = require('dual');",
                KeyOverride::Possible,
            ),
            ("vite.config.cjs", "const shared = require('dual').default;", KeyOverride::Possible),
            ("vite.config.cjs", "const shared = require('./common.cjs');", KeyOverride::Always),
            (
                "vite.config.cjs",
                "const shared = require('./common.cjs').default;",
                KeyOverride::Possible,
            ),
            ("vite.config.cjs", "const shared = require('esm-only').default;", KeyOverride::Always),
            // In a CommonJS config, an ES module file imports the exports of an ES module as
            // `default`.
            ("vite.config.ts", "import shared from './helper';", KeyOverride::Always),
            ("vite.config.ts", "import shared from './helper.mts';", KeyOverride::Possible),
            ("vite.config.mts", "import shared from './helper.mts';", KeyOverride::Always),
            // Vite bundles the file of a subpath import.
            ("vite.config.ts", "import shared from '#shared';", KeyOverride::Possible),
            ("vite.config.mts", "import shared from '#shared';", KeyOverride::Always),
            ("vite.config.mts", &create_require("import.meta.url"), KeyOverride::Always),
            ("vite.config.cts", &create_require("__filename"), KeyOverride::Always),
            (
                "vite.config.mts",
                &create_require("new URL('../package.json', import.meta.url)"),
                KeyOverride::Possible,
            ),
        ] {
            let vite_config = root.join(file);
            let source = format!("{declaration}\nexport default defineConfig({{ ...shared }});\n");
            std::fs::write(&vite_config, &source).unwrap();
            let actual = config_key_override(&vite_config, "fmt").unwrap();
            assert_eq!(actual, expected, "{file} {source}");
        }
    }

    #[test]
    fn test_config_key_override_reads_the_exports_of_common_js() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let exports = r#"{ "exports": { "import": "./index.mjs", "require": "./index.cjs" } }"#;
        for (name, value) in [("fmt", "{ fmt: {} }"), ("base", "{ base: '/' }")] {
            let module = format!(
                "const shared = {value};\nexport const create = () => shared;\nexport {{ shared, shared as default }};\n"
            );
            // The output of Rolldown and of TypeScript
            let rolldown = format!(
                "Object.defineProperties(exports, {{\n\t__esModule: {{ value: true }},\n\t[Symbol.toStringTag]: {{ value: \"Module\" }}\n}});\nconst shared = {value};\nconst create = () => shared;\nexports.create = create;\nexports.default = shared;\nexports.shared = shared;\n"
            );
            let typescript = format!(
                "\"use strict\";\nObject.defineProperty(exports, \"__esModule\", {{ value: true }});\nexports.default = exports.shared = void 0;\nexports.create = create;\nexports.shared = {value};\nfunction create() {{ return exports.shared; }}\nexports.default = exports.shared;\n"
            );
            let esbuild = format!(
                "var index_exports = {{}};\n__export(index_exports, {{\n  create: () => create,\n  default: () => index_default,\n  shared: () => shared\n}});\nmodule.exports = __toCommonJS(index_exports);\nvar __toCommonJS = (mod) => __copyProps(__defProp({{}}, \"__esModule\", {{ value: true }}), mod);\nvar shared = {value};\nvar create = () => shared;\nvar index_default = shared;\n0 && (module.exports = {{\n  create,\n  shared\n}});\n"
            );
            let object = format!(
                "const shared = {value};\nconst create = () => shared;\nmodule.exports = {{ create, shared, default: shared, __esModule: true }};\n"
            );
            for (tool, common) in [
                ("rolldown", rolldown),
                ("typescript", typescript),
                ("esbuild", esbuild),
                ("object", object),
            ] {
                write_package(
                    root,
                    &format!("{tool}-{name}"),
                    &[("package.json", exports), ("index.mjs", &module), ("index.cjs", &common)],
                );
            }
        }
        std::fs::write(root.join("package.json"), "{}").unwrap();
        let json_config = root.join(".oxfmtrc.json");
        std::fs::write(&json_config, "{}").unwrap();
        let vite_config = root.join("vite.config.ts");
        let write = |import: &str, value: &str| {
            let source =
                format!("import {import};\nexport default defineConfig({{ ...{value} }});\n");
            std::fs::write(&vite_config, &source).unwrap();
            source
        };
        for tool in ["rolldown", "typescript", "esbuild", "object"] {
            for (import, value) in
                [("shared", "shared"), ("{ shared }", "shared"), ("{ create }", "create()")]
            {
                let source = write(&format!("{import} from '{tool}-fmt'"), value);
                let actual = config_key_override(&vite_config, "fmt").unwrap();
                assert_eq!(actual, KeyOverride::Always, "{source}");

                let source = write(&format!("{import} from '{tool}-base'"), value);
                let actual = config_key_override(&vite_config, "fmt").unwrap();
                assert_eq!(actual, KeyOverride::Possible, "{source}");
                let result = merge_json_config(&vite_config, &json_config, "fmt", false).unwrap();
                assert!(result.updated, "{source}");
            }
        }
        // The value of the export is not certain, or the CommonJS file sets no `fmt`.
        for common in [
            "exports.shared = { base: '/' };",
            "if (isCi) exports.shared = { fmt: {} };",
            "exports.shared = { fmt: {} };\nexports.shared = load();",
            "exports.shared = { fmt: {} };\nexports[name] = {};",
            "exports.shared = { fmt: {} };\nObject.assign(exports, load());",
            "exports.shared = { fmt: {} };\ndelete exports.shared.fmt;",
            "Object.defineProperty(exports, 'shared', { get: () => load() });",
            "exports.shared = { fmt: {} };\nObject.defineProperties(exports, { shared: { value: {} } });",
            "exports.shared = { fmt: {} };\nObject.defineProperties(exports, { [name]: { value: {} } });",
            "module.exports = { shared: { fmt: {} }, ...load() };",
        ] {
            write_package(
                root,
                "uncertain",
                &[
                    ("package.json", exports),
                    ("index.mjs", "export const shared = { fmt: {} };\n"),
                    ("index.cjs", common),
                ],
            );
            write("{ shared } from 'uncertain'", "shared");
            let actual = config_key_override(&vite_config, "fmt").unwrap();
            assert_eq!(actual, KeyOverride::Possible, "{common}");
        }
        // `require` returns the object with the property `default`.
        let source = "const { default: shared } = require('rolldown-fmt');\nmodule.exports = defineConfig({ ...shared });\n";
        let common_config = root.join("vite.config.cjs");
        std::fs::write(&common_config, source).unwrap();
        assert_eq!(config_key_override(&common_config, "fmt").unwrap(), KeyOverride::Always);
    }

    #[test]
    fn test_config_key_override_reads_the_assignments_to_a_config() {
        for (statements, expected) in [
            ("const config = { base: '/' }; config.fmt = {}; return config;", KeyOverride::Always),
            ("const config = load(); config['fmt'] = {}; return config;", KeyOverride::Always),
            ("const config = load(); config.fmt = {}; return { ...config };", KeyOverride::Always),
            ("const config = {}; if (isCi) config.fmt = {}; return config;", KeyOverride::Possible),
            ("const config = {}; config.fmt ??= {}; return config;", KeyOverride::Possible),
            ("const config = {}; config.base = '/'; return config;", KeyOverride::Never),
            ("const config = {}; config.build.fmt = {}; return config;", KeyOverride::Possible),
        ] {
            let source = format!("export default defineConfig(() => {{ {statements} }});\n");
            assert_eq!(key_override(&source, "fmt"), expected, "{source}");
        }
    }

    #[test]
    fn test_config_key_override_finds_a_key_next_to_unknown_values() {
        let import = "import missing from 'missing';\n";
        for config in [
            "const shared = { fmt: {}, ...missing };\nexport default { ...shared };",
            "export default { ...{ fmt: {}, ...missing } };",
            "export default { ...missing, ...{ fmt: {}, ...missing() } };",
            "const shared = { fmt: {} };\nshared.fmt = missing();\nexport default { ...shared };",
        ] {
            let actual = key_override(&format!("{import}{config}\n"), "fmt");
            assert_eq!(actual, KeyOverride::Always, "{config}");
        }
    }

    #[test]
    fn test_config_key_override_follows_the_functions_of_a_package() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        write_package(
            root,
            "@app/config",
            &[
                ("package.json", r#"{ "type": "module", "exports": "./index.js" }"#),
                (
                    "index.js",
                    "import { create } from './create.js';
import { load } from 'missing';
const defaults = { fmt: { printWidth: 120 } };
export default function shared() { return defaults; }
export const withOptions = (options = {}) => ({ base: '/', ...options, ...create() });
export const inCi = () => process.env.CI ? defaults : {};
export const mixed = { ...load(), ...defaults, ...load() };
export const withoutFmt = (options) => ({ base: '/', ...options });
export const unknown = () => load();
export const withPreset = (config) => ({ ...config, ...defaults });
export const withBase = (config) => ({ ...config, base: '/' });
export const withMerge = (config) => ({ ...config, fmt: { ...defaults.fmt, ...config.fmt } });
export const withoutKey = (options) => { const config = { fmt: {} }; if (options) delete config.fmt; return config; };
export const omit = (...keys) => { const config = { fmt: {} }; for (const key of keys) delete config[key]; return config; };
export const omitRest = (key) => { const { [key]: _, ...rest } = defaults; return rest; };
export const otherKey = () => { const config = { fmt: {}, base: '/' }; delete config.base; return config; };
export function recursive(depth) { return depth ? { ...recursive(depth - 1) } : defaults; }
",
                ),
                (
                    "create.js",
                    "export function create() { const config = {}; config.fmt = {}; return { fmt: config.fmt }; }\n",
                ),
            ],
        );
        // A chain of functions that is too long to follow, and a file that is too large
        let mut chain = String::from("export const f0 = () => ({ fmt: {} });\n");
        for index in 1..=100 {
            chain.push_str(&format!("export const f{index} = () => f{}();\n", index - 1));
        }
        write_package(
            root,
            "chain",
            &[("package.json", r#"{ "main": "index.js" }"#), ("index.js", &chain)],
        );
        let large = format!(
            "export const value = {{ fmt: {{}} }};\nexport const create = () => value;\nexport const a = {{}};\nexport const b = {{}};\nexport const c = {{}};\nexport const d = {{}};\n// {}\n",
            "a".repeat(8 * 1024)
        );
        write_package(
            root,
            "large",
            &[("package.json", r#"{ "main": "index.js" }"#), ("index.js", &large)],
        );

        write_package(
            root,
            "deleted",
            &[
                ("package.json", r#"{ "main": "index.js" }"#),
                ("index.js", "module.exports = { fmt: {} };\ndelete module.exports.fmt;\n"),
            ],
        );

        let vite_config = root.join("vite.config.mts");
        for (import, config, expected) in [
            ("shared from '@app/config'", "defineConfig({ ...shared() })", KeyOverride::Always),
            (
                "{ withOptions } from '@app/config'",
                "defineConfig({ ...withOptions({ build: {} }) })",
                KeyOverride::Always,
            ),
            (
                "* as app from '@app/config'",
                "defineConfig({ ...app.default() })",
                KeyOverride::Always,
            ),
            ("{ inCi } from '@app/config'", "defineConfig({ ...inCi() })", KeyOverride::Possible),
            ("{ mixed } from '@app/config'", "defineConfig({ ...mixed })", KeyOverride::Always),
            (
                "{ recursive } from '@app/config'",
                "defineConfig({ ...recursive(2) })",
                KeyOverride::Always,
            ),
            // Another version of the package can set the key.
            (
                "{ withoutFmt } from '@app/config'",
                "defineConfig({ ...withoutFmt() })",
                KeyOverride::Possible,
            ),
            (
                "{ unknown } from '@app/config'",
                "defineConfig({ ...unknown() })",
                KeyOverride::Possible,
            ),
            // The function can use the settings of the block in another way.
            (
                "{ withPreset } from '@app/config'",
                "withPreset(defineConfig({}))",
                KeyOverride::Possible,
            ),
            (
                "{ withMerge } from '@app/config'",
                "withMerge(defineConfig({}))",
                KeyOverride::Possible,
            ),
            (
                "{ withoutKey } from '@app/config'",
                "defineConfig({ ...withoutKey({}) })",
                KeyOverride::Possible,
            ),
            (
                "{ omit } from '@app/config'",
                "defineConfig({ ...omit('fmt') })",
                KeyOverride::Possible,
            ),
            (
                "{ omitRest } from '@app/config'",
                "defineConfig({ ...omitRest('fmt') })",
                KeyOverride::Possible,
            ),
            (
                "{ otherKey } from '@app/config'",
                "defineConfig({ ...otherKey() })",
                KeyOverride::Always,
            ),
            (
                "{ withBase } from '@app/config'",
                "withBase(defineConfig({}))",
                KeyOverride::Possible,
            ),
            ("{ f3 } from 'chain'", "defineConfig({ ...f3() })", KeyOverride::Always),
            ("{ f100 } from 'chain'", "defineConfig({ ...f100() })", KeyOverride::Possible),
            ("{ create } from 'large'", "defineConfig({ ...create() })", KeyOverride::Possible),
            (
                "* as large from 'large'",
                "defineConfig({ ...large.a, ...large.b, ...large.c, ...large.d, ...large.value })",
                KeyOverride::Always,
            ),
            ("shared from 'deleted'", "defineConfig({ ...shared })", KeyOverride::Possible),
            ("{ value } from 'large'", "defineConfig({ ...value })", KeyOverride::Always),
        ] {
            let source = format!("import {import};\nexport default {config};\n");
            std::fs::write(&vite_config, &source).unwrap();
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), expected, "{source}");
        }
    }

    #[test]
    fn test_merge_json_config_skips_a_default_that_a_later_value_can_set() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        write_package(
            root,
            "@app/config",
            &[
                (
                    "package.json",
                    r#"{ "exports": { "import": "./index.mjs", "require": "./index.cjs" } }"#,
                ),
                (
                    "index.mjs",
                    "import { load } from 'missing';
const defaults = { fmt: {} };
export const base = { base: '/' };
export const createBase = (options) => ({ ...options, base: '/' });
export const loaded = load();
export const createLoaded = () => ({ base: '/', ...load() });
export const inCi = process.env.CI ? defaults : {};
export const createInCi = () => process.env.CI ? defaults : {};
export const createFmt = () => defaults;
export const withLoaded = (config) => ({ ...load(), ...config });
",
                ),
                ("index.cjs", "module.exports = { base: '/' };\n"),
            ],
        );
        let json_config = root.join(".oxfmtrc.json");
        std::fs::write(&json_config, "{}").unwrap();
        for (config, expected) in [
            // The spread has no `fmt`.
            ("defineConfig({ base: '/' })", true),
            ("defineConfig({ ...app.base })", true),
            ("defineConfig({ ...app.createBase({ build: {} }) })", true),
            ("defineConfig({ ...require('@app/config') })", true),
            // Only the function around the block can replace it, which is not a type error.
            ("app.withLoaded(defineConfig({ base: '/' }))", true),
            ("missing(defineConfig({ base: '/' }))", true),
            ("mergeConfig(missing, defineConfig({ base: '/' }))", true),
            ("defineConfig({ base: '/', build: { ...missing } })", true),
            // The type of the spread can require `fmt`, although the code sets it only in one mode.
            ("defineConfig({ ...inCi })", false),
            ("defineConfig({ ...(inCi as { fmt: object }) })", false),
            ("defineConfig({ ...(local ?? {}) })", false),
            (
                "defineConfig(() => { const config = find(); if (config) return { ...config }; return {}; })",
                false,
            ),
            ("defineConfig(({ command }) => ({ ...select(command) }))", false),
            ("defineConfig({ ...Object.assign({}, find()) })", false),
            ("defineConfig({ ...typed })", false),
            // The call shows which keys the parameter has.
            ("((extra) => defineConfig({ ...extra }))({ base: '/' })", true),
            ("createApp({ base: '/' })", true),
            ("createApp(missing)", false),
            ("defineConfig({ ...app.inCi })", false),
            ("defineConfig({ ...app.createInCi() })", false),
            // The migration cannot find out what these set.
            ("defineConfig({ ...app.loaded })", false),
            ("defineConfig({ base: '/', ...app.createLoaded() })", false),
            ("defineConfig({ ...missing })", false),
            ("defineConfig({ ...missing(), base: '/' })", false),
            ("defineConfig(async () => { const config = await missing(); return config; })", false),
            // One of two results always replaces the block.
            (
                "defineConfig(({ mode }) => { if (mode === 'test') return { ...local }; return {}; })",
                false,
            ),
            (
                "defineConfig(({ mode }) => { if (mode === 'test') return { ...app.createFmt() }; return {}; })",
                false,
            ),
        ] {
            let source = format!(
                "import * as app from '@app/config';\nimport missing from 'missing';\nconst local = {{ fmt: {{ semi: false }} }};\nconst inCi = process.env.CI ? local : {{}};\nconst find = () => process.env.CI ? local : undefined;\nfunction select(command) {{ switch (command) {{ case 'serve': return local; case 'build': return local; }} }}\nconst typed = {{}} as Shared;\nObject.assign(typed, inCi);\nconst createApp = (extra) => defineConfig({{ ...extra }});\nexport default {config};\n"
            );
            let vite_config = root.join("vite.config.mts");
            std::fs::write(&vite_config, &source).unwrap();
            let result = merge_json_config(&vite_config, &json_config, "fmt", false).unwrap();
            assert_eq!(result.updated, expected, "{source}");
            assert_eq!(result.content != source, expected, "{source}");
            // A block after the spread is no type error.
            let result = merge_json_config(&vite_config, &json_config, "fmt", true).unwrap();
            assert!(result.updated, "{source}");
        }

        // TypeScript checks a JavaScript config only if the project asks for it.
        std::fs::write(
            root.join("tsconfig.base.json"),
            "{\n  // The parser reads comments.\n  \"compilerOptions\": { \"checkJs\": true },\n}",
        )
        .unwrap();
        let source = "import { inCi } from '@app/config';\nexport default { ...inCi };\n";
        for (file, tsconfig, comment, expected) in [
            ("vite.config.js", None, "", true),
            ("vite.config.mjs", Some("{ \"compilerOptions\": { \"allowJs\": true } }"), "", true),
            ("vite.config.mjs", Some("{ \"compilerOptions\": { \"checkJs\": true } }"), "", false),
            ("vite.config.mjs", Some("{ \"extends\": \"./tsconfig.base.json\" }"), "", false),
            (
                "vite.config.mjs",
                Some("{ \"files\": [], \"references\": [{ \"path\": \"./tsconfig.base.json\" }] }"),
                "",
                false,
            ),
            (
                "vite.config.mjs",
                Some(
                    "{ \"extends\": \"./tsconfig.base.json\", \"compilerOptions\": { \"checkJs\": false } }",
                ),
                "",
                true,
            ),
            ("vite.config.js", None, "// @ts-check\n", false),
            ("vite.config.mts", None, "", false),
        ] {
            let tsconfig_path = root.join("tsconfig.json");
            if let Some(tsconfig) = tsconfig {
                std::fs::write(&tsconfig_path, tsconfig).unwrap();
            }
            let vite_config = root.join(file);
            std::fs::write(&vite_config, format!("{comment}{source}")).unwrap();
            let result = merge_json_config(&vite_config, &json_config, "fmt", false).unwrap();
            assert_eq!(result.updated, expected, "{file} {tsconfig:?} {comment}");
            if tsconfig.is_some() {
                std::fs::remove_file(&tsconfig_path).unwrap();
            }
        }
    }

    #[test]
    fn test_merge_json_config_follows_imported_functions() {
        let directory = tempfile::tempdir().unwrap();
        let vite_config = directory.path().join("vite.config.ts");
        let json_config = directory.path().join(".oxfmtrc.json");
        std::fs::write(&json_config, "{}").unwrap();
        std::fs::write(
            directory.path().join("helpers.ts"),
            "import { mergeConfig } from 'vite';
export const withProject = (project, config) => mergeConfig(config, { test: { projects: [project] } });
export const both = (first, second) => mergeConfig(first, second);
export const createApp = (config) => ({ build: config.build });
export default (options) => defineConfig({ build: { lib: options } });
",
        )
        .unwrap();
        let unit = "const unit = defineConfig({ test: { name: 'unit' } });";
        for (export, count) in [
            ("withProject(unit, defineConfig({ base: '/' }))", 1),
            ("defineConfig(() => withProject(unit, defineConfig({ base: '/' })))", 1),
            ("both(defineConfig({ base: '/' }), defineConfig({}))", 2),
            // No result has the block.
            ("withProject(unit, { base: '/' })", 0),
            ("createApp(defineConfig({ build: {} }))", 0),
            ("create(defineConfig({ entry: 'a' }))", 0),
        ] {
            let source = format!(
                "import create, {{ both, createApp, withProject }} from './helpers';\n{unit}\nexport default {export};\n"
            );
            std::fs::write(&vite_config, &source).unwrap();
            let result = merge_json_config(&vite_config, &json_config, "fmt", false).unwrap();
            assert_eq!(result.updated, count > 0, "{source}");
            assert!(result.content.contains(unit), "{}", result.content);
            assert_eq!(result.content.matches("fmt: {}").count(), count, "{}", result.content);
            assert_eq!(config_key_override(&vite_config, "fmt").unwrap(), KeyOverride::Never);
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
        assert!(result.content.contains("...shared,\n  fmt: {},\n}"), "{}", result.content);

        // The spread is in another object, which always sets the key.
        let source = "const app = defineConfig(() => ({ base: '/' }));\nexport default (env) => ({ ...app(env), fmt: {} });\n";
        std::fs::write(&vite_config, source).unwrap();
        let result = merge_json_config(&vite_config, &json_config, "fmt", true).unwrap();
        assert!(!result.updated);
        assert_eq!(result.content, source);
    }

    #[test]
    fn test_merge_json_config_after_spreads() {
        for (config, expected) in [
            ("{ ...shared }", "{\n  ...shared,\n  fmt: {},\n}"),
            ("{ ...shared, }", "{\n  ...shared,\n  fmt: {},\n}"),
            ("{ base: '/' }", "{\n  fmt: {},\n  base: '/'\n}"),
            ("{}", "{\n  fmt: {},\n}"),
            ("{ ...shared, base: '/' }", "{\n  ...shared,\n  fmt: {},\n  base: '/'\n}"),
            (
                "{ ...first, base: '/', ...second, build: {} }",
                "{\n  ...first, base: '/', ...second,\n  fmt: {},\n  build: {}\n}",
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
            (
                "{\n  ...shared /* Shared */, /* More */\n  base: '/',\n}",
                "{\n  ...shared /* Shared */, /* More */\n  fmt: {},\n  base: '/',\n}",
            ),
            // The comment is not for the spread.
            (
                "{ ...shared, base: '/' /* The base */ }",
                "{\n  ...shared,\n  fmt: {},\n  base: '/' /* The base */\n}",
            ),
            (
                "{ ...shared, base: '/' /* The base */, build: {} }",
                "{\n  ...shared,\n  fmt: {},\n  base: '/' /* The base */, build: {}\n}",
            ),
            (
                "{ ...shared, /* The base */ base: '/' }",
                "{\n  ...shared,\n  fmt: {},\n  /* The base */ base: '/'\n}",
            ),
            (
                "{\n  ...shared, base: '/' // The base\n}",
                "{\n  ...shared,\n  fmt: {},\n  base: '/' // The base\n}",
            ),
            (
                "{\n    ...shared\n  , base: '/' // The base\n  , build: {}\n}",
                "{\n    ...shared\n  ,\n    fmt: {},\n    base: '/' // The base\n  , build: {}\n}",
            ),
            // The block replaces the one that the spread can replace.
            ("{ fmt: { semi: true }, ...shared }", "{\n  ...shared,\n  fmt: {},\n}"),
            ("{\n  fmt: { semi: true },\n  ...shared,\n}", "{\n  ...shared,\n  fmt: {},\n}"),
            (
                "{\n  ...shared,\n  fmt: { semi: true },\n  base: '/',\n}",
                "{\n  ...shared,\n  fmt: {},\n  base: '/',\n}",
            ),
            (
                "() => {\n  return config;\n}",
                "() => {\n  return {\n    ...config,\n    fmt: {},\n  };\n}",
            ),
        ] {
            let source = format!("const config = {{}};\nexport default defineConfig({config});\n");
            let result = super::merge_json_config_content(
                Path::new(""),
                &source,
                "{}",
                "fmt",
                Position::AfterSpreads,
            )
            .unwrap();
            let expected =
                format!("const config = {{}};\nexport default defineConfig({expected});\n");
            assert_eq!(result.content, expected, "{source}");
        }

        for comment in ["// End", "// End, of the file,"] {
            let result = super::merge_json_config_content(
                Path::new(""),
                "export default defineConfig({ ...shared, fmt, base: '/' });\n",
                &format!("{{}} {comment}\n"),
                "fmt",
                Position::AfterSpreads,
            )
            .unwrap();
            assert_eq!(
                result.content,
                format!(
                    "export default defineConfig({{ ...shared, fmt: {{}}, {comment}\n base: '/' }});\n"
                )
            );
        }
    }

    #[test]
    fn test_merge_tsdown_config_keeps_an_overridden_pack() {
        let directory = tempfile::tempdir().unwrap();
        let vite_config = directory.path().join("vite.config.ts");
        let source = "const shared = { pack: {} };\nexport default defineConfig({ ...shared });\n";
        std::fs::write(&vite_config, source).unwrap();

        let result = merge_tsdown_config(&vite_config, "./tsdown.config.ts").unwrap();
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
    fn test_merge_json_config_content_edits_only_the_root_config() {
        let unit = "const unit = defineConfig(() => ({ test: { name: 'unit' } }));";
        for (export, root) in [
            ("defineConfig(config)", "{ test: { projects: [unit] } }"),
            ("config", "{ test: { projects: [unit] } }"),
            ("wrap(config)", "{ test: { projects: [unit] } }"),
            ("defineConfig(config)", "{ test }"),
        ] {
            let source = format!(
                "{unit}\nconst test = {{ projects: [unit] }};\nconst config = {root};\nexport default {export};\n"
            );
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(!result.updated, "{}", result.content);
        }

        // Another module declares the default export.
        for export in ["{ default }", "{ config as default }"] {
            let source = format!("{unit}\nexport {export} from './shared';\n");
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(!result.updated, "{}", result.content);
        }

        for (statements, config) in [
            ("", "{ test: { projects: [unit] } }"),
            ("const projects = [unit];", "{ test: { projects } }"),
            ("const projects = []; projects.push(unit);", "{ test: { projects } }"),
            ("", "{ environments: { ssr: unit } }"),
            ("", "{ plugins: [{ name: 'a', config: () => unit }] }"),
        ] {
            for (before, after) in [
                ("defineConfig(", ")"),
                ("defineConfig(() => (", "))"),
                ("defineConfig(() => { return ", "; })"),
                ("mergeConfig(base, defineConfig(", "))"),
            ] {
                let source =
                    format!("{unit}\n{statements}\nexport default {before}{config}{after};\n");
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert!(result.updated, "{source}");
                assert!(result.content.contains(unit), "{}", result.content);
                assert_eq!(result.content.matches("fmt: {}").count(), 1, "{}", result.content);
            }
        }
    }

    #[test]
    fn test_merge_json_config_content_follows_the_default_export() {
        for (source, count) in [
            ("export default create();\nfunction create() { return defineConfig({}); }", 1),
            ("const create = async () => defineConfig({});\nexport default await create();", 1),
            (
                "const base = defineConfig({});\nexport { local as default };\nconst local = { ...base, base: '/' };",
                1,
            ),
            (
                "let config = defineConfig({});\nif (ci) { config = defineConfig({}); }\nexport default config;",
                2,
            ),
            (
                "let config = defineConfig({});\nconfig = mergeConfig(config, { base: '/' });\nexport default config;",
                1,
            ),
            (
                "if (ci) { module.exports = defineConfig({}); } else { module.exports = defineConfig(() => ({})); }",
                2,
            ),
            // Settings in the last object replace the others.
            (
                "const config = defineConfig({});\nObject.assign(config, defineConfig({}));\nexport default config;",
                1,
            ),
            ("export default mergeConfig(defineConfig({}), defineConfig({}));", 1),
            // The file always replaces the initial value.
            (
                "let config = {};\nif (ci) { config = defineConfig({}); } else { config = defineConfig({}); }\nexport default config;",
                2,
            ),
            (
                "let config = {};\nswitch (mode) { case 'a': case 'b': { config = defineConfig({}); break; } default: config = defineConfig({}); }\nexport default config;",
                2,
            ),
            (
                "import base from './base';\nlet config = base;\nconfig = mergeConfig(config, defineConfig({}));\nexport default config;",
                1,
            ),
            (
                "let config = {};\nswitch (mode) { case 'a': break; default: config = defineConfig({}); }\nexport default config;",
                0,
            ),
            ("const config = wrap(defineConfig({}));\nexport default config;", 1),
            ("const config = defineConfig({});\nexport default ci ? wrap(config) : config;", 1),
            ("export default mergeConfig(wrap(defineConfig({})), { base: '/' });", 1),
            ("export default wrap(defineConfig({}), { silent: true });", 1),
            ("export default all([defineConfig({}), load()]);", 1),
            ("const configs = { app: defineConfig({}) };\nexport default wrap(configs.app);", 1),
            (
                "const a = defineConfig({});\nconst b = load();\nexport default ci ? a : ci2 ? b : b;",
                0,
            ),
            // One result would lose the settings.
            ("export default ci ? defineConfig({}) : { base: '/' };", 0),
            ("export default ci ? defineConfig({}) : load();", 0),
            ("export default mergeConfig(ci ? defineConfig({}) : {}, { base: '/' });", 0),
            ("const config = ci ? defineConfig({}) : {};\nexport default wrap(config);", 0),
            ("let config = defineConfig({});\nif (ci) { config = {}; }\nexport default config;", 0),
            ("if (ci) { module.exports = defineConfig({}); } else { module.exports = load(); }", 0),
            (
                "function create() { if (ci) return {}; return defineConfig({}); }\nexport default create();",
                0,
            ),
        ] {
            let result = merge_json_config_content(source, "{}", "fmt").unwrap();
            assert_eq!(result.content.matches("fmt: {}").count(), count, "{}", result.content);
            assert_eq!(result.updated, count > 0, "{source}");
        }
    }

    #[test]
    fn test_merge_json_config_content_skips_optional_configs() {
        let root = "defineConfig({ base: '/' })";
        let ci = "defineConfig({ build: {} })";
        for (statements, export) in [
            ("", "mergeConfig(ROOT, ci ? CI : undefined)"),
            ("", "mergeConfig(ROOT, testOnly(CI))"),
            ("const config = ROOT; if (ci) { Object.assign(config, CI); }", "config"),
            ("const config = ROOT; function build() { Object.assign(config, CI); }", "config"),
            ("const base = ROOT; const ciConfig = ci ? CI : null;", "{ ...base, ...ciConfig }"),
            ("let ciConfig; if (ci) ciConfig = CI;", "mergeConfig(ROOT, ciConfig)"),
            ("function load() { if (ci) return CI; }", "mergeConfig(ROOT, load())"),
            ("function load() { if (!ci) return; return CI; }", "mergeConfig(ROOT, load())"),
            (
                "function load() { switch (mode) { case 'a': return CI; } }",
                "mergeConfig(ROOT, load())",
            ),
            ("const load = (config) => ci ? config : undefined;", "mergeConfig(ROOT, load(CI))"),
        ] {
            let source = format!("{statements}\nexport default {export};\n")
                .replace("ROOT", root)
                .replace("CI", ci);
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
            assert!(result.content.contains(ci), "{}", result.content);
            assert_eq!(result.content.matches("fmt: {}").count(), 1, "{}", result.content);

            let result = upsert_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
            assert!(result.content.contains(ci), "{}", result.content);
        }

        // Without a value, Vite has no config to change.
        for source in [
            "export default ci ? defineConfig({}) : undefined;",
            "let config;\nif (ci) { config = defineConfig({}); }\nexport default config;",
            "export default defineConfig(() => { if (ci) return {}; });",
        ] {
            let result = merge_json_config_content(source, "{}", "fmt").unwrap();
            assert_eq!(result.content.matches("fmt: {}").count(), 1, "{}", result.content);
        }

        // The last value always applies.
        for load in [
            "function load() { if (ci) { return CI; } else { return CI; } }",
            "function load() { switch (mode) { case 'a': default: return CI; } }",
            "function load() { try { return CI; } catch (error) { throw error; } }",
            "function load() { if (!ci) throw new Error(); return CI; }",
        ] {
            let source =
                format!("{load}\nexport default mergeConfig(ROOT, load());\n").replace("CI", ci);
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.updated, "{source}");
            assert!(!result.content.contains(ci), "{}", result.content);
        }

        // Nothing always applies.
        let source = "export default mergeConfig(load(), ci ? defineConfig({}) : undefined);";
        assert!(!merge_json_config_content(source, "{}", "fmt").unwrap().updated);
    }

    #[test]
    fn test_merge_json_config_content_follows_wrapper_functions() {
        let root = "defineConfig({ base: '/' })";
        for wrapper in [
            "const wrap = (config) => ({ ...config, test: {} });",
            "const wrap = config => mergeConfig(config, { test: {} });",
            "function wrap(config: UserConfig) { const next = { ...config }; return next; }",
            "function wrap(config) { config.test = {}; return config; }",
            "const add = (config) => ({ ...config }); const wrap = (config) => add(config);",
            "import { wrap } from 'package';",
        ] {
            for export in [
                "wrap(ROOT)",
                "wrap(wrap(ROOT))",
                "defineConfig(() => wrap(ROOT))",
                "mode ? wrap(ROOT) : wrap(ROOT)",
                "wrap(mergeConfig(base, ROOT))",
            ] {
                let source = format!("{wrapper}\nexport default {export};\n").replace("ROOT", root);
                let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
                assert!(result.updated, "{source}");
                assert!(!result.content.contains(root), "{}", result.content);
            }
        }

        // The function calls its argument.
        for wrapper in [
            "const wrap = (create) => async (env) => mergeConfig({ base: '/' }, await create(env));",
            "function wrap(create) { return (env) => { const config = create(env); return { ...config }; }; }",
        ] {
            let source = format!(
                "{wrapper}\nexport default wrap(defineConfig(() => ({{ base: '/a' }})));\n"
            );
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert!(result.content.ends_with("({\n  fmt: {},\n  base: '/a'\n})));\n"), "{source}");
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Never, "{source}");
        }

        // The file uses the function two times.
        for statements in [
            "const base = wrap(ROOT);\nexport default wrap(base);",
            "let config = ROOT;\nconfig = wrap(config);\nconfig = wrap(config);\nexport default config;",
        ] {
            let source =
                format!("const wrap = (config) => mergeConfig(config, {{}});\n{statements}")
                    .replace("ROOT", root);
            let result = merge_json_config_content(&source, "{}", "fmt").unwrap();
            assert_eq!(result.content.matches("fmt: {}").count(), 1, "{}", result.content);
            assert_eq!(key_override(&source, "fmt"), KeyOverride::Never, "{source}");
        }

        // The function gets the config in an option.
        for source in [
            "export default wrap({ name: 'app', vite: defineConfig({ base: '/' }) });",
            "const wrap = ({ vite }) => mergeConfig({}, vite);\nexport default wrap({ vite: defineConfig(() => ({ base: '/' })) });",
            "const wrap = (options) => mergeConfig({}, options.vite);\nexport default wrap({ vite: defineConfig({ base: '/' }) });",
        ] {
            let result = merge_json_config_content(source, "{}", "fmt").unwrap();
            assert!(
                result.content.contains("({\n  fmt: {},\n  base: '/'\n})"),
                "{}",
                result.content
            );
            assert_eq!(key_override(source, "fmt"), KeyOverride::Possible, "{source}");
        }

        // The function does not use its argument.
        let source =
            "const wrap = (config) => ({ base: '/' });\nexport default wrap(defineConfig({}));";
        assert!(!merge_json_config_content(source, "{}", "fmt").unwrap().updated);
        // Either argument can be a Vitest project.
        let source = "const unit = defineConfig({ test: {} });\nexport default withUnit(defineConfig({}), unit);";
        let result = merge_json_config_content(source, "{}", "fmt").unwrap();
        assert_eq!(result.content.matches("fmt: {}").count(), 2, "{}", result.content);
    }

    #[test]
    fn test_has_config_key_ignores_projects() {
        for (projects, test) in [
            ("", "{ projects: [unit, defineConfig({ fmt: {} })] }"),
            ("const projects = [unit];", "{ projects }"),
            ("", "{ workspace: [unit] }"),
        ] {
            let source = format!(
                "const unit = defineConfig({{ fmt: {{}} }});\n{projects}\nexport default defineConfig({{ test: {test} }});"
            );
            assert!(!has_config_key(&source, "fmt").unwrap(), "{source}");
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
