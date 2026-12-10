# pnpm_range_follows_pnpm_command_line

The flags of a pnpm command decide whether pnpm switches to the locked version, so they decide the version that Vite+ launches.

## `vpt mkdir -p $VP_HOME/package_manager`


## `vpt cp -r pnpm-installs $VP_HOME/package_manager/pnpm`


## `pnpm install --no-lockfile`

without the lockfile, pnpm keeps 12.28.0

```
pnpm@12.28.0 install --no-lockfile
```

## `vp install --no-lockfile`

vp install passes the flag to pnpm

```
VITE+ - The Unified Toolchain for the Web

pnpm@12.28.0 install --no-lockfile
```

## `vp add is-number --no-lockfile`

vp add passes the flag to pnpm

```
pnpm@12.28.0 add --no-lockfile is-number
```

## `pnpm install --pm-on-fail=ignore`

--pm-on-fail overrides the download policy of devEngines

```
pnpm@12.28.0 install --pm-on-fail=ignore
```

## `pnpm dlx lockfile-probe`

pnpm does not switch for dlx

```
pnpm@12.28.0 dlx lockfile-probe
```

## `vpx lockfile-probe`

the dlx fallback of vpx does not switch

```
pnpm@12.28.0 dlx lockfile-probe
```

## `pnpm run build --no-lockfile`

a flag after the script name belongs to the script, so pnpm switches to 12.7.0

```
pnpm@12.7.0 run build --no-lockfile
```
