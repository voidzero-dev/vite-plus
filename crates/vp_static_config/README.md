# vp_static_config

Statically extracts configuration from `vite.config.*` files without executing JavaScript.

## What it does

Parses vite config files using [oxc_parser](https://crates.io/crates/oxc_parser) and extracts
top-level fields whose values are pure JSON literals. This allows reading config like `run`
without needing a Node.js runtime (NAPI).

The CLI and `loadUserConfig` use the same analysis. For example, in
`{ ...base, fmt: {}, lint: getLint() }`, `fmt` is known, `lint` needs evaluation and
`run` might come from `base`. Moving the spread to the end makes all three unknown.

`resolve_static_config_entries(dir, &["run", "tasks"], "command")` reads each
task command independently. A dynamic command in one task leaves other tasks
available for completion. Settings such as `run.bail` and a task's `cache` do
not affect the lookup. A spread or unknown computed key hides earlier entries
that it could override.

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

The extractor also recognizes a factory with a single direct object return.
It defers to JavaScript when later statements may mutate the export. It does
not follow circular imports to detect mutations from another module.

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

Both `resolve_static_config(dir)` and `read_static_config(path)` return a `FieldMap`.
The first discovers the config in a directory. The second reads exactly the selected file.
If discovery finds no file, all fields are absent. An unreadable or invalid file leaves
all fields unknown.

`FieldMap::get` distinguishes three outcomes for each field.

- `Some(FieldValue::Json(value))` contains the literal value, including explicit `null`.
- `None` means the field is known to be absent.
- `Some(FieldValue::NonStatic)` means the field may be present and needs JavaScript.

`FieldMap::select` returns an object containing the requested, present fields.
If any requested field is unknown, it returns `None` so the caller can evaluate the config.
The same map can still answer other requests independently.

## Limitations

- Only extracts values that are pure JSON literals (strings, numbers, booleans, null,
  arrays, and objects composed of these)
- Fields with dynamic values (function calls, variable references, spread operators,
  computed properties, template literals with expressions) are reported as `NonStatic`
- Leaves values that cannot round-trip through JSON, such as negative zero,
  sparse arrays and objects with a custom prototype, to JavaScript
- Does not follow imports or evaluate expressions
