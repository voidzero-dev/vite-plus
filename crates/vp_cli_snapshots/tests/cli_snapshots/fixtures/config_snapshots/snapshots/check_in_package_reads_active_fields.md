# check_in_package_reads_active_fields

The root config has no fmt or lint block. Each getter of the package config logs its name.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/input.js 'console.log(1);
'`


## `vpt write-file vite.config.mjs 'export default { staged: {} };'`


## `vpt write-file packages/app/vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; const log = (text) => appendFileSync('\''evaluations.txt'\'', text + '\''\n'\''); log('\''evaluated'\''); export default { get fmt() { log('\''fmt'\''); return {}; }, get lint() { log('\''lint'\''); return {}; } };'`


## `cd packages/app && vp check input.js`

Both tools need the config.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

One evaluation, and one read of each block.

```
evaluated
lint
fmt
```

## `vpt write-file packages/app/evaluations.txt `


## `cd packages/app && vp check --no-fmt input.js`

Only Oxlint needs it.

```
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

The fmt getter does not run.

```
evaluated
lint
```

## `vpt write-file packages/app/evaluations.txt `


## `cd packages/app && vp check --no-lint input.js`

Only Oxfmt needs it.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

The lint getter does not run.

```
evaluated
fmt
```

## `vpt write-file packages/app/evaluations.txt `


## `vpt write-file vite.config.mjs 'export default { check: Object.freeze({ fmt: false }) };'`


## `cd packages/app && vp check input.js`

The dynamic root config turns formatting off.

```
note: Format skipped (check.fmt: false in vite.config.ts)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

The fmt getter does not run.

```
evaluated
lint
```
