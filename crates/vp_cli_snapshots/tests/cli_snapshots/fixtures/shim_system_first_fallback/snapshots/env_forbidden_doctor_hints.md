# env_forbidden_doctor_hints

With VP_ENV_FORBIDDEN=1, the hints of `vp env doctor` do not suggest `vp env on` or promise managed Node.js.

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env doctor node`

In managed mode, the pinned version is not installed.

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
    Version           20.20.2
  ⚠ Node binary       not installed
  note: VP_ENV_FORBIDDEN=1 prevents the download of this version.

⚠ Some warnings found.
```

## `vp env off node`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env doctor node`

In system-first mode, PATH has no Node.js.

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
  ✓ Node.js           system-first mode
  ⚠ System Node.js    not found
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ node              ~/.vite-plus/fallback-bin/node (vp shim)

Node.js Resolution
    Directory         <workspace>
  ⚠ System Node.js    not found in PATH
  note: Install Node.js.

⚠ Some warnings found.
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env doctor node`

Without the variable, the hints suggest managed Node.js.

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
  ✓ Node.js           system-first mode
  ⚠ System Node.js    not found (will fall back to managed)
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ node              ~/.vite-plus/fallback-bin/node (vp shim)

Node.js Resolution
    Directory         <workspace>
  ⚠ System Node.js    not found in PATH
  note: Install Node.js or run 'vp env on' to use managed Node.js.

⚠ Some warnings found.
```
