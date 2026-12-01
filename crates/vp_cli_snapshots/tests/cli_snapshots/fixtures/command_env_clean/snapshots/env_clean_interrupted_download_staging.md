# env_clean_interrupted_download_staging

Staging directories left by installs killed with SIGTERM/SIGKILL are reclaimed by vp env clean; an empty legacy staging directory cannot be attributed to a version and is kept (#3626).

## `vpt mkdir -p $VP_HOME/js_runtime/.tmpAIgHeO`


## `vpt write-file $VP_HOME/js_runtime/.tmpAIgHeO/node-v24.22.1-linux-x64.tar.gz 'partial archive'`


## `vpt mkdir -p $VP_HOME/js_runtime/.tmp-node-26.12.1-qZ9wXe`


## `vpt write-file $VP_HOME/js_runtime/.tmp-node-26.12.1-qZ9wXe/node-v26.12.1-linux-x64.tar.gz 'partial archive'`


## `vpt mkdir $VP_HOME/js_runtime/.tmpEMPTY`


## `vp env clean node`

interrupted download leftovers are removed, and reported separately from removed runtimes

```
VITE+ - The Unified Toolchain for the Web

✓ Removed 0 Node.js runtimes
✓ Removed 2 interrupted downloads
```

## `vpt stat-file $VP_HOME/js_runtime/.tmpAIgHeO --assert missing`

```
<home>/.vite-plus/js_runtime/.tmpAIgHeO: missing
```

## `vpt stat-file $VP_HOME/js_runtime/.tmp-node-26.12.1-qZ9wXe --assert missing`

```
<home>/.vite-plus/js_runtime/.tmp-node-26.12.1-qZ9wXe: missing
```

## `vpt stat-file $VP_HOME/js_runtime/.tmpEMPTY --assert dir`

```
<home>/.vite-plus/js_runtime/.tmpEMPTY: dir
```
