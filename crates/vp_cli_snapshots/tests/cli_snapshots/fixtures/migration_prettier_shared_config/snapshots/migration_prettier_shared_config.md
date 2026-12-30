# migration_prettier_shared_config

## `vpt write-file node_modules/@acme/prettier-config/package.json '{"name":"@acme/prettier-config","version":"1.0.0","main":"index.json"}'`


## `vpt write-file node_modules/@acme/prettier-config/index.json '{"semi":false}'`


## `vp migrate --no-interactive --no-agent --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• Prettier migrated to Oxfmt
! Warnings:
  - Kept the Prettier config @acme/prettier-config-docs of packages/docs/package.json. Migration converts only the Prettier config in the workspace root.
```

## `vpt print-file package.json`

the scoped plugin, the shared config, and the types are removed with prettier

```
{
  "name": "migration-prettier-shared-config",
  "private": true,
  "scripts": {
    "format": "vp fmt ."
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/app/package.json`

the copy of the root config is removed

```
{
  "name": "app",
  "private": true,
  "scripts": {
    "format:check": "vp fmt --check ."
  },
  "devDependencies": {}
}
```

## `vpt print-file packages/docs/package.json`

another shared config stays, because migration does not convert it

```
{
  "name": "docs",
  "private": true,
  "devDependencies": {
    "@acme/prettier-config-docs": "^1.0.0"
  },
  "prettier": "@acme/prettier-config-docs"
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  fmt: {
    semi: false,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
});
```
