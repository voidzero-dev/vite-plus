# migration_from_tsdown_type_error

The TypeScript project of the Vite config does not allow the `.ts` import in the tsdown config. Migration still connects the config, so `vp pack` creates `cli.cjs` as `tsdown` did, and prints a warning about the project.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied, 2 files had imports rewritten
! Warnings:
  - vite.config.ts now imports tsdown.config.ts. Change the TypeScript project tsconfig.json, or it will report TS5097: it does not allow the import of './build/entry.ts'.
  - pnpm skipped build scripts for esbuild. Run `vp pm approve-builds` to approve or deny them.
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file package.json vite.config.ts`

```
{
  "name": "migration-from-tsdown-type-error",
  "private": true,
  "scripts": {
    "build": "vp pack"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
import tsdownConfig from "./tsdown.config.js";

import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: tsdownConfig,
  fmt: {},
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    options: { typeAware: true, typeCheck: true },
  },
});
```

## `vp run build`


## `vpt list-dir dist`

```
cli.cjs
```
