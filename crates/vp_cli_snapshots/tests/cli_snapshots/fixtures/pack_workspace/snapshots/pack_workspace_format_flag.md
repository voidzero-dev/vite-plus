# pack_workspace_format_flag

--format selects formats and keeps their entries from a package pack block.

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
