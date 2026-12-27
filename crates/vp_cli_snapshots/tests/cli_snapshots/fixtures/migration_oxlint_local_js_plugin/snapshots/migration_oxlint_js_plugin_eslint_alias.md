# migration_oxlint_js_plugin_eslint_alias

## `vpt cp lint/template-plugin.mjs lint/index.js`


## `vpt write-file .oxlintrc.json '{"rules":{"custom/no-foo":"error"},"overrides":[{"files":["src/**"],"jsPlugins":["./lint"],"rules":{"template/no-foo":"error"}}]}'`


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
  - Stripped JS plugin rule(s) from the generated lint config: custom/no-foo. No entry in `lint.jsPlugins` provides them, and Oxlint does not start when a rule names a plugin that it cannot find. To restore them, add the plugin to `lint.jsPlugins` in vite.config.ts, for example `{ name: '<rule prefix>', specifier: '<package or path>' }`, and add the rules back.
```

## `vpt print-file vite.config.ts`

`@oxlint/migrate` keeps the ESLint alias `custom` of the template plugin, which Oxlint does not know, so the migration removes custom/no-foo

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    overrides: [
      {
        files: ["src/**"],
        jsPlugins: ["./lint"],
        rules: {
          "template/no-foo": "error",
        },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
});
```

## `vp lint --threads=1 vite.config.ts`

Lint starts and passes for a file without a violation

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp lint --threads=1 src/index.js`

template/no-foo still reports the violation

**Exit code:** 1

```

  × template(no-foo): Do not name things "foo".
   ╭─[src/index.js:1:14]
 1 │ export const foo = 1;
   ·              ───
   ╰────

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
