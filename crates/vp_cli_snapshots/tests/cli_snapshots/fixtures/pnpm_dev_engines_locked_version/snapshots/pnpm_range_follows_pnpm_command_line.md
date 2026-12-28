# pnpm_range_follows_pnpm_command_line

The flags of a pnpm command decide whether pnpm switches to the locked version, so they decide the version that Vite+ launches.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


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

**→ expect-milestone:** `text:vpx-download:ready`

```
`lockfile-probe` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `y`

```
`lockfile-probe` is not installed. Download it from npm and run it? (yes/No/always/never): y
pnpm@12.28.0 dlx lockfile-probe
```

## `pnpm run build --no-lockfile`

a flag after the script name belongs to the script, so pnpm switches to 12.7.0

```
pnpm@12.7.0 run build --no-lockfile
```

## `pnpm build --no-lockfile`

pnpm runs a word that is not a command as a script, so the flag belongs to the script also

```
pnpm@12.7.0 build --no-lockfile
```

## `pnpm --no-lockfile build`

before the script name, the flag belongs to pnpm

```
pnpm@12.28.0 --no-lockfile build
```

## `vp env exec --node 22.23.4 pnpm install --no-lockfile`

a selected Node.js version keeps the flags of the pnpm command

```
pnpm@12.28.0 install --no-lockfile
```

## `vp env exec --node 22.23.4 pnpm install`

without the flag, the same command runs the locked 12.7.0

```
pnpm@12.7.0 install
```

## `vp env exec --node 22.23.4 --package-manager pnpm@12.28.0 pnpm install`

an explicit package manager has priority over the locked version

```
pnpm@12.28.0 install
```
