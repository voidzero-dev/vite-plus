# command_env_doctor_npm_copy_pinned

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vp install -g yocto-queue@0.1.0`


## `vp install -g testnpm2@1.0.0`


## `vpt json-edit $VP_HOME/packages/testnpm2.json versionSpec null`


## `npm install -g yocto-queue@1.0.0 testnpm2@1.0.1`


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
    Source            lts
    Version           26.15.1
  ✓ Node binary       installed

Global Packages
  ⚠ Vite+ has testnpm2 1.0.0, but npm installed 1.0.1
  ⚠ Vite+ has yocto-queue 0.1.0, but npm installed 1.0.0
  note: Run 'vp update -g --latest testnpm2' to update Vite+'s copy.
  note: Run 'vp update -g yocto-queue@1.0.0' to update Vite+'s copy. This pins the exact version.

⚠ Some warnings found.
```

## `vp update -g --latest testnpm2`

```
info: Updating 1 global package with Node.js <version>
 Updated testnpm2 to 1.0.1
```

## `vp update -g yocto-queue@1.0.0`

```
info: Updating 1 global package with Node.js <version>
 Updated yocto-queue to 1.0.0
```

## `vpt grep-file $VP_HOME/packages/yocto-queue.json '"versionSpec": "1.0.0"'`

```
<home>/.vite-plus/packages/yocto-queue.json: found "\"versionSpec\": \"1.0.0\""
```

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
    Source            lts
    Version           26.15.1
  ✓ Node binary       installed

✓ All checks passed
```
