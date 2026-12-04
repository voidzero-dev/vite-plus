//! Static config extraction from vite.config.* files.
//!
//! Parses vite config files statically (without executing JavaScript) to extract
//! top-level fields whose values are pure JSON literals, plus a recognized
//! `lazyPlugins` call as `[]`. This allows reading config like `run` without
//! needing a Node.js runtime.

use oxc_allocator::Allocator;
use oxc_ast::{
    StaticPropertyName,
    ast::{
        AssignmentOperator, BindingPattern, Expression, ImportDeclarationSpecifier,
        ImportOrExportKind, ObjectPropertyKind, Program, PropertyKind, Statement,
        VariableDeclarationKind,
    },
};
use oxc_parser::Parser;
use oxc_span::SourceType;
use rustc_hash::FxHashMap;
use vt_path::AbsolutePath;

/// Packages whose `defineConfig` helpers preserve top-level config fields.
const TRUSTED_DEFINE_CONFIG_PACKAGES: &[&str] =
    &["vite-plus", "vite", "vitest/config", "vite-plus/test/config"];
/// The name of the config helper static extraction trusts.
const DEFINE_CONFIG: &str = "defineConfig";
/// `lazyPlugins` from `vite-plus` returns `[]` while config metadata is
/// resolved, without calling its factory.
const LAZY_PLUGINS: &str = "lazyPlugins";

/// The result of statically analyzing a single config field's value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldValue {
    /// The field value was determined statically and is represented as JSON.
    Json(serde_json::Value),
    /// The field exists but its value is not a pure JSON literal (e.g. contains
    /// function calls, variables, template literals with expressions, etc.)
    NonStatic,
}

/// Extracted fields from a vite config object.
///
/// `open` models the closed-world vs open-world assumption:
///
/// - closed (`open == false`) — the object had no spreads or computed-key
///   properties. The map is exhaustive: every field is accounted for, absent
///   keys do not exist.
///
/// - open (`open == true`) — the object had at least one spread or
///   computed-key property. The map contains entries only for keys explicitly
///   declared **after** the last such entry (both static and `NonStatic`
///   values). Absent keys may exist via the spread and are treated as
///   [`FieldValue::NonStatic`] by [`FieldMap::get`], but not by
///   [`FieldMap::get_declared`].
///
/// `overwritable` marks a map whose declared values later code may change, so
/// only [`FieldMap::get_declared`] reports them.
pub struct FieldMap {
    map: FxHashMap<Box<str>, FieldValue>,
    open: bool,
    overwritable: bool,
    config_path: Option<vt_path::AbsolutePathBuf>,
}

impl FieldMap {
    /// Returns an open empty map — used when the config is not analyzable.
    /// `get()` returns `Some(NonStatic)` for any key, triggering NAPI fallback.
    fn unanalyzable() -> Self {
        Self { map: FxHashMap::default(), open: true, overwritable: false, config_path: None }
    }

    /// Returns a closed empty map — used when no config file exists.
    /// `get()` returns `None` for any key (field definitively absent).
    fn no_config() -> Self {
        Self { map: FxHashMap::default(), open: false, overwritable: false, config_path: None }
    }

    /// The config file these fields came from, or `None` when the directory has none.
    #[must_use]
    pub fn config_path(&self) -> Option<&AbsolutePath> {
        self.config_path.as_deref()
    }

    /// Look up a field by name.
    ///
    /// - closed map: returns the stored value, or `None` if the field is
    ///   definitively absent.
    /// - open map: returns the stored value if explicitly declared after the
    ///   last spread/computed key, or `Some(NonStatic)` for any other key (it
    ///   may exist in the spread).
    /// - overwritable map: returns `Some(NonStatic)` for every key.
    #[must_use]
    pub fn get(&self, key: &str) -> Option<FieldValue> {
        if self.overwritable {
            return Some(FieldValue::NonStatic);
        }
        self.map.get(key).cloned().or_else(|| self.open.then_some(FieldValue::NonStatic))
    }

    /// Like [`get`](Self::get), but only for fields the config explicitly
    /// declares. Unlike `get`, an open map (spread, computed keys, or an
    /// unanalyzable config) does NOT report undeclared keys as `NonStatic`:
    /// they return `None`. Use this when a merely-possible field must not
    /// change behavior (e.g. `defaultPackage`, where erroring on every
    /// unanalyzable config would break unrelated commands).
    #[must_use]
    pub fn get_declared(&self, key: &str) -> Option<FieldValue> {
        self.map.get(key).cloned()
    }
}

/// Config file names to try, in priority order.
/// This matches Vite's `DEFAULT_CONFIG_FILES`:
/// <https://github.com/vitejs/vite/blob/25227bbdc7de0ed07cf7bdc9a1a733e3a9a132bc/packages/vite/src/node/constants.ts#L98-L105>
///
/// Vite resolves config files by iterating this list and checking `fs.existsSync` — no
/// module resolution involved, so `oxc_resolver` is not needed here:
/// <https://github.com/vitejs/vite/blob/25227bbdc7de0ed07cf7bdc9a1a733e3a9a132bc/packages/vite/src/node/config.ts#L2231-L2237>
const CONFIG_FILE_NAMES: &[&str] = &[
    "vite.config.js",
    "vite.config.mjs",
    "vite.config.ts",
    "vite.config.cjs",
    "vite.config.mts",
    "vite.config.cts",
];

/// Returns true when `dir` directly contains a Vite config file.
pub fn has_config_file(dir: &AbsolutePath) -> bool {
    resolve_config_path(dir).is_some()
}

/// Resolve the vite config file path in the given directory.
///
/// Tries each config file name in priority order and returns the first one that exists.
fn resolve_config_path(dir: &AbsolutePath) -> Option<vt_path::AbsolutePathBuf> {
    for name in CONFIG_FILE_NAMES {
        let path = dir.join(name);
        if path.as_path().exists() {
            return Some(path);
        }
    }
    None
}

/// Resolve and parse a vite config file from the given directory.
///
/// Returns a [`FieldMap`]; use [`FieldMap::get`] to query individual fields.
#[must_use]
pub fn resolve_static_config(dir: &AbsolutePath) -> FieldMap {
    let Some(config_path) = resolve_config_path(dir) else {
        // No config file found — closed empty map; get() returns None for any key.
        return FieldMap::no_config();
    };
    let mut fields = match std::fs::read_to_string(&config_path) {
        Ok(source) => {
            let extension =
                config_path.as_path().extension().and_then(|e| e.to_str()).unwrap_or("");
            parse_js_ts_config(&source, extension)
        }
        Err(_) => FieldMap::unanalyzable(),
    };
    fields.config_path = Some(config_path);
    fields
}

