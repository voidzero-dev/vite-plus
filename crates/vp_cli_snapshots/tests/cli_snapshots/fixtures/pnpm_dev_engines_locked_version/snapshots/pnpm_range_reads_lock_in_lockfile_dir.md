# pnpm_range_reads_lock_in_lockfile_dir

lockfileDir moves pnpm-lock.yaml. A lockfile outside that directory does not select the version.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `vpt write-file pnpm-workspace.yaml 'lockfileDir: locks
'`


## `pnpm install`

the lockfile at the workspace root is stale, so the range keeps 12.28.0

```
pnpm@12.28.0 install
```

## `pnpm install --lockfile-dir .`

--lockfile-dir overrides the setting and selects the root lockfile

```
pnpm@12.7.0 install --lockfile-dir .
```

## `vpt mkdir -p locks`


## `vpt cp pnpm-lock.yaml locks/pnpm-lock.yaml`


## `vpt rm pnpm-lock.yaml`


## `pnpm install`

the lockfile in lockfileDir locks 12.7.0

```
pnpm@12.7.0 install
```
