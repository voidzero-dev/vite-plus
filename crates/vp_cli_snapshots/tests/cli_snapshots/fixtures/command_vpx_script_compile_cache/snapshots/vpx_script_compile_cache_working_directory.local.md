# vpx_script_compile_cache_working_directory

The working directory can be another project than the one of the script, so its cache stays as it is.

## `vpt write-file node_modules/.cache/oxc-node/2020-01/entry `

```
```

## `vpt mkdir -p other/node_modules`

```
```

## `vpt write-file other/main.mjs console.log('other');`

```
```

## `vpx -`

A script from stdin, here an empty one, has no project

```
```

## `vpx --entry-url file:other/main.mjs`

Node.js does not make a path from this URL

```
other
```

## `vpt list-dir node_modules/.cache/oxc-node`

```
2020-01
```

## `vpx ./other/main.mjs`

A path uses the cache of its own project

```
other
```

## `vpt list-dir node_modules/.cache/oxc-node`

```
2020-01
```

## `vpt list-dir other/node_modules/.cache`

```
oxc-node
```
