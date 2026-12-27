# migration_oxc_config_files_unconnected

The Vite config already has a `lint` block, so `--full` cannot connect `oxlint.config.ts`. Oxlint finds that file without `-c`, so the script and the dependency stay.

## `vpt rm oxfmt.config.ts`


## `vpt json-edit package.json scripts '{ "lint": "oxlint src" }'`


## `vpt json-edit package.json devDependencies '{ "oxlint": "latest", "vite-plus": "latest" }'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\''

export default defineConfig(() => {
  const config = { lint: { rules: { '\''no-debugger'\'': '\''error'\'' as const } } }
  return config
})
'`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - Preserved oxlint.config.ts because vite.config.ts already has a lint config. Merge it manually and delete the file. Then run `vp migrate` again. Until then, each `oxlint` command and the dependency stay.
```

## `vpt print-file package.json vite.config.ts`

```
{
  "devDependencies": {
    "oxlint": "latest",
    "vite-plus": "catalog:"
  },
  "name": "migration-oxc-config-files",
  "packageManager": "pnpm@12.11.2",
  "private": true,
  "scripts": {
    "lint": "oxlint src"
  },
  "type": "module"
}
import { defineConfig } from 'vite-plus'

export default defineConfig(() => {
  const config = { lint: { rules: { 'no-debugger': 'error' as const } } }
  return config
})
```