/// Parse a JS/TS config file, extracting the default export object's fields.
fn parse_js_ts_config(source: &str, extension: &str) -> FieldMap {
    let allocator = Allocator::default();
    let source_type = match extension {
        "ts" | "mts" | "cts" => SourceType::ts(),
        _ => SourceType::mjs(),
    };

    let parser = Parser::new(&allocator, source, source_type);
    let result = parser.parse();

    if result.fatal_error || !result.diagnostics.is_empty() {
        return FieldMap::unanalyzable();
    }

    extract_config_fields(&result.program)
}

/// Find the config object in a parsed program and extract its fields.
///
/// Searches for the config value in the following patterns (in order):
/// 1. `export default defineConfig({ ... })` with `defineConfig` from a trusted package
/// 2. `export default { ... }`
/// 3. `module.exports = defineConfig({ ... })` with `defineConfig` from a trusted package
/// 4. `module.exports = { ... }`, overwritable unless it is the last top-level statement
fn extract_config_fields(program: &Program<'_>) -> FieldMap {
    let mut trusted = Trusted { define_config: false, lazy_plugins: false };
    for stmt in &program.body {
        trusted.define_config |=
            imports_named_value(stmt, DEFINE_CONFIG, is_trusted_define_config_package)
                || has_trusted_define_config_cjs_binding(stmt);
        trusted.lazy_plugins |=
            imports_named_value(stmt, LAZY_PLUGINS, |source| source == "vite-plus");
    }

    for (index, stmt) in program.body.iter().enumerate() {
        // ESM: export default ...
        if let Statement::ExportDefaultDeclaration(decl) = stmt {
            let Some(expr) = decl.declaration.as_expression() else {
                // export default class/function — not analyzable
                return FieldMap::unanalyzable();
            };
            if let Expression::Identifier(id) = expr.get_inner_expression() {
                return extract_exported_const(program, id.name.as_str(), trusted);
            }
            return extract_config_from_expr(expr, trusted);
        }

        // CJS: module.exports = ...
        // Compound assignments such as `||=` may skip their right side at runtime.
        if let Statement::ExpressionStatement(expr_stmt) = stmt
            && let Expression::AssignmentExpression(assign) = &expr_stmt.expression
            && assign.operator == AssignmentOperator::Assign
            && assign.left.as_member_expression().is_some_and(|m| {
                m.object().is_specific_id("module")
                    && m.static_property_name().is_some_and(|name| name == "exports")
            })
        {
            let mut fields = extract_config_from_expr(&assign.right, trusted);
            // Later statements can mutate `module.exports`, so only a final assignment is exhaustive.
            fields.overwritable = index + 1 != program.body.len();
            return fields;
        }
    }

    FieldMap::unanalyzable()
}

// A config can be assigned to a const before exporting it. Only accept the
// imports/declaration/export shape: other statements could mutate that object
// or pass it to code that does, so those require normal runtime resolution.
fn extract_exported_const(program: &Program<'_>, name: &str, trusted: Trusted) -> FieldMap {
    let mut initializer = None;
    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(_) | Statement::ExportDefaultDeclaration(_) => {}
            Statement::VariableDeclaration(decl)
                if decl.kind == VariableDeclarationKind::Const && decl.declarations.len() == 1 =>
            {
                let declarator = &decl.declarations[0];
                if !matches!(&declarator.id, BindingPattern::BindingIdentifier(id) if id.name == name)
                {
                    return FieldMap::unanalyzable();
                }
                initializer = declarator.init.as_ref();
            }
            _ => return FieldMap::unanalyzable(),
        }
    }
    initializer.map_or_else(FieldMap::unanalyzable, |expr| extract_config_from_expr(expr, trusted))
}

/// Extract the config object from an expression that is either:
/// - `defineConfig({ ... })` → extract the object argument
/// - `defineConfig(() => ({ ... }))` → extract from arrow function expression body
/// - `defineConfig(() => { return { ... }; })` → extract from return statement
/// - `defineConfig(function() { return { ... }; })` → extract from return statement
/// - `{ ... }` → extract directly
/// - anything else → not analyzable
fn extract_config_from_expr(expr: &Expression<'_>, trusted: Trusted) -> FieldMap {
    // Unwrap parentheses and TypeScript-only wrappers (`satisfies`, `as`,
    // `as const`, `!`) so a config authored as
    // `export default { ... } satisfies UserConfig` is analyzed like the raw
    // object it wraps, rather than being treated as unanalyzable.
    let expr = expr.get_inner_expression();
    match expr {
        Expression::CallExpression(call) => {
            if !call.callee.is_specific_id("defineConfig") {
                return FieldMap::unanalyzable();
            }
            if !trusted.define_config {
                return FieldMap::unanalyzable();
            }
            let Some(first_arg) = call.arguments.first() else {
                return FieldMap::unanalyzable();
            };
            let Some(first_arg_expr) = first_arg.as_expression() else {
                return FieldMap::unanalyzable();
            };
            // Unwrap a TS wrapper on the argument too, e.g.
            // `defineConfig({ ... } satisfies UserConfig)`.
            match first_arg_expr.get_inner_expression() {
                Expression::ObjectExpression(obj) => {
                    extract_object_fields(obj, trusted.lazy_plugins)
                }
                // Inside a config function a local binding could shadow the
                // `lazyPlugins` import, so its calls are not recognized there.
                Expression::ArrowFunctionExpression(arrow) => {
                    // As of oxc 0.143 an arrow body is an `ArrowFunctionBody`
                    // enum: either a block body (`() => { ... }`) or a concise
                    // expression body (`() => ({ ... })`).
                    if let Some(body) = arrow.body.as_function_body() {
                        extract_config_from_function_body(body)
                    } else if let Some(expr) = arrow.body.as_expression() {
                        if let Expression::ObjectExpression(obj) = expr.get_inner_expression() {
                            extract_object_fields(obj, false)
                        } else {
                            FieldMap::unanalyzable()
                        }
                    } else {
                        FieldMap::unanalyzable()
                    }
                }
                Expression::FunctionExpression(func) => {
                    let Some(body) = func.body.as_ref() else {
                        return FieldMap::unanalyzable();
                    };
                    extract_config_from_function_body(body)
                }
                _ => FieldMap::unanalyzable(),
            }
        }
        Expression::ObjectExpression(obj) => extract_object_fields(obj, trusted.lazy_plugins),
        _ => FieldMap::unanalyzable(),
    }
}

