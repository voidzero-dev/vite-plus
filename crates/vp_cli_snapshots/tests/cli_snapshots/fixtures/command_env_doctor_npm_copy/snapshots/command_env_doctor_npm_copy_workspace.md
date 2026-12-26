# command_env_doctor_npm_copy_workspace

Doctor finds a newer copy installed to a custom npm prefix from both a workspace root and a workspace member, and skips the check for scope pnpm.

## `vpt write-file .node-version 22.23.4`


## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vpt write-file package.json '{"name":"ws","private":true,"workspaces":["packages/*"]}'`


## `vpt mkdir -p packages/app`


## `vpt write-file packages/app/package.json '{"name":"app","version":"1.0.0"}'`


## `vpt mkdir -p $HOME/custom-prefix`


## `vp install -g testnpm2@1.0.0`


## `vpt json-edit $VP_HOME/packages/testnpm2.json versionSpec null`


## `cd packages/app && NPM_CONFIG_PREFIX=${HOME}/custom-prefix npm install -g testnpm2@1.0.1`


## `NPM_CONFIG_PREFIX=${HOME}/custom-prefix vp env doctor node`

```
VITE+ - The Unified Toolchain for the Web

Installation
  ✓ Bin dir           ~/.vite-plus/bin
  ✓ Data dir          ~/.vite-plus
  ✓ Cache dir         ~/.vite-plus/cache
  ✓ Config dir        ~/.vite-plus
  ✓ State dir         ~/.vite-plus
  ✓ Shims             node

Configuration
  ✓ Node.js           managed mode
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ node              ~/.vite-plus/bin/node (vp shim)

Node.js Resolution
    Directory         <workspace>
    Source            <workspace>/.node-version
    Version           22.23.4
  ✓ Node binary       installed

Global Packages
  ⚠ Vite+ has testnpm2 1.0.0, but ~/custom-prefix/lib/node_modules has 1.0.1
  note: Run 'vp update -g --latest testnpm2' to move Vite+'s copy to the latest release.

⚠ Some warnings found.
```

## `cd packages/app && NPM_CONFIG_PREFIX=${HOME}/custom-prefix vp env doctor node`

```
VITE+ - The Unified Toolchain for the Web

Installation
  ✓ Bin dir           ~/.vite-plus/bin
  ✓ Data dir          ~/.vite-plus
  ✓ Cache dir         ~/.vite-plus/cache
  ✓ Config dir        ~/.vite-plus
  ✓ State dir         ~/.vite-plus
  ✓ Shims             node

Configuration
  ✓ Node.js           managed mode
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ node              ~/.vite-plus/bin/node (vp shim)

Node.js Resolution
    Directory         <workspace>/packages/app
    Source            <workspace>/.node-version
    Version           22.23.4
  ✓ Node binary       installed

Global Packages
  ⚠ Vite+ has testnpm2 1.0.0, but ~/custom-prefix/lib/node_modules has 1.0.1
  note: Run 'vp update -g --latest testnpm2' to move Vite+'s copy to the latest release.

⚠ Some warnings found.
```

## `NPM_CONFIG_PREFIX=${HOME}/custom-prefix vp env doctor pnpm`

```
VITE+ - The Unified Toolchain for the Web

Installation
  ✓ Bin dir           ~/.vite-plus/bin
  ✓ Data dir          ~/.vite-plus
  ✓ Cache dir         ~/.vite-plus/cache
  ✓ Config dir        ~/.vite-plus
  ✓ State dir         ~/.vite-plus
  ✓ Shims             pnpm, pnpx, pn, pnx

Configuration
  ✓ Package manager   managed mode
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ pnpm              ~/.vite-plus/bin/pnpm (vp shim)
  ✓ pnpx              ~/.vite-plus/bin/pnpx (vp shim)
  ✓ pn                ~/.vite-plus/bin/pn (vp shim)
  ✓ pnx               ~/.vite-plus/bin/pnx (vp shim)

Package Manager Resolution
    Package manager   not selected

✓ All checks passed
```
