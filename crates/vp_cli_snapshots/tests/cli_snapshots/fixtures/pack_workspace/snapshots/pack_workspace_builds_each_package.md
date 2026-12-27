# pack_workspace_builds_each_package

The pack.workspace glob expands into one build per package; the entry-less root is skipped.

## `vp pack`

builds every workspace package


## `vpt list-dir packages/a/dist`

package a is built

```
index.mjs
```

## `vpt stat-file packages/b/dist/index.mjs --assert file`

package b is built


## `vpt stat-file packages/c/lib/main.mjs --assert file`

package c is built with the entry and outDir from its own pack block


## `vpt stat-file packages/d/dist/main.mjs --assert file`

package d is built with the entry of its esm format


## `vpt stat-file packages/e/dist/main.mjs --assert file`

package e is built with the entry from its config function


## `vpt stat-file dist --assert missing`

the entry-less root is not built

