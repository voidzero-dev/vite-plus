# command_pack_dts_tsrs_explicit

With typescript installed and generator 'tsrs', the packed CLI supplies the bundled tsrs. Its info line replaces the experimental warning, so --fail-on-warn passes.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  pack: {
    entry: ['\''src/index.ts'\''],
    dts: { generator: '\''tsrs'\'' },
  },
});
'`


## `vp install --ignore-scripts`


## `vp pack --fail-on-warn`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Generating declarations with bundled tsrs <version> (experimental)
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
