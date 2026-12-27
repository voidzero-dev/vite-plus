# migration_pack_native_preview_function_config

Migrate a library that used native-preview for declarations next to a member whose config function declares a variable before its return. The member builds no declarations, so it must not keep the shared compiler on the preview.

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus   1.6.0 → <version>
    vite              → <version>
    typescript  5.9.3 → 7.1.2
• 1 file had imports rewritten
• Package manager settings configured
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
    "typescript": "7.1.2",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vp install --ignore-scripts`


## `node -e 'require('\''node:assert/strict'\'').equal(require('\''./package.json'\'').devDependencies['\''@typescript/native-preview'\''], undefined)'`


## `vp pack`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
ℹ Emit types with typescript@<version>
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
