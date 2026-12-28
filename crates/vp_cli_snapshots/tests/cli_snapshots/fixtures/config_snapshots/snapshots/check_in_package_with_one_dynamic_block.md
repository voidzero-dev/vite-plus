# check_in_package_with_one_dynamic_block

Only the fmt block of the package needs JavaScript. JSON has no undefined, so the option also tests how the block is shared.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/input.js 'console.log(1);
'`


## `vpt write-file vite.config.mjs 'export default { staged: {} };'`


## `vpt write-file packages/app/vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; const log = (text) => appendFileSync('\''evaluations.txt'\'', text + '\''\n'\''); log('\''evaluated'\''); export default { lint: {}, fmt: { printWidth: undefined, semi: process.env.NONE === undefined } };'`


## `cd packages/app && vp check input.js`

Oxfmt runs once.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

One evaluation.

```
evaluated
```

## `vpt write-file packages/app/evaluations.txt `


## `cd packages/app && vp check --fix input.js`

Oxfmt runs before and after Oxlint.

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

Both runs share one evaluation.

```
evaluated
```
