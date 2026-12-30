//! Static config extraction from vite.config.* files.
//!
//! Parses vite config files statically (without executing JavaScript) to extract
//! top-level fields whose values are pure JSON literals. This allows reading
//! config like `run` without needing a Node.js runtime.

use std::borrow::Cow;

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    AssignmentOperator, BindingPattern, Declaration, ExportDefaultDeclarationKind, Expression,
    ImportDeclarationSpecifier, ImportOrExportKind, ObjectExpression, ObjectPropertyKind, Program,
    Statement, VariableDeclarationKind,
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

/// The result of statically analyzing a single config field's value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldValue {
    /// The field value was successfully extracted as a JSON literal.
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

    /// Project one request without discarding other fields from the analysis.
    /// A missing key is omitted. An unknown key requires runtime evaluation.
    #[must_use]
    #[expect(clippy::disallowed_types)] // serde_json::Map requires String keys.
    pub fn select(&self, fields: &[&str]) -> Option<serde_json::Map<String, serde_json::Value>> {
        let mut object = serde_json::Map::new();
        for &field in fields {
            match self.get(field) {
                Some(FieldValue::Json(value)) => {
                    object.insert(field.to_owned(), value);
                }
                Some(FieldValue::NonStatic) => return None,
                None => {}
            }
        }
        Some(object)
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
    read_static_config(&config_path)
}

/// Analyze exactly this file, even when a higher-priority sibling exists.
/// An unreadable file is unknown, unlike a directory with no config.
#[must_use]
pub fn read_static_config(config_path: &AbsolutePath) -> FieldMap {
    let mut fields =
        read_config(config_path, |config| config.fields()).unwrap_or_else(FieldMap::unanalyzable);
    fields.config_path = Some(config_path.to_absolute_path_buf());
    fields
}

/// Read each entry in a config object independently. For object entries, read
/// only `field`. For shorthand entries, read the value itself. For example,
/// both `build: 'vp build'` and `build: { command: 'vp build' }` give the same
/// command. Keep dynamic entries so callers can detect name conflicts.
#[must_use]
pub fn resolve_static_config_entries(
    dir: &AbsolutePath,
    path: &[&str],
    field: &str,
) -> FxHashMap<Box<str>, FieldValue> {
    resolve_config_path(dir)
        .map(|config_path| read_static_config_entries(&config_path, path, field))
        .unwrap_or_default()
}

/// Like [`resolve_static_config_entries`], but for exactly this file.
#[must_use]
pub fn read_static_config_entries(
    config_path: &AbsolutePath,
    path: &[&str],
    field: &str,
) -> FxHashMap<Box<str>, FieldValue> {
    read_config(config_path, |config| config.entries(path, field)).unwrap_or_default()
}

struct ConfigObject<'a> {
    object: &'a ObjectExpression<'a>,
    // Later code can mutate module.exports directly or an ESM export through a cycle.
    overwritable: bool,
}

impl ConfigObject<'_> {
    fn fields(self) -> FieldMap {
        let mut fields = extract_object_fields(self.object, expr_to_json);
        fields.overwritable = self.overwritable;
        fields
    }

    fn entries(self, path: &[&str], field: &str) -> FxHashMap<Box<str>, FieldValue> {
        if self.overwritable {
            return FxHashMap::default();
        }
        let mut object = self.object;
        for key in path {
            let Some(child) = property_value(object, key).and_then(object_literal) else {
                return FxHashMap::default();
            };
            object = child;
        }
        let mut fields = extract_object_fields(object, |entry| {
            let value = match entry.get_inner_expression() {
                Expression::ObjectExpression(obj) => property_value(obj, field)?,
                shorthand => shorthand,
            };
            expr_to_json(value)
        });
        // A prototype setter does not declare an own property.
        fields.map.remove("__proto__");
        fields.map
    }
}

fn object_literal<'a>(expr: &'a Expression<'a>) -> Option<&'a ObjectExpression<'a>> {
    match expr.get_inner_expression() {
        Expression::ObjectExpression(object) => Some(object),
        _ => None,
    }
}

// Spreads, dynamic keys and names with lone surrogates have no known UTF-8 key.
fn static_key<'a>(prop: &ObjectPropertyKind<'a>) -> Option<Cow<'a, str>> {
    prop.key()?.static_name()?.into_cow_str()
}

