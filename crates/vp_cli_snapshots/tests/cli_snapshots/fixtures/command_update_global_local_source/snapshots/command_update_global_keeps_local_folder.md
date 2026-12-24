# command_update_global_keeps_local_folder

## `vp install -g --node 20.20.2 ./local-tool`


## `vp outdated -g`

should not compare it with the registry package

```
info: All global packages are up to date.
```

## `vp update -g --reinstall-node-mismatch`

should not replace it

```
All global packages are up to date.
```

## `vp update -g vp-test-upper`

should keep it and name the command that updates it

```
warn: Kept vp-test-upper 9.0.0: it was not installed from the registry. Run `vp update -g <workspace>/local-tool` to update it.
```

## `my-local-tool`

```
local tool
```

## `vp update -g vp-test-upper@./local-tool`

should reinstall the folder

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-upper to 9.0.0
  Bins: my-local-tool
```
