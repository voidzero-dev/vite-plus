# migration_prettier_config_call

## `vpt write-file create-config.ts 'export const createConfig = (server: { port: number }) => ({ server })
'`


## `vpt write-file vite.config.ts 'import { createConfig } from '\''./create-config'\''

export default createConfig({ port: 1420 })
'`


## `vp migrate --no-interactive`

a config that migration cannot edit should not stop it

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
! Warnings:
  - Kept Prettier because vite.config.ts could not be changed. Add .oxfmtrc.json to it as `fmt` manually, then remove Prettier.
  - Failed to merge .oxfmtrc.json into vite.config.ts
  - Failed to merge staged config into vite.config.ts
→ Manual follow-up:
  - Please complete the merge manually and follow the instructions in the documentation: https://viteplus.dev/config/
  - Please add staged config to vite.config.ts manually, see https://viteplus.dev/guide/migrate#lint-staged
```

## `vpt print-file package.json`

keep Prettier and its format script

```
{
  "name": "migration-prettier-config-function",
  "scripts": {
    "dev": "vp dev",
    "format": "prettier --write ."
  },
  "devDependencies": {
    "prettier": "^3.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file .prettierrc.json`

```
{
  "semi": false,
  "singleQuote": true
}
```

## `vpt print-file .oxfmtrc.json`

the converted options for the manual merge

```
{
  "semi": false,
  "singleQuote": true,
  "printWidth": 80,
  "sortPackageJson": false,
  "ignorePatterns": []
}
```
