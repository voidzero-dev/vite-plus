# migration_varlock_env_read

A config that reads a variable of the schema from process.env gets varlock/auto-load, also through a local module.

## `vpt write-file api.ts 'export const api = process.env.VITE_API_URL;
'`


## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

import { api } from '\''./api.ts'\'';

export default defineConfig({
  plugins: [varlockVitePlugin()],
  server: { proxy: { '\''/api'\'': api }, open: '\!'process.env.CI },
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
• varlock setup migrated to Vite+ (`vp dotenv`): run `vp dotenv init` next to .env.schema to set up its types file
! Warnings:
  - Added `import 'varlock/auto-load'` to vite.config.ts: api.ts reads `process.env.VITE_API_URL`, and Vite+ loads .env.schema only after the config. Commands that evaluate the config, such as `vp check`, can now fail when the env config is invalid.
```

## `vpt print-file vite.config.ts`

api.ts reads VITE_API_URL, so varlock/auto-load takes the place of the integration import

```
import 'varlock/auto-load';
import { defineConfig } from 'vite-plus';

import { api } from './api.ts';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  server: { proxy: { '/api': api }, open: !process.env.CI },
});
```