/// Extract the config object from the block body of a function passed to `defineConfig`.
///
/// Handles a block body with exactly one return: `() => { ... return { ... }; }`
/// or `function() { return { ... }; }`. Concise arrow bodies (`() => ({ ... })`)
/// are handled directly by the caller, since oxc represents them as an expression
/// rather than a `FunctionBody`.
///
/// Returns `FieldMap::unanalyzable()` if the body contains multiple `return` statements
/// (at any nesting depth), since the returned config would depend on runtime control flow.
fn extract_config_from_function_body(body: &oxc_ast::ast::FunctionBody<'_>) -> FieldMap {
    // Reject functions with multiple returns — the config depends on control flow.
    if count_returns_in_stmts(&body.statements) > 1 {
        return FieldMap::unanalyzable();
    }

    for stmt in &body.statements {
        if let Statement::ReturnStatement(ret) = stmt {
            let Some(arg) = ret.argument.as_ref() else {
                return FieldMap::unanalyzable();
            };
            if let Expression::ObjectExpression(obj) = arg.get_inner_expression() {
                return extract_object_fields(obj, false);
            }
            return FieldMap::unanalyzable();
        }
    }
    FieldMap::unanalyzable()
}

/// Which imported helpers the config file binds from a trusted package.
#[derive(Clone, Copy)]
struct Trusted {
    define_config: bool,
    lazy_plugins: bool,
}

/// `lazyPlugins(() => [...])`. Evaluating an inline arrow only creates the
/// factory, and `lazyPlugins` returns `[]` before calling it.
fn is_lazy_plugins_call(expr: &Expression<'_>) -> bool {
    let Expression::CallExpression(call) = expr.get_inner_expression() else {
        return false;
    };
    call.callee.is_specific_id(LAZY_PLUGINS)
        && call.arguments.len() == 1
        && call.arguments[0].as_expression().is_some_and(|arg| {
            matches!(arg.get_inner_expression(), Expression::ArrowFunctionExpression(_))
        })
}

/// `import { name } from '<source>'` with a value binding under its own name.
fn imports_named_value(stmt: &Statement<'_>, name: &str, is_source: impl Fn(&str) -> bool) -> bool {
    let Statement::ImportDeclaration(import_decl) = stmt else {
        return false;
    };
    if import_decl.import_kind != ImportOrExportKind::Value
        || !import_decl.source.value.as_str().is_some_and(is_source)
    {
        return false;
    }
    import_decl.specifiers.as_ref().is_some_and(|specifiers| {
        specifiers.iter().any(|specifier| {
            let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                return false;
            };
            specifier.import_kind == ImportOrExportKind::Value
                && specifier.local.name == name
                && specifier.imported.name() == name
        })
    })
}

fn has_trusted_define_config_cjs_binding(stmt: &Statement<'_>) -> bool {
    match stmt {
        Statement::VariableDeclaration(decl) => {
            decl.kind == VariableDeclarationKind::Const
                && decl.declarations.iter().any(|declarator| {
                    declarator.init.as_ref().is_some_and(|init| match &declarator.id {
                        BindingPattern::BindingIdentifier(id) => {
                            id.name == DEFINE_CONFIG && is_trusted_define_config_require(init)
                        }
                        BindingPattern::ObjectPattern(pattern) => {
                            is_trusted_package_require(init)
                                && pattern.properties.iter().any(|prop| {
                                    !prop.key.is_computed()
                                        && prop
                                            .key
                                            .static_name()
                                            .is_some_and(|key| key == DEFINE_CONFIG)
                                        && matches!(
                                            &prop.value,
                                            BindingPattern::BindingIdentifier(id)
                                                if id.name == DEFINE_CONFIG
                                        )
                                })
                        }
                        _ => false,
                    })
                })
        }
        _ => false,
    }
}

fn is_trusted_define_config_package(package: &str) -> bool {
    TRUSTED_DEFINE_CONFIG_PACKAGES.contains(&package)
}

fn is_trusted_define_config_require(expr: &Expression<'_>) -> bool {
    expr.without_parentheses().as_member_expression().is_some_and(|member| {
        member.static_property_name().is_some_and(|name| name == DEFINE_CONFIG)
            && is_trusted_package_require(member.object())
    })
}

fn is_trusted_package_require(expr: &Expression<'_>) -> bool {
    matches!(
        expr.without_parentheses(),
        Expression::CallExpression(call)
            if call.common_js_require().is_some_and(|source| {
                source.value.as_str().is_some_and(is_trusted_define_config_package)
            })
    )
}

