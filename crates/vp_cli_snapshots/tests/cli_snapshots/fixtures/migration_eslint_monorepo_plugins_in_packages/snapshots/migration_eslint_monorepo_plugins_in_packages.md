# migration_eslint_monorepo_plugins_in_packages

## `vp migrate --no-interactive`

migrate ESLint across the workspace

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 5 config updates applied
• ESLint rules migrated to Oxlint
```

## `vpt print-file package.json`

root: eslint + eslint-config-airbnb removed

```
{
  "name": "migration-eslint-monorepo-plugins-in-packages",
  "scripts": {
    "lint": "vp lint .",
    "prepare": "vp config"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vpt print-file packages/app/package.json`

workspace: eslint, eslint-plugin-vue, @typescript-eslint/parser removed; @typescript-eslint/utils preserved (reusable AST lib)

```
{
  "name": "@test/app",
  "scripts": {
    "dev": "vp dev",
    "lint": "vp lint ."
  },
  "devDependencies": {
    "@typescript-eslint/utils": "^8.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/lint-config/package.json`

the shared lint config keeps its plugin dependencies and ESLint peer

```
{
  "name": "@test/lint-config",
  "scripts": {
    "lint": "vp lint ."
  },
  "dependencies": {
    "@stylistic/eslint-plugin": "^2.0.0",
    "eslint-plugin-import": "^2.0.0",
    "eslint-plugin-vue": "^10.0.0"
  },
  "peerDependencies": {
    "eslint": ">=9"
  }
}
```

## `vpt print-file packages/ui/package.json`

workspace with its own Oxlint config: the JS plugin of that config stays, eslint and eslint-plugin-vue are removed

```
{
  "name": "@test/ui",
  "devDependencies": {
    "eslint-plugin-kumo": "^1.0.0"
  }
}
```

## `vpt print-file packages/ui/vite.config.ts`

lint keeps the eslint-plugin-kumo entry and its rule

```
// vp migrate: merged packages%2Fui%2F.oxlintrc.json (5ca739fc8053ba5d210e96dcb0b79f95).
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    "jsPlugins": [
      "eslint-plugin-kumo",
      {
        "name": "vite-plus",
        "specifier": "vite-plus/oxlint-plugin"
      }
    ],
    "rules": {
      "kumo/no-foo": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error"
    },
    "options": {
      "typeAware": true,
      "typeCheck": true
    }
  },

});
```

## `vpt print-file packages/web/package.json`

workspace with a lint block: the JS plugin of that block stays, eslint is removed

```
{
  "name": "@test/web",
  "devDependencies": {
    "eslint-plugin-acme": "^1.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/web/vite.config.ts`

the lint block keeps the eslint-plugin-acme entry and its rule

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    plugins: ['eslint'],
    jsPlugins: ['eslint-plugin-acme'],
    rules: {
      'acme/no-bar': 'error',
    },
  },
});
```

## `vpt stat-file packages/app/eslint.config.mjs --assert-not file`

workspace eslint config is deleted

```
packages/app/eslint.config.mjs: missing
```

## `vpt print-file packages/app/.lintstagedrc.json`

workspace lint-staged rewritten (eslint --fix → vp lint --fix)

```
{
  "*.ts": "vp lint --fix"
}
```
