# check_skips_disabled_fmt

## `vpt write-file vite.config.mjs 'import { appendFileSync } from '\''node:fs'\''; appendFileSync('\''evaluations.txt'\'', '\''evaluated\n'\''); export default { fmt: Object.freeze({ semi: false }), lint: {} }'`


## `vp check --no-fmt input.js`

A dynamic fmt block alone does not require evaluation with --no-fmt.

```
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vp check input.js`

Without the flag, check loads the dynamic semicolon setting.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file evaluations.txt`

Only the second invocation evaluates the config.

```
evaluated
```

## `vpt write-file vite.config.mjs 'throw Error('\''evaluated'\''); export default { check: { fmt: false }, fmt: getFmt(), lint: {} }'`


## `vp check input.js`

A literal check.fmt setting also keeps lint on the static path.

```
note: Format skipped (check.fmt: false in vite.config.ts)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```
