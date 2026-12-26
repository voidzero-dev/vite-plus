# pack_workspace_member_package

A member package without its own vite.config.ts reads the shared root config and builds only itself with the root pack block.

## `cd packages/a && vp pack`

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

