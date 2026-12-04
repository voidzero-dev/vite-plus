# migration_varlock_kept

## `vpt write-file src/env.ts 'export { ENV } from '\''varlock/env'\'';
'`


## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig({
  plugins: [varlockVitePlugin({ ssrInjectMode: '\''resolved-env'\'' })],
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

a plugin call with options and code that imports varlock keep their dependencies, with a warning for each

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
• varlock setup migrated to Vite+ (`vp dotenv`)
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
! Warnings:
  - Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration without options, so both would run. Remove the call, or set `dotenv: { schema: false }` to keep only yours.
  - Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.
  - Kept the varlock dependency in package.json: src/env.ts still uses it. Keep it at 1.25.0, the version that Vite+ bundles.
```

## `vpt print-file package.json`

both varlock dependencies stay

```
{
  "name": "migration-varlock",
  "type": "module",
  "dependencies": {
    "varlock": "file:.fixture/varlock"
  },
  "devDependencies": {
    "@varlock/vite-integration": "file:.fixture/vite-integration",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
