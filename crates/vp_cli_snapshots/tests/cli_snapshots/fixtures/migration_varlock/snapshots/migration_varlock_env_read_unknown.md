# migration_varlock_env_read_unknown

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig, loadEnv } from '\''vite'\'';

export default defineConfig(({ mode }) => ({
  plugins: [varlockVitePlugin()],
  server: { proxy: { '\''/api'\'': loadEnv(mode, process.cwd()).VITE_API_URL } },
}));
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the migration cannot tell what loadEnv returns to the config, so it adds varlock/auto-load, with a warning

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
• varlock setup migrated to Vite+ (`vp dotenv`): run `vp dotenv init` next to .env.schema to set up its types file
! Warnings:
  - Added `import 'varlock/auto-load'` to vite.config.ts: it calls `loadEnv`, so the migration cannot tell if the config reads values of .env.schema. Vite+ loads them only after the config. Commands that evaluate the config, such as `vp check`, can now fail when the env config is invalid. Remove the import if the config reads no such value.
```

## `vpt print-file vite.config.ts`

```
import 'varlock/auto-load';
import { defineConfig, loadEnv } from 'vite-plus';

export default defineConfig(({ mode }) => ({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  server: { proxy: { '/api': loadEnv(mode, process.cwd()).VITE_API_URL } },
}));
```
