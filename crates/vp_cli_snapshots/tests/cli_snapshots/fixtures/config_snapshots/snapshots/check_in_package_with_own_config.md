# check_in_package_with_own_config

The root config has no fmt or lint block, so the config of the package applies.

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; appendFileSync('\''evaluations.txt'\'', '\''root\n'\''); export default Object.freeze({ staged: {} });'`


## `vpt write-file packages/app/package.json '{ "name": "app", "type": "module" }'`


## `vpt write-file packages/app/vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; appendFileSync('\''evaluations.txt'\'', '\''app\n'\''); export default { fmt: Object.freeze({ semi: false }), lint: Object.freeze({ rules: { '\''no-console'\'': '\''error'\'' } }) };'`


## `vpt write-file packages/app/input.js 'console.log(1)
'`


## `cd packages/app && vp check input.js`

Both blocks of the package apply.

**Exit code:** 1

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
error: Lint issues found
× eslint(no-console): Unexpected console statement.
   ╭─[input.js:1:1]
 1 │ console.log(1)
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

Check evaluates each config once, and both tools reuse it.

```
root
app
```

## `vpt write-file packages/app/evaluations.txt `


## `vpt write-file packages/app/vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; appendFileSync('\''evaluations.txt'\'', '\''app\n'\''); export default { fmt: Object.freeze({ semi: false }) };'`


## `cd packages/app && vp check input.js`

Without a lint block in the package, Oxlint continues with the root config and finds none there either.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

Still one evaluation of each config.

```
root
app
```
