# pnpm_range_keeps_version_for_config_queries

pnpm does not check the project version for config, get and set, unless --location project selects the project.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `pnpm config get registry`

a config query keeps 12.28.0

```
pnpm@12.28.0 config get registry
```

## `pnpm get registry`

get is a short form of config get

```
pnpm@12.28.0 get registry
```

## `vp pm config get registry`

vp pm config runs the same pnpm command

```
pnpm@12.28.0 config get registry
```

## `pnpm config get registry --location project`

a project query uses the project version, so pnpm switches to 12.7.0

```
pnpm@12.7.0 config get registry --location project
```

## `vp pm config get registry --location project`

vp pm config passes the location to pnpm

```
pnpm@12.7.0 config get registry --location project
```
