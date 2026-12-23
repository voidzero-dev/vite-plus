# command_add_allow_build_pnpm11

pnpm before 12 takes one package per --allow-build. A comma-separated list and a repeated option both run the build scripts of every named package.

## `vpt json-edit package.json packageManager pnpm@11.24.0`


## `vp add build-a build-b --allow-build=build-a,build-b`


## `vpt stat-file node_modules/build-a/postinstall-ran --assert file`

```
node_modules/build-a/postinstall-ran: file
```

## `vpt stat-file node_modules/build-b/postinstall-ran --assert file`

```
node_modules/build-b/postinstall-ran: file
```

## `vpt print-file pnpm-workspace.yaml`

```
allowBuilds:
  build-a: true
  build-b: true
```

## `vpt rm -rf node_modules pnpm-lock.yaml pnpm-workspace.yaml`


## `vp add build-a build-b --allow-build build-a --allow-build build-b`


## `vpt stat-file node_modules/build-a/postinstall-ran --assert file`

```
node_modules/build-a/postinstall-ran: file
```

## `vpt stat-file node_modules/build-b/postinstall-ran --assert file`

```
node_modules/build-b/postinstall-ran: file
```

## `vpt print-file pnpm-workspace.yaml`

```
allowBuilds:
  build-a: true
  build-b: true
```
