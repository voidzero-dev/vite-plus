# pnpm_range_reads_pm_on_fail_from_global_config

pnpm reads pmOnFail from its global config.yaml. pnpm-workspace.yaml has priority over that file.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `vpt mkdir -p config-home`


## `vpt write-file config-home/config.yaml 'pmOnFail: ignore
'`


## `vpt mkdir -p xdg-config/pnpm`


## `vpt write-file xdg-config/pnpm/config.yaml 'pmOnFail: ignore
'`


## `PNPM_CONFIG_HOME=${workspace}/config-home pnpm install`

PNPM_CONFIG_HOME holds config.yaml

```
pnpm@12.28.0 install
```

## `XDG_CONFIG_HOME=${workspace}/xdg-config pnpm install`

XDG_CONFIG_HOME holds pnpm/config.yaml

```
pnpm@12.28.0 install
```

## `vpt write-file pnpm-workspace.yaml 'pmOnFail: download
'`


## `PNPM_CONFIG_HOME=${workspace}/config-home pnpm install`

pnpm-workspace.yaml overrides the global file, so pnpm switches to 12.7.0

```
pnpm@12.7.0 install
```
