# migration_varlock_conditional

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig(({ mode }) => ({
  plugins:
    mode === '\''production'\''
      ? [varlockVitePlugin({ ssrInjectMode: '\''resolved-env'\'' })]
      : [varlockVitePlugin()],
}));
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

moving resolved-env to dotenv would apply it to every mode, so both calls stay, with a warning

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
! Warnings:
  - Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration too, so both run. The migration moves only calls in the `plugins` list of the config that all have the same options, with `ssrInjectMode` as the only one. Move `ssrInjectMode` to `dotenv: { ssrInjectMode }` and remove the calls, or set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.
  - Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.
```

## `vpt print-file vite.config.ts`

the calls stay under their condition

```
import { varlockVitePlugin } from '@varlock/vite-integration';
import { defineConfig } from 'vite-plus';

export default defineConfig(({ mode }) => ({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  plugins:
    mode === 'production'
      ? [varlockVitePlugin({ ssrInjectMode: 'resolved-env' })]
      : [varlockVitePlugin()],
}));
```
