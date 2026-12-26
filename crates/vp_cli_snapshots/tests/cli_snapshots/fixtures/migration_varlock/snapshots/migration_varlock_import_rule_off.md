# migration_varlock_import_rule_off

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig({
  lint: { rules: { '\''vite-plus/prefer-vite-plus-imports'\'': '\''off'\'' } },
  plugins: [varlockVitePlugin()],
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the config keeps defineConfig from vite, which adds no integration, so the call stays, with a warning

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
! Warnings:
  - Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds its varlock integration only to `defineConfig(...)` from `vite-plus`, and this config does not use it. To move the call to Vite+, export the config through that `defineConfig`, then run `vp migrate --full`.
  - Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.
```

## `vpt print-file vite.config.ts`

the plugin call stays the only integration

```
import { varlockVitePlugin } from '@varlock/vite-integration';
import { defineConfig } from 'vite';
import { lazyPlugins } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: { rules: { 'vite-plus/prefer-vite-plus-imports': 'off' } },
  plugins: lazyPlugins(() => [varlockVitePlugin()]),
});
```
