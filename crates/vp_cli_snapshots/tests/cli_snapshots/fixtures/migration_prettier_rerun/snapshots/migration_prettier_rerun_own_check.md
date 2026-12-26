# migration_prettier_rerun_own_check

The project keeps Prettier and turns on lint. The hook must not format the staged file with Oxfmt.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = process.env.CI ? { fmt: {} } : {};

export default defineConfig(() => ({ ...shared, check: { lint: true } }));
'`


## `vpt write-file index.js 'export const name = '\''app'\'';
'`


## `git init`


## `vp migrate --full --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 config update applied
• Git hooks configured
• Package manager settings configured
! Warnings:
  - Kept Prettier because another object in vite.config.ts can replace the fmt config. Move the Prettier options into it manually, then remove Prettier.
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

const shared = process.env.CI ? { fmt: {} } : {};

export default defineConfig(() => ({
  staged: {
    "*": "vp check --fix --no-fmt"
  },
  ...shared, check: { lint: true }
}));
```

## `git add index.js`


## `vp staged`

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

✔ vp check --fix --no-fmt
```

## `git show :index.js`

The staged file keeps the Prettier style.

```
export const name = 'app';
```
