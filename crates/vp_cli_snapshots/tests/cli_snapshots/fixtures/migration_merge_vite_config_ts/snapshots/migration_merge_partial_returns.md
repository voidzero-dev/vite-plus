# migration_merge_partial_returns

Keep the standalone configs when a direct callback return cannot receive the merged settings.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite'\'';

export default defineConfig(({ command }) => {
  function devConfig() {
    return { server: { port: 3000 } };
  }
  if (command === '\''serve'\'') return devConfig();
  return { build: { sourcemap: true } };
});
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
! Warnings:
  - Failed to merge .oxlintrc.json into vite.config.ts
  - Failed to merge .oxfmtrc.json into vite.config.ts
  - Failed to merge staged config into vite.config.ts
  - Vitest v5: 1 review item

vite.config.ts
  3:29 REVIEW [dynamic-config] Review this dynamic config; explicit v4 compatibility settings need manual insertion.
    Docs: https://viteplus.dev/guide/vitest-v5#resolve-migration-findings
→ Manual follow-up:
  - `oxlint` still reads .oxlintrc.json, so its scripts and dependency stay. Move the settings into the `lint` config of vite.config.ts, delete the file, then run `vp migrate` again. See https://viteplus.dev/config/
  - `oxfmt` still reads .oxfmtrc.json, so its scripts and dependency stay. Move the settings into the `fmt` config of vite.config.ts, delete the file, then run `vp migrate` again. See https://viteplus.dev/config/
  - Please add staged config to vite.config.ts manually, see https://viteplus.dev/guide/migrate#lint-staged
```

## `vpt print-file vite.config.ts`

neither branch receives lint or fmt

```
import { defineConfig } from 'vite-plus';

export default defineConfig(({ command }) => {
  function devConfig() {
    return { server: { port: 3000 } };
  }
  if (command === 'serve') return devConfig();
  return { build: { sourcemap: true } };
});
// vp migrate: pending .oxlintrc.json.
```

## `vpt print-file package.json`

the scripts keep Oxlint and Oxfmt

```
{
  "scripts": {
    "dev": "vp dev",
    "build": "vp build",
    "build:staging": "vp build --mode staging",
    "test:run": "vp test run",
    "test:ui": "vp test --ui",
    "test:coverage": "vp test run --coverage",
    "test:watch": "vp test --watch",
    "test": "vp test",
    "lint": "oxlint",
    "lint:fix": "oxlint --fix",
    "lint:type-aware": "oxlint --type-aware",
    "fmt": "oxfmt",
    "fmt:fix": "oxfmt --fix",
    "fmt:staged": "oxfmt --staged",
    "fmt:staged:fix": "oxfmt --staged --fix"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4.2.0",
    "@vitest/browser-playwright": "catalog:",
    "oxfmt": "1",
    "oxlint": "1",
    "vite": "catalog:",
    "vitest": "catalog:",
    "playwright": "*",
    "vite-plus": "catalog:"
  }
}
```

## `vpt stat-file .oxlintrc.json --assert file`

check .oxlintrc.json is preserved

```
.oxlintrc.json: file
```

## `vpt stat-file .oxfmtrc.json --assert file`

check .oxfmtrc.json is preserved

```
.oxfmtrc.json: file
```
