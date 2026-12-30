# dotenv_init_existing_schema

vp dotenv init on a schema that the project already has: the schema and the env.d.ts of the app stay, and init says what to change.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=false
# @generateTsTypes(path=types/env.d.ts)
# ---

API_URL=https://example.com
API TOKEN=example
'`


## `vp dotenv init`

varlock cannot read this schema, so init fails and changes nothing

**Exit code:** 1

```
-- Problems encountered in .env.schema --
📁 <workspace>/app/.env.schema

- ❌ Parse error: Expected "=" or [ \t] but "T" found.

📂 <workspace>/app/.env.schema:6:5
API TOKEN=example
----^

error: varlock cannot write the types of .env.schema.
```

## `vpt print-file .env.schema`

unchanged

```
# @defaultSensitive=false
# @generateTsTypes(path=types/env.d.ts)
# ---

API_URL=https://example.com
API TOKEN=example
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# ---

# @type=url
VITE_API_URL=
'`


## `vp dotenv init`

a schema without types for ENV: init names the line to add, with a file that the app does not have

```
pass: Kept .env.schema
.env.schema writes no types for `ENV`. To get them, add `# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)` to its header, then run `vp dotenv init` again.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```

## `vpt write-file .env.schema '# @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ---

# @type=url
VITE_API_URL=
HOST=
# @sensitive
DATABASE_URL=
'`


## `vp dotenv init`

varlock would replace env.d.ts, and items are public by default

```
pass: Kept .env.schema
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: env.d.ts is your own file, but .env.schema writes the types to it, so varlock replaces it each time it generates them. Change the `path` of `@generateTsTypes(...)` to env.varlock.d.ts, then run `vp dotenv init` again.
warn: Each item of .env.schema without `@sensitive` is public (`@defaultSensitive=false`), so client code can read it. To make only `VITE_*` items public, set `@defaultSensitive=inferFromPrefix('VITE_')`.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt print-file vite.config.ts`

unchanged

```
import { defineConfig } from "vite-plus";

// https://vite.dev/config/
export default defineConfig({
  resolve: {
    alias: {
      "@": "/src",
    },
  },
});
```

## `vpt write-file .env '# @currentEnv=$APP_ENV
# ---

APP_ENV=development
VITE_API_URL=https://api.example.com
'`


## `vp dotenv init`

`.env` selects the environment, so no note says that the Vite mode does

```
pass: Kept .env.schema
warn: env.d.ts is your own file, but .env.schema writes the types to it, so varlock replaces it each time it generates them. Change the `path` of `@generateTsTypes(...)` to env.varlock.d.ts, then run `vp dotenv init` again.
warn: Each item of .env.schema without `@sensitive` is public (`@defaultSensitive=false`), so client code can read it. To make only `VITE_*` items public, set `@defaultSensitive=inferFromPrefix('VITE_')`.
```

## `vpt rm .env.schema`


## `vp dotenv init`

also for a new schema

```
pass: Created .env.schema with 3 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  public, dynamic  APP_ENV
  changed          env.varlock.d.ts, tsconfig.app.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
warn: varlock does not take VITE_API_URL from .env.production, as Vite does in the mode `production`, so the app gets another value now.
pass: Found no errors in 3 config items (2 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt rm .env.schema`


## `vpt write-file .env 'APP_NOTE=costs$word
VITE_API_URL=https://api.example.com
'`


## `vp dotenv init`

each environment has the error of `.env`, so one warning names it

```
pass: Created .env.schema with 3 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  unclear          APP_NOTE
  changed          env.varlock.d.ts
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: varlock reports errors for APP_NOTE. Run `vp dotenv check` to see them. Put a value with a plain `$` in single quotes. For a reference, such as `$NAME`, add `# @public` and `NAME=` to .env.schema, also for a variable of the shell.
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```
