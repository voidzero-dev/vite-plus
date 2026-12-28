# vpx_runs_installed_package_offline

A package can have a command with another name, as typescript has tsc. In CI and offline, vpx runs it if the package is installed.

## `vpt mkdir -p node_modules/.bin node_modules/fake-typescript node_modules/fake-tools src`


## `vpt write-file node_modules/fake-typescript/package.json '{ "name": "fake-typescript", "bin": { "fake-tsc": "tsc.sh" } }'`


## `vpt write-file node_modules/fake-tools/package.json '{ "name": "fake-tools", "bin": { "fake-a": "a.sh", "fake-b": "b.sh" } }'`


## `vpt write-file node_modules/.bin/fake-tsc '#'\!'/bin/sh
echo "fake-tsc: $*"
exit 3
'`


## `vpt chmod +x node_modules/.bin/fake-tsc`


## `vpx fake-typescript a --help`

Arguments belong to the binary; exit code 3 propagates

**Exit code:** 3

```
fake-tsc: a --help
```

## `cd src && vpx fake-typescript b`

The package is found from a subdirectory

**Exit code:** 3

```
fake-tsc: b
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
