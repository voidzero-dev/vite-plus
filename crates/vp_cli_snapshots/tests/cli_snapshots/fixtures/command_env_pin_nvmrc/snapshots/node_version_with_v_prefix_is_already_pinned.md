# node_version_with_v_prefix_is_already_pinned

## `vpt write-file $VP_HOME/js_runtime/node/index_cache.json '{"expires_at":4102444800,"source_fingerprint":"sha256.59b7003c27a8fce5a678e30ddd9e9326b7dcf2cbeb484ef0ed75dc0ee2d20dd3","versions":[{"version":"v22.13.0"},{"version":"v24.11.0"}]}'`


## `vpt write-file .node-version v22.13.0`


## `vp env pin 22.13.0 --target node-version --no-install`

```
VITE+ - The Unified Toolchain for the Web

Already pinned to 22.13.0
```

## `vp env pin v22.13.0 --target node-version --no-install`

```
VITE+ - The Unified Toolchain for the Web

Already pinned to 22.13.0
```

## `vpt print-file .node-version`

```
<version>
```
