# pack_workspace_format_flag

--format selects formats and keeps their settings from a package pack block. CLI flags take precedence over those settings.

## `vp pack --format esm`

builds every workspace package as esm


## `vpt stat-file packages/a/dist/index.mjs --assert file`

package a is built


## `vpt stat-file packages/d/dist/main.mjs --assert file`

package d is built with the entry of its esm format


## `vp pack --filter d --format esm`

builds only package d as esm

```
ℹ [d] entry: src/main.ts
ℹ Build start
ℹ Cleaning <n> files
ℹ [d] dist/main.mjs  <size> kB │ gzip: <size> kB
ℹ [d] 1 files, total: <size> kB
✔ [d] Build complete in <duration>
```

## `cd packages/d && vp pack --format esm`

builds package d as esm from its own directory

```
ℹ entry: src/main.ts
ℹ Build start
ℹ Cleaning <n> files
ℹ dist/main.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vp pack src/cli.ts --filter d --format esm`

the file on the command line takes precedence over the esm entry of package d

```
ℹ [d] entry: src/cli.ts
ℹ Build start
ℹ Cleaning <n> files
ℹ [d] dist/cli.mjs  <size> kB │ gzip: <size> kB
ℹ [d] 1 files, total: <size> kB
✔ [d] Build complete in <duration>
```

## `vpt print-file packages/d/dist/cli.mjs`

the output has the export of src/cli.ts

```
// src/cli.ts
const cli = "cli";
export { cli };
```

## `cd packages/d && vp pack src/cli.ts --format esm --out-dir staging`

--out-dir takes precedence over the outDir of the esm format

```
ℹ entry: src/cli.ts
ℹ Build start
ℹ staging/cli.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt stat-file packages/d/staging/cli.mjs --assert file`

the output is in the --out-dir directory

