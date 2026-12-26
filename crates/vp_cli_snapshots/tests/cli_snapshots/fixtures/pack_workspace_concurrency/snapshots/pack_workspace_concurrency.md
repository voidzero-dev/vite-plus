# pack_workspace_concurrency

--concurrency limits the builds of all workspace packages together.

## `vp pack`

builds both packages without a limit


## `vpt print-file peak-builds.txt`

the two builds overlap

```
2
```

## `vp pack --concurrency 1`

builds both packages one at a time


## `vpt print-file peak-builds.txt`

only one build runs at a time

```
1
```
