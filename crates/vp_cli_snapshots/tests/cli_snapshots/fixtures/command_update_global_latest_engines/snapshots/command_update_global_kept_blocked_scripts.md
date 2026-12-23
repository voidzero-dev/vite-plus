# command_update_global_kept_blocked_scripts

An update keeps 1.0.0, because 2.0.0 does not support the Node.js version. After a reinstall for that version, the command in the warning does not select 2.0.0.

## `vp install -g --node 20.20.2 vp-test-engine-postinstall`

should install 1.0.0


## `vp env default npm@12.0.2`


## `vp update -g --reinstall-node-mismatch vp-test-engine-postinstall`

should name the package without `@latest`

```
info: Updating 1 global package with Node.js <version> and npm <version>
 Updated vp-test-engine-postinstall to 1.0.0
  Bins: vp-test-engine-postinstall
warn: Kept vp-test-engine-postinstall 1.0.0: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-postinstall@2.0.0
warn: npm blocked these install scripts:
  vp-test-engine-postinstall@1.0.0 (postinstall: node postinstall.cjs)
To allow them, add `vp-test-engine-postinstall` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp install -g vp-test-engine-postinstall` again.
```
