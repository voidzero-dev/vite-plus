# command_dotenv_errors

## `vp dotenv check`

fails without a schema instead of passing an empty config

**Exit code:** 1

```
error: No .env.schema in <workspace>, and its package.json sets no `varlock.loadPath`. Run this command from the project root, or run `vp dotenv init` to create a schema.
```

## `vp dotenv exec --env production -- node`

an option before the command is rejected, not run as the command

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: unexpected argument '--env' found

  tip: to pass '--env' as a value, use '-- --env'

Usage: vp dotenv exec [OPTIONS] <COMMAND>...

For more information, try '--help'.
```

## `vp dotenv print --format yaml`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: invalid value 'yaml' for '--format <format>'
  [possible values: env, json, shell]

For more information, try '--help'.
```
