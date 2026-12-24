# command_update_global_latest_blocked_scripts

After npm 12 blocks the scripts of a `--latest` update, the command in the warning installs the same version again. npm alone would select the engine-compatible 1.0.0.

## `vp env default npm@12.0.2`


## `vp install -g vp-test-engine-postinstall@1.0.0`

should install the pinned release


## `vp update -g --latest vp-test-engine-postinstall`

should update to 2.0.0

```
info: Updating 1 global package with Node.js <version> and npm <version>
 Updated vp-test-engine-postinstall to 2.0.0
  Bins: vp-test-engine-postinstall
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-postinstall@2.0.0
warn: npm blocked these install scripts:
  vp-test-engine-postinstall@2.0.0 (postinstall: node postinstall.cjs)
To allow them, add `vp-test-engine-postinstall` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp update -g vp-test-engine-postinstall` again.
```

## `vp-test-engine-postinstall`

```
vp-test-engine-postinstall 2.0.0: postinstall did not run
```

## `npm_config_allow_scripts=vp-test-engine-postinstall vp update -g vp-test-engine-postinstall`

should install 2.0.0 again

```
info: Updating 1 global package with Node.js <version> and npm <version>
 Updated vp-test-engine-postinstall to 2.0.0
  Bins: vp-test-engine-postinstall
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-postinstall@2.0.0
```

## `vp-test-engine-postinstall`

```
vp-test-engine-postinstall 2.0.0: postinstall ran
```

## `vp update -g vp-test-engine-postinstall`

should have nothing to do, because the scripts ran

```
All global packages are up to date.
```
