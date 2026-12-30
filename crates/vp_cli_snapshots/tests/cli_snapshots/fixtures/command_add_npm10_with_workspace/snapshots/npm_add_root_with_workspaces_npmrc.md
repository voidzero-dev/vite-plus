# npm_add_root_with_workspaces_npmrc

## `vpt write-file .npmrc workspaces=true`


## `cd packages/app && vp add -w ./local -- --no-audit`


## `vpt print-file package.json packages/app/package.json packages/utils/package.json`

Only the root gets the dependency.

```
{
  "name": "command-add-npm10-with-workspace",
  "version": "1.0.0",
  "workspaces": [
    "packages/*"
  ],
  "packageManager": "npm@10.9.4",
  "dependencies": {
    "app-local": "file:packages/app/local"
  }
}
{
  "name": "app"
}
{
  "name": "@vite-plus-test/utils",
  "version": "1.0.0",
  "private": true
}
```
