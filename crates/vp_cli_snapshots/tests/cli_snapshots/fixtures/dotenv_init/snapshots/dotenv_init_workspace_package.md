# dotenv_init_workspace_package

vp dotenv init in a workspace package: the fmt setting belongs in the root config, so init prints it instead of editing the package config.

## `vp install --ignore-scripts`


## `cd workspace/apps/web && vp dotenv init --no-interactive`

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.

Your new .env.schema file has been created:
📂 <workspace>/workspace/apps/web/.env.schema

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
warn: Add 'apps/web/env.d.ts' to `fmt.ignorePatterns` in ../../vite.config.ts, so that `vp check` does not report the format of the file that varlock generates.
Review .env.schema, then run `vp dotenv check` to validate the values.
```

## `vpt print-file apps/web/vite.config.ts`

unchanged

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});
```
