# system_npm_launcher_runs_selected_node

The Bash launcher of the system npm prefers the node beside it. npm must still run on the selected Node.js, which the project requires.

## `vp env default 22.23.4`


## `vp env install 24.22.1`


## `vpt mkdir -p system-node/node_modules`


## `vpt cp $VP_HOME/js_runtime/node/24.22.1/bin/node system-node/node`


## `vpt cp -r $VP_HOME/js_runtime/node/24.22.1/lib/node_modules/npm system-node/node_modules/npm`


## `vpt cp system-node/node_modules/npm/bin/npm system-node/npm`


## `vpt cp system-node/node_modules/npm/bin/npx system-node/npx`


## `vp env off npm`


## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 npm run --silent runtime`

```
system npm on selected Node.js
script on selected Node.js
```

## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp env exec --node 22.23.4 npx -c 'node runtime.mjs'`

```
system npm on selected Node.js
script on selected Node.js
```

## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp exec npm run --silent runtime`

```
VITE+ - The Unified Toolchain for the Web

system npm on selected Node.js
script on selected Node.js
```

## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp run nested`

```
VITE+ - The Unified Toolchain for the Web

$ npm run --silent runtime ⊘ cache disabled
system npm on selected Node.js
script on selected Node.js
```

## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp run nested-vp`

A nested vp keeps the same tools.

```
VITE+ - The Unified Toolchain for the Web

$ vp exec npm run --silent runtime ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

system npm on selected Node.js
script on selected Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-node${PATH_SEPARATOR}${PATH} node child.mjs`

The node shim prepares the same PATH.

```
system npm on selected Node.js
script on selected Node.js
```

## `vpt json-edit package.json packageManager npm@11.19.1`


## `PATH=${workspace}/system-node${PATH_SEPARATOR}${PATH} vp install`

npm runs the prepare script of the project.

```
VITE+ - The Unified Toolchain for the Web

> prepare
> node runtime.mjs

system npm on selected Node.js
script on selected Node.js

up to date, audited 1 package in <duration>

found 0 vulnerabilities
```
