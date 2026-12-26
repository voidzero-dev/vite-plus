# command_env_doctor_npm_copy_workspace

A workspace member installs the newer version with a custom `NPM_CONFIG_PREFIX`. Doctor runs in the workspace root and in the member.

## `vpt write-file .node-version 22.23.4`


## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vpt write-file package.json '{"name":"ws","private":true,"workspaces":["packages/*"]}'`


## `vpt mkdir -p packages/app`


## `vpt write-file packages/app/package.json '{"name":"app","version":"1.0.0"}'`


## `vp install -g semver@7.7.1`


## `cd packages/app && NPM_CONFIG_PREFIX=${HOME}/custom-prefix npm install -g semver@7.7.2`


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
  ⚠ Vite+ has semver 7.7.1, but ~/custom-prefix/lib/node_modules has 7.7.2
  note: To update Vite+'s copy, see https://viteplus.dev/guide/package-management/global-packages#tools-that-update-themselves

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
  ⚠ Vite+ has semver 7.7.1, but ~/custom-prefix/lib/node_modules has 7.7.2
  note: To update Vite+'s copy, see https://viteplus.dev/guide/package-management/global-packages#tools-that-update-themselves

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
