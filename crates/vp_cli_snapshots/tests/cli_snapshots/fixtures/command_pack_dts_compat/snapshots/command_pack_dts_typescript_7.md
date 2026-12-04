# command_pack_dts_typescript_7

The packed CLI generates inferred declarations with stable TypeScript 7.0.2 and automatic generator selection.

## `vp install --ignore-scripts`


## `vp pack`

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
