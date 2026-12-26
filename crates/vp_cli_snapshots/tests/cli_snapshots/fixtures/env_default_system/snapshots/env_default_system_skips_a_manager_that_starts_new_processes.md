# env_default_system_skips_a_manager_that_starts_new_processes

A version manager can also start a new process to run the managed shim. The process ID then differs, as for a program that calls node.

## `cd pinned && node ../setup-system.cjs`


## `cd pinned && node ../setup-managers.cjs`


## `vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin node report-node.cjs parent selected pinned`

The manager selects Node.js only for the child that runs where it has a version. A pin wins over the manager.

```
parent: the system Node.js
child in selected: the system Node.js, selected by the manager
child in pinned: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin npm selected`

npm runs on the Node.js that the manager falls back to.

```
npm: the system Node.js
script in selected: the system Node.js
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/spawn-manager${PATH_SEPARATOR}${workspace}/system-bin node report-commands.cjs`

The inspection commands report the Node.js that runs, not the manager.

```
vp env current: the system Node.js, source: system PATH
vp env current shows the version of that Node.js: true
vp env which: the system Node.js
```
