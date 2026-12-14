# command_update_global_latest_engines

`vp update -g --latest` installs the release the `latest` tag names, even when its `engines` exclude the active Node.js (issue #3876).

## `vp install -g vp-test-engine-gate@1.1.0`

should install the pinned release


## `vp update -g --latest vp-test-engine-gate`

should update to 2.0.0, not fall back to the engine-compatible 1.0.0

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 2.0.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@2.0.0
```

## `vp list -g vp-test-engine-gate`

should not downgrade the installed version

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@2.0.0   <version>        vp-test-engine-gate
```
