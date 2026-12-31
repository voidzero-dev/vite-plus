# migration_vitest_runtime_dependency

## `vpt write-file package.json '{
  "name": "vitest-runner",
  "version": "1.0.0",
  "dependencies": { "vitest": "4.1.8" },
  "devDependencies": { "vite": "^8.0.0" }
}
'`


## `vpt write-file src/index.ts 'export { startVitest } from '\''vitest/node'\'';
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vitest/config'\'';

export default defineConfig({});
'`


## `vp migrate --no-interactive`

a published package needs its vitest dependency at runtime

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
```

## `vpt print-file package.json src/index.ts vite.config.ts`

the options that migration adds to the Vite config need the defineConfig of vite-plus

```
{
  "name": "vitest-runner",
  "version": "1.0.0",
  "dependencies": {
    "vitest": "catalog:"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
export { startVitest } from 'vitest/node';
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
    clearMocks: false
  }
});
```
