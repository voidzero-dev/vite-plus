# npm_remove_root_with_workspaces_npmrc

## `vp add testnpm2 --filter=@vite-plus-test/utils -- --no-audit`


## `vpt write-file .npmrc workspaces=true`


## `cd packages/app && vp remove -w testnpm2 -- --no-audit`

Only utils has testnpm2, so npm keeps it and just links app.

```

added 1 package in <duration>
```

## `vpt print-file packages/utils/package.json`

```
{
  "name": "@vite-plus-test/utils",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "testnpm2": "^1.0.1"
  }
}
```
