# migration_eslint_rerun_mjs

## `vp migrate --full --no-interactive`

should detect vite-plus + eslint and auto-migrate eslint

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 3 config updates applied
• ESLint rules migrated to Oxlint
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

check eslint removed from devDependencies and scripts rewritten

```
{
  "name": "migration-eslint-rerun-mjs",
  "scripts": {
    "lint": "vp lint .",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
```

## `vpt stat-file eslint.config.mjs --assert-not file`

check eslint config is removed

```
eslint.config.mjs: missing
```

## `vpt print-file vite.config.mjs`

check oxlint config merged into existing vite.config.mjs (not creating vite.config.ts)

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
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
});
```
