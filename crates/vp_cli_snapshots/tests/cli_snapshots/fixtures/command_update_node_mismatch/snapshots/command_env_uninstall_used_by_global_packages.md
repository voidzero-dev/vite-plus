# command_env_uninstall_used_by_global_packages

Global packages install a removed Node.js version again, so uninstall names them and the commands that move them.

## `vp env default 22.23.4`


## `vpt write-file local-tool/package.json '{ "name": "local-tool", "version": "1.0.0", "bin": "cli.js" }'`


## `vpt write-file local-tool/cli.js '#'\!'/usr/bin/env node
'`


## `vp install -g --node 20.20.2 testnpm2 ./local-tool`


## `vp env uninstall 20.20.2`

```
Uninstalled Node.js <version>
warn: These global packages still use Node.js <version> and will install it again when you run them:
  local-tool@1.0.0
  testnpm2@1.0.1
To move them to Node.js <version>, run:
  vp update -g testnpm2 --reinstall-node-mismatch
  vp update -g <workspace>/local-tool
```

## `vp update -g testnpm2 --reinstall-node-mismatch`


## `vp update -g ./local-tool`


## `vp list -g`

both packages use the default version now

```
Package            Node version   Binaries
---                ---            ---
local-tool@1.0.0   <version>        local-tool
testnpm2@1.0.1     <version>
```

## `vp env install 20.20.2`


## `vp env uninstall 20.20.2`

no package uses the version

```
Uninstalled Node.js <version>
```

## `vp env uninstall 22.23.4`

an update to the default version would not move the packages

```
Uninstalled Node.js <version>
warn: These global packages still use Node.js <version> and will install it again when you run them:
  local-tool@1.0.0
  testnpm2@1.0.1
```
