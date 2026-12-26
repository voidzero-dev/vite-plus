# env_unpin_last_package_manager_array_entry

## `vpt write-file package.json '{"name":"standalone","devEngines":{"packageManager":[{"name":"yarn","version":"4.12.0"}]},"private":true,"type":"module"}
'`


## `vp env unpin yarn`

```
VITE+ - The Unified Toolchain for the Web

✓ Removed package-manager pin
  File: package.json
  Field: devEngines.packageManager
```

## `vpt print-file package.json`

removing the last array entry drops devEngines and keeps the remaining keys in order

```
{
  "name": "standalone",
  "private": true,
  "type": "module"
}
```
