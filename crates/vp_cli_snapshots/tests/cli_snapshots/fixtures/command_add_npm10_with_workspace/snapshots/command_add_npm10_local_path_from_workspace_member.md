# command_add_npm10_local_path_from_workspace_member

## `cd packages/app && vp add -w local/ -- --no-audit`


## `vpt print-file package.json packages/app/package.json`

The root depends on the member's local package.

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
```
