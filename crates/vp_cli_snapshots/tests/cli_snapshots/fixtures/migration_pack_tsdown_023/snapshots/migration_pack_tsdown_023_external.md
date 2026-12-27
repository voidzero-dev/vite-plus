# migration_pack_tsdown_023_external

Preserve external matchers when either skipNodeModulesBundle form becomes deps.neverBundle.

## `vpt cp external.config.txt vite.config.ts`


## `vpt cp external-entry.txt src/index.ts`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  0.2.0 → <version>
    vite             → <version>
• 1 file had imports rewritten
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

```
const externalOptions = ['foo', './external.js'];
const externalAlias = externalOptions;

export default {
  pack: [
    {
      entry: 'src/index.ts',
      outDir: 'dist/top',
      dts: false,
      inputOptions: { external: ['foo', './external.js'] },
      deps: { neverBundle: true,
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true },
    },
    {
      entry: 'src/index.ts',
      outDir: 'dist/nested',
      dts: false,
      inputOptions: { external: ['foo', './external.js'] },
      deps: {
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true, neverBundle: true },
    },
    {
      entry: 'src/index.ts',
      outDir: 'dist/constant',
      dts: false,
      inputOptions: { external: externalOptions },
      deps: { neverBundle: true,
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true },
    },
    {
      entry: 'src/index.ts',
      outDir: 'dist/alias',
      dts: false,
      inputOptions: { external: externalAlias },
      deps: {
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true, neverBundle: true },
    },
  ],
};
```

## `vp pack`


## `vpt print-file dist/top/index.mjs`

```
import { foo } from "foo";
import { externalValue } from "./external.js";
export { externalValue, foo };
```

## `vpt print-file dist/nested/index.mjs`

```
import { foo } from "foo";
import { externalValue } from "./external.js";
export { externalValue, foo };
```

## `vpt print-file dist/constant/index.mjs`

```
import { foo } from "foo";
import { externalValue } from "./external.js";
export { externalValue, foo };
```

## `vpt print-file dist/alias/index.mjs`

```
import { foo } from "foo";
import { externalValue } from "./external.js";
export { externalValue, foo };
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
