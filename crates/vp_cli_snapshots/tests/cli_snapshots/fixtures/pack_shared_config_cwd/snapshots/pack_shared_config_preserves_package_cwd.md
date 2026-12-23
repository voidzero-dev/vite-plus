# pack_shared_config_preserves_package_cwd

## `vp pack --logLevel silent`

Read the parent config from the package directory. The declared entry and output paths stay relative to the package.

```
config cwd: <workspace>/packages/lib
ℹ Build start
```

## `vpt print-file dist/index.mjs`

```
// src/index.js
const source = "package source";
export { source };
```

## `vpt stat-file ../../dist ../../configured-root/dist`

```
../../dist: missing
../../configured-root/dist: missing
```
