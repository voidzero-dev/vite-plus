# migration_oxlint_js_plugin_names

## `vpt json-edit package.json devDependencies '{"@acme/eslint-plugin":"file:./tools/acme-plugin","oxlint":"1.88.0"}'`


## `vpt write-file .oxlintrc.json '{"jsPlugins":["@acme/eslint-plugin"],"rules":{"acme/no-bar":"error"},"overrides":[{"files":["src/**"],"jsPlugins":["./lint/template-plugin.mjs"],"rules":{"template/no-foo":"error"}},{"files":["**/*.test.js"],"rules":{"template/no-foo":"off"}}]}'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
```

## `vpt print-file vite.config.ts`

The specifiers do not show the plugin names `acme` and `template`, but all their rules are kept

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [
      "@acme/eslint-plugin",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    rules: {
      "acme/no-bar": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    overrides: [
      {
        files: ["src/**"],
        jsPlugins: ["./lint/template-plugin.mjs"],
        rules: {
          "template/no-foo": "error",
        },
      },
      {
        files: ["**/*.test.js"],
        rules: {
          "template/no-foo": "off",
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

## `vp lint --threads=1 src/index.js src/index.test.js`

Both plugins report, and the second override still disables template/no-foo in the test file

**Exit code:** 1

```

  × template(no-foo): Do not name things "foo".
   ╭─[src/index.js:1:14]
 1 │ export const foo = 1;
   ·              ───
   ╰────

  × acme(no-bar): Do not name things "bar".
   ╭─[src/index.test.js:2:14]
 1 │ export const foo = 1;
 2 │ export const bar = 2;
   ·              ───
   ╰────

Found 0 warnings and 2 errors.
Finished in <duration> on 2 files with <n> rules using <n> threads.
```
