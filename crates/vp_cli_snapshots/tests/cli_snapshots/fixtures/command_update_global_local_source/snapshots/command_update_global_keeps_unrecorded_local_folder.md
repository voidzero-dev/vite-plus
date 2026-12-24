# command_update_global_keeps_unrecorded_local_folder

Metadata from an older Vite+ has no `sourceSpec`, but npm links a package installed from a folder.

## `vp install -g ./local-tool`


## `vpt json-edit $VP_HOME/packages/vp-test-upper.json sourceSpec null`


## `vp update -g`

should not replace it

```
All global packages are up to date.
```

## `my-local-tool`

```
local tool
```
