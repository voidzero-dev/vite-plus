# command_init_inline_config_package_require

Only the ES module of the package sets `fmt`. The config loads the CommonJS file, so `--init` adds the block and `vp fmt` finds it.

## `vpt write-file node_modules/@app/config/package.json '{ "name": "@app/config", "exports": { "import": "./index.mjs", "require": "./index.cjs" } }
'`


## `vpt write-file node_modules/@app/config/index.mjs 'export const fmt = { semi: false };
'`


## `vpt write-file node_modules/@app/config/index.cjs 'module.exports = { base: '\''/site/'\'' };
'`


## `vpt write-file vite.config.cjs 'const { defineConfig } = require('\''vite-plus'\'');
const shared = require('\''@app/config'\'');

module.exports = defineConfig({ ...shared, server: { port: 3000 } });
'`


## `vp fmt --init`

```
Added 'fmt' to 'vite.config.cjs'.
```

## `vpt print-file vite.config.cjs`

```
const { defineConfig } = require("vite-plus");
const shared = require("@app/config");

module.exports = defineConfig({
  fmt: {
    ignorePatterns: [],
  },
  ...shared,
  server: { port: 3000 },
});
```

## `vp fmt --check vite.config.cjs`

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```
