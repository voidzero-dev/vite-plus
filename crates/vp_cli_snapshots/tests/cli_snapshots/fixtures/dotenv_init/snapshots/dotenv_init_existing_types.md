# dotenv_init_existing_types

vp dotenv init in a create-vue style app: the env.d.ts of the app stays, and the edits keep the files formatted.

## `vp install --ignore-scripts`


## `vp dotenv init`

the types go to env.varlock.d.ts

```
pass: Created .env.schema with 4 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  public, dynamic  HOST
  sensitive        DATABASE_URL
  changed          env.varlock.d.ts, tsconfig.app.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
pass: Found no errors in 4 config items (3 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)
# ----------

# @type=url
VITE_API_URL=

# @public @dynamic
HOST=

# @sensitive
DATABASE_URL=

# @public
NODE_ENV=
```

## `vpt print-file tsconfig.app.json`

```
{
  "include": ["env.d.ts", "src/**/*", "src/**/*.vue", "env.varlock.d.ts"],
  "compilerOptions": {
    "strict": true
  }
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

// https://vite.dev/config/
export default defineConfig({
  fmt: { ignorePatterns: ["env.varlock.d.ts"] },
  resolve: {
    alias: {
      "@": "/src",
    },
  },
});
```

## `vp fmt --check`

the edited files are still formatted, and the generated types file is ignored

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 5 files using <n> threads.
```

## `vp dotenv init`

an existing schema stays, and the setup is already done

```
pass: Kept .env.schema, and set up the project for its types
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```
