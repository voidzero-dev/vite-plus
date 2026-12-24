# migration_release_age_eslint_npm

## `vpt json-edit package.json packageManager npm@11.17.0`


## `vpt write-file node_modules/@oxlint/migrate/package.json '{"name":"@oxlint/migrate","version":"1.97.0"}'`


## `vpt write-file .npmrc min-release-age=1`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

uses the newest converter that npm accepts, not the older installed one

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 3 config updates applied
• ESLint rules migrated to Oxlint
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {
    "rules": {
      "eqeqeq": "error",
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
