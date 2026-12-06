use std::ops::Range;

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};

use crate::{
    MergeResult,
    pack_config::constant_initializer,
    vite_config::{
        is_define_config_call, is_direct_recognized_config_object,
        is_direct_return_in_define_config_callback, pair_key_matches,
    },
};

/// Append a generator entry without serializing the user's evaluated Vite config.
/// The caller checks the evaluated template list for an existing registration.
pub fn append_create_template(source: &str, entry_json: &str) -> MergeResult {
    let grep = SupportLang::TypeScript.ast_grep(source);
    let root = grep.root();
    let edits =
        root.children().find_map(exported_config).and_then(config_objects).and_then(|configs| {
            // The caller evaluated only one return branch. For other possible
            // branches, also establish that the entry name is free in source.
            let check_name = configs.len() > 1;
            configs
                .iter()
                .map(|config| template_edit(config, entry_json, check_name))
                .collect::<Option<Vec<_>>>()
        });
    let mut content = source.to_owned();
    let updated = edits.is_some();
    if let Some(mut edits) = edits {
        edits.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
        for (range, replacement) in edits {
            content.replace_range(range, &replacement);
        }
    }
    MergeResult { content, updated }
}

/// The exported config: `export default <value>`, or a top-level CommonJS
/// `module.exports = <value>` as in `vite.config.cjs`.
fn exported_config<D: Doc>(statement: Node<'_, D>) -> Option<Node<'_, D>> {
    match statement.kind().as_ref() {
        "export_statement" if statement.children().any(|c| c.kind() == "default") => {
            statement.field("value")
        }
        "expression_statement" => {
            let assignment = statement.children().find(|c| c.kind() == "assignment_expression")?;
            if assignment.field("left")?.text() != "module.exports" {
                return None;
            }
            assignment.field("right")
        }
        _ => None,
    }
}

fn config_objects<D: Doc>(value: Node<'_, D>) -> Option<Vec<Node<'_, D>>> {
    let value = unwrap_expression(value)?;
    if value.kind() == "object" && is_direct_recognized_config_object(&value) {
        return Some(vec![value]);
    }
    let call = if value.kind() == "identifier" { isolated_initializer(&value)? } else { value };
    if !is_define_config_call(&call) {
        return None;
    }
    let mut configs = Vec::new();
    for node in call.dfs() {
        if matches!(node.kind().as_ref(), "object" | "return_statement")
            && node
                .ancestors()
                .find(is_define_config_call)
                .is_some_and(|owner| owner.range() == call.range())
        {
            if node.kind() == "object" && is_direct_recognized_config_object(&node) {
                configs.push(node);
            } else if node.kind() == "return_statement"
                && is_direct_return_in_define_config_callback(&node)
            {
                let returned = node.children().find(|c| c.is_named() && c.kind() != "comment")?;
                if unwrap_expression(returned)?.kind() != "object" {
                    return None;
                }
            }
        }
    }
    (!configs.is_empty()).then_some(configs)
}

fn unwrap_expression<D: Doc>(mut node: Node<'_, D>) -> Option<Node<'_, D>> {
    loop {
        let inner = {
            let mut children = node.children().filter(|c| c.is_named() && c.kind() != "comment");
            match node.kind().as_ref() {
                "parenthesized_expression"
                | "as_expression"
                | "satisfies_expression"
                | "non_null_expression" => children.next(),
                "type_assertion" => children.last(),
                _ => return Some(node.clone()),
            }
        }?;
        node = inner;
    }
}

/// Only edit a local constant whose declaration and this use account for every
/// reference. Another consumer or a later mutation could change the result.
fn isolated_initializer<'a, D: Doc>(reference: &Node<'a, D>) -> Option<Node<'a, D>> {
    let value = constant_initializer(reference)?;
    if value.parent()?.parent()?.parent()?.kind() == "export_statement" {
        return None;
    }
    let name = reference.text();
    let root = reference.root().root();
    let mut uses = 0;
    for node in root
        .dfs()
        .filter(|n| matches!(n.kind().as_ref(), "identifier" | "shorthand_property_identifier"))
    {
        let text = node.text();
        if text.contains('\\') {
            return None;
        }
        if text == name {
            uses += 1;
        }
    }
    if uses != 2 {
        return None;
    }
    unwrap_expression(value)
}

/// Find the effective property in source order. A later spread or computed key
/// can supply the property itself and makes an earlier value unsafe to edit.
fn property<'a, D: Doc>(object: &Node<'a, D>, name: &str) -> Result<Option<Node<'a, D>>, ()> {
    let mut found = Ok(None);
    for field in object.children().filter(|c| c.is_named()) {
        if field.kind() == "spread_element"
            || (field.kind() == "shorthand_property_identifier" && field.text().contains('\\'))
        {
            found = Err(());
        } else if field.kind() == "shorthand_property_identifier" && field.text() == name {
            found = Ok(Some(field));
        } else if let Some(key) = field.field("key").or_else(|| field.field("name")) {
            if key.kind() == "computed_property_name" || key.text().contains('\\') {
                found = Err(());
            } else if pair_key_matches(&key, name) {
                found = field.field("value").map(Some).ok_or(());
            }
        }
    }
    found
}

