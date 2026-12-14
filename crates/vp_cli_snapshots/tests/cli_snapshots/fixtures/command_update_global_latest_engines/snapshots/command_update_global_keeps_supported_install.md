# command_update_global_keeps_supported_install

A plain `vp update -g` keeps a working installation when the newer release's `engines` exclude the active Node.js.

## `vp install -g vp-test-engine-gate`

should install 1.0.0, the newest release that supports this Node.js

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-engine-gate 1.0.0
  Bins: vp-test-engine-gate
```

## `vp update -g`

should keep 1.0.0 and name the Node.js requirement of 2.0.0

```
info: Updating 1 global package with Node.js <version>
warn: Kept vp-test-engine-gate 1.0.0: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@2.0.0
```

## `vp-test-engine-gate`

should still run

```
vp-test-engine-gate 1.0.0
```

## `vp list -g vp-test-engine-gate`

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@1.0.0   <version>        vp-test-engine-gate
```
