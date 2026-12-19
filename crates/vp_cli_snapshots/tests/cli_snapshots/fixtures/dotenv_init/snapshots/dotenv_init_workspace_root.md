# dotenv_init_workspace_root

vp dotenv init at the root of a pnpm workspace whose package.json does not list varlock: pnpm refuses a root dependency without -w.

## `vp install --ignore-scripts`


## `vpt write-file .env.example 'PORT=3000
'`


## `vp dotenv init --no-interactive`

init adds varlock with -w, then writes the schema

```
Adding varlock to the project dependencies (`vp add -w varlock@^1.25.0`).
✓ Lockfile passes supply-chain policies (verified <duration> ago)
Lockfile is up to date, resolution step is skipped
Already up to date

dependencies:
 varlock 1.25.0

Done in <duration> using pnpm <version>
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.

Your .env.example has been used to generate your new .env.schema:
📂 <workspace>/workspace/.env.schema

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
Removed the `EXAMPLE_ITEM` placeholder that `varlock init` writes.
Every item is public by default (`@defaultSensitive=false`), because the project has no client app. Mark secrets with `@sensitive`, so that varlock masks them in logs.
Added env.d.ts to `fmt.ignorePatterns` in vite.config.ts, because varlock rewrites it on every load.
Review .env.schema, then run `vp dotenv check` to validate the values.
```

## `vpt print-file package.json`

the root package lists varlock

```
{
  "name": "dotenv-init-workspace",
  "private": true,
  "packageManager": "pnpm@11.24.0",
  "dependencies": {
    "varlock": "^1.25.0"
  }
}
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=port
PORT=3000
```
