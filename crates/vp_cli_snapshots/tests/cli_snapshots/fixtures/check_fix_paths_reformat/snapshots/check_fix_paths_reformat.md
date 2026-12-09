# check_fix_paths_reformat

## `vp check --fix src/index.js`

the lint fix changes the listed file, so the format pass runs again

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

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

## `vp check --fix src/index.js`

nothing is left to fix, so the second format pass is skipped

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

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
pass: All 3 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings or lint errors in 2 files (<duration>, <n> threads)
```
