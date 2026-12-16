# snapshot_directory_lifetime

## `vpt write-file node_modules/.vite-temp/keep.txt keep`


## `vp run --no-cache inspect`

The task sees its parent's static snapshot under node_modules/.vite-temp.

```
$ node inspect.mjs ⊘ cache disabled
```

## `vpt list-dir node_modules/.vite-temp`

Only the invocation's own directory was removed on exit.

```
keep.txt
```
