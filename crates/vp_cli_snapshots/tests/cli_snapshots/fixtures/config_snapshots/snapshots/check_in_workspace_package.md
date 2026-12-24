# check_in_workspace_package

## `vpt write-file package.json '{ "private": true, "type": "module", "workspaces": ["packages/*"] }'`


## `vpt write-file packages/app/package.json '{ "name": "app" }'`


## `vpt write-file packages/app/input.js 'export const value = 1
'`


## `cd packages/app && vp check --no-lint input.js`

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
```

## `vpt print-file packages/app/evaluations.txt`

The tool reuses the root config that check evaluated in the package directory.

```
evaluated
```
