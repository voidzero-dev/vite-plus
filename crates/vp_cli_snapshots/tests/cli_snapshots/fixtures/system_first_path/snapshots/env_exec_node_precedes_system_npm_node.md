# env_exec_node_precedes_system_npm_node

The directory of the system npm and the managed Node.js each contain node, npm, and npx. Each fake tool prints which one it is.

## `vpt mkdir -p $VP_HOME/js_runtime/node`


## `vpt cp -r managed-node $VP_HOME/js_runtime/node/22.23.4`


## `vp env off npm`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 node`

The selected Node.js runs, not the one beside the system npm.

```
node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 npm run`

The system npm runs on the selected Node.js.

```
system npm, running on: node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 npx tool`

npx follows the system npm.

```
system npx, running on: node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 sh -c 'node; npm run'`

Child processes get the same tools.

```
node selected with --node
system npm, running on: node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 vp install`

A nested vp selects the same tools.

```
VITE+ - The Unified Toolchain for the Web

system npm, running on: node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_NODE_VERSION=22.23.4 sh -c 'eval "$(vp env print)" && node && npm run'`

The printed PATH selects the same tools.

```
node selected with --node
system npm, running on: node selected with --node
```

## `vpt rm -rf $VP_HOME/js_runtime/node/22.23.4/binary-only`


## `vpt write-file $VP_HOME/js_runtime/node/22.23.4/binary-only `


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 node`

Without the directory for the link, the selected Node.js still runs.

```
node selected with --node
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 npm run`

So does the system npm.

```
system npm, running on: node selected with --node
```
