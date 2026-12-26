# command_env_doctor_npm_copy_workspace

A workspace member installs the newer copy with a custom `NPM_CONFIG_PREFIX`. Doctor runs in the workspace root and in the member.

## `vpt write-file .node-version 22.23.4`


## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vpt write-file package.json '{"name":"ws","private":true,"workspaces":["packages/*"]}'`


## `vpt mkdir -p packages/app`


## `vpt write-file packages/app/package.json '{"name":"app","version":"1.0.0"}'`


## `vp install -g testnpm2@1.0.0`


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
  note: Run 'vp update -g "testnpm2@1.0.1"' to update Vite+'s copy. This pins the exact version.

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
  note: Run 'vp update -g "testnpm2@1.0.1"' to update Vite+'s copy. This pins the exact version.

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
