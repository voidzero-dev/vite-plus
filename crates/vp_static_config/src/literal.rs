use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Expression, ObjectExpression, ObjectProperty, PropertyKey, Statement, UnaryOperator,
};
use oxc_parser::Parser;
use oxc_span::SourceType;
use serde_json::Value;
use vt_path::AbsolutePath;

use super::{DEFINE_CONFIG, expr_to_json, is_trusted_define_config_import};

/// Read the requested metadata fields from an exact config file in source order.
/// Missing fields are omitted. An empty selection returns an empty object after
/// validation. `None` means the caller must load the file through Vite.
///
/// Unlike [`super::resolve_static_config`], this rejects executable code anywhere
/// in the file. Imports and top-level code can affect the exported settings
/// even when all requested fields look static.
pub fn read_literal_config(path: &AbsolutePath, fields: &[&str]) -> Option<Value> {
    let source_type = SourceType::from_path(path.as_path()).ok()?;
    let source = std::fs::read_to_string(path).ok()?;
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &source, source_type).parse();
    if parsed.fatal_error || !parsed.diagnostics.is_empty() {
        return None;
    }

    let config = literal_config_object(&parsed.program.body)?;
    let mut result = serde_json::Map::new();
    for property in &config.properties {
        let property = property.as_property()?;
        let key = literal_key(property)?;
        let value = property.value.get_inner_expression();
        // Limit the fast path to known tool blocks. For example, defineConfig
        // can inject plugin entries into inline test projects.
        match (key, value) {
            ("fmt" | "lint" | "staged" | "check" | "run" | "pack", _) => {}
            ("plugins", Expression::ArrayExpression(array)) if array.elements.is_empty() => {}
            _ => return None,
        }
        if !is_literal(value) {
            return None;
        }
        if fields.contains(&key) {
            result.insert(key.to_owned(), expr_to_json(value)?);
        }
    }
    Some(Value::Object(result))
}

/// Accept only a bare default export or a single imported `defineConfig` call.
fn literal_config_object<'a>(body: &'a [Statement<'a>]) -> Option<&'a ObjectExpression<'a>> {
    let [prefix @ .., Statement::ExportDefaultDeclaration(export)] = body else { return None };
    let expr = export.declaration.as_expression()?.get_inner_expression();
    let value = match prefix {
        [] => expr,
        [import @ Statement::ImportDeclaration(decl)]
            if decl.source.value.as_str() == Some("vite-plus")
                && decl.phase.is_none()
                && decl.with_clause.is_none()
                && decl.specifiers.as_ref()?.len() == 1
                && is_trusted_define_config_import(import) =>
        {
            let Expression::CallExpression(call) = expr else { return None };
            let [arg] = call.arguments.as_slice() else { return None };
            if !call.callee.is_specific_id(DEFINE_CONFIG) {
                return None;
            }
            arg.as_expression()?.get_inner_expression()
        }
        _ => return None,
    };
    let Expression::ObjectExpression(config) = value else { return None };
    Some(config)
}

// Methods and accessors are `ObjectPropertyKind::MethodProperty`, which
// `as_property` rejects, so `property` is always a `key: value` or shorthand entry.
fn literal_key<'a>(property: &'a ObjectProperty<'_>) -> Option<&'a str> {
    let key = match &property.key {
        PropertyKey::StaticIdentifier(id) => id.name.as_str(),
        PropertyKey::StaticStringLiteral(lit) => lit.value.as_str()?,
        _ => return None,
    };
    // Check the decoded name. Even an escaped __proto__ sets the prototype
    // of a JavaScript object literal instead of creating an own JSON property.
    (key != "__proto__").then_some(key)
}

