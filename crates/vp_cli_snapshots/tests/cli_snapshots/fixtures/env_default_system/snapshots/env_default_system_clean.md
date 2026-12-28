# env_default_system_clean

The default `system` is not a version that `vp env clean` can keep. It keeps the versions that global packages and the global CLI run on.

## `vpt mkdir -p $VP_HOME/js_runtime/node/18.20.8 $VP_HOME/js_runtime/node/20.20.2 $VP_HOME/js_runtime/node/21.7.3`


## `vpt write-file $VP_HOME/js_runtime/node/22.23.4/bin/node `

The global CLI supports this version and the next one. The file has another name on Windows.


## `vpt write-file $VP_HOME/js_runtime/node/22.23.4/node.exe `


## `vpt write-file $VP_HOME/js_runtime/node/24.24.0/bin/node `

Without a release index, the global CLI runs on the highest version.


## `vpt write-file $VP_HOME/js_runtime/node/24.24.0/node.exe `


## `vpt write-file $VP_HOME/packages/tool.json '{ "name": "tool", "version": "1.0.0", "platform": { "node": "18.20.8" }, "bins": ["tool"], "manager": "npm", "installedAt": "2026-01-01T00:00:00Z" }'`

A global package runs on the Node.js version of its installation.


## `vp env default system`


## `cd pinned && vp env clean node`

The pinned version stays.

```
VITE+ - The Unified Toolchain for the Web

✓ Removed 2 Node.js runtimes
```

## `vpt stat-file $VP_HOME/js_runtime/node/18.20.8 $VP_HOME/js_runtime/node/20.20.2 $VP_HOME/js_runtime/node/21.7.3 $VP_HOME/js_runtime/node/22.23.4 $VP_HOME/js_runtime/node/24.24.0`

Only the unused versions, the third one and the fourth one, are gone.

```
<home>/.vite-plus/js_runtime/node/<version>: dir
<home>/.vite-plus/js_runtime/node/<version>: dir
<home>/.vite-plus/js_runtime/node/<version>: missing
<home>/.vite-plus/js_runtime/node/<version>: missing
<home>/.vite-plus/js_runtime/node/<version>: dir
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/fake-bin${PATH_SEPARATOR}${PATH} vp env clean node`

Without a pin, the system Node.js is current, so the command does not look for the latest LTS.

```
VITE+ - The Unified Toolchain for the Web

✓ Removed 1 Node.js runtime
```

## `vpt stat-file $VP_HOME/js_runtime/node/18.20.8 $VP_HOME/js_runtime/node/20.20.2 $VP_HOME/js_runtime/node/24.24.0`

The global package and the global CLI keep their versions.

```
<home>/.vite-plus/js_runtime/node/<version>: dir
<home>/.vite-plus/js_runtime/node/<version>: missing
<home>/.vite-plus/js_runtime/node/<version>: dir
```
