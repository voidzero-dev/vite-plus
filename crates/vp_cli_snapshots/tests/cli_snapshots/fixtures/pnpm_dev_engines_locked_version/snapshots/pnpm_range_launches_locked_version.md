# pnpm_range_launches_locked_version

A devEngines pnpm range selects the version that pnpm-lock.yaml locks, because pnpm switches to that version on startup.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `vp env current pm`

current selects the locked 12.7.0, not the highest installed 12.28.0

```
VITE+ - The Unified Toolchain for the Web

Package Manager:
  Name       pnpm
  Version    12.7.0
  Source     devEngines.packageManager
  Bin Paths
    pnpm     <home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpm
    pnpx     <home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpx
  Installed  true
  Mode       managed
```

## `vp env which pnpm`

which reports the locked version

```
VITE+ - The Unified Toolchain for the Web

<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpm
  Package:    pnpm@12.7.0
  Source:     <workspace>/package.json
```

## `pnpm install`

the pnpm shim launches the locked version

```
pnpm@12.7.0 install
```

## `vp install`

vp install launches the locked version

```
VITE+ - The Unified Toolchain for the Web

pnpm@12.7.0 install
```
