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
error: package.json sets `varlock.loadPath` to config, so varlock would not load a .env.schema that init writes here. Run `vp dotenv init` in the directory of the schema that varlock loads, or remove `varlock.loadPath`.
```
