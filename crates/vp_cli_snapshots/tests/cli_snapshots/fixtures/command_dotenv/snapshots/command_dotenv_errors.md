# command_dotenv_errors

## `vp dotenv check`

fails without a schema instead of passing an empty config

**Exit code:** 1

```
error: No .env.schema in <workspace>, and its package.json sets no `varlock.loadPath`. Run this command from the project root, or run `vp dotenv init` to create a schema.
```

## `vp dotenv exec --mode production -- node`

an unknown option before the command is rejected, not run as the command

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: unexpected argument '--mode' found

  tip: to pass '--mode' as a value, use '-- --mode'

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

## `vp dotenv scan --staged dist`

a staged scan covers the whole index

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: the argument '--staged' cannot be used with '[PATH]...'

Usage: vp dotenv scan --staged [PATH]...

For more information, try '--help'.
```
