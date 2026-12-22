# migration_varlock_auto_load

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { ENV } from '\''varlock/env'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig({
  plugins: [varlockVitePlugin()],
  server: { port: ENV.PORT },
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
```

## `vpt print-file vite.config.ts`

the config reads ENV, so varlock/auto-load takes the place of the integration import

```
import 'varlock/auto-load';
import { ENV } from 'varlock/env';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  server: { port: ENV.PORT },
});
```
