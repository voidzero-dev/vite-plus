# vpx_explicit_path

An explicit path runs the file it names, never one that the same path reaches from node_modules/.bin. An @ in it is part of the path, not a version.

## `vpt mkdir -p node_modules/@acme/tool/bin apps/web/node_modules/@acme/tool/bin apps/web/node_modules/.bin`


## `vpt write-file node_modules/@acme/tool/bin/tool '#'\!'/bin/sh
echo "tool 1.0.0: $*"
exit 3
'`


## `vpt write-file apps/web/node_modules/@acme/tool/bin/tool '#'\!'/bin/sh
echo "tool 2.0.0: $*"
'`


## `vpt write-file apps/web/node_modules/.bin/tool '#'\!'/bin/sh
echo "wrong tool: $*"
'`


## `vpt write-file apps/web/tool '#'\!'/bin/sh
echo "apps/web/tool: $*"
'`


## `vpt chmod +x node_modules/@acme/tool/bin/tool`


## `vpt chmod +x apps/web/node_modules/@acme/tool/bin/tool`


## `vpt chmod +x apps/web/node_modules/.bin/tool`


## `vpt chmod +x apps/web/tool`


## `cd apps/web && vpx ../../node_modules/@acme/tool/bin/tool a --help`

The version at the workspace root, not the one in apps/web; exit code 3 propagates

**Exit code:** 3

```
tool 1.0.0: a --help
```

## `cd apps/web && vpx ./node_modules/@acme/tool/bin/tool b`

The version in apps/web

```
tool 2.0.0: b
```

## `cd apps/web && vpx ./tool c`

node_modules/.bin/tool also exists

```
apps/web/tool: c
```
