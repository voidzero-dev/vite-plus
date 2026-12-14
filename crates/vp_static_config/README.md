# vp_static_config

Statically extracts configuration from `vite.config.*` files without executing JavaScript.

## What it does

Parses vite config files using [oxc_parser](https://crates.io/crates/oxc_parser) and extracts
top-level fields whose values are pure JSON literals. This allows reading config like `run`
without needing a Node.js runtime (NAPI).

For tool metadata, `read_literal_config(path, fields)` parses the selected file once.
It accepts a literal default export, optionally wrapped in `defineConfig` imported from
`vite-plus`. Only literal `fmt`, `lint`, `staged`, `check`, `pack`, and `run` blocks and an optional
empty `plugins` array qualify. Other options can require validation by Vite.
Other imports, functions, spreads, and computed keys also require Vite.
The result contains the requested fields in source order. It omits missing fields and
preserves explicit `null` values. An empty selection returns `Some({})` after the same
whole-file checks. `None` requests runtime resolution.

## Supported patterns

**ESM:**

```js
export default { run: { tasks: { build: { command: "echo build" } } } }
export default defineConfig({ run: { cacheScripts: true } })
```

**CJS:**

```js
module.exports = { run: { tasks: { build: { command: 'echo build' } } } };
module.exports = defineConfig({ run: { cacheScripts: true } });
```

## Config file resolution

Searches for config files in the same order as Vite's
[`DEFAULT_CONFIG_FILES`](https://github.com/vitejs/vite/blob/25227bbdc7de0ed07cf7bdc9a1a733e3a9a132bc/packages/vite/src/node/constants.ts#L98-L105):

1. `vite.config.js`
2. `vite.config.mjs`
3. `vite.config.ts`
4. `vite.config.cjs`
5. `vite.config.mts`
6. `vite.config.cts`

## Return type

`resolve_static_config` returns `Option<FxHashMap<Box<str>, FieldValue>>`:

- **`None`** — config is not statically analyzable (no config file, parse error, no
  `export default`/`module.exports`, or the exported value is not an object literal).
  Caller should fall back to runtime evaluation (e.g. NAPI).
- **`Some(map)`** — config object was successfully located:
  - `FieldValue::Json(value)` — field value extracted as pure JSON
  - `FieldValue::NonStatic` — field exists but contains non-JSON expressions
    (function calls, variables, template literals with interpolation, etc.)
  - Key absent — field does not exist in the config object

## Limitations

- Only extracts values that are pure JSON literals (strings, numbers, booleans, null,
  arrays, and objects composed of these)
- Fields with dynamic values (function calls, variable references, spread operators,
  computed properties, template literals with expressions) are reported as `NonStatic`
- Does not follow imports or evaluate expressions
