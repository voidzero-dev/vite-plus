# command_pack_run_package_typescript_tsgo

The workspace root keeps TypeScript 6 while a package selects tsgo with TypeScript 7.1. A `vp pack` script under `vp run` from the root uses the package's own vite-plus instance and compiler.

## `vp install --ignore-scripts`


## `node check-compilers.mjs`

```
Root compiler: typescript@6.0.3
Package compiler: typescript@7.1.0-beta
```

## `vp run --filter model build`

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp pack ⊘ cache disabled
ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
warn: TypeScript Go is experimental. Some options will be unavailable.
ℹ Emit types with TypeScript Go
ℹ dist/index.mjs    <size> kB │ gzip: <size> kB
ℹ dist/index.d.mts  <size> kB │ gzip: <size> kB
ℹ 2 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt print-file packages/model/dist/index.d.mts`

```
export declare function greet(name: string): {
  message: string;
  length: number;
};
```
