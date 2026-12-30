# migration_varlock_kept

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig({
  plugins: [varlockVitePlugin({ ssrEntryModuleIds: ['\''src/server.ts'\''] })],
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

a plugin call with options that dotenv does not take stays, and so does the integration dependency, with a warning for each

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
! Warnings:
  - Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration too, so both run. The migration moves only calls in the `plugins` list of the config that all have the same options, with `ssrInjectMode` as the only one. Move `ssrInjectMode` to `dotenv: { ssrInjectMode }` and remove the calls, or set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.
  - Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.
```

## `vpt print-file package.json`

both dependencies stay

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
