# command_add_npm10_from_workspace_member

## `cd packages/app && vp add testnpm2 -D -w -- --no-audit`

should add package to the workspace root only

```

added 3 packages in <duration>
```

## `vpt print-file package.json packages/app/package.json packages/utils/package.json`

```
{
  "name": "command-add-npm10-with-workspace",
  "version": "1.0.0",
  "workspaces": [
    "packages/*"
  ],
  "packageManager": "npm@10.9.4",
  "devDependencies": {
    "testnpm2": "^1.0.1"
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
