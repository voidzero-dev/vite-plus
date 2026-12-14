# command_update_global_latest_engines

`vp update -g --latest` must install the `latest` dist-tag release even when its `engines` exclude the active Node.js: a bare npm spec would let npm fall back to an older engine-compatible version and silently downgrade the installed package (issue #3876).

## `vp install -g vp-test-engine-gate@1.0.0`

should install the pinned release even though its engines exclude this Node.js (npm engine-strict is off by default)


## `vp list -g vp-test-engine-gate`

should record 1.0.0

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@1.0.0   <version>        vp-test-engine-gate
```

## `vp update -g --latest vp-test-engine-gate`

should update to the latest-tagged 2.0.0, not fall back to the engine-compatible 0.9.0

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 2.0.0
  Bins: vp-test-engine-gate
```

## `vp list -g vp-test-engine-gate`

should not have downgraded the installed version

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@2.0.0   <version>        vp-test-engine-gate
```
