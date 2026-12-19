# dotenv_init_existing_schema

vp dotenv init on a schema that the project already has: the schema and the env.d.ts of the app stay, and init says what to change.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

API_URL="https://example.com
'`


## `vpt write-file .env.example 'API_URL=https://example.com
'`


## `vp dotenv init`

without --no-interactive, varlock still asks nothing over a schema; it cannot parse this one and writes a new one, so init puts the file back and fails

**Exit code:** 1

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.

Unable to parse 📂 <workspace>/app/.env.schema
This file will be skipped.

Your .env.example has been used to generate your new .env.schema:
📂 <workspace>/app/.env.schema

Agent setup instructions:
- Initial schema generation uses heuristics, and must be reviewed and confirmed explicitly with the user
- Schema writing guide: https://varlock.dev/guides/schema
- Confirm/add `@type` on items, default is string, so no `@type=string` necessary
- Add `@required`/`@optional`, can adjust `@defaultRequired` root decorator to change default behavior
- Confirm with user which items are `@sensitive` (secrets, private keys, etc) - see https://varlock.dev/guides/secrets/
- Remove placeholder example values, move useful ones to `@example`
- Add description comments when key itself is not self-explanitory
- Add `@docs()` to attach docs links to items

Help user review and update .env.schema file for them, validating that config is resolving correctly and valid.
Schema file is safe to read, do not look directly at values in .env / .env.local files - tell user to edit those files if necessary.
Validate the resolved config any time using pnpm exec varlock load --agent. It prints JSON with sensitive values redacted so you can safely inspect output in logs or transcripts. Or drop the `--agent` flag to get human-readable output to show the user.

Advanced setup:
- Can use multiple .env files or functions to manage variation per environment, see https://varlock.dev/guides/environments/
- Complex/large files can be broken up and use `@import`, see https://varlock.dev/guides/import/
- If user wants to load secrets from external sources, help install and configure plugins - see https://varlock.dev/guides/plugins/
- If user has any sensitive values in plaintext, can use local encryption, see https://varlock.dev/guides/local-encryption/

- left .env.example in place (no destructive prompts) - confirm with user and remove for them
error: varlock could not parse .env.schema and replaced it with a new one, so Vite+ put your file back. Ignore the notes of varlock above about a new schema: Vite+ discarded it. Fix the file, then run `vp dotenv init` again. `vp dotenv check` shows the parse error.
```

## `vpt print-file .env.schema`

unchanged

```
# @defaultSensitive=false
# ---

API_URL="https://example.com
```

## `vpt print-file .env.example`

kept: an interactive varlock init would offer to delete it

```
API_URL=https://example.com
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


## `vp dotenv init --no-interactive`

varlock would replace env.d.ts, and items are public by default

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
warn: Items of .env.schema are public by default (`@defaultSensitive=false`), so client code can read every item without `@sensitive` through ENV, and the build inlines it. To make only `VITE_*` items public, like in Vite, set `@defaultSensitive=inferFromPrefix('VITE_')`.
warn: env.d.ts is your own file, but .env.schema writes the ENV types to it, so any command that loads the schema, such as `vp dev`, `vp build`, or `vp dotenv check`, replaces it. Change the `path` of that `@generateTsTypes(...)` in .env.schema to env.varlock.d.ts, then run `vp dotenv init` again.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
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
