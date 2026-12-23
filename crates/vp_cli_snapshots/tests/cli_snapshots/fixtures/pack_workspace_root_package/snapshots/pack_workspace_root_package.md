# pack_workspace_root_package

A workspace glob that selects the root package builds it with the root pack block once, so each plugin runs once.

## `vp pack`

builds the root package and package a


## `vpt print-file dist/index.mjs`

the transform runs once for the root package

```
// src/index.ts
const value = "original-suffix";
export { value };
```

## `vpt print-file packages/a/dist/index.mjs`

the transform runs once for package a

```
// src/index.ts
const value = "original-suffix";
export { value };
```
