# migration_eslint_monorepo_jsplugins

## `vp migrate --no-interactive`

migrate ESLint across the workspace

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 6 config updates applied
• ESLint rules migrated to Oxlint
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
