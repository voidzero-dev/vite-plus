# migration_eslint_lintstagedrc_unsupported_files

Oxlint does not support JSON files, so ESLint and its config stay for the rule

## `vpt write-file .lintstagedrc.json '{ "*.ts": "eslint --fix", "*.json": "eslint --fix" }'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 4 config updates applied
• ESLint rules migrated to Oxlint
! Warnings:
  - Kept eslint and its config for .lintstagedrc.json "*.json", because vp lint does not support *.json files.
```

## `vpt print-file package.json`

```
{
  "name": "migration-eslint-lintstagedrc",
  "scripts": {
    "lint": "vp lint .",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "eslint": "^9.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt stat-file eslint.config.mjs`

```
eslint.config.mjs: file
```

## `vpt print-file vite.config.ts`

```
// vp migrate: merged eslint.config.mjs.
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {
    "plugins": [
      "oxc",
      "typescript",
      "unicorn"
    ],
    "categories": {
      "correctness": "warn"
    },
    "env": {
      "builtin": true
    },
    "rules": {
      "no-unused-vars": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error"
    },
    "options": {
      "typeAware": true,
      "typeCheck": true
    },
    "jsPlugins": [
      {
        "name": "vite-plus",
        "specifier": "vite-plus/oxlint-plugin"
      }
    ]
  },
  staged: {
    "*.ts": "vp lint --no-error-on-unmatched-pattern --fix",
    "*.json": "eslint --fix"
  },
});
```