fn template_edit<D: Doc>(
    config: &Node<'_, D>,
    entry: &str,
    check_name: bool,
) -> Option<(Range<usize>, String)> {
    let Some(create) = property(config, "create").ok()? else {
        let position = config.range().start + 1;
        return Some((position..position, format!(" create: {{ templates: [{entry}] }},")));
    };
    let mut create = unwrap_expression(create)?;
    if matches!(create.kind().as_ref(), "identifier" | "shorthand_property_identifier") {
        create = isolated_initializer(&create)?;
    }
    if create.kind() != "object" {
        return None;
    }
    let Some(templates) = property(&create, "templates").ok()? else {
        return append_item(&create, &format!("templates: [{entry}]"));
    };
    let value = unwrap_expression(templates.clone())?;
    // The caller evaluated only one branch of a conditional list, so check the
    // name statically in every branch.
    let branches = conditional_branches(value.clone())?;
    if check_name || branches.len() > 1 {
        let name = entry_name(entry)?;
        if !branches.iter().all(|branch| array_lacks_name(branch, &name)) {
            return None;
        }
    }
    if value.kind() == "array" {
        return append_item(&value, entry);
    }
    let prefix =
        if templates.kind() == "shorthand_property_identifier" { "templates: " } else { "" };
    // A `?? []` fallback after an expression that is never nullish is unreachable (TS2869).
    let list = if always_array(&value) {
        format!("({})", templates.text())
    } else {
        format!("(({}) ?? [])", templates.text())
    };
    Some((templates.range(), format!("{prefix}[...{list}, {entry}]")))
}

fn entry_name(entry: &str) -> Option<String> {
    Some(serde_json::from_str::<serde_json::Value>(entry).ok()?["name"].as_str()?.to_owned())
}

