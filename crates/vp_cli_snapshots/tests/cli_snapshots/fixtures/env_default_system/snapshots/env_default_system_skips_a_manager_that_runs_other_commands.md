# env_default_system_skips_a_manager_that_runs_other_commands

To find out whether a manager came back, the shim runs it once more. That run can also start the shim with other arguments, and the shim must not ask again there.

## `cd pinned && node ../setup-system.cjs`


## `cd pinned && node ../setup-managers.cjs`


## `vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/once-manager${PATH_SEPARATOR}${workspace}/system-bin node report-node.cjs parent selected`

This manager adds an option if the call does not have it.

```
parent: the system Node.js
child in selected: the system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/once-manager${PATH_SEPARATOR}${workspace}/system-bin npm selected`

```
npm: the system Node.js
script in selected: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/helper-manager${PATH_SEPARATOR}${workspace}/system-bin node report-node.cjs parent selected`

This manager runs another `node` command before each call.

```
parent: the system Node.js
child in selected: the system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/helper-manager${PATH_SEPARATOR}${workspace}/system-bin npm selected`

```
npm: the system Node.js
script in selected: the system Node.js
```

## `cd alias-warn && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../helper-manager${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} npm`

The shim that the manager runs during a question must not print the only warning.

```
warn: devEngines.runtime.version "lts/*" in <workspace>/alias-warn/package.json is not a valid semver range (see devEngines spec), ignoring
npm: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/helper-manager${PATH_SEPARATOR}${workspace}/system-bin VP_DEBUG_SHIM=1 node report-debug.cjs`

The diagnostics name the Node.js that runs, not the manager.

```
VP_ACTIVE_NODE is the version of this Node.js: true
VP_RESOLVE_SOURCE: system PATH
```
