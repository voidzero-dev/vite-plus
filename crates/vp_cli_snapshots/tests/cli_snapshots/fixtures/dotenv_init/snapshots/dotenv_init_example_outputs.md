# dotenv_init_example_outputs

vp dotenv init with env files whose header has decorators that write files: no file of the user changes.

## `vp install --ignore-scripts`


## `vpt write-file .env.example '# @generateTsTypes(path=env.d.ts)
# @generatePythonEnv(path=env.py)
# ---

# @type=port
PORT=3000
'`


## `vpt write-file env.py 'PORT = 3000
'`


## `vp dotenv init`

the schema would keep the Python decorator

**Exit code:** 1

```
error: varlock would replace your files, so Vite+ created no schema:
  .env.example: `@generatePythonEnv(...)` would replace your env.py. Change its `path`, for example to env.varlock.py.
```

## `vpt write-file .env.example '# @generateTsTypes(path=env.d.ts)
# ---

# @type=port
PORT=3000
'`


## `vpt write-file .env '# @generateTsTypes(path=env.d.ts)
# ---

PORT=4000
'`


## `vp dotenv init`

each load of .env would write the types

**Exit code:** 1

```
error: varlock would replace your files, so Vite+ created no schema:
  .env: `@generateTsTypes(...)` would replace your env.d.ts. Remove it: .env.schema writes the types.
```

## `vpt write-file .env 'PORT=4000
'`


## `vpt write-file .env.example '# @import(./shared/)
# ---

# @type=port
PORT=3000
'`


## `vpt mkdir shared`


## `vpt write-file shared/.env.schema '# @generateTsTypes(path=../env.d.ts, executeWhenImported=true)
# ---
API_KEY=
'`


## `vp dotenv init`

the schema would keep the import, which writes the types too

**Exit code:** 1

```
error: varlock would replace your files, so Vite+ created no schema:
  shared/.env.schema: `@generateTsTypes(...)` would replace your env.d.ts. Change its `path`, for example to ../env.varlock.d.ts.
```

## `vpt rm .env.example`


## `vpt write-file .env.default '# @currentEnv=$APP_ENV
# @generateTsTypes(path=env.d.ts)
# ---

APP_ENV=default
PORT=3000
'`


## `vp dotenv init`

the schema would load .env.default as the env file of the environment

**Exit code:** 1

```
error: varlock would replace your files, so Vite+ created no schema:
  .env.default: `@generateTsTypes(...)` would replace your env.d.ts. Remove it: .env.schema writes the types.
```

## `vpt rm .env.default`


## `vpt stat-file .env.schema`

no schema

```
.env.schema: missing
```

## `vpt write-file .env.example '# @generateTsTypes(path=env.d.ts)
# ---

# @type=port
PORT=3000
'`


## `vpt write-file .env '# @generateTsTypes(path=env.d.ts, auto=false)
# ---

PORT=4000
'`


## `vp dotenv init`

the types go to env.varlock.d.ts: a load does not write those of .env

```
pass: Created .env.schema with 2 items from .env.example, .env, and .env.production
  public           VITE_API_URL
  public, dynamic  PORT
  changed          env.varlock.d.ts, tsconfig.app.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
.env.schema takes the place of .env.example, which you can delete.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
pass: Found no errors in 2 config items (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file env.d.ts env.py`

unchanged

```
/// <reference types="vite/client" />
PORT = 3000
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)
# ----------

# ---

# @type=port
# @public @dynamic
PORT=3000

# @type=url
VITE_API_URL=
```

## `vp dotenv init`

init does not run varlock codegen, which would write them too

```
pass: Kept .env.schema
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: env.d.ts is your own file, but .env writes the types to it, so varlock replaces it each time it generates them. Change the `path` of `@generateTsTypes(...)` there to env.varlock2.d.ts, then run `vp dotenv init` again.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```