/// The leaf values of a possibly nested conditional expression.
fn conditional_branches<D: Doc>(node: Node<'_, D>) -> Option<Vec<Node<'_, D>>> {
    let node = unwrap_expression(node)?;
    if node.kind() != "ternary_expression" {
        return Some(vec![node]);
    }
    let mut branches = conditional_branches(node.field("consequence")?)?;
    branches.extend(conditional_branches(node.field("alternative")?)?);
    Some(branches)
}

/// Whether `list` is an array literal whose items all have static names other than `name`.
fn array_lacks_name<D: Doc>(list: &Node<'_, D>, name: &str) -> bool {
    list.kind() == "array"
        && list.children().filter(|c| c.is_named() && c.kind() != "comment").all(|item| {
            item.kind() == "object"
                && property(&item, "name").ok().flatten().is_some_and(|key| {
                    let text = key.text();
                    key.kind() == "string"
                        && !text.contains('\\')
                        && text.trim_matches(['\'', '"']) != name
                })
        })
}

/// Whether `node` always evaluates to an array, so it is never nullish.
fn always_array<D: Doc>(node: &Node<'_, D>) -> bool {
    let Some(node) = unwrap_expression(node.clone()) else { return false };
    match node.kind().as_ref() {
        "array" => true,
        "ternary_expression" => {
            node.field("consequence").is_some_and(|n| always_array(&n))
                && node.field("alternative").is_some_and(|n| always_array(&n))
        }
        "binary_expression" => {
            node.field("operator").is_some_and(|op| matches!(op.text().as_ref(), "??" | "||"))
                && node.field("right").is_some_and(|n| always_array(&n))
        }
        _ => false,
    }
}

fn append_item<D: Doc>(container: &Node<'_, D>, item: &str) -> Option<(Range<usize>, String)> {
    let close = container.children().last()?;
    let previous = close.prev_all().find(|c| c.kind() != "comment")?;
    let separator = if matches!(previous.kind().as_ref(), "{" | "[" | ",") { "" } else { ", " };
    let end = close.range().start;
    Some((end..end, format!("{separator}{item}")))
}

#[cfg(test)]
mod tests {
    use super::append_create_template;

    #[test]
    fn appends_after_existing_items_and_comments() {
        let source = "export default defineConfig(() => ({ create: { defaultTemplate, templates: [...shared, old, // keep\n] } }));";
        let result = append_create_template(source, "{name:'new'}");
        assert!(result.updated);
        assert_eq!(result.content, source.replace("// keep\n]", "// keep\n{name:'new'}]"));
    }

    #[test]
    fn appends_to_a_dynamic_array_without_repeating_the_expression() {
        let source = "export default {create: {templates: selectTemplates(), defaultTemplate}}";
        let result = append_create_template(source, "entry");
        assert!(result.updated);
        assert_eq!(
            result.content,
            source.replace("selectTemplates()", "[...((selectTemplates()) ?? []), entry]")
        );
    }

    #[test]
    fn registers_in_each_static_branch_of_the_exported_config() {
        let source = "const other = defineConfig({}); const config = defineConfig(({ mode }) => { if (mode === 'dev') return {create: {templates: [{name: 'existing'}]}}; return {create: {defaultTemplate}}; }); export default config;";
        let entry = r#"{"name":"new"}"#;
        let result = append_create_template(source, entry);
        assert!(result.updated);
        assert_eq!(
            result.content,
            source
                .replace("{name: 'existing'}]", &format!("{{name: 'existing'}}, {entry}]"))
                .replace("defaultTemplate}", &format!("defaultTemplate, templates: [{entry}]}}"))
        );
        for other in ["{name:'new'}", "...shared"] {
            let source = source.replace("{name: 'existing'}", other);
            assert!(!append_create_template(&source, entry).updated);
        }
    }

    #[test]
    fn declines_ambiguous_property_ownership_without_modifying_the_source() {
        for source in [
            "export default { create: { templates: [] }, ...base }",
            "export default { create: { ...presets } }",
            "export const create = {}; export default { create }",
            "const create = {}; use(create); export default { create }",
            "const cfg = defineConfig({}); cfg.create = other; export default cfg;",
            r"export default {create: {t\u0065mplates}}",
            "export default defineConfig(() => { if (dev) return {}; return production; })",
            // A plain CommonJS object was not supported before either.
            "module.exports = { create: { templates: [] } }",
        ] {
            let result = append_create_template(source, "entry");
            assert!(!result.updated, "{source}");
            assert_eq!(result.content, source);
        }
    }

    #[test]
    fn skips_the_nullish_fallback_for_expressions_that_are_always_arrays() {
        let entry = r#"{"name":"new"}"#;
        for (templates, list) in [
            ("team.templates ?? []", "(team.templates ?? [])"),
            ("team.templates || [shared]", "(team.templates || [shared])"),
            ("process.env.X ? [{ name: 'a' }] : []", "(process.env.X ? [{ name: 'a' }] : [])"),
        ] {
            let source = format!("export default {{ create: {{ templates: {templates} }} }}");
            let result = append_create_template(&source, entry);
            assert!(result.updated, "{source}");
            assert_eq!(result.content, source.replace(templates, &format!("[...{list}, {entry}]")));
        }
    }

    #[test]
    fn registers_in_a_commonjs_module_exports_config() {
        let entry = r#"{"name":"new"}"#;
        for source in [
            "const { defineConfig } = require('vite-plus')\nmodule.exports = defineConfig({})",
            "const { defineConfig } = require('vite-plus')\nconst config = defineConfig({ create: { templates: [] } })\nmodule.exports = config",
        ] {
            let result = append_create_template(source, entry);
            assert!(result.updated, "{source}");
            assert!(result.content.contains(entry), "{}", result.content);
        }
    }

    #[test]
    fn checks_every_branch_of_conditional_templates_for_the_name() {
        let source = "export default { create: { templates: process.env.INTERNAL\n  ? [{ name: 'widget', description: 'Internal', template: './internal' }]\n  : [] } }";

        let duplicate = append_create_template(source, r#"{"name":"widget"}"#);
        assert!(!duplicate.updated);
        assert_eq!(duplicate.content, source);

        assert!(append_create_template(source, r#"{"name":"other"}"#).updated);

        // A branch whose names can't be read statically declines as well.
        let dynamic = "export default { create: { templates: dev ? shared : [] } }";
        assert!(!append_create_template(dynamic, r#"{"name":"other"}"#).updated);
    }
}
