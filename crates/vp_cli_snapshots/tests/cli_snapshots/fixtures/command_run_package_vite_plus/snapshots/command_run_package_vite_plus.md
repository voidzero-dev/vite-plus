# command_run_package_vite_plus

The workspace root keeps TypeScript 6 while the model package declares TypeScript 7.1,
so pnpm installs a separate vite-plus instance for the package. `vp run` from the root
runs the package's built-ins with that instance: its Vite matches the one the package's
config imports, and `vp pack` loads its compiler for tsgo declarations.

## `vp install --ignore-scripts`


## `node check-installations.mjs`

```
The model package has its own vite-plus: true
```

## `vp run --cache --filter model test`

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp test
Server uses this package's Vite: true

 RUN  <version> <workspace>/packages/model

 ✓ src/index.test.ts (1 test) <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vp run --cache --filter model test`

the package's own vp keeps the built-in cache config

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp test ◉ cache hit, replaying
Server uses this package's Vite: true

 RUN  <version> <workspace>/packages/model

 ✓ src/index.test.ts (1 test) <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)

---
vp run: cache hit, <duration> saved.
```

## `vp run --filter model build`

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp build ⊘ cache disabled
Build uses this package's Vite: true
✓ 5 modules transformed.
computing gzip size...
dist/index.html                <size> kB │ gzip: <size> kB
dist/assets/index-<hash>.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vp run build:model`

a root script that builds the package with `-C`

```
VITE+ - The Unified Toolchain for the Web

$ vp -C packages/model build ⊘ cache disabled
Build uses this package's Vite: true
✓ 5 modules transformed.
computing gzip size...
dist/index.html                <size> kB │ gzip: <size> kB
dist/assets/index-<hash>.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vp run --filter model pack`

```
VITE+ - The Unified Toolchain for the Web

~/packages/model$ vp pack ⊘ cache disabled
ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
ℹ Cleaning <n> files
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
