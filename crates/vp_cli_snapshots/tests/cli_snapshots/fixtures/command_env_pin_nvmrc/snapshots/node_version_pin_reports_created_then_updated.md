# node_version_pin_reports_created_then_updated

## `vpt write-file $VP_HOME/js_runtime/node/index_cache.json '{"expires_at":4102444800,"source_fingerprint":"sha256.59b7003c27a8fce5a678e30ddd9e9326b7dcf2cbeb484ef0ed75dc0ee2d20dd3","versions":[{"version":"v22.13.0"},{"version":"v24.11.0"}]}'`


## `vp env pin 22.13.0 --target node-version --no-install`

a new .node-version is reported as created

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned Node.js version to 22.13.0
  Created .node-version in <workspace>
note: Version will be downloaded on first use.
```

## `vpt pipe-stdin --keep-open -- vp env pin 24.11.0 --no-install`

an open stdin pipe still allows the update to complete

```
✓ Pinned Node.js version to 24.11.0
  Updated .node-version in <workspace>
note: Version will be downloaded on first use.
```

## `vpt print-file .node-version`

```
24.11.0
```
