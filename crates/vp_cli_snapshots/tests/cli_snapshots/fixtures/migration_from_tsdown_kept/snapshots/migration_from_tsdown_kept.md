# migration_from_tsdown_kept

The TypeScript project of the Vite config does not allow the `.ts` import in the tsdown config, so migration does not connect that config. It keeps the tsdown command and dependency, and the build still creates `cli.cjs`.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 file had imports rewritten
! Warnings:
  - Kept tsdown because `vp pack` does not read tsdown.config.ts. If vite.config.ts imported it, the TypeScript project tsconfig.json would report TS5097: it does not allow the import of './build/entry.ts'. Change that project, then run `vp migrate` again.
  - pnpm skipped build scripts for esbuild. Run `vp pm approve-builds` to approve or deny them.
```

## `vpt print-file package.json vite.config.ts tsdown.config.ts`

```
{
  "name": "migration-from-tsdown-kept",
  "private": true,
  "scripts": {
    "build": "tsdown"
  },
  "devDependencies": {
    "tsdown": "0.22.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
import { defineConfig } from "vite-plus";

export default defineConfig({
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
import { defineConfig } from "tsdown";

import { entry } from "./build/entry.ts";

export default defineConfig({ entry, format: ["cjs"], dts: false });
```

## `vp migrate --no-interactive`

should not change the project again

```
VITE+ - The Unified Toolchain for the Web

▲ Kept tsdown because `vp pack` does not read tsdown.config.ts. If vite.config.ts imported it, the TypeScript project tsconfig.json would report TS5097: it does not allow the import of './build/entry.ts'. Change that project, then run `vp migrate` again.
This project is already using Vite+! Happy coding!
```

## `vp run build`


## `vpt list-dir dist`

```
cli.cjs
```

## `vpt rm -r dist`


## `vpt json-edit tsconfig.json compilerOptions.allowImportingTsExtensions true`

change the TypeScript project, as the warning says

```
```

## `vp migrate --no-interactive`

should connect the config now

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied, 1 file had imports rewritten
• Package manager settings configured
! Warnings:
  - pnpm skipped build scripts for esbuild. Run `vp pm approve-builds` to approve or deny them.
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file package.json vite.config.ts tsdown.config.ts`

```
{
  "name": "migration-from-tsdown-kept",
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
import { defineConfig } from "vite-plus/pack";

import { entry } from "./build/entry.ts";

export default defineConfig({
  deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true,
  },
  entry,
  format: ["cjs"],
  dts: false,
});
```

## `vp run build`


## `vpt list-dir dist`

`vp pack` creates the same file

```
cli.cjs
```
