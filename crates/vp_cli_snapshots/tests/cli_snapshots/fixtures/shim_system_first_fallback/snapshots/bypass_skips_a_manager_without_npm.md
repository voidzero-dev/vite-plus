# bypass_skips_a_manager_without_npm

An external manager can also come back to the Vite+ shim for npm. The shim must then try the next system npm. A program that starts the same npm call again is no manager.

## `node setup-system-node.cjs later-bin`


## `node setup-directory-manager.cjs`


## `node setup-system-npm.cjs system-bin later-bin`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 npm root`

On Unix, this manager keeps the process.

```
start: npm in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 npm root`

This manager starts a new process.

```
start: npm in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/exec-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 npm root`

The shim skips each manager that has no npm.

```
start: npm in system-bin
```

## `cd selected && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../spawn-manager${PATH_SEPARATOR}${workspace}/../later-bin VP_BYPASS=1 npm spawn`

The second npm is also the one that the manager selects.

```
start: npm in system-bin
restart: npm in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager VP_BYPASS=1 npm root`

Without a system npm, the shim fails and names the skipped directory.

**Exit code:** 1

```
vp: VP_BYPASS is set but no system 'npm' found in PATH
vp: Skipped <workspace>/spawn-manager: its 'npm' runs the Vite+ shim again
```
