# migration_oxlint_js_plugin_missing_package

## `vpt write-file .oxlintrc.json '{"jsPlugins":["eslint-plugin-local"],"rules":{"local/no-foo":"warn","perf/prefer-date-now":"error"},"overrides":[{"files":["src/**"],"jsPlugins":["./lint/local-plugin.mjs"],"rules":{"local/no-foo":"error"}}]}'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
! Warnings:
  - Stripped JS plugin reference(s) from the generated lint config: eslint-plugin-local. No matching package is present in this workspace, so loading them at lint time would fail. If you want their Oxlint coverage back, install each package (e.g. `vp install <name>`) and add its name back to `lint.jsPlugins` in vite.config.ts.
  - Stripped JS plugin rule(s) from the generated lint config: perf/prefer-date-now. No entry in `lint.jsPlugins` provides them, and Oxlint does not start when a rule names a plugin that it cannot find. To restore them, add the plugin to `lint.jsPlugins` in vite.config.ts, for example `{ name: '<rule prefix>', specifier: '<package or path>' }`, and add the rules back.
```

## `vpt print-file vite.config.ts`

The missing eslint-plugin-local and the perf rule are removed, but both severities of local/no-foo stay because the local file provides it

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    rules: {
      "local/no-foo": "warn",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    overrides: [
      {
        files: ["src/**"],
        jsPlugins: ["./lint/local-plugin.mjs"],
        rules: {
          "local/no-foo": "error",
        },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

## `vp lint --threads=1 src/index.js`

The local plugin reports the violation as an error

**Exit code:** 1

```

  × local(no-foo): Do not name things "foo".
   ╭─[src/index.js:1:14]
 1 │ export const foo = 1;
   ·              ───
   ╰────

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
