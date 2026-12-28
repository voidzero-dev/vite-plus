# vpx_runs_installed_package_offline

The command of a package can have another name, as typescript has tsc. In CI and offline, vpx runs what the project already has.

## `vpt cp -r installed node_modules`


## `vpt mkdir src`


## `vpx fake-typescript a --help`

Arguments belong to the binary; exit code 3 propagates

**Exit code:** 3

```
fake-typescript@6.0.0: a --help
```

## `cd src && vpx fake-typescript b`

The package is found from a subdirectory

**Exit code:** 3

```
fake-typescript@6.0.0: b
```

## `vpx fake-typescript-next c`

An alias of version 7 has the same command, and node_modules/.bin has the one of version 6

```
fake-typescript@7.0.0: c
```

## `vpx fake-cowsay d`

This package is only installed under an alias

```
fake-cowsay@1.0.0: d
```

## `cd npm-project && vpx npm-project e`

A command of the project itself

```
npm-project: e
```

## `vpx fake-tools`

With several binaries, the user has to choose

**Exit code:** 1

```
error: vpx: 'fake-tools' is installed, but it has no binary with that name
note: Run one of its binaries: fake-a, fake-b
```

## `vpx vp-test-echo`

A package that is not installed is still refused

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed
note: Add it to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```
