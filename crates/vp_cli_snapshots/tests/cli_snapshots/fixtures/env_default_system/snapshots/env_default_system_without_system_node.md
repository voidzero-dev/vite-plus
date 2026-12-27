# env_default_system_without_system_node

Without a system Node.js, the default `system` selects the latest LTS.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin vp env default system`

The command reports the fallback.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system
note: No system Node.js found on PATH. Vite+ uses the latest LTS until you install one.
```

## `PATH=${VP_HOME}/bin node report-node.cjs`

The shim runs the latest LTS.

```
node: the managed latest LTS
```

## `cd project/node_modules/dependency && PATH=${VP_HOME}/bin node ../../../report-node.cjs`

The `engines.node` of a dependency is no pin here too.

```
node: the managed latest LTS
```

## `PATH=${VP_HOME}/bin vp env default node`

The default shows the fallback.

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  No system Node.js found on PATH. Vite+ uses the latest LTS until you install one.
  Set via: <home>/.vite-plus/config.json
```
