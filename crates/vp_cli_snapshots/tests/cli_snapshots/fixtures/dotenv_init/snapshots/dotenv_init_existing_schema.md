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
warn: env.d.ts is your own file, but .env.schema writes the types to it, so each command that loads the schema replaces it. Change the `path` of `@generateTsTypes(...)` to env.varlock.d.ts, then run `vp dotenv init` again.
warn: Each item of .env.schema without `@sensitive` is public (`@defaultSensitive=false`), so client code can read it. To make only `VITE_*` items public, as Vite does, set `@defaultSensitive=inferFromPrefix('VITE_')`.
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
