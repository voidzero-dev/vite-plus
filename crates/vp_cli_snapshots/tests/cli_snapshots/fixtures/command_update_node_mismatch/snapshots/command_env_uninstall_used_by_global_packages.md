# command_env_uninstall_used_by_global_packages

Global packages install a removed Node.js version again or are removed with it, so uninstall names them.

## `vp install -g --node 20.20.2 testnpm2`


## `vpt write-file library/package.json '{ "name": "@demo/library", "version": "1.0.0" }'`


## `VP_NODE_VERSION=20.20.2 NPM_CONFIG_PREFIX=${VP_HOME}/js_runtime/node/20.20.2 npm install -g semver@7.7.2 ./library`


## `vp env uninstall 20.20.2`

```
Uninstalled Node.js <version>
warn: This also removed the global packages that `npm install -g` installed on this version: @demo/library, semver.
warn: These global packages still use Node.js <version> and will install it again when you run them:
  testnpm2@1.0.1
To use another version, reinstall them with:
  vp install -g --node <version> <package or source>
```
