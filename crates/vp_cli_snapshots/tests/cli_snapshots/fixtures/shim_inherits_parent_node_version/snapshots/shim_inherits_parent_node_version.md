# shim_inherits_parent_node_version

## `vp env exec node -p 'process.version === `v20.20.2`'`

Root: uses .node-version directly. Snapshots mask versions, so compare first.

```
true
```

## `cd packages/app && vp env exec node -p 'process.version === `v20.20.2`'`

Sub-package: inherits parent .node-version

```
true
```

## `vpt stat-file packages/app/.node-version --assert-not file`

Verify no .node-version created in sub-package

```
packages/app/.node-version: missing
```