// Read from the end so a later declaration wins. A spread or unknown key
// can replace any earlier value, including an entire parent object.
fn property_value<'a>(object: &'a ObjectExpression<'a>, key: &str) -> Option<&'a Expression<'a>> {
    for prop in object.properties.iter().rev() {
        if static_key(prop)? == key {
            return Some(&prop.as_property()?.value);
        }
    }
    None
}

fn read_config<T>(
    config_path: &AbsolutePath,
    extract: impl FnOnce(ConfigObject<'_>) -> T,
) -> Option<T> {
    let source = std::fs::read_to_string(config_path).ok()?;
    let extension = config_path.as_path().extension().and_then(|e| e.to_str()).unwrap_or("");
    parse_config(&source, extension, extract)
}

fn parse_config<T>(
    source: &str,
    extension: &str,
    extract: impl FnOnce(ConfigObject<'_>) -> T,
) -> Option<T> {
    let allocator = Allocator::default();
    let source_type = match extension {
        "ts" | "mts" | "cts" => SourceType::ts(),
        _ => SourceType::mjs(),
    };
    let result = Parser::new(&allocator, source, source_type).parse();
    if result.fatal_error || !result.diagnostics.is_empty() {
        return None;
    }
    config_object(&result.program).map(extract)
}

// Static imports and re-exports run dependencies before the module body.
// Function declarations are hoisted, and type-only declarations are erased.
fn is_inert_statement(stmt: &Statement<'_>) -> bool {
    let declaration = match stmt {
        Statement::EmptyStatement(_)
        | Statement::ImportDeclaration(_)
        | Statement::ExportNamedDeclaration(_)
        | Statement::ExportFromDeclaration(_)
        | Statement::ExportAllDeclaration(_) => return true,
        Statement::ExportDeclaration(export) => Some(&export.declaration),
        _ => stmt.as_declaration(),
    };
    declaration.is_some_and(|decl| {
        decl.is_type() || decl.declare() || matches!(decl, Declaration::FunctionDeclaration(_))
    })
}

/// Look for a default export or a CommonJS assignment. Both can export an
/// object or a factory, with or without a trusted defineConfig wrapper.
fn config_object<'a>(program: &'a Program<'a>) -> Option<ConfigObject<'a>> {
    let has_trusted_define_config_binding = program.body.iter().any(|stmt| {
        is_trusted_define_config_import(stmt) || has_trusted_define_config_cjs_binding(stmt)
    });

    for (index, stmt) in program.body.iter().enumerate() {
        // ESM: export default ...
        let object = if let Statement::ExportDefaultDeclaration(decl) = stmt {
            match &decl.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(func) => extract_function(func),
                _ => {
                    let expr = decl.declaration.as_expression()?;
                    let expr = match expr.get_inner_expression() {
                        Expression::Identifier(id) => exported_const(program, id.name.as_str())?,
                        _ => expr,
                    };
                    extract_config_from_expr(
                        expr,
                        has_trusted_define_config_binding,
                        ExportKind::Esm,
                    )
                }
            }
        } else if let Statement::ExpressionStatement(expr_stmt) = stmt
            && let Expression::AssignmentExpression(assign) = &expr_stmt.expression
            // Compound assignments such as `module.exports ||=` may skip their right side.
            && assign.operator == AssignmentOperator::Assign
            && assign.left.as_member_expression().is_some_and(|m| {
                m.object().is_specific_id("module")
                    && m.static_property_name().is_some_and(|name| name == "exports")
            })
        {
            extract_config_from_expr(
                &assign.right,
                has_trusted_define_config_binding,
                ExportKind::CommonJs,
            )
        } else {
            continue;
        }?;

        let overwritable = program.body[index + 1..].iter().any(|stmt| !is_inert_statement(stmt));
        return Some(ConfigObject { object, overwritable });
    }
    None
}

// A named config can also be mutated between its declaration and the export.
fn exported_const<'a>(program: &'a Program<'a>, name: &str) -> Option<&'a Expression<'a>> {
    let mut initializer = None;
    for stmt in &program.body {
        match stmt {
            Statement::ExportDefaultDeclaration(_) => {}
            _ if is_inert_statement(stmt) => {}
            Statement::VariableDeclaration(decl)
                if decl.kind == VariableDeclarationKind::Const && decl.declarations.len() == 1 =>
            {
                let declarator = &decl.declarations[0];
                if !matches!(&declarator.id, BindingPattern::BindingIdentifier(id) if id.name == name)
                {
                    return None;
                }
                initializer = declarator.init.as_ref();
            }
            _ => return None,
        }
    }
    initializer
}

