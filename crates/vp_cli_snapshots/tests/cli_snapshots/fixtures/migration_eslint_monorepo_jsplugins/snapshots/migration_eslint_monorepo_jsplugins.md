# migration_eslint_monorepo_jsplugins

## `vp migrate --no-interactive`

migrate ESLint across the workspace, eslint stays only in the packages that declare a JS plugin

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 6 config updates applied
• ESLint rules migrated to Oxlint
• Kept eslint as a peer dependency of Oxlint JS plugins: eslint-plugin-kumo, eslint-plugin-acme
```

## `vpt print-file package.json`

root: eslint is removed

```
{
  "name": "migration-eslint-monorepo-jsplugins",
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.18.0",
  "scripts": {
    "prepare": "vp config"
  }
}
```

## `vpt print-file packages/ui/package.json`

workspace with its own Oxlint config: the JS plugin of that config stays with eslint as its peer, eslint-plugin-vue is removed

```
{
  "name": "@test/ui",
  "devDependencies": {
    "eslint": "^9.0.0",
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

workspace with a lint block: the JS plugin of that block stays with eslint as its peer

```
{
  "name": "@test/web",
  "devDependencies": {
    "eslint": "^9.0.0",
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
