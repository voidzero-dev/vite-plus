# global_install_reuse_npm_engine_strict

Enabling engine-strict makes npm reject the same explicit tag that previously installed with a warning.

## `vp i -g vp-test-engine-gate@latest`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-engine-gate 2.0.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@2.0.0
```

## `npm_config_engine_strict=true node install-error.mjs vp-test-engine-gate@latest`

**Exit code:** 1

```
EBADENGINE
```

## `vp list -g vp-test-engine-gate`

The failed install keeps 2.0.0 active.

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@2.0.0   <version>        vp-test-engine-gate
```
