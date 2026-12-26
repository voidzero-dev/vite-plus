# command_env_doctor_npm_copy

A tool that upgrades itself with `npm install -g` updates the copy of npm, but its command keeps running the copy of `vp install -g`. Doctor names both versions and the command that helps.

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`

source the env file so the output has no platform-specific IDE guidance


## `vp install -g testnpm2@1.0.0`


## `vpt json-edit $VP_HOME/packages/testnpm2.json versionSpec null`


## `npm install -g testnpm2@1.0.1`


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
  note: Run 'vp update -g --latest testnpm2' to update Vite+'s copy.

⚠ Some warnings found.
```

## `vp update -g --latest testnpm2`

```
info: Updating 1 global package with Node.js <version>
 Updated testnpm2 to 1.0.1
```

## `vp env doctor node`

no warning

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
