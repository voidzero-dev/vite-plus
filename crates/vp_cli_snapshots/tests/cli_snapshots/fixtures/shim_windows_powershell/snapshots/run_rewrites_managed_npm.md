# run_rewrites_managed_npm

## `node prepare.cjs npm`


## `vp run probe`

```
$ npm --flag "value with spaces" 'path/file' ⊘ cache disabled
launcher=ps1
arguments, environment, cwd, and Node selection preserved
```

## `vp run probe --registry=https://example.com`

An option with a colon keeps the batch launcher.

```
$ npm --flag "value with spaces" 'path/file' --registry=https://example.com ⊘ cache disabled
launcher=cmd
arguments, environment, cwd, and Node selection preserved
extra arguments: ["--registry=https://example.com"]
```
