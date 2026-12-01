# env_clean_removes_interrupted_node_downloads

A Node.js install killed mid-download leaves its staging directory behind, and older releases left unnamed `.tmp*` directories. Clean removes both.

## `vpt write-file $VP_HOME/js_runtime/.tmpAbC123/node-v24.22.1-linux-x64.tar.gz partial`


## `vpt write-file $VP_HOME/js_runtime/node/.24.22.1.staging/node-v24.22.1-linux-x64.tar.gz partial`


## `vp env clean node`

removes both abandoned downloads

```
VITE+ - The Unified Toolchain for the Web

✓ Removed 0 Node.js runtimes
✓ Removed 2 interrupted Node.js downloads
```

## `vpt stat-file $VP_HOME/js_runtime/.tmpAbC123 $VP_HOME/js_runtime/node/.24.22.1.staging`

neither staging directory remains

```
<home>/.vite-plus/js_runtime/.tmpAbC123: missing
<home>/.vite-plus/js_runtime/node/.24.22.1.staging: missing
```
