# migration_varlock_already_vite_plus

On a project already using Vite+, the varlock migration belongs to `vp migrate --full`.

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vp migrate --no-interactive`

a plain upgrade leaves the varlock setup to --full

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 file had imports rewritten
• Package manager settings configured
• Skipped editor, hooks, and lint setup. Run `vp migrate --full` to apply them.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp migrate --no-interactive --full --no-hooks --no-agent --no-editor`

--full migrates the varlock setup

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

varlockVitePlugin() is gone

```
import { defineConfig } from 'vite-plus';

export default defineConfig({});
```
