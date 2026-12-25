# env_default_system_clean

The default `system` protects no managed version, and `vp env clean` does not try to resolve it.

## `vpt mkdir -p $VP_HOME/js_runtime/node/18.20.8 $VP_HOME/js_runtime/node/20.20.2`


## `vp env default system`


## `cd pinned && vp env clean node`

The pinned version stays.

```
VITE+ - The Unified Toolchain for the Web

✓ Removed 1 Node.js runtime
```

## `vpt stat-file $VP_HOME/js_runtime/node/18.20.8 $VP_HOME/js_runtime/node/20.20.2`

Only the unused version is gone.

```
<home>/.vite-plus/js_runtime/node/<version>: missing
<home>/.vite-plus/js_runtime/node/<version>: dir
```
