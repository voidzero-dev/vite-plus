# pack_config_function

A pack block can be a function, as in a tsdown config file. It receives the CLI flags.

## `vp pack`


## `vpt list-dir dist`

both entries of the returned config are built

```
cli.mjs
index.mjs
```

## `vp pack --format cjs`


## `vpt list-dir dist-cjs`

the function reads --format

```
cli.cjs
index.cjs
```
