# vpx_runs_local_package_directory_offline

A path to a local package names what to run, so vpx neither asks nor refuses. npm runs it offline.

## `vpt mkdir npm-project/no-package`


## `cd npm-project && vpx ./tool a`

```
tool: a
```

## `cd npm-project && vpx file:./tool b`

```
tool: b
```

## `cd npm-project && vpx . c`

```
npm-project: c
```

## `cd npm-project/no-package && vpx .`

Not a package directory

**Exit code:** 1

```
error: vpx: '.' is a directory without a package.json
```
