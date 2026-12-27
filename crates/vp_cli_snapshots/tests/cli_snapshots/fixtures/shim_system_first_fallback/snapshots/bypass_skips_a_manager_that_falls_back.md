# bypass_skips_a_manager_that_falls_back

Managed shims stay first on PATH, so an external manager without a selected version runs the shim that VP_BYPASS started it from. The shim must then try the next system Node.js.

## `node setup-system-node.cjs later-bin`


## `node setup-directory-manager.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

The shim skips the manager for the parent. The child runs where the manager selects a version, so it asks the manager again.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

This manager starts a new process, as aqua does on Windows.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

The shim skips each manager that has no version.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/leaving-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

This manager removes its directory from PATH before it comes back, as Volta does.

```
parent: system Node.js, from PATH
child: system Node.js, from PATH
```

## `vpt print-file leaving-manager/runs.txt`

The shim finds the next Node.js without a question, so the manager runs once.

```
run
```

## `cd selected && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../spawn-manager${PATH_SEPARATOR}${workspace}/../later-bin VP_BYPASS=1 node ../restart-node.cjs spawn`

A program that starts itself again with the same call is no manager. It keeps the Node.js that the manager selects.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin RESTART_PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node restart-node.cjs spawn`

This program puts a manager without a version first on PATH, and starts itself again. The shim skips only the manager.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/exec-manager VP_BYPASS=1 node --version`

Without a system Node.js, the shim fails and names the skipped directories.

**Exit code:** 1

```
vp: VP_BYPASS is set but no system 'node' found in PATH
vp: Skipped <workspace>/spawn-manager: its 'node' runs the Vite+ shim again
vp: Skipped <workspace>/exec-manager: its 'node' runs the Vite+ shim again
```