fn is_literal(expr: &Expression<'_>) -> bool {
    match expr.get_inner_expression() {
        Expression::NullLiteral(_) | Expression::BooleanLiteral(_) => true,
        Expression::StringLiteral(lit) => lit.value.as_str().is_some(),
        Expression::NumericLiteral(lit) => lit.value.is_finite(),
        Expression::UnaryExpression(unary) => {
            unary.operator == UnaryOperator::UnaryNegation
                && matches!(&unary.argument, Expression::NumericLiteral(n) if n.value.is_finite() && n.value != 0.0)
        }
        Expression::ArrayExpression(array) => {
            array.elements.iter().all(|elem| elem.as_expression().is_some_and(is_literal))
        }
        Expression::ObjectExpression(object) => object.properties.iter().all(|prop| {
            prop.as_property().is_some_and(|p| literal_key(p).is_some() && is_literal(&p.value))
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn reads_only_the_requested_file_and_preserves_absent_and_null_fields() {
        let dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(dir.path().join("vite.config.ts")).unwrap();
        std::fs::write(dir.path().join("vite.config.js"), "export default { fmt: {} }").unwrap();
        assert_eq!(read_literal_config(&file, &["fmt"]), None);
        std::fs::write(&file, "export default { fmt: null, plugins: [] } as const").unwrap();
        assert_eq!(read_literal_config(&file, &["fmt"]), Some(json!({ "fmt": null })));
        assert_eq!(read_literal_config(&file, &["lint"]), Some(json!({})));
    }

    #[test]
    fn selects_present_fields_once_in_source_order() {
        let dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(dir.path().join("vite.config.ts")).unwrap();
        std::fs::write(&file, "export default { lint: {}, run: {}, fmt: null }").unwrap();
        let result = read_literal_config(&file, &["fmt", "check", "lint", "fmt"]).unwrap();
        assert_eq!(result.to_string(), r#"{"lint":{},"fmt":null}"#);
        assert_eq!(read_literal_config(&file, &[]), Some(json!({})));
    }

    #[test]
    fn reads_define_config_and_preserves_glob_order() {
        let dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(dir.path().join("vite.config.mts")).unwrap();
        std::fs::write(
            &file,
            r#"import { defineConfig } from "vite-plus";
               export default defineConfig({
                 staged: { "*.ts": ["vp check --fix", "vp lint"], "*.js": "vp fmt" },
                 lint: { options: { typeAware: true }, rules: { test: [1, -2] } },
               });"#,
        )
        .unwrap();
        let result = read_literal_config(&file, &["staged"]).unwrap();
        assert_eq!(
            result.to_string(),
            r#"{"staged":{"*.ts":["vp check --fix","vp lint"],"*.js":"vp fmt"}}"#
        );
    }

    #[test]
    fn reads_literal_pack_configs_but_defers_plugin_code_to_javascript() {
        let dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(dir.path().join("vite.config.ts")).unwrap();
        std::fs::write(
            &file,
            r#"export default { pack: [{ entry: ["src/index.ts"] }, { format: "cjs" }], lint: {} }"#,
        )
        .unwrap();
        assert_eq!(
            read_literal_config(&file, &["pack"]),
            Some(json!({ "pack": [{ "entry": ["src/index.ts"] }, { "format": "cjs" }] }))
        );
        std::fs::write(&file, "export default { pack: { plugins: [plugin()] } }").unwrap();
        assert_eq!(read_literal_config(&file, &["pack"]), None);
    }

    #[test]
    fn falls_back_for_code_even_outside_the_requested_field() {
        let dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(dir.path().join("vite.config.ts")).unwrap();
        for source in [
            "export default { fmt: {},",
            "import './side-effect'; export default { fmt: {} }",
            "import { defineConfig } from 'vite'; export default defineConfig({ fmt: {} })",
            "import type { defineConfig } from 'vite-plus'; export default defineConfig({})",
            "import { defineConfig, extra } from 'vite-plus'; export default defineConfig({})",
            "import { defineConfig } from 'vite-plus'; export default defineConfig({}, init())",
            "export default defineConfig({ fmt: {} })",
            "export default () => ({ fmt: {} })",
            "export default { fmt: {} }; init()",
            "export default { fmt: {}, staged: { '*': () => 'vp fmt' } }",
            "export default { fmt: {}, plugins: [{ name: 'plugin' }] }",
            "export default { fmt: {}, envPrefix: '' }",
            "export default { fmt: {}, get lint() { return {} } }",
            "export default { fmt: {}, lint: { ...rules } }",
            "export default { fmt: {}, lint: { ['rules']: {} } }",
            "export default { fmt: {}, lint: { rules: [,,] } }",
            "export default { fmt: {}, lint: { n: 1e999 } }",
            "export default { fmt: {}, lint: { n: -1e999 } }",
            "export default { fmt: {}, __proto__: {} }",
            r#"export default { fmt: { "\u005f_proto__": {} } }"#,
            r"export default { fmt: {}, lint: { __prot\u006f__: {} } }",
        ] {
            std::fs::write(&file, source).unwrap();
            assert_eq!(read_literal_config(&file, &["fmt", "check"]), None, "{source}");
            assert_eq!(read_literal_config(&file, &[]), None, "{source}");
        }
    }
}
