# command_update_global_newest_supported

A plain `vp update -g` installs the newest release that supports the active Node.js and is not deprecated when the newest release does not support it.

## `vp install -g vp-test-engine-gate@1.0.0`

should install 1.0.0


## `vpt json-edit $VP_HOME/packages/vp-test-engine-gate.json versionSpec null`

should follow the `latest` tag, like a bare install made when 1.0.0 was the newest release


## `vp update -g`

should update to 1.0.1, not the deprecated 1.0.2 or 2.0.0

```
info: Selected vp-test-engine-gate 1.0.1: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@2.0.0
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.0.1
  Bins: vp-test-engine-gate
```

## `vp-test-engine-gate`

should run

```
vp-test-engine-gate 1.0.1
```
