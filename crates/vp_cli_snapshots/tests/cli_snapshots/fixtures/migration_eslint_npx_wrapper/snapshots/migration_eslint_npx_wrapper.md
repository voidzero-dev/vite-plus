# migration_eslint_npx_wrapper

## `vp migrate --no-interactive`

migration should rewrite bare and bunx eslint but leave other wrappers unchanged

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 4 config updates applied
• ESLint rules migrated to Oxlint
! Warnings:
  - Migration removed eslint, but these files still use it: package.json. Use `vp lint` in them instead, or install eslint again.
```

## `vpt print-file package.json`

check eslint removed, bare, bunx and cross-env-launched eslint rewritten, npx/pnpm exec and eslint as a cross-env argument unchanged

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
    "prepare": "vp config"
  },
  "devDependencies": {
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

## `vpt stat-file eslint.config.mjs --assert-not file`

check eslint config is removed

```
eslint.config.mjs: missing
```
