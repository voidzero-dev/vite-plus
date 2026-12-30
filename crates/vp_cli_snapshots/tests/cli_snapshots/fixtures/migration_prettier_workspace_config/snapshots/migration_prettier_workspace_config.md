# migration_prettier_workspace_config

## `vp migrate --no-interactive --no-agent --no-hooks`

a script loads the config that stays in packages/app, so keep the packages that it can load

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
● Prettier configuration detected. Auto-migrating to Oxfmt...
● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
• Prettier migrated to Oxfmt
! Warnings:
  - Kept devDependencies in packages/app/package.json that project files still use: prettier (packages/app/generate.js), @acme/prettier-config (packages/app/.prettierrc.json), @acme/prettier-plugin-demo (packages/app/.prettierrc.json). Migration removed the Prettier config, so update any code that reads it.
```

## `vpt print-file packages/app/package.json`

```
{
  "name": "app",
  "private": true,
  "type": "module",
  "scripts": {
    "generate": "node generate.js"
  },
  "devDependencies": {
    "@acme/prettier-config": "workspace:*",
    "@acme/prettier-plugin-demo": "workspace:*",
    "prettier": "^3.0.0"
  }
}
```

## `cd packages/app && vp run generate`


## `vpt print-file packages/app/output.js`

the script still formats with the shared config of packages/app and its plugin

```
const value = '1';
```
