# env_default_system

`vp env default system` uses the system Node.js outside pinned projects, while the managed shims stay first on PATH. The unreachable mirror fails every download.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`

Setting the default downloads nothing.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system (currently <version>)
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} node report-node.cjs parent pinned project project/packages/lib project/node_modules/dependency`

Without a pin, the shim runs the system Node.js. Children select Node.js again: a pin selects managed Node.js, and the `engines.node` of a dependency is no pin.

```
parent: the system Node.js
child in pinned: managed Node.js <version>
child in project: the system Node.js
child in project/packages/lib: managed Node.js <version>
child in project/node_modules/dependency: the system Node.js
```

## `cd pinned && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

The pin wins over the default.

```
node: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_NODE_VERSION=20.20.2 node report-node.cjs`

The session version wins over the default.

```
node: managed Node.js <version>
```

## `cd alias && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} VP_NODE_VERSION=20.20.2 node ../report-node.cjs`

The project declares an invalid version. The session version still applies.

```
node: managed Node.js <version>
```

## `cd alias && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

Without a session version, the shim reports the invalid version.

**Exit code:** 1

```
vp: Failed to resolve Node version: Configuration error: devEngines.runtime.version "lts/*" in <workspace>/alias/package.json is not a valid semver range (see devEngines spec). Use a semver version or range instead, or run `vp env pin lts` in that directory to pin the current LTS version
vp: Run 'vp env doctor' for diagnostics
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} npm project project/packages/lib project/node_modules/dependency`

Without a pin or a default for npm, npm comes with the system Node.js. Its scripts keep that Node.js.

```
npm: the system Node.js
script in project: the system Node.js
script in project/packages/lib: the system Node.js
script in project/node_modules/dependency: the system Node.js
```

## `cd project && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} vp exec node ../report-node.cjs`

vp exec runs on the system Node.js.

```
VITE+ - The Unified Toolchain for the Web

node: the system Node.js
```

## `cd pinned && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} vp exec node ../report-node.cjs`

In a pinned project it runs on managed Node.js.

```
VITE+ - The Unified Toolchain for the Web

node: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env exec npm`

vp env exec selects npm as the shim does.

```
npm: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} node report-commands.cjs`

The inspection commands agree with the shim.

```
vp env current: the system Node.js, source: system PATH
vp env current shows the version of that Node.js: true
vp env which: the system Node.js
```

## `cd pinned && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-commands.cjs`

They report the pin in a pinned project.

```
vp env current: managed Node.js <version>, source: .node-version
vp env current shows the version of that Node.js: true
vp env which: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_DEBUG_SHIM=1 node report-debug.cjs`

The diagnostics of the shim name the system Node.js.

```
VP_ACTIVE_NODE is the version of this Node.js: true
VP_RESOLVE_SOURCE: system PATH
```

## `cd pinned && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} VP_DEBUG_SHIM=1 node ../report-debug.cjs`

They name the pin in a pinned project.

```
VP_ACTIVE_NODE is the version of this Node.js: true
VP_RESOLVE_SOURCE: .node-version
```