#[derive(Clone, Copy)]
enum ExportKind {
    Esm,
    CommonJs,
}

/// A trusted defineConfig preserves tool fields on both objects and factories.
fn extract_config_from_expr<'a>(
    expr: &'a Expression<'a>,
    has_trusted_define_config_binding: bool,
    export_kind: ExportKind,
) -> Option<&'a ObjectExpression<'a>> {
    let mut expr = expr.get_inner_expression();
    if let Expression::CallExpression(call) = expr {
        if !has_trusted_define_config_binding || !call.callee.is_specific_id(DEFINE_CONFIG) {
            return None;
        }
        let [arg] = call.arguments.as_slice() else { return None };
        expr = arg.as_expression()?.get_inner_expression();
    }

    match expr {
        Expression::ObjectExpression(obj) => {
            // Vite checks module.exports.__esModule (even if inherited) before calling a factory.
            if matches!(export_kind, ExportKind::CommonJs)
                && obj.properties.iter().any(|prop| {
                    matches!(static_key(prop).as_deref(), None | Some("__esModule" | "__proto__"))
                })
            {
                return None;
            }
            Some(obj)
        }
        Expression::ArrowFunctionExpression(arrow) => {
            if let Some(body) = arrow.body.as_function_body() {
                return extract_config_from_function_body(body);
            }
            object_literal(arrow.body.as_expression()?)
        }
        Expression::FunctionExpression(func) => extract_function(func),
        _ => None,
    }
}

fn extract_function<'a>(func: &'a oxc_ast::ast::Function<'a>) -> Option<&'a ObjectExpression<'a>> {
    if func.generator {
        return None;
    }
    extract_config_from_function_body(func.body.as_deref()?)
}

/// Handles a block body with exactly one return: `() => { ... return { ... }; }`
/// or `function() { return { ... }; }`. Concise arrow bodies (`() => ({ ... })`)
/// are handled directly by the caller, since oxc represents them as an expression
/// rather than a `FunctionBody`.
///
/// Multiple returns can select different configs at runtime.
fn extract_config_from_function_body<'a>(
    body: &'a oxc_ast::ast::FunctionBody<'a>,
) -> Option<&'a ObjectExpression<'a>> {
    if count_returns_in_stmts(&body.statements) > 1 {
        return None;
    }
    for stmt in &body.statements {
        if let Statement::ReturnStatement(ret) = stmt {
            return object_literal(ret.argument.as_ref()?);
        }
    }
    None
}

