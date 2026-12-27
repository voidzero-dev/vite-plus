# migration_oxlint_js_plugin_eslint_reexport

## `vpt json-edit tools/acme-plugin/package.json name eslint-plugin-acme`


## `vpt write-file package.json '{"name":"root","private":true,"type":"module","packageManager":"npm@11.11.1","devDependencies":{"eslint":"^9.0.0","eslint-plugin-acme":"file:./tools/acme-plugin","vite-plus":"^0.1.20"}}'`


## `vpt mkdir -p node_modules`


## `vpt cp -r tools/acme-plugin node_modules/eslint-plugin-acme`


## `vpt write-file lint/acme.mjs 'export { default } from "eslint-plugin-acme";'`


## `vpt write-file eslint.config.js 'import acme from "./lint/acme.mjs"; export default [{ plugins: { acme }, rules: { "acme/no-bar": "error" } }];'`


## `vpt write-file .oxlintrc.json '{"jsPlugins":["./lint/acme.mjs"],"rules":{"acme/no-bar":"error"}}'`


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
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

`@oxlint/migrate` writes eslint-plugin-acme, but lint/acme.mjs already loads this plugin, so only the local entry stays

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: [],
    jsPlugins: [
      "./lint/acme.mjs",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    env: {
      builtin: true,
    },
    rules: {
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

## `vpt print-file package.json`

lint/acme.mjs still needs the package

```
{
  "name": "root",
  "private": true,
  "type": "module",
  "devDependencies": {
    "eslint-plugin-acme": "file:./tools/acme-plugin",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "npm@11.11.1"
}
```

## `vp lint --threads=1 vite.config.ts`

Lint starts and passes for a file without a violation

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp lint --threads=1 src/index.test.js`

The plugin reports the violation once

**Exit code:** 1

```

  × acme(no-bar): Do not name things "bar".
   ╭─[src/index.test.js:2:14]
 1 │ export const foo = 1;
 2 │ export const bar = 2;
   ·              ───
   ╰────

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
