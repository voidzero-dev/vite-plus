# migration_pack_native_preview_shared_review

A member config with a dynamic declaration generator needs review, so migration keeps the shared compiler. It also names the root config that loads the same compiler.

## `vpt write-file packages/app/vite.config.ts 'export default { pack: { dts: { generator: process.env.DTS_GENERATOR } } };
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  1.6.0 → <version>
    vite             → <version>
• 2 files had imports rewritten
• Package manager settings configured
! Warnings:
  - Review packages/app/vite.config.ts. For native declaration emit, install typescript@7.1.2 or set dts.tsgo.moduleUrl to a compatible compiler. Check custom tsgo.path and other uses of @typescript/native-preview before removing it.
  - Review vite.config.ts. It loads the same TypeScript compiler as packages/app/vite.config.ts, which needs review, so migration kept @typescript/native-preview. Install typescript@7.1.2, or keep TypeScript 6 or older and select generator: 'tsc'.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

```
{
  "name": "migration-pack-native-preview-function-config",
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
