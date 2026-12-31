# migration_from_tsdown_named_exports

## `vpt write-file tsdown.config.ts 'export const externals = ['\''vue'\''];
'`


## `vpt json-edit package.json scripts '{"build":"vite build"}'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt print-file tsdown.config.ts`

```
export const externals = ['vue'];
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-from-tsdown",
  "scripts": {
    "build": "vp build",
    "prepare": "(vp config || echo skipped)"
  }
}
```
