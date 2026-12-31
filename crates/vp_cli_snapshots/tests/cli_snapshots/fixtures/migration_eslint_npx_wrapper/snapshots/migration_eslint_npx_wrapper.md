# migration_eslint_npx_wrapper

## `vp migrate --no-interactive`

migration should rewrite bare and bunx eslint but leave other wrappers unchanged

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied
• ESLint rules migrated to Oxlint
! Warnings:
  - Kept eslint and its config for package.json scripts "lint", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:fix", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:cross-env-npx", because vp lint does not automatically replace eslint in this command.
```

## `vpt print-file package.json`

check eslint kept, bare, bunx and cross-env-launched eslint rewritten, npx/pnpm exec and eslint as a cross-env argument unchanged

```
{
  "name": "migration-eslint-npx-wrapper",
  "scripts": {
    "dev": "vp dev",
    "build": "vp build",
    "lint": "npx eslint .",
    "lint:fix": "pnpm exec eslint --fix .",
    "lint:bunx": "bunx vp lint .",
    "lint:bare": "vp lint --fix .",
    "lint:cross-env": "cross-env NODE_ENV=test vp lint .",
    "lint:cross-env-bunx": "cross-env NODE_ENV=test bunx --bun vp lint .",
    "lint:cross-env-npx": "cross-env NODE_ENV=test npx eslint .",
    "lint:cross-env-arg": "cross-env NODE_ENV=test echo eslint --cache",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "eslint": "^9.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides and catalog

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
```

## `vpt stat-file eslint.config.mjs --assert file`

check eslint config is kept for the unchanged commands

```
eslint.config.mjs: file
```
