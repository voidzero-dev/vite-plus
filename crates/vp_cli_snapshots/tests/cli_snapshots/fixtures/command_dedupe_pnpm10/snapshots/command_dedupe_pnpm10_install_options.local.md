# command_dedupe_pnpm10_install_options

## `vp dedupe --lockfile-only`

write the lockfile without installing dependencies

```
```

## `vpt stat-file pnpm-lock.yaml --assert file`

```
pnpm-lock.yaml: file
```

## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp dedupe`

install dependencies to populate the cache

```
Already up to date

dependencies:
 testnpm2 1.0.1

optionalDependencies:
 test-vite-plus-package-optional 1.0.0

devDependencies:
 test-vite-plus-package 1.0.0
```

## `vp dedupe --offline --ignore-scripts --silent`

accept the combined options and finish without output

```
```
