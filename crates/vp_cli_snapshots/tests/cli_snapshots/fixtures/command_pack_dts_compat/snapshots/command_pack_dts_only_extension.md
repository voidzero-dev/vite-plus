# command_pack_dts_only_extension

A declaration-only build keeps the declaration extension that outExtensions sets.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  pack: {
    entry: ['\''src/index.ts'\''],
    dts: { dtsOnly: true },
    outExtensions: () => ({ dts: '\''.d.ts'\'' }),
  },
});
'`


## `vp install --ignore-scripts`


## `vp pack`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
warn: The `tsgo` generator on TypeScript 7.0 is deprecated and will be removed in the next minor. Upgrade to TypeScript 7.1 or later.
ℹ Emit types with typescript@<version>
ℹ dist/index.d.ts  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt list-dir dist`

```
index.d.ts
```
