# npm_exec_keeps_managed_pnpm_on_user_registry

## `vpt write-file $VP_HOME/user.npmrc registry=${TEST_MIRROR}`


## `vpt write-file .npmrc registry=http://127.0.0.1:9/`


## `TEST_MIRROR=${VP_PM_REGISTRY} VP_PM_REGISTRY= NPM_CONFIG_USERCONFIG=${VP_HOME}/user.npmrc NPM_CONFIG_REGISTRY= npm_config_registry= npm exec --offline --call 'pnpm --version'`

The pnpm shim downloads the pinned version from the user registry even when npm exports the project registry.

```
10.19.0
```
