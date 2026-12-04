# migration_pack_tsdown_1_typescript_70

Warn about explicit tsgo on TypeScript 7.0, preserve the user's compiler and generator, then verify the suggested automatic selection.

## `vpt json-edit package.json devDependencies '{"typescript":"7.0.2","vite-plus":"1.6.0"}'`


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
  - Review vite.config.ts. The tsgo declaration generator no longer supports TypeScript 7.0. Remove dts.generator to let vp pack select a generator, or install TypeScript 7.1 or later.
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "typescript": "7.0.2",
    "vite-plus": "catalog:"
  },
  "name": "migration-pack-native-preview",
  "packageManager": "pnpm@11.24.0",
  "private": true,
  "type": "module",
  "types": "./dist/index.d.mts"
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
    dts: { generator: 'tsgo' },
  },
});
```

## `vp install --ignore-scripts`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ Review vite.config.ts. The tsgo declaration generator no longer supports TypeScript 7.0. Remove dts.generator to let vp pack select a generator, or install TypeScript 7.1 or later.
This project is already using Vite+! Happy coding!
```

## `vpt replace-file-content vite.config.ts '{ generator: '\''tsgo'\'' }' true`

Follow the migration warning and let vp pack select the generator.


## `vp pack --fail-on-warn`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Generating declarations with bundled tsrs <version> (experimental) because TypeScript 7.0 lacks the declaration emit API
ℹ Build start
ℹ Emit types with tsrs@<version>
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
