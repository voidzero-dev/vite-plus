# check_skips_fmt_getter

## `vpt write-file vite.config.mjs 'export default { lint: Object.freeze({}), get fmt() { throw Error('\''unexpected fmt read'\'') } }'`


## `vp check --no-fmt input.js`

Dynamic lint settings still need JavaScript.

```
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vp check input.js`

With formatting enabled, the getter error identifies the config file.

**Exit code:** 1

```
error: Failed to resolve vite config: GenericFailure, Failed to load config from <workspace>/vite.config.mjs: unexpected fmt read
```

## `vpt write-file vite.config.mjs 'export default { check: Object.freeze({ fmt: false }), get fmt() { throw Error('\''unexpected fmt read'\'') } }'`


## `vp check input.js`

The config can also disable formatting at runtime.

```
note: Format skipped (check.fmt: false in vite.config.ts)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```
