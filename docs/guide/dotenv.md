# Env Files

Use `vp dotenv` to manage `.env` files with a committed schema. Vite+ validates environment variables, generates types, keeps secrets out of bundles and logs, and gives coding agents the structure of your config without the values.

## Overview

A plain `.env.example` goes stale the moment someone adds a variable. Vite+ replaces it with `.env.schema`, a `.env` file that also declares what each variable is:

```env-spec [.env.schema]
# @defaultSensitive=false
# @generateTsTypes(path='env.d.ts')
# ---

# @type=enum(development, preview, production, test)
APP_ENV=development

# @required @type=url
API_URL=http://localhost:3000

# @required @sensitive @type=string(startsWith=sk_)
STRIPE_SECRET_KEY=
```

`.env.schema` is committed to git. Your real values stay in `.env.local`, which is git-ignored. Every time you run `vp dev`, `vp build`, or `vp test`, Vite+ loads the schema, layers your local values on top, and validates the result before any code runs.

The schema format is [@env-spec](https://varlock.dev/env-spec/), and `vp dotenv` is powered by [varlock](https://varlock.dev). Vite+ bundles it, so there is nothing to install. If you use [`vp create`](/guide/create) or [`vp migrate`](/guide/migrate), Vite+ prompts you to set this up for your project automatically.

::: tip `vp env` vs `vp dotenv`
[`vp env`](/guide/env) manages Node.js and package-manager versions. `vp dotenv` manages `.env` files. They are unrelated.
:::

## Quick start

Run `vp dotenv init` in a project that already has `.env` files:

```bash
$ vp dotenv init
info: Found .env.example, .env.local
✓ Wrote .env.schema (6 items, 1 sensitive)
✓ Added !.env.schema to .gitignore
✓ Enabled TypeScript types (env.d.ts)
note: Review .env.schema and mark secrets with @sensitive, then delete .env.example.
```

`init` reads your existing files, infers a type for each variable where it can, and marks anything that looks like a secret as `@sensitive` for you to confirm. From now on, `vp dev` validates before it starts:

```bash
$ vp dev
error: STRIPE_SECRET_KEY is required but has no value
note: Set it in .env.local, or run `vp dotenv explain` to see every item
```

Add the value to `.env.local` and the server starts. In application code, use the typed `ENV` object:

```ts [src/api.ts]
import { ENV } from 'vite-plus/env';

fetch(`${ENV.API_URL}/items`); // string, inlined at build time
ENV.API_PORT; // number, not string
ENV.STRIPE_SECRET_KEY; // only available server-side, see below
```

`import.meta.env.VITE_*` keeps working for variables with the `VITE_` prefix. `ENV` is the recommended API: it is typed, it coerces numbers and booleans, and it does not need a prefix.

## The `.env.schema` file

A schema is a `.env` file with JSDoc-style comments. Lines above `# ---` are root decorators and apply to the whole file. A comment directly above a variable attaches decorators to that variable.

### Root decorators

| Decorator                                    | Meaning                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| `@defaultSensitive=false`                    | Variables are public unless marked `@sensitive`. Use `true` to flip the default.       |
| `@defaultSensitive=inferFromPrefix('VITE_')` | Vite compatibility: `VITE_*` is public, everything else is sensitive.                  |
| `@defaultRequired=infer`                     | A variable with a non-empty value in the schema is optional, an empty one is required. |
| `@currentEnv=$APP_ENV`                       | Which variable selects the environment and so which `.env.<env>` files load.           |
| `@generateTsTypes(path='env.d.ts')`          | Write a type declaration for `ENV` on every load.                                      |

### Item decorators

| Decorator      | Meaning                                                           |
| -------------- | ----------------------------------------------------------------- |
| `@required`    | Fail validation when the value is empty.                          |
| `@optional`    | Allow an empty value even when the root default is required.      |
| `@sensitive`   | Treat as a secret: never inline into client code, redact in logs. |
| `@type=<type>` | Validate and coerce. See the types below.                         |
| `@example=...` | A sample value shown in `vp dotenv explain` and in editor hovers. |
| `@docs(url)`   | Link to documentation for the variable.                           |

### Types

`string`, `number`, `boolean`, `url`, `port`, `email`, `enum(a, b, c)`, `string(startsWith=...)`, `number(min=..., max=...)`, and more. Any variable without `@type` is a `string`. See the [varlock type reference](https://varlock.dev/reference/item-decorators/) for the full list.

### Value expansion

A value can reference another variable: `API_URL=http://localhost:${API_PORT}`. Expansion happens after all files load, so a value in `.env.local` can refer to one in `.env.schema`.

## File loading order

Vite+ loads these files from the project root, later files override earlier ones:

1. `.env.schema`: the committed schema and default values
2. `.env`: shared local defaults, usually git-ignored
3. `.env.<env>`: values for one environment, for example `.env.production`
4. `.env.local`: your machine-only values, git-ignored
5. `.env.<env>.local`: machine-only values for one environment
6. The shell environment: a variable already set in the process always wins

`<env>` comes from the `@currentEnv` root decorator. If the schema declares `@currentEnv=$APP_ENV` and `APP_ENV` is not set in the shell, Vite+ derives it from the command: `development` for `vp dev`, `production` for `vp build` and `vp preview`, `test` for `vp test`. Pass `--mode staging` or set `APP_ENV=staging` to pick another one. An explicit `APP_ENV` always wins over `--mode`.

Vite's `envDir` option is not supported when a schema is active. Set [`dotenv.schema`](/config/dotenv#schema) to a path instead.

## Sensitive values

Mark a secret with `@sensitive`, or flip the default with `@defaultSensitive=true` and mark public values with `@sensitive=false`. A sensitive value is protected in three places:

- **Client bundles.** `vp build` inlines only public values. If a sensitive value still ends up in the output, for example through `import.meta.env` or a hard-coded copy, the build fails and names the variable and the chunk.
- **Logs.** In `vp dev` and in server-side code, `console.log` and friends print `STRIPE_SECRET_KEY=sk_▒▒▒▒▒▒▒▒` instead of the value. Redaction is off under `vp test` by default so reporters and snapshots are not affected. See [`dotenv.redact`](/config/dotenv#redact).
- **HTTP responses.** Server-side code that would send a sensitive value in a response body throws instead.

These are guardrails against accidental exposure, not a sandbox. The running process still holds the plaintext. To print a value on purpose, use `revealSensitiveConfig()` from `vite-plus/env`.

## Commands

### `vp dotenv init`

Scaffold `.env.schema` from existing `.env`, `.env.example`, and `.env.local` files. Adds `!.env.schema` to `.gitignore`, and offers to enable type generation. Safe to re-run: it never overwrites an existing schema.

### `vp dotenv check`

Validate the schema and the resolved values for the current environment. Prints nothing on success and exits non-zero on the first error. It never prints values, so it is safe in CI logs:

```bash
vp dotenv check
vp dotenv check --env production
```

[`vp check`](/guide/check) runs `vp dotenv check` as one of its steps when the project has a `.env.schema` file.

### `vp dotenv print`

Print the resolved values for other tools. Sensitive values are masked unless you pass `--reveal`:

```bash
vp dotenv print                        # KEY=value lines, secrets masked
vp dotenv print --format json          # a JSON object
vp dotenv print --format shell         # export KEY=value lines for `eval`
vp dotenv print --reveal --format env  # plaintext, for a deploy step that needs it
```

Without `--reveal`, a masked value looks like `STRIPE_SECRET_KEY=sk_▒▒▒▒▒▒▒▒`. Treat `--reveal` output like the contents of `.env.local`: do not pipe it into a log.

### `vp dotenv explain`

Print every variable with its type, where its value came from, and whether it is sensitive. Sensitive values are masked:

```bash
$ vp dotenv explain
APP_ENV              development      enum          .env.schema
API_URL              http://localh…   url           .env.local
API_PORT             3000             port          .env.schema (default)
STRIPE_SECRET_KEY    sk_▒▒▒▒▒▒▒▒▒▒   string        .env.local   sensitive
```

### `vp dotenv scan`

Search files for plaintext copies of sensitive values. Reports file, line, and variable name, and exits non-zero on any hit:

```bash
vp dotenv scan                 # the whole project, respecting .gitignore
vp dotenv scan --staged        # only files staged in git, for a pre-commit hook
vp dotenv scan dist/           # a build output directory
```

### `vp dotenv exec`

Run any command with the resolved environment injected, for scripts and tools that are not Vite:

```bash
vp dotenv exec -- node scripts/seed.ts
vp dotenv exec --env production -- prisma migrate deploy
```

When output is piped or redirected, sensitive values are redacted from stdout and stderr. Output to a terminal is not redacted.

`vp dotenv exec` runs one command in the schema environment. [`vp run`](/guide/run) runs a task from `vite.config.ts`. To give a task the schema environment, see the next section.

## Using env files in tasks

A [`vp run`](/guide/run) task starts in a clean environment, so `.env` values do not reach it by default. Two options:

Wrap the command when a single task needs the values:

```ts [vite.config.ts]
export default defineConfig({
  run: {
    tasks: {
      seed: { command: 'vp dotenv exec -- node scripts/seed.ts' },
    },
  },
});
```

Or let Vite+ inject them and track them for the [task cache](/guide/cache):

```ts [vite.config.ts]
export default defineConfig({
  run: {
    tasks: {
      seed: { command: 'node scripts/seed.ts', dotenv: true },
      deploy: { command: 'node deploy.ts', dotenv: ['DEPLOY_*', '!DEPLOY_TOKEN'] },
    },
  },
});
```

With `dotenv: true`, every schema variable is visible to the task and part of its cache key. Public values are hashed by value. Sensitive values are hashed through a salt, so rotating a secret invalidates the cache without the plaintext entering the cache store. Cache-miss messages print only the variable name. See [`dotenv`](/config/run#dotenv) in the run config.

Tasks that run `vp dev`, `vp build`, or `vp test` need neither option: those commands load the schema themselves.

## Commit hooks and CI

Add a scan to the project-owned pre-commit hook so a secret pasted into source never reaches a commit:

```sh [.vite-hooks/pre-commit]
vp staged
vp dotenv scan --staged
```

When you opt into hooks during `vp create` and the project has a schema, Vite+ adds this line for you. In CI, `vp check` already covers validation. Add `vp dotenv scan dist/` after the build step if you deploy a client bundle. See [Commit Hooks](/guide/commit-hooks) and [CI](/guide/ci).

## Migrating from `.env.example` or dotenv

[`vp migrate`](/guide/migrate) detects `.env.example`, `dotenv`, and `dotenvx` and offers to generate a schema. The generated schema starts with `@defaultSensitive=inferFromPrefix('VITE_')`, so `VITE_*` stays public and everything else is treated as a secret. Behavior does not change until you edit the schema.

Scripts that use `dotenv -e .env.test -- <command>` are listed in the migration summary with the `vp dotenv exec --env test -- <command>` equivalent. They are not rewritten automatically.

If you want to change the default so sensitivity is explicit per variable, replace the root decorator with `@defaultSensitive=false` and mark each secret with `@sensitive`. `vp dotenv check` warns while both `.env.example` and `.env.schema` exist.

## Coding agents

The schema holds names, types, and descriptions. The values live in git-ignored files. When `vp create` or `vp config` writes agent instructions, it adds one rule: read `.env.schema` to learn the configuration, never read `.env`, `.env.local`, or other value files. An agent can then add a variable, write its type, and wire it into code without ever seeing a secret.

## Requirements

`vp dotenv` and schema loading require Node.js 22.3 or later. When the project pins an older runtime, the command exits with a message that names the pinned version, and `vp dev`, `vp build`, and `vp test` skip schema loading with a warning.

## Disabling

Delete `.env.schema` and Vite+ returns to plain Vite `.env` behavior. To keep the file but skip loading, set [`dotenv.schema: false`](/config/dotenv#schema) in `vite.config.ts`.
