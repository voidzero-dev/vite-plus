# command_dotenv_load_path

## `vpt write-file package.json '{ "name": "app", "varlock": { "loadPath": "./config/" } }
'`


## `vpt mkdir config`


## `vpt write-file config/.env.schema '# @defaultSensitive=false @currentEnv=$APP_ENV
# ---

# @type=enum(development, production)
APP_ENV=development
'`


## `vp dotenv check`

loads the schema at varlock.loadPath

```
pass: Found no errors in 1 config item (1 has a value), loaded from config/.env.schema
```

## `vp dotenv check --env production`

the schema at varlock.loadPath selects the environment

**Exit code:** 1

```
error: --env production would be ignored, because config/.env.schema selects the environment with @currentEnv. Set APP_ENV instead, for example `APP_ENV=production vp dotenv check`.
```

## `vp dotenv init`

varlock init would write a schema that varlock does not load

**Exit code:** 1

```
error: package.json sets `varlock.loadPath` to config, but `varlock init` writes .env.schema here, where varlock does not look. `vp dotenv init` does not support this layout yet: write the schema there yourself and run `vp add varlock@^1.25.0`, or remove `varlock.loadPath`.
```

## `vpt write-file package.json '{ "name": "app", "varlock": { "loadPath": ["./shared/", "./config/"] } }
'`


## `vpt mkdir shared`


## `vpt write-file shared/.env.schema '# @defaultSensitive=false
# ---

SHARED_VALUE=base
'`


## `vp dotenv check --env production`

one entry with @currentEnv makes varlock ignore --env for every entry

**Exit code:** 1

```
error: --env production would be ignored, because config/.env.schema selects the environment with @currentEnv. Set APP_ENV instead, for example `APP_ENV=production vp dotenv check`.
```

## `vpt write-file package.json '{ "name": "app", "varlock": { "loadPath": "./empty/" } }
'`


## `vpt mkdir empty`


## `vp dotenv check`

fails when varlock loads no file

**Exit code:** 1

```
🚨 No .env files found in <workspace>/empty

Run `varlock init` to create a .env.schema file, or use `--path` to specify a file or directory.
error: varlock loaded no .env.schema or env file, so there is nothing to check. Point `varlock.loadPath` in package.json at the directory of the schema.
```
