# dotenv_init_client_app

vp dotenv init in an app with env files: the values decide which items are secrets and which types fit, and the report names each group of items.

## `vp install --ignore-scripts`


## `git init -q`


## `vpt write-file .gitignore 'node_modules
.env*
'\!'.env.example
'`


## `SESSION_SECRET=a-real-secret-of-the-shell vp dotenv init`

no value is in the output

```
pass: Created .env.schema with 8 items from .env.example, .env, and .env.production
  public           VITE_API_URL
  public, dynamic  MAX_TOKENS, PORT
  sensitive        STRIPE_KEY, SESSION_SECRET, VITE_MAPS_KEY, DATABASE_URL
  unclear          SHOP_ID
  changed          .gitignore, env.d.ts, tsconfig.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
The example values of STRIPE_KEY and SESSION_SECRET are `@example` now, because varlock uses a value in the schema as the default.
.env.schema takes the place of .env.example, which you can delete.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: varlock reports errors for DATABASE_URL in the env files of production. Run `vp dotenv check --env production` to see them. Put a value with a plain `$` in single quotes. For a reference, such as `$NAME`, add `# @public` and `NAME=` to .env.schema, also for a variable of the shell.
warn: VITE_MAPS_KEY has a public prefix, but the value looks like a secret, so client code cannot read it now. If it is no secret, mark it `@public`. If it is one, use it only in server code, under a name without the prefix, and replace it: the builds until now contain it.
pass: Found no errors in 8 config items (7 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file .env.schema`

the examples are the texts of .env.example, and not the values of the shell

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# The address of the API
# @type=url
VITE_API_URL=http://localhost:3000/api

# Ask the team for the key
# @sensitive @example="<your key>"
STRIPE_KEY=
# @sensitive @example="change-me"
SESSION_SECRET=

# @sensitive
VITE_MAPS_KEY=

# @sensitive
DATABASE_URL=

# @public @dynamic @type=number
MAX_TOKENS=

# @public @dynamic @type=port
PORT=

SHOP_ID=
```

## `vpt print-file .gitignore`

Git must not ignore the schema

```
node_modules
.env*
!.env.example
!.env.schema
```

## `vpt print-file tsconfig.json`

```
{
  "compilerOptions": { "strict": true, "skipLibCheck": true },
  "include": ["src", "env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { ignorePatterns: ['env.d.ts'], singleQuote: true },
});
```

## `vpt replace-file-content .env.production pa$word 'postgres://shop:pa$word@db/shop'`


## `vp dotenv check --env production`

```
pass: Found no errors in 8 config items (7 have a value), loaded from .env.schema, .env, .env.production
```
