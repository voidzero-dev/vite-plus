# migration_oxc_config_files_typed_preset

The types of the preset always set `fmt`, and its module sets `fmt` only in CI. The merged block comes after the preset, so the config passes the type check and `vp fmt` uses the JSON options.

## `vpt rm oxfmt.config.ts oxlint.config.ts`


## `vpt write-file preset/package.json '{ "name": "@app/config", "version": "1.0.0", "type": "module", "exports": { "types": "./index.d.ts", "default": "./index.js" } }
'`


## `vpt write-file preset/index.js 'export const shared = process.env.CI ? { fmt: { printWidth: 120 } } : {}
'`


## `vpt write-file preset/index.d.ts 'export declare const shared: { fmt: { printWidth: number } }
'`


## `vpt json-edit package.json scripts '{ "format": "oxfmt --check src" }'`


## `vpt json-edit package.json devDependencies '{ "@app/config": "link:./preset", "oxfmt": "latest" }'`


## `vpt write-file .oxfmtrc.json '{ "semi": false, "singleQuote": true }
'`


## `vpt write-file vite.config.ts 'import { shared } from '\''@app/config'\''
import { defineConfig } from '\''vite'\''

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }))
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied, 1 file had imports rewritten
! Warnings:
  - Preserved .oxfmtrc.json because another object in vite.config.ts can also set the fmt config. Check that the merged config applies, then delete the file.
```

## `vpt print-file vite.config.ts .oxfmtrc.json`

```
import { shared } from '@app/config'
import { defineConfig } from 'vite-plus'

export default defineConfig(() => ({
  lint: {
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      'vite-plus/vitest-matcher-types': 'error',
    },
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    options: { typeAware: true, typeCheck: true },
  },
  ...shared,
  fmt: { semi: false, singleQuote: true },
  server: { port: 3000 },
}))
{ "semi": false, "singleQuote": true }
```

## `vp check vite.config.ts`

```
VITE+ - The Unified Toolchain for the Web

pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```

## `vp run format`

```
VITE+ - The Unified Toolchain for the Web

$ vp fmt --check src ⊘ cache disabled
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```
