# migration_varlock_plain_export

## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';

export default {
  plugins: [varlockVitePlugin()],
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Vite+ adds its integration only through defineConfig, so the call stays, with a warning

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
import { lazyPlugins } from 'vite-plus';

export default {
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  plugins: lazyPlugins(() => [varlockVitePlugin()]),
}
```

## `vp migrate --no-interactive`

--full would keep the call too, so a later run does not suggest it

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
This project is already using Vite+! Happy coding!
```
