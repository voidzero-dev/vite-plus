# bypass_keeps_node_that_restarts_itself

A Node.js program can replace itself with the same call in the same process, as a version manager does to come back. The shim must run the same Node.js again.

## `VP_NODE_VERSION=22.23.4 node setup-system-node.cjs later-bin`

Node.js 20 has no `process.execve`.


## `node setup-directory-manager.cjs`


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
