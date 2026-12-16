# check_snapshot_lifetime

## `vpt write-file node_modules/.vite-temp/keep.txt keep`


## `vp check --fix input.js`


## `vpt print-file evaluations.txt`

Both tools reuse the runtime config from check.

```
evaluated
```

## `vpt list-dir node_modules/.vite-temp`

Check removes its own file on exit and preserves other files.

```
keep.txt
```
