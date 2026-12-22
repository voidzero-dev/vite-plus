# dotenv_init_ignored_example

vp dotenv init in an app whose .env.example Git ignores: its values and comments stay out of the schema, which Git has.

## `vp install --ignore-scripts`


## `git init -q`


## `vpt write-file .gitignore 'node_modules
.env*
'`


## `vpt write-file .env.example '# The key of Jane
STRIPE_KEY=sk_live_51H8x9k2eZvKYlo2C
VITE_BETA=true
'`


## `vpt write-file .env.production 'DATABASE_URL='\''postgres://shop:hunter2@db/shop'\''
'`


## `vp dotenv init`

```
pass: Created .env.schema with 9 items from .env.example, .env, and .env.production
  public           VITE_API_URL, VITE_BETA
  public, dynamic  MAX_TOKENS, PORT
  sensitive        VITE_MAPS_KEY, DATABASE_URL, SESSION_SECRET, STRIPE_KEY
  unclear          SHOP_ID
  changed          .gitignore, env.d.ts, tsconfig.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: Git ignores .env.example, so .env.schema has none of its values and comments. If your team can have them, add `!.env.example` to .gitignore, delete .env.schema, and run `vp dotenv init` again.
warn: VITE_MAPS_KEY has a public prefix, but the value looks like a secret, so client code cannot read it now. If it is no secret, mark it `@public`. If it is one, use it only in server code, under a name without the prefix, and replace it: the builds until now contain it.
pass: Found no errors in 9 config items (7 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=url
VITE_API_URL=

# @sensitive
VITE_MAPS_KEY=

# @sensitive
DATABASE_URL=

# @sensitive
SESSION_SECRET=

# @public @dynamic @type=number
MAX_TOKENS=

# @public @dynamic @type=port
PORT=

SHOP_ID=

# @sensitive
STRIPE_KEY=

# @type=boolean
VITE_BETA=
```

## `vpt rm .env.schema`


## `vpt write-file .gitignore 'node_modules
.env*
'\!'.env.example
'`


## `vpt write-file .env.example '# Shows the next version
VITE_BETA=true
'`


## `vpt write-file .env.development 'VITE_BETA=true
'`


## `vp dotenv init`

with the values of the file: init names the environment that has no value of its own

```
pass: Created .env.schema with 8 items from .env.example, .env, .env.development, and .env.production
  public           VITE_BETA, VITE_API_URL
  public, dynamic  MAX_TOKENS, PORT
  sensitive        VITE_MAPS_KEY, DATABASE_URL, SESSION_SECRET
  unclear          SHOP_ID
  changed          .gitignore, env.d.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
In production, no env file sets VITE_BETA, so the app now gets its value in .env.schema.
.env.schema takes the place of .env.example, which you can delete.
The Vite commands load .env.development and .env.production in the Vite mode of the same name. The `vp dotenv` commands load them with `--env`, as in `vp dotenv check --env production`.
warn: VITE_MAPS_KEY has a public prefix, but the value looks like a secret, so client code cannot read it now. If it is no secret, mark it `@public`. If it is one, use it only in server code, under a name without the prefix, and replace it: the builds until now contain it.
pass: Found no errors in 8 config items (8 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```
