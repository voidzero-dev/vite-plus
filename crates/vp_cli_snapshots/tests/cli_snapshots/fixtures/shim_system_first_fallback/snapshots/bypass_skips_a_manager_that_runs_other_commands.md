# bypass_skips_a_manager_that_runs_other_commands

To find out whether a manager came back, the shim runs it once more. That run can also start the shim with other arguments, and the shim must not ask again there.

## `node setup-system-node.cjs`


## `node setup-directory-manager.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/once-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

This manager adds an option if the call does not have it.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/helper-manager${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node report-node-selection.cjs`

This manager runs another `node` command before each call.

```
parent: system Node.js, from PATH
child: system Node.js, selected by the manager
```
