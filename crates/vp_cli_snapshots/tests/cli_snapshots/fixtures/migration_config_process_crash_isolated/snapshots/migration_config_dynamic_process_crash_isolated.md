# migration_config_dynamic_process_crash_isolated

A crashing dynamic config preserves Vitest imports while migration still rewrites tsdown imports.

## `vpt json-edit package.json devDependencies '{"vite-plus":"latest"}'`


## `vpt json-edit package.json scripts '{"build":"vite build"}'`


## `vpt replace-file-content vite.config.ts 'import { defineConfig } from '\''vite'\'';' `


## `vpt replace-file-content vite.config.ts 'export default defineConfig({});' 'export default () => ({ lint: Object.freeze({}) });'`


## `vpt write-file unit.test.ts 'import { test } from '\''vitest'\'';
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - Could not load lint configuration in an isolated process. Skipped Vite/Vitest import rewrites; fix the config and re-run `vp migrate`.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file unit.test.ts`

```
import { test } from 'vitest';
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "name": "migration-config-process-crash-isolated",
  "private": true,
  "scripts": {
    "build": "vp build"
  },
  "version": "0.0.0"
}
```

## `vpt write-file unit.test.ts 'import { test } from '\''vitest'\'';
import { defineConfig } from '\''tsdown'\'';
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Dependencies are up to date on the second run.

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm
• Dependencies:
    vite   → <version>
• 1 file had imports rewritten
! Warnings:
  - Could not load lint configuration in an isolated process. Skipped Vite/Vitest import rewrites; fix the config and re-run `vp migrate`.
```

## `vpt print-file unit.test.ts`

```
import { test } from 'vitest';
import { defineConfig } from 'vite-plus/pack';
```
