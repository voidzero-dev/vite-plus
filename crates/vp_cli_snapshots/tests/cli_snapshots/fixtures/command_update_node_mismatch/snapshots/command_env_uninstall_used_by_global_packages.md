# command_env_uninstall_used_by_global_packages

Global packages install a removed Node.js version again, so uninstall names them and the commands that move them.

## `vpt write-file 'local tool/package.json' '{ "name": "local-tool", "version": "1.0.0", "bin": "cli.js" }'`


## `vpt write-file 'local tool/cli.js' '#'\!'/usr/bin/env node
'`


## `vpt write-file other!tool/package.json '{ "name": "other-tool", "version": "1.0.0", "bin": "cli.js" }'`


## `vpt write-file other!tool/cli.js '#'\!'/usr/bin/env node
'`


## `vp install -g --node 20.20.2 testnpm2 './local tool' ./other!tool`


## `vpt write-file library/package.json '{ "name": "@demo/library", "version": "1.0.0" }'`


## `VP_NODE_VERSION=20.20.2 NPM_CONFIG_PREFIX=${VP_HOME}/js_runtime/node/20.20.2 npm install -g semver@7.7.2 ./library`


## `VP_NODE_DIST_MIRROR=http://127.0.0.1:9 vp env uninstall 20.20.2`

needs no network, and leaves out only the command that a shell would not read correctly

```
Uninstalled Node.js <version>
warn: This also removed the global packages that `npm install -g` installed on this version: @demo/library, semver.
warn: These global packages still use Node.js <version> and will install it again when you run them:
  local-tool@1.0.0
  other-tool@1.0.0
  testnpm2@1.0.1
To move them to your default version, run:
  vp update -g testnpm2 --reinstall-node-mismatch
  vp update -g "<workspace>/local tool"
```

## `vp env default 22.23.4`


## `vp update -g testnpm2 --reinstall-node-mismatch`


## `vp update -g './local tool'`


## `vp env uninstall 22.23.4`

both packages moved, and an update to the default version would not move them again

```
Uninstalled Node.js <version>
warn: These global packages still use Node.js <version> and will install it again when you run them:
  local-tool@1.0.0
  testnpm2@1.0.1
```
