# vpx_script_path_inaccessible_parent

A parent directory that vpx cannot access keeps its place on PATH and does not stop the script.

## `vpt mkdir -p path-order/node_modules/.bin path-order/app/node_modules/.bin`


## `vpt chmod 000 path-order/node_modules`


## `cd path-order/app && PATH=${workspace}/../node_modules/.bin${PATH_SEPARATOR}${PATH} vpx ./print-path.mjs`

```
app/node_modules/.bin
app/../node_modules/.bin
```
