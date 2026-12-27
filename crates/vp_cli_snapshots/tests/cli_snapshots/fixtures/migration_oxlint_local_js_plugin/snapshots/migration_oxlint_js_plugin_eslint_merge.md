# migration_oxlint_js_plugin_eslint_merge

## `vpt write-file package.json '{"name":"root","private":true,"type":"module","packageManager":"npm@11.11.1","devDependencies":{"@acme/eslint-plugin":"file:./tools/acme-plugin","eslint":"^9.0.0","vite-plus":"^0.1.20"}}'`


## `vpt write-file eslint.config.js 'import template from "./lint/template-plugin.mjs"; export default [{ plugins: { template }, rules: { "template/no-foo": "error" } }];'`


## `vpt write-file .oxlintrc.json '{"jsPlugins":["./lint/template-plugin.mjs","@acme/eslint-plugin"],"rules":{"template/no-foo":"error","acme/no-bar":"error"}}'`


## `vp migrate --full --no-interactive --no-agent --no-editor --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  0.1.20 → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• 3 config updates applied
• ESLint rules migrated to Oxlint
• Kept eslint as a peer dependency of Oxlint JS plugins: @acme/eslint-plugin
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

`@oxlint/migrate` removes the local plugin from the existing config and keeps its rule, so the migration restores the plugin

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: [],
    jsPlugins: [
      "@acme/eslint-plugin",
      "./lint/template-plugin.mjs",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    env: {
      builtin: true,
    },
    rules: {
      "template/no-foo": "error",
      "acme/no-bar": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

## `vp lint --threads=1 src/index.js src/index.test.js`

Both plugins report their violations

**Exit code:** 1

```

  × template(no-foo): Do not name things "foo".
   ╭─[src/index.js:1:14]
 1 │ export const foo = 1;
   ·              ───
   ╰────

  × template(no-foo): Do not name things "foo".
   ╭─[src/index.test.js:1:14]
 1 │ export const foo = 1;
   ·              ───
 2 │ export const bar = 2;
   ╰────

  × acme(no-bar): Do not name things "bar".
   ╭─[src/index.test.js:2:14]
 1 │ export const foo = 1;
 2 │ export const bar = 2;
   ·              ───
   ╰────

Found 0 warnings and 3 errors.
Finished in <duration> on 2 files with <n> rules using <n> threads.
```
