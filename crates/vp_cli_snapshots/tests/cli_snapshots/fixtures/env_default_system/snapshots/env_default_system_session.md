# env_default_system_session

`vp env use` without a version returns to the project or to the default. The default `system` needs no session version.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env use 20.20.2`

A session version applies to all directories.

```
Using Node.js <version> (resolved from 20.20.2)
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} node report-node.cjs`

The shim uses the session version.

```
node: managed Node.js <version>
```

## `cd alias && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

It also applies in a project that declares an invalid version.

```
node: managed Node.js <version>
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env use`

Without a pin, the command removes the session version.

```
Using the default Node.js: system
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} node report-node.cjs`

The shim uses the system Node.js again.

```
node: the system Node.js
```
