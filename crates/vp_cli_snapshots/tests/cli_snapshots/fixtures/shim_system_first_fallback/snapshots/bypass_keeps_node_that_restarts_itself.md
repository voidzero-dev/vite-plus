# bypass_keeps_node_that_restarts_itself

A Node.js program can replace itself with the same call in the same process, as a version manager does to come back. The shim must run the same Node.js again.

## `VP_NODE_VERSION=22.23.4 node setup-system-node.cjs later-bin`

Node.js 20 has no `process.execve`.


## `node setup-directory-manager.cjs`


## `node setup-system-npm.cjs system-bin later-bin`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 node restart-node.cjs execve`

The only system Node.js runs both times.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${workspace}/later-bin VP_BYPASS=1 node restart-node.cjs execve`

The restart does not switch to a later Node.js on PATH.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `cd selected && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../exec-manager${PATH_SEPARATOR}${workspace}/../later-bin VP_BYPASS=1 node ../restart-node.cjs execve`

The restart keeps the Node.js that a manager selects.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/reading-manager${PATH_SEPARATOR}${workspace}/later-bin VP_BYPASS=1 node restart-node.cjs spawn`

This manager reads `node --version` to select a Node.js. The question of the shim must not change what it reads.

```
start: Node.js in system-bin
restart: Node.js in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${workspace}/later-bin VP_BYPASS=1 npm execve`

An npm that replaces itself does not switch to a later npm on PATH.

```
start: npm in system-bin
restart: npm in system-bin
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 npm execve`

npm needs the `node` beside it, also while the shim asks npm.

```
start: npm in system-bin
restart: npm in system-bin
```

## `node setup-package-binary.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin VP_BYPASS=1 worker`

The binary of a global package starts itself again. The shim must not ask it, because it can ignore `--version` and do its work.

```
```

## `vpt print-file worker-runs.txt`

It ran twice, not three times.

```
run
run
```
