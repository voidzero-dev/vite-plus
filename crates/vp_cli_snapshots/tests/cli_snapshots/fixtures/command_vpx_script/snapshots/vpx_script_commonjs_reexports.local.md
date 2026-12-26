# vpx_script_commonjs_reexports

An ES module imports names from a CommonJS file that re-exports a .cjs file, as in plain Node.js. require() still finds a .cjs file without its extension, and the loader still transforms it. Node.js 22.18.0 runs the ESM hooks off-thread, and the later releases run them in-thread.

## `vpt mkdir -p node_modules/cjs-dep`


## `vpt write-file node_modules/cjs-dep/package.json '{ "name": "cjs-dep", "main": "./index.cjs" }
'`


## `vpt write-file node_modules/cjs-dep/index.cjs 'module.exports = require('\''./impl.cjs'\'');
'`


## `vpt write-file node_modules/cjs-dep/impl.cjs 'exports.packaged = '\''packaged'\'';
'`


## `vpx ./main.mjs`

```
22.18.0 local packaged
local Service both.cjs
.cjs function
```

## `VP_NODE_VERSION=24.22.1 vpx ./main.mjs`

```
24.22.1 local packaged
local Service both.cjs
.cjs function
```

## `VP_NODE_VERSION=26.12.1 vpx ./main.mjs`

```
26.12.1 local packaged
local Service both.cjs
.cjs function
```
