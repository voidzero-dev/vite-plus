# env_default_system_skips_a_manager_that_falls_back

A version manager without a selected version runs the next node on PATH, which is the managed shim. The shim must then try the next system Node.js.

## `cd pinned && node ../setup-system.cjs`


## `cd pinned && node ../setup-managers.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager vp env default system`

The manager has no version and no other Node.js. The previous default does not answer for it.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system
note: No system Node.js found on PATH. Vite+ uses the latest LTS until you install one.
```

## `cd pinned && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../exec-manager${PATH_SEPARATOR}${workspace}/../system-bin vp env default node`

The default does not depend on the pin of the directory.

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  Currently resolves to: <version> (<workspace>/system-bin/node)
  Set via: <home>/.vite-plus/config.json
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin node report-node.cjs parent selected pinned`

The manager selects Node.js only for the child that runs where it has a version. A pin wins over the manager.

```
parent: the system Node.js
child in selected: the system Node.js, selected by the manager
child in pinned: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin npm selected`

npm runs on the Node.js that the manager falls back to.

```
npm: the system Node.js
script in selected: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin node report-commands.cjs`

The inspection commands report the Node.js that runs, not the manager.

```
vp env current: the system Node.js, source: system PATH
vp env current shows the version of that Node.js: true
vp env which: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager node report-node.cjs`

Without another system Node.js, the shim runs the latest LTS.

```
node: the managed latest LTS
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/reading-manager node report-commands.cjs`

This manager reads `node --version` to select a Node.js. The shim answers only the arguments of its question, so the manager reads the real version.

```
vp env current: the system Node.js, source: system PATH
vp env current shows the version of that Node.js: true
vp env which: the system Node.js
```
