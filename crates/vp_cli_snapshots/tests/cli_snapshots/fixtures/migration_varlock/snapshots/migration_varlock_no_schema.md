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
  - Kept varlockVitePlugin(...) in vite.config.ts: the project directory has no .env.schema, so Vite+ adds no varlock integration, and the call stays the only one. To move it to Vite+, run `vp dotenv init` there, then `vp migrate --full`.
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

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=port
PORT=3000
'`


## `vp migrate --no-interactive --full --no-hooks --no-agent --no-editor`

with a schema, the next run moves the call

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
• varlock setup migrated to Vite+ (`vp dotenv`): run `vp dotenv init` next to .env.schema to set up its types file
```

## `vpt print-file vite.config.ts`

no lazyPlugins is left without plugins

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```
