# migration_rewrite_reference_types

## `vp migrate --no-interactive`

vitest/tsdown reference types are rewritten; vite references are preserved (issue #2004)

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 2 files had imports rewritten
```

## `vpt print-file src/env.d.ts`

vite references stay on vite (non-config); vitest/tsdown references become vite-plus

```
/// <reference types="vite" />
/// <reference types="vite/client" />
/// <reference types="vite-plus/test" />
/// <reference types="vite-plus/test/globals" />
/// <reference types="vite-plus" />
/// <reference types="vite-plus/test/browser/context" />
/// <reference types="vite-plus/pack/client" />
```

## `vpt print-file vite.config.ts`

a config that imports vite-plus needs no reference to it

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  test: {
    // Vitest v4 compatibility: preserve mock call history.
    // Remove after tests no longer rely on calls from setup or earlier tests.
    // https://viteplus.dev/guide/vitest-v5#remove-unneeded-compatibility-settings
    // https://vitest.dev/guide/migration/#clearmocks-is-enabled-by-default
    clearMocks: false,
    globals: true },
});
```
