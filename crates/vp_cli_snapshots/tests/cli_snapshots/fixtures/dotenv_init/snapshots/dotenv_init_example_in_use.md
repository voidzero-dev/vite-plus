# dotenv_init_example_in_use

vp dotenv init with an example file that varlock loads as an env file too: the report does not say that the user can delete it, and names its secrets when Git has it.

## `vp install --ignore-scripts`


## `git init -q`


## `vpt write-file .gitignore 'node_modules
.env
.env.production
'`


## `vpt rm .env.production`


## `vpt write-file .env.default '# @currentEnv=$APP_ENV
# ---

APP_ENV=default
PORT=3000
VITE_API_URL=https://default.example.com
SESSION_SECRET=not-a-real-secret-value
'`


## `vp dotenv init`

the secret has its value only in .env.default, which Git has, and .env.default wins over .env

```
pass: Created .env.schema with 6 items from .env.default and .env
  public           VITE_API_URL
  public, dynamic  APP_ENV, PORT, HOST
  sensitive        SESSION_SECRET, DATABASE_URL
  changed          env.varlock.d.ts, tsconfig.app.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The example values of VITE_API_URL and SESSION_SECRET are `@example` now, because varlock uses a value in the schema as the default.
In development and production, no env file sets APP_ENV and PORT, so the app now gets their values in .env.schema.
Keep .env.default: varlock loads it as an env file too, because `@currentEnv` can select it.
warn: varlock takes VITE_API_URL from .env.default, which Vite does not load, so the app gets another value now.
warn: Git does not ignore .env.default, which has the value of SESSION_SECRET. Add the file to .gitignore, or keep the value in a file that Git ignores. Also remove the `@example` of SESSION_SECRET from .env.schema, which has the same value. If a commit has it already, also run `git rm --cached .env.default`, and replace the secret.
pass: Found no errors in 6 config items (6 have a value), loaded from .env.schema, .env, .env.default
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt rm .env.schema .env.default`


## `vpt write-file .env.example '# @currentEnv=$APP_ENV
# ---

APP_ENV=fallback($DEPLOY_ENV, development)
PORT=3000
SESSION_SECRET=not-a-real-secret-value
'`


## `vp dotenv init`

only varlock can tell whether the environment is `example`, and the secret is an example

```
pass: Created .env.schema with 7 items from .env.example and .env
  public           VITE_API_URL
  public, dynamic  PORT, HOST, DEPLOY_ENV
  sensitive        SESSION_SECRET, DATABASE_URL
  unclear          APP_ENV
  changed          env.varlock.d.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The example value of SESSION_SECRET is an `@example` now, because varlock uses a value in the schema as the default.
No env file here sets APP_ENV and PORT, so the app now gets their values in .env.schema.
.env.schema takes the place of .env.example. Delete that file only if no environment has the name `example`: varlock would load it there.
pass: Found no errors in 7 config items (5 have a value), loaded from .env.schema, .env
warn: varlock has warnings for 1 item: APP_ENV. Run `vp dotenv explain` to see them.
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt rm .env.schema`


## `vpt write-file .env.example 'PORT=3000
'`


## `vpt write-file .env '# @import(./.env.example)
# ---

PORT=4000
'`


## `vp dotenv init`

a load without .env.example would fail

```
pass: Created .env.schema with 1 item from .env.example and .env
  public, dynamic  PORT
  changed          env.varlock.d.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
Keep .env.example: another file imports it.
pass: Found no errors in 1 config item (1 has a value), loaded from .env.schema, .env.example, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```
