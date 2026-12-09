# pnpm_range_launches_locked_version

A devEngines pnpm range selects the version that pnpm-lock.yaml locks, because pnpm switches to that version on startup.

## `vpt mkdir -p $VP_HOME/package_manager`


## `vpt cp -r pnpm-installs $VP_HOME/package_manager/pnpm`


## `vp env current pm`

current selects the locked 12.7.0, not the highest installed 12.28.0

```
VITE+ - The Unified Toolchain for the Web

Package Manager:
  Name       pnpm
  Version    12.7.0
  Source     devEngines.packageManager
  Bin Paths
    pnpm     <home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpm
    pnpx     <home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpx
  Installed  true
  Mode       managed
```

## `vp env which pnpm`

which reports the locked version

```
VITE+ - The Unified Toolchain for the Web

<home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpm
  Package:    pnpm@12.7.0
  Source:     <workspace>/package.json
```

## `pnpm install`

the pnpm shim launches the locked version

```
pnpm@12.7.0 install
```

## `vpx lockfile-probe`

the dlx fallback of vpx builds the package manager from devEngines and launches the locked version

```
pnpm@12.7.0 dlx lockfile-probe
```
