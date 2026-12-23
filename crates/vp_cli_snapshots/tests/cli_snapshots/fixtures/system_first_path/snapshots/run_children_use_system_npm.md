# run_children_use_system_npm

The project selects Node.js 22.23.4, which bundles npm 10.9.9. The directory of the system npm also contains node and npx. Each fake tool there prints which one it is.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY`


## `vpt cp -r managed-pnpm $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm`


## `vp env off npm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp run tools`

The project pins npm. The script gets the selected Node.js and the system npm.

```
VITE+ - The Unified Toolchain for the Web

$ node -p "'node selected by the project'" ⊘ cache disabled
node selected by the project

$ npm run ⊘ cache disabled
system npm, running on: node selected by the project

$ npx --version ⊘ cache disabled
system npx, running on: node selected by the project

---
vp run: 3/3 successful. (Run `vp run --last-details` for full details)
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp exec sh -c 'npm run; npx --version'`

vp exec prepares the same PATH.

```
VITE+ - The Unified Toolchain for the Web

system npm, running on: node selected by the project
system npx, running on: node selected by the project
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp run nested`

A script that starts vp again gets the same npm.

```
VITE+ - The Unified Toolchain for the Web

$ vp exec npm run ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

system npm, running on: node selected by the project
```

## `vpt json-edit package.json packageManager pnpm@10.18.0`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp run tools`

The scripts of a project that uses pnpm get the system npm too.

```
VITE+ - The Unified Toolchain for the Web

$ node -p "'node selected by the project'" ⊘ cache disabled
node selected by the project

$ npm run ⊘ cache disabled
system npm, running on: node selected by the project

$ npx --version ⊘ cache disabled
system npx, running on: node selected by the project

---
vp run: 3/3 successful. (Run `vp run --last-details` for full details)
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp run npm-version`

Without a system npm, the bundled npm runs.

```
VITE+ - The Unified Toolchain for the Web

$ npm --version ⊘ cache disabled
10.9.9
```
