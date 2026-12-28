# check_in_package_isolates_shared_preset

Both configs import the same preset. One of them changes a nested object of it for itself.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file node_modules/preset/package.json '{ "name": "preset", "type": "module", "exports": "./index.js" }'`


## `vpt write-file node_modules/preset/index.js 'export const lint = { rules: { eqeqeq: '\''error'\'' } };
'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/input.js 'export const same = (a, b) => a == b;
'`


## `vpt write-file vite.config.mjs 'import { lint } from '\''preset'\''; export default { lint: { extends: [lint] } };'`


## `vpt write-file packages/app/vite.config.mjs 'import { lint } from '\''preset'\''; const local = { ...lint }; local.rules.eqeqeq = '\''off'\''; export default { fmt: Object.freeze({}) };'`


## `cd packages/app && vp check --fix input.js`

The package turns eqeqeq off, but the lint block of the root applies.

**Exit code:** 1

```
error: Lint issues found
× eslint(eqeqeq): Expected === and instead saw ==
   ╭─[input.js:1:33]
 1 │ export const same = (a, b) => a == b;
   ·                                 ──
   ╰────
  help: Prefer === operator

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
pass: Formatting completed for checked files (<duration>)
```

## `vpt write-file vite.config.mjs 'import { lint } from '\''preset'\''; const local = { ...lint }; local.rules.eqeqeq = '\''off'\''; export default Object.freeze({ staged: {} });'`


## `vpt write-file packages/app/vite.config.mjs 'import { lint } from '\''preset'\''; export default { fmt: Object.freeze({}), lint: { extends: [lint] } };'`


## `cd packages/app && vp check input.js`

The root turns eqeqeq off, but the lint block of the package applies.

**Exit code:** 1

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
error: Lint issues found
× eslint(eqeqeq): Expected === and instead saw ==
   ╭─[input.js:1:33]
 1 │ export const same = (a, b) => a == b;
   ·                                 ──
   ╰────
  help: Prefer === operator

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```
