# migration_prettier_config_function

## `vp migrate --no-interactive`

migration should convert Prettier with the function config of Tauri's template

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 1 file had imports rewritten
• Prettier migrated to Oxfmt
```

## `vpt print-file vite.config.ts`

check the options are in fmt

```
import { defineConfig } from "vite-plus";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(() => ({
  staged: {
    "*": "vp check --fix"
  },
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  fmt: {
    semi: false,
    singleQuote: true,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  clearScreen: false,
  server: {
    port: 1420,
    host: host || false,
  },
}));
```

## `vpt print-file package.json`

check prettier removed and scripts rewritten

```
{
  "name": "migration-prettier-config-function",
  "scripts": {
    "dev": "vp dev",
    "format": "vp fmt .",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
