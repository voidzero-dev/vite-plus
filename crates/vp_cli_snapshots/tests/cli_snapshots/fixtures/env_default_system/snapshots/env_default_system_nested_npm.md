# env_default_system_nested_npm

The directory of the system Node.js can contain other tools, such as a pnpm. They must not come before the managed shims in scripts.

## `cd pinned && node ../setup-system.cjs`


## `vpt write-file system-bin/pnpm `


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} npm run inner`

A script of npm.

```
npm: the system Node.js
pnpm: the Vite+ shim
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} npm run outer`

A script that runs npm again.

```
npm: the system Node.js
npm: the system Node.js
pnpm: the Vite+ shim
```

## `cd project && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} vp exec node ../run-in-yarn.cjs`

A script of Yarn finds a wrapper before the link to the system Node.js.

```
VITE+ - The Unified Toolchain for the Web

npm: the system Node.js
pnpm: the Vite+ shim
```
