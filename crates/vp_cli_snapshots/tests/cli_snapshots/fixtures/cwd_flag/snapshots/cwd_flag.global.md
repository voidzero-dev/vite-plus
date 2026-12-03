# cwd_flag

The global -C flag runs any command as if vp was started in the directory:
pack and run behave byte-identically to the cd forms, a missing directory
errors, and the positional keeps upstream tsdown entry semantics
(rfcs/cwd-flag.md).

## `vp -C packages/hello pack`

-C packs the package from the workspace root

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ Build start
ℹ dist/index.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt list-dir packages/hello/dist`

output lands in the target package

```
index.mjs
```

## `vpt rm -rf packages/hello/dist`

reset so both forms produce identical output

```
```

## `cd packages/hello && vp pack`

the cd form is equivalent

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ Build start
ℹ dist/index.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vp -C packages/hello run where`

-C applies to vp run as well

```
VITE+ - The Unified Toolchain for the Web

~/packages/hello$ node -e "console.log('cwd base: ' + require('node:path').basename(process.cwd()))" ⊘ cache disabled
cwd base: hello
```

## `cd packages/hello && vp run where`

equivalent cd form for run

```
VITE+ - The Unified Toolchain for the Web

~/packages/hello$ node -e "console.log('cwd base: ' + require('node:path').basename(process.cwd()))" ⊘ cache disabled
cwd base: hello
```

## `vpr -C packages/hello where`

vpr -C <dir> <task> consumes the flag and runs the task in <dir> (global vpr shim and local bin/vpr)

```
~/packages/hello$ node -e "console.log('cwd base: ' + require('node:path').basename(process.cwd()))" ⊘ cache disabled
cwd base: hello
```

## `cd packages/hello && vpr where`

equivalent cd form for vpr

```
~/packages/hello$ node -e "console.log('cwd base: ' + require('node:path').basename(process.cwd()))" ⊘ cache disabled
cwd base: hello
```

## `vpr -C`

bare vpr -C reports the missing directory argument instead of running a task named -C

**Exit code:** 1

```
-C requires a directory argument
```

## `vp -C packages/missing build`

missing directory errors

**Exit code:** 1

```
directory not found: packages/missing
```

## `vp pack packages/hello`

positional stays a tsdown entry resolved from the invocation directory

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: packages/hello
ℹ Build start
ℹ dist/hello.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt list-dir dist`

upstream semantics: output lands at the invocation directory

```
hello.mjs
```

## `vp run where:hello`

a script whose command starts with vp -C runs verbatim and honors the directory

```
VITE+ - The Unified Toolchain for the Web

$ vp -C packages/hello run where ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

~/packages/hello$ node -e "console.log('cwd base: ' + require('node:path').basename(process.cwd()))" ⊘ cache disabled
cwd base: hello
```

## `vp run version:chdir`

a script with --version after -C runs verbatim, so vp prints versions like a direct invocation

```
VITE+ - The Unified Toolchain for the Web

$ vp -C packages/hello --version ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

vp <version>

Local vite-plus:
  vite-plus  <version>

Tools:
  vite      <version>
  rolldown  <version>
  vitest    <version>
  oxfmt     <version>
  oxlint    <version>
  tsrs      <version>
  tsdown    <version>
  varlock   <version>

Environment:
  Package manager  Not found
  Node.js          <version>
```

## `vp run help:chdir`

a script with only -C runs in a child vp, which shows help like a direct invocation


## `vp run build:missing`

a script with a missing -C directory runs in a child vp, which reports it like a direct invocation

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

$ vp -C packages/missing build ⊘ cache disabled
directory not found: packages/missing
```
