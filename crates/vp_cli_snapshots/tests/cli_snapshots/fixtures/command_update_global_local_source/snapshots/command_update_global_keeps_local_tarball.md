# command_update_global_keeps_local_tarball

## `npm pack ./local-tool`


## `vp install -g ./vp-test-upper-9.0.0.tgz`


## `vp outdated -g`

should not compare it with the registry package

```
info: All global packages are up to date.
```

## `vp update -g`

should not replace it

```
All global packages are up to date.
```

## `vp update -g vp-test-upper`

should keep it and name the command that updates it

```
warn: Kept vp-test-upper 9.0.0: it was not installed from the registry. Run `vp update -g <workspace>/vp-test-upper-9.0.0.tgz` to update it.
```

## `my-local-tool`

```
local tool
```
