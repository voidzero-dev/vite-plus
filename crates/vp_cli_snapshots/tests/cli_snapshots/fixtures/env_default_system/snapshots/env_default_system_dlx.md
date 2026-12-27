# env_default_system_dlx

`vp dlx` also uses the system Node.js in a directory without package.json.

## `cd pinned && node ../setup-system.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp env default system`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp dlx -s -p vp-test-echo -c 'node report-node.cjs'`

The shell command runs on the system Node.js.

```
node: the system Node.js
```
