# pnpm_range_runs_installed_version_offline

Only pnpm 12.28.0 is installed and no registry answers. When pnpm does not switch to the locked version, the installed version satisfies the range and nothing is downloaded.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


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

## `vp env exec --node 22.23.4 pnpm install --offline --no-lockfile`

a selected Node.js version keeps the flags of the pnpm command

```
pnpm@12.28.0 install --offline --no-lockfile
```

## `vp env exec --node 22.23.4 pnpm dlx lockfile-probe`

the same applies to pnpm dlx

```
pnpm@12.28.0 dlx lockfile-probe
```

## `vpx lockfile-probe`

pnpm does not switch for dlx, so vpx runs the installed 12.28.0

**→ expect-milestone:** `text:vpx-download:ready`

```
`lockfile-probe` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `y`

```
`lockfile-probe` is not installed. Download it from npm and run it? (yes/No/always/never): y
pnpm@12.28.0 dlx lockfile-probe
```

## `pnpm -C docs install --offline`

docs is a different project without a lockfile

```
pnpm@12.28.0 -C docs install --offline
```

## `pnpm config get registry`

a config query does not need the locked version

```
pnpm@12.28.0 config get registry
```

## `vp pm config get registry`

vp pm config does not need it also

```
pnpm@12.28.0 config get registry
```

## `vpt write-file pnpm-workspace.yaml 'packages:
  - member
'`


## `cd member && pnpm install --ignore-workspace --offline --ignore-scripts`

a standalone member does not use the lockfile of the workspace

```
pnpm@12.28.0 install --ignore-workspace --offline --ignore-scripts
```
