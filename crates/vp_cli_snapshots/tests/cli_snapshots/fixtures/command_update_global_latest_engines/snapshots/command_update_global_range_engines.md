# command_update_global_range_engines

An update to a version range installs the newest version in the range.

## `vp install -g vp-test-engine-gate@1.1.0`

should install the pinned release


## `vp update -g vp-test-engine-gate@^1.0.0`

should update to 1.2.0, not fall back to the engine-compatible 1.0.0

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-engine-gate to 1.2.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of vp-test-engine-gate@1.2.0
```

## `vp list -g vp-test-engine-gate`

should not downgrade the installed version

```
Package                     Node version   Binaries
---                         ---            ---
vp-test-engine-gate@1.2.0   <version>        vp-test-engine-gate
```

## `vpt grep-file $VP_HOME/packages/vp-test-engine-gate.json 'versionSpec": "^1.0.0"'`

should record the range, not the installed version

```
<home>/.vite-plus/packages/vp-test-engine-gate.json: found "versionSpec\": \"^1.0.0\""
```
