# command_update_global_alias_latest_engines

`vp update -g --latest` on an npm alias installs the release the aliased package's `latest` tag names.

## `vp install -g engine-gate-alias@npm:vp-test-engine-gate@1.1.0`

should install the pinned alias


## `vp update -g --latest engine-gate-alias`

should update to 2.0.0, not fall back to the engine-compatible 1.0.1

```
info: Updating 1 global package with Node.js <version>
 Updated engine-gate-alias to 2.0.0
  Bins: vp-test-engine-gate
warn: Node.js <version> does not satisfy the engines.node constraint '>=99' of engine-gate-alias@2.0.0
```

## `vp list -g engine-gate-alias`

should not downgrade the installed version

```
Package                                           Node version   Binaries
---                                               ---            ---
engine-gate-alias@npm:vp-test-engine-gate@2.0.0   <version>        vp-test-engine-gate
```

## `vpt grep-file $VP_HOME/packages/engine-gate-alias.json 'versionSpec": "npm:vp-test-engine-gate"'`

should keep the alias, not the installed version

```
<home>/.vite-plus/packages/engine-gate-alias.json: found "versionSpec\": \"npm:vp-test-engine-gate\""
```
