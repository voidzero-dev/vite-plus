# dotenv_init_vite_types

vp dotenv init on a config that must satisfy the UserConfig of vite, which has no fmt: the config stays, and init says why.

## `vp install --ignore-scripts`


## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite'\'';

export default {
  plugins: [],
} satisfies UserConfig;
'`


## `vp dotenv init --no-interactive`

a new `fmt` key would be a type error in a project that does not load the types of vite-plus

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.

Your new .env.schema file has been created from scanned source code references:
📂 <workspace>/app/.env.schema
Detected 5 env var keys in your codebase.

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

Removed the `EXAMPLE_ITEM` placeholder that `varlock init` writes.
pass: Only `VITE_*` variables are public by default (`@defaultSensitive=inferFromPrefix('VITE_')`), like in Vite. Mark other public items with `@public`.
Marked BASE_URL, MODE, NODE_ENV, PROD `@public`: Vite or Node.js tools set these values, which are not secrets.
These items are sensitive now, so Vite+ keeps them out of client code and masks them in logs: HOST, DATABASE_URL.
Kept your env.d.ts: varlock writes the ENV types to env.varlock.d.ts.
Added env.varlock.d.ts to the `include` of tsconfig.app.json, so TypeScript applies the ENV types.
warn: vite.config.ts has config types that are not from `vite-plus`, and the types of `vite` have no `fmt`, so `vp dotenv init` did not edit it. Import `defineConfig` or the config type from `vite-plus`, then add 'env.varlock.d.ts' to `fmt.ignorePatterns`, so that `vp check` does not report the format of the file that varlock generates.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
warn: vite.config.ts exports its config without `defineConfig`, so `vp dev`, `vp build`, `vp preview`, and `vp test` do not load the schema: Vite+ adds its varlock integration only to a config that exports `defineConfig(...)` from `vite-plus`. Pass the config to `defineConfig` from `vite-plus` and export the result. `vp dotenv check` validates the values without it.
Review .env.schema, then run `vp dotenv check` to validate the values.
```

## `vpt print-file vite.config.ts`

unchanged

```
import type { UserConfig } from 'vite';

export default {
  plugins: [],
} satisfies UserConfig;
```

## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite-plus'\'';

export default {
  plugins: [],
} satisfies UserConfig;
'`


## `vp dotenv init --no-interactive`

with the type of vite-plus, init adds the pattern

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
Added env.varlock.d.ts to `fmt.ignorePatterns` in vite.config.ts, because varlock rewrites it on every load.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
warn: vite.config.ts exports its config without `defineConfig`, so `vp dev`, `vp build`, `vp preview`, and `vp test` do not load the schema: Vite+ adds its varlock integration only to a config that exports `defineConfig(...)` from `vite-plus`. Pass the config to `defineConfig` from `vite-plus` and export the result. `vp dotenv check` validates the values without it.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file vite.config.ts`

```
import type { UserConfig } from 'vite-plus';

export default {
  fmt: { ignorePatterns: ['env.varlock.d.ts'] },
  plugins: [],
} satisfies UserConfig;
```
