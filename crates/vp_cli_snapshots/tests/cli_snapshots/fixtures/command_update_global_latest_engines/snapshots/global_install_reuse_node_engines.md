# global_install_reuse_node_engines

A bare name or range can reuse the latest compatible, non-deprecated release. An explicit tag selects its own release even if it requires a newer Node.js.

## `vp i -g vp-test-engine-gate@1.0.1`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-engine-gate 1.0.1
  Bins: vp-test-engine-gate
```

## `vp i -g vp-test-engine-gate`

```
info: Installing 1 global package with Node.js <version>
Already installed vp-test-engine-gate 1.0.1 (use --force to reinstall)
```

## `vp i -g vp-test-engine-gate@^1`

```
info: Installing 1 global package with Node.js <version>
Already installed vp-test-engine-gate 1.0.1 (use --force to reinstall)
```

## `vp i -g vp-test-engine-gate@latest`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-engine-gate 2.0.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@2.0.0
```

## `vp i -g vp-test-engine-gate@latest`

```
info: Installing 1 global package with Node.js <version>
Already installed vp-test-engine-gate 2.0.0 (use --force to reinstall)
```
