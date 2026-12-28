# command_pack_npm10_from_workspace_member

## `cd packages/app && vp pm pack --recursive`


## `vpt list-dir packages/app`

should pack all workspaces into the current directory

```
app-1.0.0.tgz
package.json
vite-plus-test-utils-1.0.0.tgz
```

## `cd packages/app && vp pm pack --recursive --pack-destination ./dist`


## `vpt list-dir packages/app/dist`

should resolve the destination from the current directory

```
app-1.0.0.tgz
vite-plus-test-utils-1.0.0.tgz
```
