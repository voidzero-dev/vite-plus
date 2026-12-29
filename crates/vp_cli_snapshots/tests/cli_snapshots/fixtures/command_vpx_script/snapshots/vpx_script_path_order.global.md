# vpx_script_path_order

The nearest node_modules/.bin is first on PATH, also if PATH already has it.

## `vpt mkdir -p path-order/node_modules/.bin path-order/app/node_modules/.bin`


## `cd path-order/app && PATH=${workspace}/node_modules/.bin${PATH_SEPARATOR}${PATH} vpx ./print-path.mjs`

```
app/node_modules/.bin
node_modules/.bin
```
