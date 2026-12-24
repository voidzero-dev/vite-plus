# install_children_use_system_npm

The directory of the system npm and the managed Node.js each contain node, npm, and npx. Each fake tool prints which one it is, and the install command of a fake package manager runs node, npm, npx, and a tool that only the managed Node.js bundles, as a lifecycle script does.

## `vpt mkdir -p $VP_HOME/js_runtime/node`


## `vpt cp -r managed-node $VP_HOME/js_runtime/node/22.23.4`


## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY`


## `vpt cp -r managed-pnpm $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install`

The project pins npm. The scripts get the selected Node.js and the system npm that runs them.

```
VITE+ - The Unified Toolchain for the Web

node selected by the project
system npm, running on: node selected by the project
system npx, running on: node selected by the project
other tool bundled with the selected node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp dlx tool`

vp dlx prepares the same PATH.

```
node selected by the project
system npm, running on: node selected by the project
system npx, running on: node selected by the project
other tool bundled with the selected node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install`

Without a system npm, the bundled npm runs.

```
VITE+ - The Unified Toolchain for the Web

node selected by the project
npm bundled with the selected node
npx bundled with the selected node
other tool bundled with the selected node
```

## `vpt json-edit package.json packageManager pnpm@10.18.0`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install`

The scripts that a managed pnpm runs get the system npm too.

```
VITE+ - The Unified Toolchain for the Web

node selected by the project
system npm, running on: node selected by the project
system npx, running on: node selected by the project
other tool bundled with the selected node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp install`

Without a system npm, they get the bundled npm.

```
VITE+ - The Unified Toolchain for the Web

node selected by the project
npm bundled with the selected node
npx bundled with the selected node
other tool bundled with the selected node
```
