# migration_oxlint_js_plugin_eslint_extends

## `vpt write-file package.json '{"name":"root","private":true,"type":"module","packageManager":"npm@11.11.1","devDependencies":{"@acme/eslint-plugin":"file:./tools/acme-plugin","eslint":"^9.0.0","vite-plus":"^0.1.20"}}'`


## `vpt write-file eslint.config.js 'export default [{ rules: { "no-debugger": "error" } }];'`


## `vpt write-file lint/index.mjs 'export { default } from "./template-plugin.mjs";'`


## `vpt write-file base.json '{"jsPlugins":["./lint/index.mjs"],"rules":{"no-alert":"error"}}'`


## `vpt write-file .oxlintrc.json '{"extends":["./base.json"],"jsPlugins":["@acme/eslint-plugin"],"rules":{"no-alert":"off","template/no-foo":"error"}}'`


## `vp migrate --full --no-interactive --no-agent --no-editor --no-hooks`

`@oxlint/migrate` removes `extends`, so the migration names the lost files and rules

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
! Warnings:
  - `@oxlint/migrate` removed `extends` from .oxlintrc.json: ./base.json. The config no longer uses the rules of these files. The migration also removed the rules that need their JS plugins: template/no-foo. Merge the rules that you need into `lint` in vite.config.ts.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

template/no-foo needs the plugin that a file of base.json re-exports, so it is removed

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: [],
    env: {
      builtin: true,
    },
    rules: {
      "no-debugger": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [
      "@acme/eslint-plugin",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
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

Lint starts

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
