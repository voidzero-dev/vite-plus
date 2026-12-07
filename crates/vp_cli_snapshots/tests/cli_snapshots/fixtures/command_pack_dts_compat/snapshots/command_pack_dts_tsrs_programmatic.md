# command_pack_dts_tsrs_programmatic

The build API of vite-plus/pack with generator 'tsrs' loads the tsrs that vite-plus ships. Core does not depend on tsrs, and pnpm hoist:false keeps the tsrs of vite-plus out of reach of core.

## `vpt write-file build.mjs 'import { build } from '\''vite-plus/pack'\'';

await build({
  config: false,
  entry: ['\''src/index.ts'\''],
  dts: { generator: '\''tsrs'\'' },
});
'`


## `vp install --ignore-scripts`


## `node build.mjs`

```
ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
warn: tsrs support is highly experimental and may change or break without notice. Some options will be unavailable.
ℹ Emit types with tsrs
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
