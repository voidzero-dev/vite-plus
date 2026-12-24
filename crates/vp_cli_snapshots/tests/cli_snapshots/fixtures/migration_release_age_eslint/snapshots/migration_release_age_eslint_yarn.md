# migration_release_age_eslint_yarn

## `vpt json-edit package.json packageManager yarn@4.18.1`


## `vpt write-file .yarnrc.yml 'nodeLinker: node-modules
npmMinimalAgeGate: 1440'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

uses the newest converter that Yarn accepts

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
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
