# command_update_global_range_deprecated

An update to a version range installs the newest version in the range and names its deprecation.

## `vp install -g vp-test-engine-gate@1.0.0`

should install 1.0.0


## `vp update -g vp-test-engine-gate@~1.0.0`

should update to the deprecated 1.0.2 and print the deprecation message

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.0.2
  Bins: vp-test-engine-gate
warn: vp-test-engine-gate@1.0.2 is deprecated: Breaks the 1.0 output; use 1.0.1
```

## `vp-test-engine-gate`

should run 1.0.2

```
vp-test-engine-gate 1.0.2
```
