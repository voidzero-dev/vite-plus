# check_in_package_keeps_exit_code

The config of the package needs a variable. Without it, the config sets the exit code, but still returns its settings.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/input.js 'console.log(1);
'`


## `vpt write-file vite.config.mjs 'export default {};'`


## `vpt write-file packages/app/vite.config.mjs 'if ('\!'process.env.REVIEW_TOKEN) process.exitCode = 1; export default { fmt: Object.freeze({}), lint: Object.freeze({}) };'`


## `cd packages/app && vp check input.js`

Oxlint loads the config itself and exits with the code.

**Exit code:** 1

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `cd packages/app && REVIEW_TOKEN=1 vp check input.js`

With the variable, the check passes.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```
