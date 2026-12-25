# bypass_skips_a_manager_that_falls_back

Managed shims stay first on PATH, so an external manager without a selected version runs the shim that VP_BYPASS started it from. The shim must then try the next system Node.js.

## `node setup-system-node.cjs`


## `node setup-directory-manager.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

The shim skips the manager for the parent. The child runs where the manager selects a version, so it asks the manager again.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager VP_BYPASS=1 node --version`

Without a system Node.js, the shim fails and names the skipped directory.

**Exit code:** 1

```
vp: VP_BYPASS is set but no system 'node' found in PATH
vp: Skipped <workspace>/exec-manager: its 'node' runs the Vite+ shim again
```
