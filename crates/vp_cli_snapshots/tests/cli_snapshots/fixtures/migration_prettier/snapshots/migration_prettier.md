# migration_prettier

## `vp migrate --no-interactive`

migration should detect prettier and auto-migrate

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
• Prettier migrated to Oxfmt
! Warnings:
  - Migration removed prettier, but these files still use it: package.json. Use `vp fmt` in them instead, or install prettier again.
```

## `vpt print-file package.json`

check prettier removed and scripts rewritten

```
{
  "name": "migration-prettier",
  "scripts": {
    "dev": "vp dev",
    "build": "vp build",
    "format": "vp fmt .",
    "format:check": "vp fmt --check .",
    "generate": "node generate.js | vp fmt --stdin-filepath types.ts > src/types.ts",
    "schema": "prettier src/schema.json > dist/schema.json",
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

## `vpt stat-file .prettierrc.json --assert-not file`

check prettier config is removed

```
.prettierrc.json: missing
```

## `vpt print-file vite.config.ts`

check oxfmt config merged into vite.config.ts

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  fmt: {
    semi: true,
    singleQuote: true,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
});
```
