# pnpm_range_reads_lock_of_pnpm_project

pnpm reads the lockfile of the project that it runs in. --dir and --ignore-workspace select that project.

## `vpt mkdir -p $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0`


## `vpt cp -r pnpm-installs/12.7.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.7.0/$VPT_REGISTRY_KEY`


## `vpt cp -r pnpm-installs/12.28.0 $VP_HOME/package_manager/pnpm/.cache-v1/12.28.0/$VPT_REGISTRY_KEY`


## `pnpm -C docs install`

docs has no lockfile, so the root lockfile does not select the version

```
pnpm@12.28.0 -C docs install
```

## `pnpm --dir=docs install`

--dir is the long form of -C

```
pnpm@12.28.0 --dir=docs install
```

## `cd docs && pnpm -C .. install`

from docs, -C selects the root project, which locks 12.7.0

```
pnpm@12.7.0 -C .. install
```

## `pnpm build --dir docs`

after a script name, --dir is an argument of the script, so the root project selects the version

```
pnpm@12.7.0 build --dir docs
```

## `pnpm run build --dir docs`

pnpm run does the same

```
pnpm@12.7.0 run build --dir docs
```

## `pnpm --dir docs build`

before the script name, --dir selects the docs project

```
pnpm@12.28.0 --dir docs build
```

## `vpt write-file pnpm-workspace.yaml 'packages:
  - member
'`


## `cd member && pnpm install`

a workspace member uses the lockfile of the workspace

```
pnpm@12.7.0 install
```

## `cd member && pnpm install --ignore-workspace`

--ignore-workspace makes the member a standalone project without a lockfile

```
pnpm@12.28.0 install --ignore-workspace
```

## `cd member && vp install -- --ignore-workspace`

vp install passes the flag to pnpm

```
VITE+ - The Unified Toolchain for the Web

pnpm@12.28.0 install --ignore-workspace
```

## `pnpm install --ignore-workspace`

at the root, the standalone project has the lockfile

```
pnpm@12.7.0 install --ignore-workspace
```
