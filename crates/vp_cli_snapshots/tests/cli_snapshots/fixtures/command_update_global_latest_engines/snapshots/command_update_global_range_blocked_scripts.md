# command_update_global_range_blocked_scripts

The command in the warning also keeps the version and the range of an update to a version range.

## `vp env default npm@12.0.2`


## `vp install -g vp-test-engine-postinstall@1.0.0`

should install the pinned release


## `vp update -g vp-test-engine-postinstall@*`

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

## `npm_config_allow_scripts=vp-test-engine-postinstall vp update -g vp-test-engine-postinstall`

should install 2.0.0 again, not fall back to the engine-compatible 1.0.0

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

## `vpt grep-file $VP_HOME/packages/vp-test-engine-postinstall.json 'versionSpec": "*"'`

should keep the range for later updates

```
<home>/.vite-plus/packages/vp-test-engine-postinstall.json: found "versionSpec\": \"*\""
```
