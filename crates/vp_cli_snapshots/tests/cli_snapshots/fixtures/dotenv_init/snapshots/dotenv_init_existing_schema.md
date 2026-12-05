# dotenv_init_existing_schema

vp dotenv init on a schema that the project already has: the schema and the env.d.ts of the app stay, and init says what to change.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ---

# @type=url
VITE_API_URL=
HOST=
# @sensitive
DATABASE_URL=
'`


## `vp dotenv init --no-interactive`

varlock would replace env.d.ts, and every item is public

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
warn: Every item of .env.schema is public by default (`@defaultSensitive=false`), so client code can read each one through ENV, and the build inlines it. To make only `VITE_*` items public, like in Vite, set `@defaultSensitive=inferFromPrefix('VITE_')`.
warn: env.d.ts is your own file, but .env.schema writes the ENV types to it, so varlock would replace it on the next load. Set `path=env.varlock.d.ts` in `@generateTsTypes(...)` in .env.schema, then run `vp dotenv init` again.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. To load it, add `# @currentEnv=$APP_ENV` to the header and an `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
Run `vp dotenv check` to validate the values.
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
