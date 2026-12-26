# env_default_system_output

The output of the commands that read the default `system`.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default node@System`

The value is not case-sensitive.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system (currently <version>)
```

## `vpt print-file $VP_HOME/config.json`

The config stores the value, not a version.

```
{
  "defaultNodeVersion": "system",
  "packageManagerShimModes": {
    "bun": "managed",
    "npm": "managed",
    "pnpm": "managed",
    "yarn": "managed"
  }
}
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default node`

The default shows the Node.js that it selects.

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  Currently resolves to: <version> (<workspace>/system-bin/node)
  Set via: <home>/.vite-plus/config.json
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env current node`

The source is PATH, and the mode stays managed.

```
VITE+ - The Unified Toolchain for the Web

Node.js:
  Version    20.20.2
  Source     system PATH
  Bin Path   <workspace>/system-bin/node
  Installed  true
  Mode       managed
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env which node`

The path of node.

```
VITE+ - The Unified Toolchain for the Web

<workspace>/system-bin/node
  Version:    20.20.2
  Source:     system PATH
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env which npm`

The path of the npm that comes with it.

```
VITE+ - The Unified Toolchain for the Web

<workspace>/system-bin/npm
  Version:    20.20.2
  Source:     system PATH
```

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`

source the env file so the output has no platform-specific IDE guidance


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} NVM_DIR=/nvm vp env doctor node`

The doctor checks the system Node.js. It does not warn about nvm, because the default can use its Node.js.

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
    Source            system PATH
    Version           <version>
  ✓ Node binary       <workspace>/system-bin/node

✓ All checks passed
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env pin`

An unpinned directory shows the default.

```
VITE+ - The Unified Toolchain for the Web

No version pinned.
  Using default: system (from <home>/.vite-plus/config.json)

No package manager pinned.
```

## `vpt write-file $VP_HOME/cache/system-node `

This file prevents the link to node.


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_SHELL=bash vp env print node`

Without the link, the command prints the directory of the system Node.js.

```
VITE+ - The Unified Toolchain for the Web

warn: Failed to create a link to node: Not a directory (os error 20). All tools in <workspace>/system-bin come before the Vite+ shims.
# Add to your shell to use this environment for this session:
export PATH="<workspace>/system-bin:$PATH"
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env off node`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`

System-first mode uses the system Node.js in pinned projects too.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system (currently <version>)
note: System-first mode uses the system Node.js in pinned projects too. Run `vp env on node` to use managed versions there.
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default --unset node`

The default is removed as any other.

```
VITE+ - The Unified Toolchain for the Web

Cleared selected environment defaults.
```
