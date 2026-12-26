# command_update_global_keeps_over_deprecated

A plain `vp update -g` keeps the installed release when every newer release in its range is deprecated.

## `vp install -g vp-test-engine-gate@~1.0.0`

should install 1.0.1, not the deprecated 1.0.2

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-engine-gate 1.0.1
  Bins: vp-test-engine-gate
```

## `vp update -g`

should keep 1.0.1

```
warn: Kept vp-test-engine-gate 1.0.1: vp-test-engine-gate@1.0.2 is deprecated: Breaks the 1.0 output; use 1.0.1
```

## `vp-test-engine-gate`

should run 1.0.1

```
vp-test-engine-gate 1.0.1
```
