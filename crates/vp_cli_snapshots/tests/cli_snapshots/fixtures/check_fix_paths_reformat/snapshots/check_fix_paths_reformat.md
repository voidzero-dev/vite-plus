# check_fix_paths_reformat

## `NODE_OPTIONS=--require ./oxfmt-trace.cjs vp check --fix src/index.js src/clean.js`

the lint fix changes src/index.js, so the format pass runs again for that file

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 2 files (<duration>, <n> threads)
```

## `vpt print-file oxfmt-calls.log`

the second oxfmt process gets only src/index.js

```
oxfmt --no-error-on-unmatched-pattern src/index.js src/clean.js
oxfmt --no-error-on-unmatched-pattern src/index.js
```

## `vpt rm oxfmt-calls.log`


## `vpt print-file src/index.js`

```
function hello(x) {
  if (x) {
    return "hello";
  }
  return "world";
}

export { hello };
```

## `vpt print-file src/clean.js`

```
function world(x) {
  return x ? "world" : "hello";
}

export { world };
```

## `NODE_OPTIONS=--require ./oxfmt-trace.cjs vp check --fix src/index.js src/clean.js`

nothing is left to fix, so the second format pass is skipped

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 2 files (<duration>, <n> threads)
```

## `vpt print-file oxfmt-calls.log`

oxfmt runs once

```
oxfmt --no-error-on-unmatched-pattern src/index.js src/clean.js
```

## `vpt rm oxfmt-calls.log oxfmt-trace.cjs`


## `vpt print-file src/index.js`

```
function hello(x) {
  if (x) {
    return "hello";
  }
  return "world";
}

export { hello };
```

## `vp check`

```
pass: All 4 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 3 files (<duration>, <n> threads)
```
