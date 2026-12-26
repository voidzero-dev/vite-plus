# migration_prettier_rerun_own_check_without_lint

The project keeps Prettier and turns off lint, so `vp check --no-fmt` fails. Migration adds no hook.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = process.env.CI ? { fmt: {} } : {};

export default defineConfig(() => ({ ...shared, check: { lint: false } }));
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
• Package manager settings configured
! Warnings:
  - Kept Prettier because another object in vite.config.ts can replace the fmt config. Move the Prettier options into it manually, then remove Prettier.
  - Skipped the pre-commit hook because the check config in vite.config.ts turns off lint, and `vp check --fix --no-fmt` fails without lint. Add a staged config to vite.config.ts, then run `vp migrate --full` again.
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

const shared = process.env.CI ? { fmt: {} } : {};

export default defineConfig(() => ({ ...shared, check: { lint: false } }));
```

## `vpt stat-file .vite-hooks --assert missing`

```
.vite-hooks: missing
```

## `git add index.js`


## `vp staged`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: No "staged" config found in vite.config.ts. Please add a staged config:

  // vite.config.ts
  export default defineConfig({
    staged: { '*': 'vp check --fix' },
  });
```

## `git show :index.js`

The staged file keeps the Prettier style.

```
export const name = 'app';
```
