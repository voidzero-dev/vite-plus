# command_env_doctor_npm_copy

Installs a tool with `vp install -g`, then a newer version with `npm install -g`.

## `vpt write-file .node-version 22.23.4`


## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vp install -g semver@7.7.1`


## `npm install -g semver@7.7.2`


## `vp env doctor node`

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
  ⚠ Vite+ has semver 7.7.1, but <npm-prefix>/lib/node_modules has 7.7.2
  note: To update Vite+'s copy, see https://viteplus.dev/guide/package-management/global-packages#tools-that-update-themselves

⚠ Some warnings found.
```

## `vp install -g semver@7.7.2`


## `vp env doctor node`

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

✓ All checks passed
```
