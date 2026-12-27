# check_in_workspace_package

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app" }'`


## `vpt write-file packages/app/input.js 'export const value = 1
'`


## `cd packages/app && vp check --fix input.js`

```
pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

Both tools reuse the root config that check evaluated in the package directory.

```
evaluated
```
