# pnpm_range_ignores_lock_when_pnpm_keeps_its_version

When pnpm does not switch to the locked version, the lock must not narrow the range.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false pnpm install`

with version management off, pnpm keeps 12.28.0

```
pnpm@12.28.0 install
```

## `vpt write-file pnpm-workspace.yaml 'pmOnFail: ignore
'`


## `pnpm install`

pmOnFail: ignore also keeps 12.28.0

```
pnpm@12.28.0 install
```

## `vpt write-file pnpm-workspace.yaml 'lockfile: false
'`


## `pnpm install`

lockfile: false also keeps 12.28.0

```
pnpm@12.28.0 install
```
