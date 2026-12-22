# migration_varlock_no_schema

Without a schema in the root of the config, Vite+ adds no integration, so the plugin call stays.

## `vpt rm .env.schema`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the call and the dependency stay, with a warning for each

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
! Warnings:
  - Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds its varlock integration only when the root or the `envDir` of the config has .env.schema, or a package.json with `varlock.loadPath`, and the project directory has neither. The call stays the only integration. To move it to Vite+, run `vp dotenv init` in that directory, then `vp migrate` again.
  - Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.
```

## `vpt print-file vite.config.ts`

the plugin call stays the only integration

```
import { varlockVitePlugin } from '@varlock/vite-integration';
import { defineConfig, lazyPlugins } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  plugins: lazyPlugins(() => [varlockVitePlugin()]),
});
```

## `vpt grep-file package.json @varlock/vite-integration`

```
package.json: found "@varlock/vite-integration"
```
