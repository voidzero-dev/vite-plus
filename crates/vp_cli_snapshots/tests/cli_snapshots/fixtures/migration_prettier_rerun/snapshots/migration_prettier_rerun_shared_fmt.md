# migration_prettier_rerun_shared_fmt

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
'`


## `vp migrate --full --no-interactive`

The spread would replace a merged fmt block, so Prettier stays

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 config update applied
• Package manager settings configured
! Warnings:
  - Kept Prettier because vite.config.ts already has a fmt config. Move the Prettier options into it manually, then remove Prettier.
```

## `vpt stat-file .prettierrc.json --assert file`

```
.prettierrc.json: file
```

## `vpt print-file vite.config.ts`

The shared fmt block stays the only one

```
import { defineConfig } from 'vite-plus';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({
  staged: {
    "*": "vp check --fix"
  },
  ...shared, server: { port: 3000 }
}));
```
