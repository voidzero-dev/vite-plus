# npm_remove_from_workspace_member

## `vp add testnpm2 test-vite-plus-install -w --filter=* -- --no-audit`

```

added 4 packages in <duration>
```

## `cd packages/app && vp remove -w testnpm2 -- --no-audit`

Remove testnpm2 only from the root.

```

up to date in <duration>
```

## `cd packages/app && vp remove -r test-vite-plus-install -- --no-audit`

Remove test-vite-plus-install from the root and both workspaces.

```

removed 1 package in <duration>
```

## `vpt print-file package.json packages/app/package.json packages/utils/package.json`

```
{
  "name": "command-remove-npm10-with-workspace",
  "version": "1.0.0",
  "workspaces": [
    "packages/*"
  ],
  "packageManager": "npm@10.9.4"
}
{
  "name": "app",
  "dependencies": {
    "testnpm2": "^1.0.1"
  }
}
{
  "name": "@vite-plus-test/utils",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "testnpm2": "^1.0.1"
  }
}
```
