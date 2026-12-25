# bypass_stops_a_manager_that_starts_new_processes

A manager that starts a new process to run the shim again looks like a program that calls node. The shim stops such a chain at a fixed depth.

## `node setup-system-node.cjs`


## `node setup-directory-manager.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node --version`

The error names the directory to add to VP_BYPASS.

**Exit code:** 1

```
vp: VP_BYPASS stopped after 50 nested tools, because a version manager can run the Vite+ shim in a loop
vp: If <workspace>/spawn-manager belongs to a version manager, add it to VP_BYPASS to skip it
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=${workspace}/spawn-manager node -p process.execPath.includes('system-bin')`

With the directory in VP_BYPASS, the shim runs the next system Node.js.

```
true
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node --version`

For a relative PATH entry, the error must show the relative name that VP_BYPASS matches.

**Exit code:** 1

```
vp: VP_BYPASS stopped after 50 nested tools, because a version manager can run the Vite+ shim in a loop
vp: If spawn-manager belongs to a version manager, add it to VP_BYPASS to skip it
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}spawn-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=spawn-manager node -p process.execPath.includes('system-bin')`

Retrying with the suggested entry skips the manager.

```
true
```
