# static_check

## `vpt mkdir node_modules`


## `vpt write-file vite.config.mjs 'throw new Error('\''evaluated'\''); export default { fmt: { semi: false }, lint: {} }'`


## `vp check input.js`

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt stat-file node_modules/.vite-temp`

Static settings require no runtime snapshot.

```
node_modules/.vite-temp: missing
```
