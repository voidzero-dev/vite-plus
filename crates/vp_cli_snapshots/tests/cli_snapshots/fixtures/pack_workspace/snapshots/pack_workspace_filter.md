# pack_workspace_filter

--filter picks a single workspace package by its package name.

## `vp pack --filter a`

builds only package a

```
ℹ [a] entry: src/index.ts
ℹ Build start
ℹ [a] dist/index.mjs  <size> kB │ gzip: <size> kB
ℹ [a] 1 files, total: <size> kB
✔ [a] Build complete in <duration>
```

## `vpt list-dir packages/a/dist`

package a is built

```
index.mjs
```

## `vpt stat-file packages/b/dist --assert missing`

package b is not built


## `vp pack --filter d`

builds only package d, which sets its entry for the esm format

```
ℹ [d] entry: src/main.ts
ℹ Build start
ℹ [d] dist/main.mjs  <size> kB │ gzip: <size> kB
ℹ [d] 1 files, total: <size> kB
✔ [d] Build complete in <duration>
```

## `vpt list-dir packages/d/dist`

package d is built

```
main.mjs
```
