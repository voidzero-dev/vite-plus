# npm_remove_keeps_global_npmrc

## `vp add testnpm2 -w -- --no-audit`


## `cd packages/app && NPM_CONFIG_PREFIX=../../global-prefix vp remove -w testnpm2 -- --no-audit`

The global npmrc sets dry-run, so nothing is removed.

```
remove testnpm2 1.0.1

removed 1 package in <duration>
```

## `vpt print-file package.json`

```
{
  "name": "command-remove-npm10-with-workspace",
  "version": "1.0.0",
  "workspaces": [
    "packages/*"
  ],
  "packageManager": "npm@10.9.4",
  "dependencies": {
    "testnpm2": "^1.0.1"
  }
}
```
