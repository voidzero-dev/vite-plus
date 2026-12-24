# command_update_global_node_mismatch_blocked_scripts

Blocked scripts do not override the choice to keep a package on its Node.js version.

## `vp env default npm@12.0.2`


## `vp install -g --node 20.20.2 vp-test-engine-postinstall@1.0.0`

should install 1.0.0 with blocked scripts


## `vp update -g --ignore-node-mismatch vp-test-engine-postinstall`

should not install the package again

```
All global packages are up to date.
```

## `vp update -g vp-test-engine-postinstall`

should ask for `--reinstall-node-mismatch`

```
All global packages are up to date.
warn: Skipping reinstall for global packages installed with a different Node.js version: vp-test-engine-postinstall. Use --reinstall-node-mismatch to reinstall them.
```

## `vpt grep-file $VP_HOME/packages/vp-test-engine-postinstall.json '"node": "20.20.2"'`

should keep the Node.js version

```
<home>/.vite-plus/packages/vp-test-engine-postinstall.json: found "\"node\": \"20.20.2\""
```
