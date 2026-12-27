# migration_pack_native_preview_classic_tool

Migrate a clean checkout whose direct tool needs classic TypeScript. Without installed tools, migration defers the compiler decision. After the install, it keeps TypeScript 5 and builds declarations with the tsc generator.

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  1.6.0 → <version>
    vite             → <version>
• 1 file had imports rewritten
• Package manager settings configured
! Warnings:
  - Install dependencies, then run vp migrate again to migrate declaration builds that use @typescript/native-preview. Migration checks the TypeScript peer ranges of installed tools first.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp install --ignore-scripts`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
! Warnings:
  - Changed vite.config.ts to build declarations with the classic tsc generator, because vp-test-classic-ts in package.json declares a TypeScript peer range that excludes 7.1.2. To use tsgo, upgrade typescript to 7.1 or later and select generator: 'tsgo' again.
```

## `vpt print-file package.json`

```
{
  "name": "migration-pack-native-preview-classic-tool",
  "private": true,
  "type": "module",
  "types": "./dist/index.d.mts",
  "devDependencies": {
    "typescript": "5.9.3",
    "vite-plus": "catalog:",
    "vp-test-classic-ts": "1.0.0"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: { deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true },
    entry: ['src/index.ts'],
    dts: { generator: 'tsc' },
  },
});
```

## `vp exec tsc --version`

```
VITE+ - The Unified Toolchain for the Web

Version 5.9.3
```

## `vp pack`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
ℹ dist/index.mjs    <size> kB │ gzip: <size> kB
ℹ dist/index.d.mts  <size> kB │ gzip: <size> kB
ℹ 2 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt print-file dist/index.d.mts`

```
export declare function greet(name: string): {
  message: string;
  length: number;
};
```
