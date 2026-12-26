# commonjs_config_runs_once

A CommonJS config appends to an environment variable each time it runs, and logs the value.

## `vpt rm vite.config.ts`


## `vpt write-file vite.config.cjs 'process.env.VP_TEST_CONFIG_RUNS = (process.env.VP_TEST_CONFIG_RUNS || '\'''\'') + '\''x'\'';
require('\''node:fs'\'').appendFileSync('\''config-runs.log'\'', `${process.env.VP_TEST_CONFIG_RUNS}\n`);

module.exports = { build: { minify: '\''esbuild'\'' } };
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
```

## `vpt print-file config-runs.log`

each config worker runs the config once, so each line is `x`

```
x
x
```
