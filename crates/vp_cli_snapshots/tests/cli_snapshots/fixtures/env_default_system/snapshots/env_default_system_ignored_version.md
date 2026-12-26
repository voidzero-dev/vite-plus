# env_default_system_ignored_version

`devEngines.runtime` accepts no alias. With `onFail` set to `warn`, a shim reports the ignored version and uses the default `system`.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`


## `cd alias-warn && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} VP_NODE_VERSION=20.20.2 node ../report-node.cjs`

The session version applies, so there is no warning.

```
node: managed Node.js <version>
```

## `cd alias-warn && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

The first call warns.

```
warn: devEngines.runtime.version "lts/*" in <workspace>/alias-warn/package.json is not a valid semver range (see devEngines spec), ignoring
node: the system Node.js
```

## `cd alias-warn && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

The next calls keep the output of the tool as it is.

```
node: the system Node.js
```

## `cd alias-warn && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} npm`

The npm shim does not repeat the warning.

```
npm: the system Node.js
```

## `cd alias-ignore && PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/../system-bin${PATH_SEPARATOR}${PATH} node ../report-node.cjs`

With `onFail` set to `ignore`, there is no warning.

```
node: the system Node.js
```
