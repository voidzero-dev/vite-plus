# node_shim_children_use_system_npm

The directory of the system npm and the managed Node.js each contain node, npm, and npx. Each fake tool prints which one it is, and the managed node runs its arguments as a child process.

## `vpt mkdir -p $VP_HOME/js_runtime/node`


## `vpt cp -r managed-node $VP_HOME/js_runtime/node/22.23.4`


## `vpt mkdir -p $VP_HOME/package_manager/npm/.cache-v1/10.5.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pinned-npm $VP_HOME/package_manager/npm/.cache-v1/10.5.0/$VPT_REGISTRY_KEY/npm`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node sh -c 'node; npm run; npx tool; bundled-tool'`

Children of the node shim get the selected Node.js, the system npm, and the other tools of the managed Node.js.

```
node selected by the project
system npm, running on: node selected by the project
system npx, running on: node selected by the project
tool that only the managed node directory has
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node sh -c '$VP_HOME/bin/node npm run'`

A child that starts the shim again gets the same tools.

```
system npm, running on: node selected by the project
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node npm run`

Without a system npm, the bundled npm runs.

```
npm bundled with the selected node
```

## `vpt json-edit package.json packageManager npm@10.5.0`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node sh -c 'node; npm run; npx tool; bundled-tool'`

The system npm also wins over the npm that the project pins.

```
node selected by the project
system npm, running on: node selected by the project
system npx, running on: node selected by the project
tool that only the managed node directory has
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node sh -c '$VP_HOME/bin/node npm run'`

The nested shim gets the same tools here too.

```
system npm, running on: node selected by the project
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin node npm run`

Without a system npm, the pinned npm runs.

```
npm pinned by the project
```
