# env_default_system_stops_a_manager_that_starts_new_processes

A manager that starts a new process to run the shim again looks like a program that calls node. The shim stops such a chain at a fixed depth.

## `cd pinned && node ../setup-system.cjs`


## `cd pinned && node ../setup-managers.cjs`


## `vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin node --version`

The error names the directory of the manager.

**Exit code:** 1

```
vp: Stopped after 50 nested runs of Node.js, because a version manager can run the Vite+ shim in a loop
vp: If <workspace>/spawn-manager belongs to a version manager, select a Node.js version in it, or run 'vp env default lts'
```