/// Count `return` statements recursively in a slice of statements.
/// Does not descend into nested function/arrow expressions (they have their own returns).
fn count_returns_in_stmts(stmts: &[Statement<'_>]) -> usize {
    let mut count = 0;
    for stmt in stmts {
        count += count_returns_in_stmt(stmt);
    }
    count
}

fn count_returns_in_stmt(stmt: &Statement<'_>) -> usize {
    match stmt {
        Statement::ReturnStatement(_) => 1,
        Statement::BlockStatement(block) => count_returns_in_stmts(&block.body),
        Statement::IfStatement(if_stmt) => {
            let mut n = count_returns_in_stmt(&if_stmt.consequent);
            if let Some(alt) = &if_stmt.alternate {
                n += count_returns_in_stmt(alt);
            }
            n
        }
        Statement::SwitchStatement(switch) => {
            let mut n = 0;
            for case in &switch.cases {
                n += count_returns_in_stmts(&case.consequent);
            }
            n
        }
        Statement::TryStatement(try_stmt) => {
            let mut n = count_returns_in_stmts(&try_stmt.block.body);
            if let Some(handler) = &try_stmt.handler {
                n += count_returns_in_stmts(&handler.body.body);
            }
            if let Some(finalizer) = &try_stmt.finalizer {
                n += count_returns_in_stmts(&finalizer.body);
            }
            n
        }
        Statement::ForStatement(s) => count_returns_in_stmt(&s.body),
        Statement::ForInStatement(s) => count_returns_in_stmt(&s.body),
        Statement::ForOfStatement(s) => count_returns_in_stmt(&s.body),
        Statement::WhileStatement(s) => count_returns_in_stmt(&s.body),
        Statement::DoWhileStatement(s) => count_returns_in_stmt(&s.body),
        Statement::LabeledStatement(s) => count_returns_in_stmt(&s.body),
        Statement::WithStatement(s) => count_returns_in_stmt(&s.body),
        _ => 0,
    }
}

/// Extract fields from an object expression into a [`FieldMap`].
///
/// Objects with no spreads or computed-key properties produce a closed map —
/// absent keys are definitively absent. Objects with at least one such
/// property produce an open map — absent keys may exist via the spread and
/// [`FieldMap::get`] returns [`FieldValue::NonStatic`] for them.
///
/// When a spread or computed key is encountered the map transitions to open
/// (discarding pre-spread entries): they would all be
/// [`FieldValue::NonStatic`] anyway, and an open map already returns
/// `NonStatic` for every absent key.
///
/// Fields declared after the last spread/computed key are still extractable:
///
/// ```js
/// { a: 1, ...x, b: 2 }  // open{ b: Json(2) };  get("a") = NonStatic, get("b") = Json(2)
/// { a: 1, [k]: 2, b: 3 } // open{ b: Json(3) };  get("a") = NonStatic, get("b") = Json(3)
/// { a: 1, b: 2 }         // closed{ a: Json(1), b: Json(2) }; get("c") = None
/// ```
///
/// With `lazy_plugins`, `plugins: lazyPlugins(() => ...)` extracts as `[]`,
/// unless a getter in the object could add plugins when the config is read.
fn extract_object_fields(obj: &oxc_ast::ast::ObjectExpression<'_>, lazy_plugins: bool) -> FieldMap {
    let mut map = FxHashMap::default();
    let mut open = false;
    let lazy_plugins = lazy_plugins
        && !obj.properties.iter().any(|prop| {
            matches!(prop, ObjectPropertyKind::ObjectProperty(prop) if prop.kind == PropertyKind::Get)
        });

    for prop in &obj.properties {
        if prop.is_spread() {
            map.clear();
            open = true;
            continue;
        }
        let ObjectPropertyKind::ObjectProperty(prop) = prop else { continue };
        // A key with a lone surrogate is statically known but not
        // UTF-8-representable, so it cannot key the map — treat it like a
        // computed key and open the map.
        let Some(key) = prop.key.static_name().and_then(StaticPropertyName::into_cow_str) else {
            map.clear();
            open = true;
            continue;
        };

        // Open and closed maps alike record explicit declarations, including
        // NonStatic ones: `get_declared` must distinguish a written
        // `key: expr` from a key that merely might exist behind a spread.
        let value = if lazy_plugins && key == "plugins" && is_lazy_plugins_call(&prop.value) {
            FieldValue::Json(serde_json::Value::Array(Vec::new()))
        } else {
            expr_to_json(&prop.value).map_or(FieldValue::NonStatic, FieldValue::Json)
        };
        map.insert(Box::from(key), value);
    }

    FieldMap { map, open, overwritable: false, config_path: None }
}

/// Convert an f64 to a JSON value following `JSON.stringify` semantics.
/// `NaN`, `Infinity`, `-Infinity` become `null`; `-0` becomes `0`.
fn f64_to_json_number(value: f64) -> serde_json::Value {
    // fract() == 0.0 ensures the value is a whole number, so the cast is lossless.
    #[expect(clippy::cast_possible_truncation)]
    if value.fract() == 0.0
        && let Ok(i) = i64::try_from(value as i128)
    {
        serde_json::Value::from(i)
    } else {
        // From<f64> for Value: finite → Number, NaN/Infinity → Null
        serde_json::Value::from(value)
    }
}

/// Try to convert an AST expression to a JSON value.
///
/// Returns `None` if the expression contains non-JSON-literal nodes
/// (function calls, identifiers, template literals, etc.)
fn expr_to_json(expr: &Expression<'_>) -> Option<serde_json::Value> {
    // Unwrap TS-only wrappers (see `extract_config_from_expr`) so a typed
    // literal value like `'./web' as const` still extracts.
    let expr = expr.get_inner_expression();
    match expr {
        Expression::NullLiteral(_) => Some(serde_json::Value::Null),

        Expression::BooleanLiteral(lit) => Some(serde_json::Value::Bool(lit.value)),

        Expression::NumericLiteral(lit) => Some(f64_to_json_number(lit.value)),

        // A lone-surrogate string is not UTF-8-representable, so it cannot be
        // stored in a JSON value — treat it as non-static.
        Expression::StringLiteral(lit) => {
            Some(serde_json::Value::String(lit.value.as_str()?.to_owned()))
        }

        Expression::TemplateLiteral(lit) => {
            let quasi = lit.single_quasi()?;
            Some(serde_json::Value::String(quasi.as_str()?.to_owned()))
        }

        Expression::UnaryExpression(unary) => {
            // Handle negative numbers: -42
            if unary.operator == oxc_ast::ast::UnaryOperator::UnaryNegation
                && let Expression::NumericLiteral(lit) = &unary.argument
            {
                return Some(f64_to_json_number(-lit.value));
            }
            None
        }

        Expression::ArrayExpression(arr) => {
            let mut values = Vec::with_capacity(arr.elements.len());
            for elem in &arr.elements {
                if elem.is_elision() {
                    values.push(serde_json::Value::Null);
                } else if elem.is_spread() {
                    return None;
                } else {
                    let elem_expr = elem.as_expression()?;
                    values.push(expr_to_json(elem_expr)?);
                }
            }
            Some(serde_json::Value::Array(values))
        }

        Expression::ObjectExpression(obj) => {
            let mut map = serde_json::Map::new();
            for prop in &obj.properties {
                if prop.is_spread() {
                    return None;
                }
                let ObjectPropertyKind::ObjectProperty(prop) = prop else {
                    continue;
                };
                let key = prop.key.static_name()?.into_cow_str()?;
                let value = expr_to_json(&prop.value)?;
                map.insert(key.into_owned(), value);
            }
            Some(serde_json::Value::Object(map))
        }

        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    /// Helper: parse JS/TS source and return the field map.
    fn parse(source: &str) -> FieldMap {
        parse_js_ts_config(source, "ts")
    }

    /// Shorthand for asserting a field extracted as JSON.
    fn assert_json(map: &FieldMap, key: &str, expected: serde_json::Value) {
        assert_eq!(map.get(key), Some(FieldValue::Json(expected)));
    }

    #[test]
    fn get_declared_ignores_undeclared_keys_in_open_maps() {
        // A spread makes the map open: `get` reports any key as possibly
        // present, but `get_declared` only reports explicitly written ones.
        let map = parse("const base = {};\nexport default { ...base, run: { tasks: {} } };");
        assert_eq!(map.get("defaultPackage"), Some(FieldValue::NonStatic));
        assert_eq!(map.get_declared("defaultPackage"), None);
        assert!(map.get_declared("run").is_some());

        // Closed map: explicitly declared non-static values still surface.
        let map = parse("export default { defaultPackage: process.env.DIR };");
        assert_eq!(map.get_declared("defaultPackage"), Some(FieldValue::NonStatic));

        // Open map: an explicit non-static declaration after a spread is
        // still a declaration, not an unknown.
        let map =
            parse("const base = {};\nexport default { ...base, defaultPackage: process.env.DIR };");
        assert_eq!(map.get_declared("defaultPackage"), Some(FieldValue::NonStatic));

        // Closed map without the key: definitively absent either way.
        let map = parse("export default { run: {} };");
        assert_eq!(map.get_declared("defaultPackage"), None);
    }

    /// Shorthand for asserting a field is `NonStatic`.
    fn assert_non_static(map: &FieldMap, key: &str) {
        assert_eq!(
            map.get(key),
            Some(FieldValue::NonStatic),
            "expected field {key:?} to be NonStatic"
        );
    }

    // ── Config file resolution ──────────────────────────────────────────

    #[test]
    fn resolves_mts_config() {
        let dir = TempDir::new().unwrap();
        let dir_path = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        std::fs::write(dir.path().join("vite.config.mts"), "export default { run: {} }").unwrap();
        let result = resolve_static_config(&dir_path);
        assert!(result.get("run").is_some());
    }

    #[test]
    fn js_takes_priority_over_ts() {
        let dir = TempDir::new().unwrap();
        let dir_path = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        std::fs::write(dir.path().join("vite.config.ts"), "export default { fromTs: true }")
            .unwrap();
        std::fs::write(dir.path().join("vite.config.js"), "export default { fromJs: true }")
            .unwrap();
        let result = resolve_static_config(&dir_path);
        assert!(result.get("fromJs").is_some());
        assert!(result.get("fromTs").is_none());
    }

    #[test]
    fn returns_empty_map_for_no_config() {
        let dir = TempDir::new().unwrap();
        let dir_path = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        let result = resolve_static_config(&dir_path);
        assert!(result.get("run").is_none());
    }

    // ── resolve_static_config from a config file─────────────────────────────────────────────

    #[test]
    fn resolve_static_config_reads_run_from_config_file() {
        let dir = TempDir::new().unwrap();
        let dir_path = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        std::fs::write(
            dir.path().join("vite.config.ts"),
            r#"export default { run: { tasks: { build: { command: "echo hello" } } } }"#,
        )
        .unwrap();
        let result = resolve_static_config(&dir_path);
        assert_json(
            &result,
            "run",
            serde_json::json!({ "tasks": { "build": { "command": "echo hello" } } }),
        );
    }

    // ── export default { ... } ──────────────────────────────────────────

    #[test]
    fn plain_export_default_object() {
        let result = parse("export default { foo: 'bar', num: 42 }");
        assert_json(&result, "foo", serde_json::json!("bar"));
        assert_json(&result, "num", serde_json::json!(42));
    }

    #[test]
    fn unwraps_typescript_wrappers_around_the_config_object() {
        // `satisfies`, `as`, `as const`, and non-null wrappers are TS-only and
        // leave the underlying object statically analyzable.
        for source in [
            "export default { foo: 'bar' } satisfies UserConfig",
            "export default { foo: 'bar' } as const",
            "export default { foo: 'bar' } as UserConfig",
            "export default ({ foo: 'bar' } satisfies UserConfig)",
            "module.exports = { foo: 'bar' } satisfies UserConfig",
        ] {
            assert_json(&parse(source), "foo", serde_json::json!("bar"));
        }
        // Wrappers inside defineConfig(...) and inside a config factory's
        // return must be unwrapped too.
        for source in [
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ foo: 'bar' } satisfies UserConfig)",
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig(() => ({ foo: 'bar' } satisfies UserConfig))",
        ] {
            assert_json(&parse(source), "foo", serde_json::json!("bar"));
        }
        // TS wrappers on a property VALUE must be unwrapped too.
        assert_json(
            &parse("export default { foo: 'bar' as const }"),
            "foo",
            serde_json::json!("bar"),
        );
        assert_json(
            &parse("export default { foo: ('bar' satisfies string) }"),
            "foo",
            serde_json::json!("bar"),
        );
    }

    #[test]
    fn plain_export_default_object_ignores_unrelated_define_config_import() {
        let result = parse(
            r"
            import { defineConfig } from 'vite';
            export default {
                run: { cacheScripts: true },
            };
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }

    #[test]
    fn export_default_empty_object() {
        let result = parse("export default {}");
        assert!(result.get("run").is_none());
    }

    // ── export default defineConfig({ ... }) ────────────────────────────

    #[test]
    fn define_config_call() {
        let result = parse(
            r"
            import { defineConfig } from 'vite-plus';
            export default defineConfig({
                run: { cacheScripts: true },
                lint: { plugins: ['a'] },
            });
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
        assert_json(&result, "lint", serde_json::json!({ "plugins": ["a"] }));
    }

    #[test]
    fn define_config_import_from_vite_is_static() {
        let result = parse(
            r"
            import { defineConfig } from 'vite';
            export default defineConfig({
                build: { outDir: 'dist' },
            });
            ",
        );
        assert_json(&result, "build", serde_json::json!({ "outDir": "dist" }));
        assert!(result.get("run").is_none());
    }

    #[test]
    fn define_config_import_from_other_package_is_non_static() {
        let result = parse(
            r"
            import { defineConfig } from 'custom-config';
            export default defineConfig({
                run: { cacheScripts: true },
            });
            ",
        );
        assert_non_static(&result, "run");
    }

    #[test]
    fn vitest_config_preserves_lint_fields_without_evaluating_plugins() {
        for import in [
            "import { defineConfig } from 'vitest/config';",
            "import { defineConfig } from 'vite-plus/test/config';",
        ] {
            let source = [
                import,
                "export default defineConfig({
                     plugins: [plugin()],
                     lint: { rules: { 'vite-plus/prefer-vite-plus-imports': 'off' } },
                 });",
            ]
            .join("\n");
            let result = parse(&source);
            assert_json(
                &result,
                "lint",
                serde_json::json!({ "rules": { "vite-plus/prefer-vite-plus-imports": "off" } }),
            );
            assert!(result.get("run").is_none());
        }
    }

    #[test]
    fn exported_const_config_is_static_only_without_possible_mutations() {
        let source = "import { defineConfig } from 'vitest/config';
                      const config = defineConfig({ lint: { rules: { 'vite-plus/prefer-vite-plus-imports': 'off' } } });";
        let result = parse(&[source, "export default config;"].join("\n"));
        assert_json(
            &result,
            "lint",
            serde_json::json!({ "rules": { "vite-plus/prefer-vite-plus-imports": "off" } }),
        );
        assert!(result.get("run").is_none());
        for mutation in [
            "config.lint = {};",
            "Object.assign(config, other);",
            "const changed = mutate(config);",
        ] {
            let result = parse(&[source, mutation, "export default config;"].join("\n"));
            assert_non_static(&result, "lint");
        }
        assert_non_static(&parse("let config = {}; export default config;"), "lint");
    }

    #[test]
    fn define_config_type_import_from_vite_plus_is_non_static() {
        let result = parse(
            r"
            import type { defineConfig } from 'vite-plus';
            export default defineConfig({
                run: { cacheScripts: true },
            });
            ",
        );
        assert_non_static(&result, "run");
    }

    // ── module.exports = { ... } ───────────────────────────────────────

    #[test]
    fn module_exports_object() {
        let result = parse_js_ts_config("module.exports = { run: { cache: true } }", "cjs");
        assert_json(&result, "run", serde_json::json!({ "cache": true }));
    }

    #[test]
    fn module_exports_mutated_later_is_non_static() {
        let result = parse_js_ts_config(
            r"
            module.exports = {
                check: { lint: false },
                lint: { rules: { 'no-debugger': 'error' } },
            };
            if (process.env.CI) module.exports.check.lint = true;
            ",
            "cjs",
        );
        assert_non_static(&result, "check");
    }

    #[test]
    fn module_exports_followed_by_code_keeps_declared_fields() {
        let result = parse_js_ts_config(
            "module.exports = { defaultPackage: './web' };\nfunction helper() {}",
            "cjs",
        );
        assert_non_static(&result, "defaultPackage");
        assert_non_static(&result, "run");
        assert_eq!(
            result.get_declared("defaultPackage"),
            Some(FieldValue::Json(serde_json::json!("./web")))
        );
        assert_eq!(result.get_declared("run"), None);
    }

    #[test]
    fn module_exports_compound_assignment_is_non_static() {
        for source in [
            "module.exports ||= { check: { lint: false } };",
            "module.exports ??= { check: { lint: false } };",
        ] {
            let result = parse_js_ts_config(source, "cjs");
            assert_non_static(&result, "check");
            assert_eq!(result.get_declared("check"), None);
        }
    }

    #[test]
    fn module_exports_define_config_destructured_require() {
        let result = parse_js_ts_config(
            r"
            const { defineConfig } = require('vite-plus');
            module.exports = defineConfig({
                run: { cacheScripts: true },
            });
            ",
            "cjs",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }

    #[test]
    fn module_exports_define_config_computed_destructured_require_is_non_static() {
        let result = parse_js_ts_config(
            r#"
            const { ["defineConfig"]: defineConfig } = require('vite-plus');
            module.exports = defineConfig({
                run: { cacheScripts: true },
            });
            "#,
            "cjs",
        );
        assert_non_static(&result, "run");
    }

    #[test]
    fn module_exports_define_config_member_require() {
        let result = parse_js_ts_config(
            r"
            const defineConfig = require('vite-plus').defineConfig;
            module.exports = defineConfig({
                run: { cacheScripts: true },
            });
            ",
            "cjs",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }

    #[test]
    fn module_exports_define_config_require_from_vite() {
        let result = parse_js_ts_config(
            r"
            const { defineConfig } = require('vite');
            module.exports = defineConfig({
                run: { cacheScripts: true },
            });
            ",
            "cjs",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }

    #[test]
    fn module_exports_define_config_require_from_other_package_is_non_static() {
        let result = parse_js_ts_config(
            r"
            const { defineConfig } = require('custom-config');
            module.exports = defineConfig({
                run: { cacheScripts: true },
            });
            ",
            "cjs",
        );
        assert_non_static(&result, "run");
    }

    #[test]
    fn module_exports_non_object() {
        assert_non_static(&parse_js_ts_config("module.exports = 42;", "cjs"), "run");
    }

    #[test]
    fn module_exports_unknown_call() {
        assert_non_static(&parse_js_ts_config("module.exports = otherFn({ a: 1 });", "cjs"), "run");
    }

    // ── Primitive values ────────────────────────────────────────────────

    #[test]
    fn string_values() {
        let result = parse(r#"export default { a: "double", b: 'single' }"#);
        assert_json(&result, "a", serde_json::json!("double"));
        assert_json(&result, "b", serde_json::json!("single"));
    }

    #[test]
    fn numeric_values() {
        let result = parse("export default { a: 42, b: 1.5, c: 0, d: -1 }");
        assert_json(&result, "a", serde_json::json!(42));
        assert_json(&result, "b", serde_json::json!(1.5));
        assert_json(&result, "c", serde_json::json!(0));
        assert_json(&result, "d", serde_json::json!(-1));
    }

    #[test]
    fn numeric_overflow_to_infinity_is_null() {
        // 1e999 overflows f64 to Infinity; JSON.stringify(Infinity) === "null"
        let result = parse("export default { a: 1e999, b: -1e999 }");
        assert_json(&result, "a", serde_json::Value::Null);
        assert_json(&result, "b", serde_json::Value::Null);
    }

    #[test]
    fn negative_zero_is_zero() {
        // JSON.stringify(-0) === "0"
        let result = parse("export default { a: -0 }");
        assert_json(&result, "a", serde_json::json!(0));
    }

    #[test]
    fn boolean_values() {
        let result = parse("export default { a: true, b: false }");
        assert_json(&result, "a", serde_json::json!(true));
        assert_json(&result, "b", serde_json::json!(false));
    }

    #[test]
    fn null_value() {
        let result = parse("export default { a: null }");
        assert_json(&result, "a", serde_json::Value::Null);
    }

    // ── Arrays ──────────────────────────────────────────────────────────

    #[test]
    fn array_of_strings() {
        let result = parse("export default { items: ['a', 'b', 'c'] }");
        assert_json(&result, "items", serde_json::json!(["a", "b", "c"]));
    }

    #[test]
    fn nested_arrays() {
        let result = parse("export default { matrix: [[1, 2], [3, 4]] }");
        assert_json(&result, "matrix", serde_json::json!([[1, 2], [3, 4]]));
    }

    #[test]
    fn empty_array() {
        let result = parse("export default { items: [] }");
        assert_json(&result, "items", serde_json::json!([]));
    }

    // ── Nested objects ──────────────────────────────────────────────────

    #[test]
    fn nested_object() {
        let result = parse(
            r#"export default {
                run: {
                    tasks: {
                        build: {
                            command: "echo build",
                            dependsOn: ["lint"],
                            cache: true,
                        }
                    }
                }
            }"#,
        );
        assert_json(
            &result,
            "run",
            serde_json::json!({
                "tasks": {
                    "build": {
                        "command": "echo build",
                        "dependsOn": ["lint"],
                        "cache": true,
                    }
                }
            }),
        );
    }

    // ── NonStatic fields ────────────────────────────────────────────────

    #[test]
    fn non_static_function_call_values() {
        let result = parse(
            r"export default {
                run: { cacheScripts: true },
                plugins: [myPlugin()],
            }",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
        assert_non_static(&result, "plugins");
    }

    #[test]
    fn non_static_identifier_values() {
        let result = parse(
            r"
            const myVar = 'hello';
            export default { a: myVar, b: 42 }
            ",
        );
        assert_non_static(&result, "a");
        assert_json(&result, "b", serde_json::json!(42));
    }

    #[test]
    fn non_static_template_literal_with_expressions() {
        let result = parse(
            r"
            const x = 'world';
            export default { a: `hello ${x}`, b: 'plain' }
            ",
        );
        assert_non_static(&result, "a");
        assert_json(&result, "b", serde_json::json!("plain"));
    }

    #[test]
    fn keeps_pure_template_literal() {
        let result = parse("export default { a: `hello` }");
        assert_json(&result, "a", serde_json::json!("hello"));
    }

    #[test]
    fn non_static_spread_in_object_value() {
        let result = parse(
            r"
            const base = { x: 1 };
            export default { a: { ...base, y: 2 }, b: 'ok' }
            ",
        );
        assert_non_static(&result, "a");
        assert_json(&result, "b", serde_json::json!("ok"));
    }

    #[test]
    fn spread_unknown_keys_not_in_map() {
        // The spread produces an Open map. Keys from inside the spread (like "x") are
        // not explicitly declared, so get("x") returns NonStatic (may exist via spread).
        // Fields declared after the spread are still extracted as Json.
        let result = parse(
            r"
            const base = { x: 1 };
            export default { ...base, b: 'ok' }
            ",
        );
        assert_non_static(&result, "x");
        assert_json(&result, "b", serde_json::json!("ok"));
    }

    #[test]
    fn spread_invalidates_previous_fields() {
        // Pre-spread fields are discarded from the Open map (they're all NonStatic via
        // the open-world fallback). Fields after the spread are still extracted.
        let result = parse(
            r"
            const base = { x: 1 };
            export default { a: 1, run: { cacheScripts: true }, ...base, b: 'ok' }
            ",
        );
        assert_non_static(&result, "a");
        assert_non_static(&result, "run");
        assert_non_static(&result, "x");
        assert_json(&result, "b", serde_json::json!("ok"));
    }

    #[test]
    fn spread_only() {
        // A bare spread with no explicit keys after it: every key is NonStatic.
        let result = parse(
            r"
            const base = { run: { cacheScripts: true } };
            export default { ...base }
            ",
        );
        assert_non_static(&result, "run");
    }

    #[test]
    fn spread_then_explicit_run() {
        // run is explicitly declared after the spread and is still extractable as Json.
        let result = parse(
            r"
            const base = { plugins: [] };
            export default { ...base, run: { cacheScripts: true } }
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }

    #[test]
    fn no_spread_absent_is_none() {
        // No spreads: Closed map — absent keys are definitively absent.
        let result = parse(r"export default { plugins: [] }");
        assert!(result.get("run").is_none());
    }

    #[test]
    fn computed_key_unknown_not_in_map() {
        // The computed key produces an Open map. Keys not declared after it return NonStatic.
        let result = parse(
            r"
            const key = 'dynamic';
            export default { [key]: 'value', plain: 'ok' }
            ",
        );
        assert_non_static(&result, "dynamic");
        assert_json(&result, "plain", serde_json::json!("ok"));
    }

    #[test]
    fn computed_key_invalidates_previous_fields() {
        // A computed key produces Open — pre-computed fields become NonStatic via the
        // open-world fallback. Fields declared after are extracted normally.
        let result = parse(
            r"
            const key = 'run';
            export default { a: 1, run: { cacheScripts: true }, [key]: 'override', b: 2 }
            ",
        );
        assert_non_static(&result, "a");
        assert_non_static(&result, "run");
        assert_json(&result, "b", serde_json::json!(2));
    }

    #[test]
    fn non_static_array_with_spread() {
        let result = parse(
            r"
            const arr = [1, 2];
            export default { a: [...arr, 3], b: 'ok' }
            ",
        );
        assert_non_static(&result, "a");
        assert_json(&result, "b", serde_json::json!("ok"));
    }

    // ── Property key types ──────────────────────────────────────────────

    #[test]
    fn string_literal_keys() {
        let result = parse(r"export default { 'string-key': 42 }");
        assert_json(&result, "string-key", serde_json::json!(42));
    }

    // ── Real-world patterns ─────────────────────────────────────────────

    #[test]
    fn real_world_run_config() {
        let result = parse(
            r#"
            export default {
                run: {
                    tasks: {
                        build: {
                            command: "echo 'build from vite.config.ts'",
                            dependsOn: [],
                        },
                    },
                },
            };
            "#,
        );
        assert_json(
            &result,
            "run",
            serde_json::json!({
                "tasks": {
                    "build": {
                        "command": "echo 'build from vite.config.ts'",
                        "dependsOn": [],
                    }
                }
            }),
        );
    }

    #[test]
    fn real_world_with_non_json_fields() {
        let result = parse(
            r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig({
                lint: {
                    plugins: ['unicorn', 'typescript'],
                    rules: {
                        'no-console': ['error', { allow: ['error'] }],
                    },
                },
                run: {
                    tasks: {
                        'build:src': {
                            command: 'vp run rolldown#build-binding:release',
                        },
                    },
                },
            });
            ",
        );
        assert_json(
            &result,
            "lint",
            serde_json::json!({
                "plugins": ["unicorn", "typescript"],
                "rules": {
                    "no-console": ["error", { "allow": ["error"] }],
                },
            }),
        );
        assert_json(
            &result,
            "run",
            serde_json::json!({
                "tasks": {
                    "build:src": {
                        "command": "vp run rolldown#build-binding:release",
                    }
                }
            }),
        );
    }

    #[test]
    fn skips_non_default_exports() {
        let result = parse(
            r"
            export const config = { a: 1 };
            export default { b: 2 };
            ",
        );
        assert!(result.get("a").is_none());
        assert_json(&result, "b", serde_json::json!(2));
    }

    // ── defineConfig with function argument ────────────────────────────

    #[test]
    fn define_config_arrow_block_body() {
        let result = parse(
            r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(({ mode }) => {
                const env = loadEnv(mode, process.cwd(), '');
                return {
                    run: { cacheScripts: true },
                    plugins: [vue()],
                };
            });
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
        assert_non_static(&result, "plugins");
    }

    #[test]
    fn define_config_arrow_expression_body() {
        let result = parse(
            r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(() => ({
                run: { cacheScripts: true },
                build: { outDir: 'dist' },
            }));
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
        assert_json(&result, "build", serde_json::json!({ "outDir": "dist" }));
    }

    #[test]
    fn define_config_function_expression() {
        let result = parse(
            r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(function() {
                return {
                    run: { cacheScripts: true },
                    plugins: [react()],
                };
            });
            ",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
        assert_non_static(&result, "plugins");
    }

    // ── lazyPlugins ─────────────────────────────────────────────────────

    #[test]
    fn lazy_plugins_from_vite_plus_reads_as_empty() {
        // The shape `vp create` and `vp migrate` generate.
        let result = parse(
            r"
            import vue from '@vitejs/plugin-vue';
            import { defineConfig, lazyPlugins } from 'vite-plus';

            export default defineConfig({
                fmt: {},
                lint: { options: { typeAware: true, typeCheck: true } },
                plugins: lazyPlugins(() => [vue()]),
            });
            ",
        );
        assert_json(&result, "plugins", serde_json::json!([]));
        assert_json(&result, "fmt", serde_json::json!({}));

        let result = parse(
            r"
            import { lazyPlugins } from 'vite-plus';

            const config = {
                plugins: lazyPlugins(async () => {
                    return [];
                }),
            };
            export default config;
            ",
        );
        assert_json(&result, "plugins", serde_json::json!([]));
    }

    #[test]
    fn lazy_plugins_needs_the_vite_plus_binding() {
        for source in [
            // Not imported.
            "export default { plugins: lazyPlugins(() => []) };",
            // Another package's helper.
            "import { lazyPlugins } from 'vite';\nexport default { plugins: lazyPlugins(() => []) };",
            // Renamed binding.
            "import { lazyPlugins as lazy } from 'vite-plus';\nexport default { plugins: lazy(() => []) };",
            // Type-only import.
            "import type { lazyPlugins } from 'vite-plus';\nexport default { plugins: lazyPlugins(() => []) };",
        ] {
            assert_non_static(&parse(source), "plugins");
        }
    }

    #[test]
    fn lazy_plugins_needs_a_function_argument_and_the_plugins_key() {
        for source in [
            // The argument itself is evaluated.
            "import { lazyPlugins } from 'vite-plus';\nexport default { plugins: lazyPlugins(makePlugins()) };",
            "import { lazyPlugins } from 'vite-plus';\nexport default { plugins: lazyPlugins(factory) };",
            "import { lazyPlugins } from 'vite-plus';\nexport default { plugins: lazyPlugins() };",
            "import { lazyPlugins } from 'vite-plus';\nexport default { plugins: lazyPlugins(function () { return []; }) };",
            // Mixed with an eager plugin.
            "import { lazyPlugins } from 'vite-plus';\nexport default { plugins: [...lazyPlugins(() => []), other()] };",
        ] {
            assert_non_static(&parse(source), "plugins");
        }
        let result = parse(
            "import { lazyPlugins } from 'vite-plus';\nexport default { test: lazyPlugins(() => []) };",
        );
        assert_non_static(&result, "test");
    }

    #[test]
    fn shadowed_lazy_plugins_requires_runtime_resolution() {
        let result = parse(
            r"
            import { defineConfig, lazyPlugins } from 'vite-plus';

            export default defineConfig((env, lazyPlugins = (factory) => factory()) => ({
                plugins: lazyPlugins(() => [vue()]),
            }));
            ",
        );
        assert_non_static(&result, "plugins");
    }

    #[test]
    fn lazy_plugins_with_a_getter_requires_runtime_resolution() {
        // Spreading the config runs the getter, which can add plugins.
        let result = parse(
            r"
            import { defineConfig, lazyPlugins } from 'vite-plus';

            export default defineConfig({
                plugins: lazyPlugins(() => []),
                get build() {
                    this.plugins.push(other());
                    return {};
                },
            });
            ",
        );
        assert_non_static(&result, "plugins");
    }

    #[test]
    fn define_config_arrow_no_return_object() {
        // Arrow function that doesn't return an object literal
        assert_non_static(
            &parse(
                r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(({ mode }) => {
                return someFunction();
            });
            ",
            ),
            "run",
        );
    }

    #[test]
    fn define_config_arrow_expression_body_no_object() {
        // Concise arrow body that is not an object literal. oxc represents it as an
        // expression rather than a function body, so it takes its own extraction path.
        assert_non_static(
            &parse(
                r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(() => someFunction());
            ",
            ),
            "run",
        );
    }

    #[test]
    fn define_config_arrow_multiple_returns() {
        // Multiple top-level returns → not analyzable
        assert_non_static(
            &parse(
                r"
            import { defineConfig } from 'vite-plus';

            export default defineConfig(({ mode }) => {
                if (mode === 'production') {
                    return { run: { cacheScripts: true } };
                }
                return { run: { cacheScripts: false } };
            });
            ",
            ),
            "run",
        );
    }

    #[test]
    fn define_config_arrow_empty_body() {
        assert_non_static(
            &parse(
                "import { defineConfig } from 'vite-plus';\nexport default defineConfig(() => {});",
            ),
            "run",
        );
    }

    // ── Not analyzable cases ─────────────────────────────────────────────

    #[test]
    fn syntax_errors_require_runtime_evaluation() {
        for source in [
            "export default { run: { cache: true }",
            "export default { run: { cache: true } }; const missing;",
        ] {
            let result = parse(source);
            assert_non_static(&result, "run");
            assert_non_static(&result, "defaultPackage");
            assert_eq!(result.get_declared("run"), None);
        }
    }

    #[test]
    fn returns_none_for_no_default_export() {
        assert_non_static(&parse_js_ts_config("export const config = { a: 1 };", "ts"), "run");
    }

    #[test]
    fn returns_none_for_non_object_default_export() {
        assert_non_static(&parse_js_ts_config("export default 42;", "ts"), "run");
    }

    #[test]
    fn returns_none_for_unknown_function_call() {
        assert_non_static(
            &parse_js_ts_config("export default someOtherFn({ a: 1 });", "ts"),
            "run",
        );
    }

    #[test]
    fn handles_trailing_commas() {
        let result = parse(
            r"export default {
                a: [1, 2, 3,],
                b: { x: 1, y: 2, },
            }",
        );
        assert_json(&result, "a", serde_json::json!([1, 2, 3]));
        assert_json(&result, "b", serde_json::json!({ "x": 1, "y": 2 }));
    }

    #[test]
    fn task_with_cache_config() {
        let result = parse(
            r"export default {
                run: {
                    tasks: {
                        hello: {
                            command: 'node hello.mjs',
                            cache: {
                                env: ['FOO', 'BAR'],
                            },
                        },
                    },
                },
            }",
        );
        assert_json(
            &result,
            "run",
            serde_json::json!({
                "tasks": {
                    "hello": {
                        "command": "node hello.mjs",
                        "cache": {
                            "env": ["FOO", "BAR"],
                        },
                    }
                }
            }),
        );
    }

    #[test]
    fn non_static_method_call_in_nested_value() {
        let result = parse(
            r"export default {
                run: {
                    tasks: {
                        'build:src': {
                            command: ['cmd1', 'cmd2'].join(' && '),
                        },
                    },
                },
                lint: { plugins: ['a'] },
            }",
        );
        // `run` is NonStatic because its nested value contains a method call
        assert_non_static(&result, "run");
        assert_json(&result, "lint", serde_json::json!({ "plugins": ["a"] }));
    }

    #[test]
    fn cache_scripts_only() {
        let result = parse(
            r"export default {
                run: {
                    cacheScripts: true,
                },
            }",
        );
        assert_json(&result, "run", serde_json::json!({ "cacheScripts": true }));
    }
}
