# command_pack_run_package_typescript_tsc

The workspace root uses TypeScript 7.1 while a package keeps TypeScript 6 with the tsc generator. A `vp pack` script under `vp run` from the root uses the package's classic compiler.

## `vpt json-edit package.json devDependencies.typescript 7.1.0-beta`


## `vpt json-edit packages/model/package.json devDependencies.typescript 6.0.3`


## `vpt replace-file-content packages/model/vite.config.ts tsgo tsc`


## `vp install --ignore-scripts`


## `node check-compilers.mjs`

```
Root compiler: typescript@7.1.0-beta
Package compiler: typescript@6.0.3
```

## `vp run --filter model build`

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp pack ⊘ cache disabled
ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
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
