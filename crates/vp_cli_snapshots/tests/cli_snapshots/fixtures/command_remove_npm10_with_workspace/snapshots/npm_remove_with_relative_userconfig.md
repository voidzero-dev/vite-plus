# npm_remove_with_relative_userconfig

## `vp add testnpm2 -w -- --no-audit`


## `cd packages/app && vp remove -w testnpm2 -- --no-audit --userconfig dry-run.npmrc`

Read the config from the current directory, so nothing is removed.

```
remove testnpm2 1.0.1

removed 1 package in <duration>
```

## `cd packages/app && npm_config_userconfig=dry-run.npmrc vp remove -w testnpm2 -- --no-audit`

The environment variable works the same way.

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