fn is_trusted_define_config_import(stmt: &Statement<'_>) -> bool {
    let Statement::ImportDeclaration(import_decl) = stmt else {
        return false;
    };
    if import_decl.import_kind != ImportOrExportKind::Value
        || !import_decl.source.value.as_str().is_some_and(is_trusted_define_config_package)
    {
        return false;
    }
    import_decl.specifiers.as_ref().is_some_and(|specifiers| {
        specifiers.iter().any(|specifier| {
            let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                return false;
            };
            specifier.import_kind == ImportOrExportKind::Value
                && specifier.local.name == DEFINE_CONFIG
                && specifier.imported.name() == DEFINE_CONFIG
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
fn extract_object_fields(
    obj: &ObjectExpression<'_>,
    read_value: impl Fn(&Expression<'_>) -> Option<serde_json::Value>,
) -> FieldMap {
    let mut map = FxHashMap::default();
    let mut open = false;

    for prop in &obj.properties {
        let Some(key) = static_key(prop) else {
            map.clear();
            open = true;
            continue;
        };

        // Keep explicit keys for `get_declared`, even for methods and accessors.
        let value = prop
            .as_property()
            .and_then(|property| read_value(&property.value))
            .map_or(FieldValue::NonStatic, FieldValue::Json);
        map.insert(Box::from(key), value);
    }

    FieldMap { map, open, overwritable: false, config_path: None }
}

/// Selected fields must round-trip to JavaScript without changing their values.
fn f64_to_json_number(value: f64) -> Option<serde_json::Value> {
    if !value.is_finite() || (value == 0.0 && value.is_sign_negative()) {
        return None;
    }
    // fract() == 0.0 ensures the value is a whole number, so the cast is lossless.
    #[expect(clippy::cast_possible_truncation)]
    if value.fract() == 0.0
        && let Ok(i) = i64::try_from(value as i128)
    {
        Some(serde_json::Value::from(i))
    } else {
        Some(serde_json::Value::from(value))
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

        Expression::NumericLiteral(lit) => f64_to_json_number(lit.value),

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
                return f64_to_json_number(-lit.value);
            }
            None
        }

        Expression::ArrayExpression(arr) => {
            let mut values = Vec::with_capacity(arr.elements.len());
            for elem in &arr.elements {
                // Holes and spreads have no corresponding JSON element.
                values.push(expr_to_json(elem.as_expression()?)?);
            }
            Some(serde_json::Value::Array(values))
        }

        Expression::ObjectExpression(obj) => {
            let mut map = serde_json::Map::new();
            for prop in &obj.properties {
                if prop.is_spread() {
                    return None;
                }
                // Methods and accessors only produce a value when they run.
                let ObjectPropertyKind::ObjectProperty(prop) = prop else {
                    return None;
                };
                let key = prop.key.static_name()?.into_cow_str()?;
                // Even an escaped __proto__ may set the prototype instead of an own key.
                if key == "__proto__" {
                    return None;
                }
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

    fn parse_js_ts_config(source: &str, extension: &str) -> FieldMap {
        parse_config(source, extension, |config| config.fields())
            .unwrap_or_else(FieldMap::unanalyzable)
    }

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
    fn selects_independent_fields_from_the_exact_file() {
        let dir = TempDir::new().unwrap();
        let root = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        std::fs::write(root.join("vite.config.js"), "export default {}").unwrap();
        let file = root.join("vite.config.ts");
        assert!(read_static_config(&file).select(&["fmt"]).is_none());
        std::fs::write(&file, "export default { lint: getLint(), fmt: null }").unwrap();
        let config = read_static_config(&file);
        assert_eq!(config.config_path(), Some(file.as_ref()));
        assert!(config.select(&["fmt", "lint"]).is_none());
        assert_eq!(
            serde_json::Value::Object(config.select(&["fmt", "check"]).unwrap()),
            serde_json::json!({ "fmt": null })
        );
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
    fn reads_nested_entries_independently_without_changing_full_config_reads() {
        let dir = TempDir::new().unwrap();
        let root = AbsolutePath::new(dir.path()).unwrap();
        std::fs::write(
            root.join("vite.config.ts"),
            r"
            import { defineConfig } from 'vite-plus';
            const config = defineConfig(() => ({
                ...defaults,
                run: { ...options, tasks: {
                    docs: 'build',
                    test: { command },
                    lint: { command: 'lint', cache: getCache() },
                    get dynamic() { return 'skip'; },
                    __proto__: { inherited: 'skip' },
                } as const, bail: process.env.CI } satisfies Run,
            }));
            export default config;
            ",
        )
        .unwrap();

        let entries = resolve_static_config_entries(root, &["run", "tasks"], "command");
        assert_eq!(entries.len(), 4);
        assert_eq!(entries["docs"], FieldValue::Json(serde_json::json!("build")));
        assert_eq!(entries["lint"], FieldValue::Json(serde_json::json!("lint")));
        assert_eq!(entries["test"], FieldValue::NonStatic);
        assert_eq!(entries["dynamic"], FieldValue::NonStatic);
        assert_non_static(&resolve_static_config(root), "run");
    }

    #[test]
    fn skips_nested_values_that_can_be_overridden_or_require_evaluation() {
        for source in [
            "export default { run: { tasks: { build: 'build' } }, ...config }",
            "export default { run: { tasks: { build: 'build' }, ...options } }",
            "export default { run: { tasks: { build: 'build' }, [key]: value } }",
            "export default { run: { tasks: { build: 'build' }, tasks: getTasks() } }",
            "export default { run: { tasks: { build: 'build' }, get tasks() { return {}; } } }",
            "export default { run: { tasks: { build: 'build', ...extra } } }",
            "export default { run: { tasks: { build: 'build' } } }; changeExport();",
            "module.exports = { run: { tasks: { build: 'build' } } }; change(module.exports);",
            "module.exports = { __esModule: true, default: {}, run: { tasks: { build: 'build' } } }",
            "module.exports = { ...base, run: { tasks: { build: 'build' } } }",
        ] {
            let entries =
                parse_config(source, "ts", |config| config.entries(&["run", "tasks"], "command"));
            assert!(entries.is_none_or(|entries| entries.is_empty()), "{source}");
        }
    }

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
    fn inert_statements_do_not_invalidate_static_fields() {
        for source in [
            "export default { fmt: {} };; import './setup';",
            "export default { fmt: {} }; function helper() { patch() } export { helper };",
            "export default { fmt: {} }; export function helper() { patch() }",
            "export default { fmt: {} }; export { helper } from './helpers';",
            "export default { fmt: {} }; export * from './helpers';",
            "export default { fmt: {} }; declare const mode: string;",
            "export default { fmt: {} }; export type Options = { flag: boolean };",
            "export default { fmt: {} }; export interface Options {}",
            "export default { fmt: {} }; type Options = string; export { type Options };",
            "export default { fmt: {} }; export type { Options } from './options';",
            "export default { fmt: {} }; export type * from './options';",
            "const config = { fmt: {} }; export default config; export type Config = typeof config;",
            "const config = { fmt: {} }; export default config; function helper() { patch() }",
            "module.exports = { fmt: {} }; function helper() { patch() }",
        ] {
            let config = parse(source);
            assert_json(&config, "fmt", serde_json::json!({}));
            assert_eq!(config.get("run"), None);
        }
    }

    #[test]
    fn executable_statements_after_export_require_evaluation() {
        for source in [
            "export default { fmt: {} }; patch();",
            "export default { fmt: {} }; export const value = hooks.current;",
            "export default { fmt: {} }; class C { static { patch() } }",
            "export default { fmt: {} }; export enum E { Value = patch() }",
        ] {
            let config = parse(source);
            assert_non_static(&config, "fmt");
            assert_non_static(&config, "run");
        }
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
    fn module_exports_checks_es_module_before_calling_the_factory() {
        let direct = parse_js_ts_config(
            r"
            const { defineConfig } = require('vite-plus');
            module.exports = defineConfig({ ...require('./shared.cjs'), defaultPackage: './web' });
            ",
            "cjs",
        );
        assert_eq!(direct.get_declared("defaultPackage"), None);

        let factory = parse_js_ts_config(
            r"
            module.exports = function() {
                return {
                    __esModule: true,
                    default: { defaultPackage: './other' },
                    defaultPackage: './web',
                };
            };
            ",
            "cjs",
        );
        assert_json(&factory, "defaultPackage", serde_json::json!("./web"));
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
            "module.exports = { defaultPackage: './web' };\nmodule.exports.run = {};",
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
    fn rejects_lossy_values_only_in_the_affected_field() {
        for expr in [
            "1e999",
            "-1e999",
            "-0",
            "[,,]",
            "undefined",
            r"{ __prot\u006f__: {} }",
            r#"{ "\u005f_proto__": {} }"#,
        ] {
            let config =
                parse(&["export default { fmt: { value: ", expr, " }, lint: {} }"].concat());
            assert_non_static(&config, "fmt");
            assert_json(&config, "lint", serde_json::json!({}));
        }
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
        let result = parse(r"export default { a: `he\u006clo` }");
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
    fn methods_and_accessors_are_non_static() {
        // A getter or method declares its key, but only running it yields the value.
        let result = parse(
            r"
            export default {
              get run() { return { cacheScripts: true }; },
              lint() {},
              fmt: { get printWidth() { return 80; } },
            }
            ",
        );
        assert_non_static(&result, "run");
        assert_non_static(&result, "lint");
        assert_non_static(&result, "fmt");
        // The map stays closed: an undeclared key is still known to be absent.
        assert_eq!(result.get("pack"), None);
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
    fn reads_bare_factories_with_a_single_object_return() {
        for source in [
            "export default () => ({ fmt: {}, lint: getLint() })",
            "export default async function config() { return { fmt: {}, lint: getLint() } }",
            "module.exports = function() { return { fmt: {}, lint: getLint() } }",
        ] {
            let config = parse(source);
            assert_json(&config, "fmt", serde_json::json!({}));
            assert_non_static(&config, "lint");
            assert_eq!(config.get("run"), None);
        }
        for source in [
            "export default function* config() { return { fmt: {} } }",
            "export default () => { if (isCi) return {}; return { fmt: {} } }",
            "import { defineConfig } from 'vite-plus'; export default defineConfig({ fmt: {} }, init())",
        ] {
            assert_non_static(&parse(source), "fmt");
        }
    }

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
