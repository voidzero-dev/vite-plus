# migration_pack_tsdown_1_custom_tsgo

Leave a custom tsgo executable and its native-preview dependency in place for manual review.

## `vpt replace-file-content vite.config.ts 'generator: '\''tsgo'\''' 'generator: '\''tsgo'\'', tsgo: { path: '\''./tools/tsgo'\'' }'`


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
  - Review vite.config.ts. For native declaration emit, install typescript@7.1.0-beta or set dts.tsgo.moduleUrl to a compatible compiler. Check custom tsgo.path and other uses of @typescript/native-preview before removing it.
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
    dts: { generator: 'tsgo', tsgo: { path: './tools/tsgo' } },
  },
});
```

## `vpt print-file package.json`

```
{
  "name": "migration-pack-native-preview",
  "private": true,
  "type": "module",
  "types": "./dist/index.d.mts",
  "devDependencies": {
    "@typescript/native-preview": "7.0.0-dev.20260707.2",
    "typescript": "5.9.3",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ Review vite.config.ts. For native declaration emit, install typescript@7.1.0-beta or set dts.tsgo.moduleUrl to a compatible compiler. Check custom tsgo.path and other uses of @typescript/native-preview before removing it.
This project is already using Vite+! Happy coding!
```
