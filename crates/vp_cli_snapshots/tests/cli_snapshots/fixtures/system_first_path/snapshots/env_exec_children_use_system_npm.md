# env_exec_children_use_system_npm

The project selects pnpm. The directory of the system npm and the managed Node.js each contain node, npm, and npx. Each fake tool prints which one it is.

## `vpt mkdir -p $VP_HOME/js_runtime/node`


## `vpt cp -r managed-node $VP_HOME/js_runtime/node/22.23.4`


## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY`


## `vpt cp -r managed-pnpm $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm`


## `vpt mkdir -p $VP_HOME/package_manager/npm/.cache-v1/10.5.0/$VPT_REGISTRY_KEY`


## `vpt cp -r managed-npm $VP_HOME/package_manager/npm/.cache-v1/10.5.0/$VPT_REGISTRY_KEY/npm`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 sh -c 'node; npm run; npx tool; pnpm run'`

Child processes get the selected Node.js, the system npm, and the pnpm of the project.

```
node selected with --node
system npm, running on: node selected with --node
system npx, running on: node selected with --node
managed pnpm, running on: node selected with --node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 npm run`

The command itself can be the system npm.

```
system npm, running on: node selected with --node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 bundled-tool`

The other tools of the selected Node.js stay available.

```
other tool bundled with the selected node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 --npm 10.5.0 sh -c 'node; npm run; npx tool'`

An explicit npm wins over the system npm.

```
node selected with --node
npm selected with --npm
npx selected with --npm
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 --package-manager pnpm@10.18.0 sh -c 'node; npm run; pnpm run'`

An explicit pnpm does not replace the system npm.

```
node selected with --node
system npm, running on: node selected with --node
managed pnpm, running on: node selected with --node
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 npm run`

Without a system npm, the bundled npm runs.

```
npm bundled with the selected node
```

## `vp env off pnpm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 sh -c 'node; npm run; npx tool; pnpm run'`

pnpm can come from the system too.

```
node selected with --node
system npm, running on: node selected with --node
system npx, running on: node selected with --node
system pnpm, running on: node selected with --node
```

## `vpt write-file package.json {}`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 sh -c 'node; npm run; npx tool'`

A project without a package manager gets the system npm.

```
node selected with --node
system npm, running on: node selected with --node
system npx, running on: node selected with --node
```
