# command_update_global_replaces_tarball

An explicit registry version replaces a package installed from a tarball. The update resolves it like any other explicit version.

## `vp install -g ./tarballs/vp-test-engine-gate-1.1.0.tgz`


## `vp update -g vp-test-engine-gate@^1.0.0`

should update to 1.2.0, not fall back to the engine-compatible 1.0.1

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.2.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@1.2.0
```

## `vp install -g ./tarballs/vp-test-engine-gate-1.0.2.tgz`


## `vp update -g vp-test-engine-gate@1.0.2`

should install the same version from the registry and print its deprecation message

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.0.2
  Bins: vp-test-engine-gate
warn: vp-test-engine-gate@1.0.2 is deprecated: Breaks the 1.0 output; use 1.0.1
```

## `vp update -g vp-test-engine-gate`

should follow the registry now

```
All global packages are up to date.
```
