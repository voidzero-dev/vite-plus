# partial_node_version_does_not_satisfy_new_dev_engines_pin

## `vpt write-file $VP_HOME/js_runtime/node/index_cache.json '{"expires_at":4102444800,"source_fingerprint":"sha256.59b7003c27a8fce5a678e30ddd9e9326b7dcf2cbeb484ef0ed75dc0ee2d20dd3","versions":[{"version":"v22.13.0"},{"version":"v24.11.0"}]}'`


## `vpt write-file .node-version '24
'`


## `vp env pin 22.13.0 --target dev-engines --no-install`

a partial .node-version is checked as the version it resolves to

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned Node.js version to 22.13.0
  Updated devEngines.runtime in <workspace>/package.json
warn: Vite+ will continue to use Node.js <version> from .node-version, which does not satisfy devEngines.runtime "22.13.0". Run 'vp env doctor' for details.
note: Version will be downloaded on first use.
```

## `vpt print-file .node-version package.json`

```
24
{
  "name": "env-pin-dev-engines-node-version",
  "private": true,
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```
