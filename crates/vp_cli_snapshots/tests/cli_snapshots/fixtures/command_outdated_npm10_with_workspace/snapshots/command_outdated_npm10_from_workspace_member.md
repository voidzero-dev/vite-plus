# command_outdated_npm10_from_workspace_member

## `vp install`


## `cd packages/utils && vp outdated -r`

should check all workspaces

**Exit code:** 1

```
Package                        Current  Wanted  Latest  Location                                    Depended by
test-vite-plus-other-optional    1.0.0   1.0.0   1.1.0  node_modules/test-vite-plus-other-optional  app@
```

## `cd packages/app && vp outdated -w`

should include the workspace root

**Exit code:** 1

```
Package                        Current  Wanted  Latest  Location                                    Depended by
test-vite-plus-other-optional    1.0.0   1.0.0   1.1.0  node_modules/test-vite-plus-other-optional  app@
testnpm2                         1.0.0   1.0.0   1.0.1  node_modules/testnpm2                       workspace
```
