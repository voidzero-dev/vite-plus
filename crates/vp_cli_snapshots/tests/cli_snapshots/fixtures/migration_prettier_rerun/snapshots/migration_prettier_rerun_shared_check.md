# migration_prettier_rerun_shared_check

A shared object can turn off lint, and `vp check --no-fmt` fails without lint. Migration adds no hook that can fail.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = process.env.CI ? { check: { lint: false }, fmt: {} } : {};

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
'`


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
  - Skipped the pre-commit hook because another object in vite.config.ts can turn off lint, and `vp check --fix --no-fmt` fails without lint. Add a staged config to vite.config.ts, then run `vp migrate --full` again.
```

## `vpt print-file package.json vite.config.ts`

```
{
  "name": "migration-prettier-rerun",
  "scripts": {
    "format": "prettier --write ."
  },
  "devDependencies": {
    "prettier": "^3.0.0",
    "vite-plus": "catalog:"
  }
}
import { defineConfig } from 'vite-plus';

const shared = process.env.CI ? { check: { lint: false }, fmt: {} } : {};

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
```

## `vpt stat-file .vite-hooks --assert missing`

```
.vite-hooks: missing
```
