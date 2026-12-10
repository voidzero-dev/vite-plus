# pnpm_range_no_lockfile_runs_offline

Only pnpm 12.28.0 is installed and no registry answers. Without the lockfile, the installed version satisfies the range and nothing is downloaded.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/12.28.0`


## `vp install --offline --no-lockfile`

vp install runs the installed 12.28.0

```
VITE+ - The Unified Toolchain for the Web

pnpm@12.28.0 install --offline --no-lockfile
```

## `pnpm install --offline --no-lockfile`

the pnpm shim runs the installed 12.28.0

```
pnpm@12.28.0 install --offline --no-lockfile
```

## `vpx lockfile-probe`

pnpm does not switch for dlx, so vpx runs the installed 12.28.0

```
pnpm@12.28.0 dlx lockfile-probe
```
