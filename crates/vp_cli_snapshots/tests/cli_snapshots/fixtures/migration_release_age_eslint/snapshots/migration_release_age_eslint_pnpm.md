# migration_release_age_eslint_pnpm

## `vpt write-file pnpm-workspace.yaml 'minimumReleaseAge: 1440'`


## `PNPM_CONFIG_RESOLUTION_MODE=lowest-direct vp migrate --no-interactive --no-hooks --no-agent --no-editor`

uses the newest converter that pnpm accepts, also when the user's config prefers the lowest version

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied
• ESLint rules migrated to Oxlint
```

## `vpt print-file vite.config.ts`

the converted rules are in the lint config

```
// vp migrate: merged .oxlintrc.json (41212182491f911917a3f6cb50ff5ca0).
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
