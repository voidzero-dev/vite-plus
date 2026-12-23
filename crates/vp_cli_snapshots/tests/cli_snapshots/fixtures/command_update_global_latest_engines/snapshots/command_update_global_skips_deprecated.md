# command_update_global_skips_deprecated

A plain `vp update -g` skips a deprecated release that its recorded range resolves to.

## `vp install -g vp-test-engine-gate@1.0.0`

should install 1.0.0


## `vpt json-edit $VP_HOME/packages/vp-test-engine-gate.json versionSpec ~1.0.0`

should follow `~1.0.0`, like an install made when 1.0.0 was the newest 1.0 release


## `vp update -g`

should update to 1.0.1 and name the deprecation of 1.0.2

```
info: Selected vp-test-engine-gate 1.0.1: vp-test-engine-gate@1.0.2 is deprecated: Breaks the 1.0 output; use 1.0.1
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.0.1
  Bins: vp-test-engine-gate
```

## `vp-test-engine-gate`

should run 1.0.1

```
vp-test-engine-gate 1.0.1
```
