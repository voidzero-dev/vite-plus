# Env Files

::: warning Experimental
`vp dotenv` and the `.env.schema` support in `vp dev`, `vp build`, `vp preview`, and `vp test` are experimental. Commands, options, the `dotenv` config, and the schema that `vp dotenv init` writes may change.
:::

Use `vp dotenv` to manage `.env` files with a committed schema. The schema validates environment variables, gives them types, and keeps secrets out of client bundles and logs. It also shows coding agents which variables exist, without their values.

## Overview

A plain `.env.example` goes stale the moment someone adds a variable. `.env.schema` takes its place. It is a `.env` file that also declares what each variable is:

```env-spec [.env.schema]
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @type=url
VITE_API_URL=http://localhost:3000

# @public @dynamic @type=port
API_PORT=3000

# @required @type=string(startsWith=sk_)
STRIPE_SECRET_KEY=
```

`VITE_*` variables are public, as in Vite. All others are secrets, unless the schema marks them `@public`.

Commit `.env.schema` to Git, and keep real values in `.env.local`, which Git ignores. When a project has a `.env.schema` file, `vp dev`, `vp build`, `vp preview`, and `vp test` load it, add the values of your env files, and validate the result before your code runs.

The format is [@env-spec](https://varlock.dev/env-spec/), and [varlock](https://varlock.dev) reads it. `varlock` is a dependency of your project, which `vp dotenv init` adds. `defineConfig` from `vite-plus` includes its Vite integration, so `vite.config.ts` needs no plugin. The schema stays plain varlock: the varlock CLI and its editor extensions read it without Vite+.

::: tip `vp env` vs `vp dotenv`
[`vp env`](/guide/env) manages Node.js and package-manager versions. `vp dotenv` manages `.env` files. They are unrelated.
:::

## Quick start

1. Create the schema from your env files and your code:

   ```bash
   vp dotenv init
   ```

   The output names the public items, the secrets, and the files that changed:

   ```txt
   pass: Created .env.schema with 3 items from .env
     public           VITE_API_URL
     public, dynamic  API_PORT
     sensitive        STRIPE_SECRET_KEY
     changed          .gitignore, env.d.ts, tsconfig.json, vite.config.ts
   ```

   Commit `.env.schema` and `env.d.ts`, the file with the types.

2. Review `.env.schema`. Put `# @public` above a variable that is no secret, and `# @sensitive` above one that is. Put `# @required` above each variable that must have a value: a new schema accepts missing values.

3. Check the values. `--env` adds the files of an environment, such as `.env.production`:

   ```bash
   vp dotenv check
   vp dotenv check --env production
   ```

4. Read the values through the typed `ENV` object:

   ```ts [src/api.ts]
   import { ENV } from 'varlock/env';

   export const loadItems = () => fetch(`${ENV.VITE_API_URL}/items`);
   ```

The Vite commands load the schema only when `vite.config.ts` exports `defineConfig(...)` from `vite-plus`:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({});
```

They do not load it with `defineConfig` from `vite`, with a plain object, or without a config file. `vp dotenv init` warns about each case, and [`vp migrate`](/guide/migrate) changes the import for you.

From now on, each command validates the env before it runs your code:

| Command               | With an invalid env                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `vp dev`              | The terminal and the browser show the errors. The server continues when you fix the value.    |
| `vp build`, `vp test` | The command prints the errors and stops with exit code 1.                                     |
| `vp preview`          | The server prints the errors and a warning, because it serves the output of an earlier build. |

## Environments

varlock reads these files from the directory of the schema. A later file overrides an earlier one:

1. `.env.schema`: the schema, with default values
2. `.env`: values for every environment
3. `.env.local`: values of your machine, which Git ignores
4. `.env.[env]`: values of one environment, such as `.env.production`
5. `.env.[env].local`: values of your machine for one environment, which Git ignores
6. The process environment: a variable that your shell or CI sets always wins

`KEY=` sets no value, so it does not override an earlier file. Write `KEY=""` for an empty value.

### Vite modes

`[env]` is the mode of the Vite command, so the same files load as in Vite without a schema:

| Command                            | Environment   |
| ---------------------------------- | ------------- |
| `vp dev`                           | `development` |
| `vp build`, `vp preview`           | `production`  |
| `vp test`                          | `test`        |
| One of these with `--mode staging` | `staging`     |
| `vp dotenv` commands               | None          |
| `vp dotenv check --env staging`    | `staging`     |

### Select the environment in the schema

The schema can select the environment itself. Use this when a deploy platform decides, or for a server that reads its env files when it starts. Name a variable with `@currentEnv`, and declare it as an item:

```env-spec [.env.schema]
# @currentEnv=$APP_ENV
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# ---

# @public
NODE_ENV=

# @public @type=enum(development, staging, production, test)
APP_ENV=fallback($NODE_ENV, development)
```

Vite sets `NODE_ENV`, so `vp dev`, `vp build`, and `vp test` still load the files of `development`, `production`, and `test`. For another environment, set the variable:

```bash
APP_ENV=staging vp build
```

To follow a platform, add its variable: `APP_ENV=fallback($VERCEL_ENV, $NODE_ENV, development)`, with an item for `VERCEL_ENV`.

With `@currentEnv`, `--mode` and `--env` do not select env files. `vp dotenv check --env staging` fails, and so does `vp build --mode staging` when `.env.staging` exists and the schema selects another environment. Both name the variable to set. The other commands print a warning when the mode and the environment differ and one of them has env files. A variable that you set for the run turns the warning off.

### Where the schema is

`vp dev`, `vp build`, `vp preview`, and `vp test` look for `.env.schema` in the root of the app: the `root` of the config, the directory on the command line, as in `vp build apps/web`, or else the working directory. When the root has none, they look in Vite's `envDir`. The `vp dotenv` commands look in the working directory.

To keep the schema in another directory, set [`varlock.loadPath`](https://varlock.dev/reference/cli-commands/) in `package.json`, which all commands use. `vp dotenv init` does not support this layout. Write the schema there yourself, and add the dependency with `vp add "varlock@^1.26.0"`.

### Changes while a command runs

`vp dev` restarts when you change, add, or delete an env file. Values from a secret manager or an `exec()` call stay the same until the next change or start. `vp test --watch` does not watch env files: start it again.

## Secrets

An item is a secret when the schema marks it `@sensitive`, or through `@defaultSensitive`: `inferFromPrefix('VITE_')` makes each item without the prefix sensitive. Its value stays out of these places:

| Place                    | What happens                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `ENV` in client code     | The read throws an error that names the key. The bundle has only the values of public items.  |
| `import.meta.env`        | Vite+ removes the key, with a warning that names it.                                          |
| `%KEY%` in `index.html`  | `vp build` fails, and `vp dev` shows an error, because the page would have the value.         |
| The output of `vp build` | The build fails when a client file has the value. See [below](#the-scan-of-the-build-output). |
| The console              | `console.log` and the other console methods print a masked value.                             |
| HTTP responses           | A response of `vp dev` or of your server that has the value fails.                            |

These are guardrails against accidents, not a sandbox: the process still has the plaintext. To show a value on purpose, use `revealSensitiveConfig()` from `varlock/env`. Know these limits:

- varlock masks only text. It prints a number or a boolean, so give such a secret `@type=string`.
- `process.stdout.write` and the assertion errors of `vp test` print the plaintext. To mask everything that does not go to a terminal, such as the log of a CI job, add `# @redact={stdout=true}` to the header of the schema.
- The checks of the console and of responses look for the exact value. They miss a value that JSON escapes, and the HTTP/2 responses of an HTTPS dev server.
- A short secret, such as `localhost` or `3000`, also occurs in other text, and then a response of `vp dev` fails. Mark the item `@public` when the value is no secret.

### The scan of the build output

`vp build` looks for the value of each secret in the files of the client output, also in the forms that JavaScript, JSON, HTML, URLs, source maps, and data URLs give it. When a file has one, the build fails and names the item and the position, without the value:

```txt
The client output has the values of sensitive env items:
  STRIPE_SECRET_KEY: dist/assets/index-BcbmNX7m.js:1:4021
```

The scan skips binary files, values with fewer than 5 characters, and entries of a list with fewer than 12. It does not find a value that your code encodes in another way, and it does not see files that a later step writes. Run [`vp dotenv scan dist`](#vp-dotenv-scan) after such a step. To turn the scan off, set [`dotenv.scanBuildOutput: false`](/config/dotenv#scanbuildoutput).

## `ENV` and `import.meta.env`

Both work in client code:

|                                         | `ENV` from `varlock/env`                            | `import.meta.env` |
| --------------------------------------- | --------------------------------------------------- | ----------------- |
| Types                                   | From the schema: numbers, booleans, enums, and text | Text              |
| Public items without the `VITE_` prefix | Yes                                                 | No                |
| Secrets                                 | In server code                                      | No                |
| Cost in a client bundle                 | About 8 kB (4 kB gzip) for the runtime of varlock   | None              |
| In `index.html`                         | `%ENV.VITE_API_URL%`                                | `%VITE_API_URL%`  |

Use `import.meta.env` for a small page that needs only `VITE_*` values. Use `ENV` for the rest.

The schema decides which `VITE_*` keys `import.meta.env` has. A public item has its validated value. Declare each `VITE_*` variable that client code reads: varlock treats an item that only an env file has as a secret, so Vite+ removes its key, with a warning. A key that only the shell sets stays. With another `envPrefix`, the same rules apply to that prefix, and the header needs it too, as in `inferFromPrefix('APP_')`.

Web workers read public values, as client code does. Code that another tool bundles, such as some service workers, cannot read `ENV`.

### Build time and run time

`vp build` writes the value of a public item into the code that reads it, in client code and also in server code. A server then has the values of the machine that built it. Mark a public item `@dynamic` when the server must read it at run time, as `API_PORT` in the [Overview](#overview). Client code cannot read a dynamic item. Secrets are dynamic without the mark. See [dynamic config](https://varlock.dev/guides/dynamic-config/) in the varlock documentation.

A build in CI or in a [Docker image](/guide/docker) often does not have the secrets of the server. Mark these items `@dynamic=boot`:

```env-spec [.env.schema]
# @required @dynamic=boot @type=url
DATABASE_URL=
```

`vp build` then accepts that the value is missing, and varlock checks it when the server starts. The other commands, such as `vp dev` and `vp dotenv check`, still need the value. No other item can use it in its own value.

### Using `ENV` in `vite.config.ts`

To read `ENV` in `vite.config.ts`, import `varlock/auto-load` first:

```ts [vite.config.ts]
import 'varlock/auto-load';
import { ENV } from 'varlock/env';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  server: { port: ENV.API_PORT },
});
```

Without the import, the config file runs before the schema loads, so `ENV` and `process.env` do not have the values. Plugins need no import: their hooks run later. The import has costs:

- Every command that runs `vite.config.ts` loads the schema, also `vp lint`, `vp fmt`, `vp run`, and `vp staged` when they cannot read their settings from the text of the file. When the env is invalid, `varlock/auto-load` prints the errors and ends the process, so these commands fail too. `vp dev` then shows no error in the browser.
- `vp build` then needs a value for each `@dynamic=boot` item too, because the import does not know which command runs.
- The import loads the schema of the working directory and does not know the Vite mode. When `.env.[mode]` files exist, a warning says that the config did not get their values. [Select the environment in the schema](#select-the-environment-in-the-schema) to load the same files in both places.
- varlock sends [anonymous usage data](https://varlock.dev/guides/telemetry/) when the config file or a script starts it. The `vp` commands turn that off only for the runs that they start themselves. Set `VARLOCK_TELEMETRY_DISABLED=1` to turn it off everywhere.

Prefer `ENV` to Vite's `loadEnv()`, which reads the env files without the schema: it does not validate or convert the values.

## Add a variable

1. Add an item to `.env.schema`, with a comment, a type, and a default value if there is one.
2. Put your value in `.env.local`. For a secret, tell your team and set it in CI.
3. Run `vp dotenv check`, or save the files while `vp dev` runs. Both validate the values and write the types.
4. Commit `.env.schema` and `env.d.ts`.

## The `.env.schema` file

A schema is a `.env` file with decorators in its comments. The comment blocks at the top hold root decorators, which apply to the whole file. A blank line or a `# ---` divider ends such a block. A comment directly above a variable belongs to that variable.

Common root decorators:

| Decorator                                             | Meaning                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `@defaultSensitive=inferFromPrefix('VITE_')`          | `VITE_*` items are public, and all others are secrets. `vp dotenv init` writes it for a client app.                     |
| `@defaultSensitive=false`                             | Each item is public unless it has `@sensitive`. `vp dotenv init` writes it for a server.                                |
| `@defaultRequired=infer`                              | Only an item with a value in the schema is required. Without this decorator, every item is.                             |
| `@defaultDynamic=true`                                | Each public item is `@dynamic`. `vp dotenv init` writes it for a server.                                                |
| `@currentEnv=$APP_ENV`                                | The variable that [selects the environment](#select-the-environment-in-the-schema).                                     |
| `@generateTsTypes(path=env.d.ts, importMetaEnv=none)` | Write the types of `ENV` to this file on each load. `importMetaEnv=none` leaves `import.meta.env` to the types of Vite. |
| `@import(../../env/)`                                 | Use the items and the env files of [another directory](#monorepos).                                                     |

Common item decorators:

| Decorator                | Meaning                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `@required`, `@optional` | Whether a missing value is an error.                                                            |
| `@sensitive`, `@public`  | Whether the value is a secret.                                                                  |
| `@dynamic`               | Read a public item [at run time](#build-time-and-run-time), in server code only.                |
| `@dynamic=boot`          | Read any item at run time, and accept a missing value in `vp build`.                            |
| `@type=<type>`           | Validate and convert the value, for example `url`, `port`, `boolean`, or `enum(a, b)`.          |
| `@example="<text>"`      | Show an example. Do not write a placeholder as the value: a value in the schema is the default. |
| `@docs(<url>)`           | Link to documentation.                                                                          |

The defaults of a header apply to the items of that file. An item that only another env file has is required and sensitive.

A value can use other items and functions, as in `VITE_API_URL=http://localhost:${API_PORT}`. So put a plain value with `$` or `(` in single quotes. The varlock documentation has every [root decorator](https://varlock.dev/reference/root-decorators/), [item decorator](https://varlock.dev/reference/item-decorators/), [type](https://varlock.dev/reference/data-types/), and [function](https://varlock.dev/reference/functions/), and [plugins](https://varlock.dev/guides/plugins/) for secret managers such as 1Password.

::: warning
A schema can run code, as `vite.config.ts` can: `exec()` runs a command, and `@plugin()` loads a package. Read the schema of a repository that you do not trust before you run a command that loads it, such as `vp dotenv check`.
:::

## Server-side rendering

`vp build` adds startup code to each server entry, which sets up `ENV`. That code imports `varlock` at run time, so keep `varlock` in `dependencies`, where `vp dotenv init` adds it.

By default, the server reads the env that varlock gives to its process. Start it through varlock in a script:

```json [package.json]
{
  "scripts": {
    "start": "varlock run -- node dist/server/entry.js"
  }
}
```

In a terminal, `vp dotenv exec -- node dist/server/entry.js` does the same.

`varlock run` does not know the mode of the build, so it does not load `.env.production`. On your machine, add `--env production` to `vp dotenv exec`. On a server that has its values in env files, [select the environment in the schema](#select-the-environment-in-the-schema) and set `NODE_ENV=production`. A platform that sets the variables itself needs neither.

Deploy `.env.schema` and the file with the types together with the output. varlock reads the schema when the server starts. It writes the types when their file is missing, which fails in a directory without write permission. The Docker guide has [an example](/guide/docker#production-ssr-node-js-server-app).

To let the server load the schema itself, or to write the values into the server output, set [`dotenv.ssrInjectMode`](/config/dotenv#ssrinjectmode).

For Cloudflare Workers, use [the Cloudflare integration of varlock](https://varlock.dev/integrations/cloudflare/), and set `dotenv: { schema: false }` so that only one integration runs. That also turns off the checks of `import.meta.env` and of the build output, so run `vp dotenv scan dist` after the build.

### Servers without Vite

A server such as an Express app has no client bundle. `vp dotenv init` then writes `@defaultSensitive=false`, so only the items with `@sensitive` are secrets. Start the server with `vp dotenv exec -- node src/main.ts`, or with `varlock run -- node src/main.ts` in a script.

## Using env files in tasks

A [`vp run`](/guide/run) task that runs `vp dev`, `vp build`, or `vp test` needs no setup. These commands load the schema themselves. A cached task starts in a [clean environment](/guide/cache#environment-variables), so they ask the runner for the variables that the schema declares. `APP_ENV=staging vp run build` and secrets of CI work without more settings.

The cache tracks the env files and the values of public variables, so a change runs the task again. It does not track the value of a secret.

For another command, let varlock run it:

```ts [vite.config.ts]
export default defineConfig({
  run: {
    tasks: {
      seed: { command: 'varlock run -- node scripts/seed.ts' },
    },
  },
});
```

The cache tracks the env files that varlock reads here too. Variables of your shell do not reach varlock in this task. Name a public one in [`cache.env`](/config/run#cache-env), so that a change runs the task again. Name a secret in [`cache.untrackedEnv`](/config/run#cache-untrackedenv), so that its value stays out of the cache key. The same applies to a config that imports `varlock/auto-load`. A schema that uses `$VARLOCK_ENV` needs the variables of your CI in `cache.env`. For GitHub Actions, these are `GITHUB_ACTIONS`, `GITHUB_REF`, `GITHUB_REF_NAME`, `GITHUB_HEAD_REF`, and `GITHUB_EVENT_NAME`.

`vp dotenv exec` works in a task too. The runner does not cache such a task, and its command sees every variable of your shell.

The tracked files include `.env.local`. The cache stores a hash of the file, not its values, and a change of any variable in it runs the task again. To leave the files of your machine out, set [`cache.input`](/config/run#cache-input). A cache hit can then replay a result of the old values:

```ts [vite.config.ts]
export default defineConfig({
  run: {
    tasks: {
      build: {
        command: 'vp build',
        cache: { input: [{ auto: true }, '!.env.local', '!.env.*.local'] },
      },
    },
  },
});
```

## Commit hooks and CI

Add a scan to the pre-commit hook, so that a secret in the source code does not reach a commit:

```sh [.vite-hooks/pre-commit]
vp staged
vp dotenv scan --staged
```

The scan looks for the values that your machine has. See [Commit Hooks](/guide/commit-hooks).

In a CI job that has the secrets, check the env of the build first:

```bash
vp dotenv check --env production
vp build
```

A job without the secrets, such as one for a pull request from a fork, fails in `vp build` and `vp test` when a required secret has no value:

- For `vp build`, mark the secrets of the server [`@dynamic=boot`](#build-time-and-run-time).
- For `vp test`, commit `.env.test` with values that are no secrets, such as `STRIPE_SECRET_KEY=sk_test_dummy`. In a project from `vp create`, add `!.env.test` to `.gitignore`, because Git ignores `.env.*` there.

`vp check` reads the file with the types and does not write it, so a CI job needs that file in Git.

## Commands

### `vp dotenv init`

Create `.env.schema`, and set up the project for it. `init` has no prompts, so it works the same way in CI and for a coding agent. It prints the names of variables, and never a value.

It takes the variables from the env files and from `.env.example`. Without an example file, it also takes those that the source code reads. For each variable, it looks at the name and at the values:

| Variable                                                                            | In the schema of a client app                                      |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| The value is a key, a token, or a URL with a password                               | `@sensitive`                                                       |
| The name says that it is a secret, such as `*_SECRET`, `*_TOKEN`, or `DATABASE_URL` | `@sensitive`                                                       |
| The name has a public prefix, such as `VITE_` or `NUXT_PUBLIC_`                     | Public                                                             |
| It is a setting: a port, a boolean, a local URL, or another short value             | `@public @dynamic`                                                 |
| None of these                                                                       | A secret, through the prefix rule. The output lists it as unclear. |

In the schema of a server, all variables except the secrets are public and dynamic.

A type, such as `url` or `port`, needs to fit all values that `init` finds. The values in `.env` files stay out of the schema. A value in `.env.example` becomes the default. When it is a placeholder, such as `<your key>`, or belongs to a secret, it becomes `@example`.

| File                                   | What `init` changes                                                                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                         | Adds `varlock` to `dependencies` with `vp add "varlock@^1.26.0"`, the range that this version of Vite+ supports. A `varlock` in `devDependencies` moves, because built server code imports it. |
| `.gitignore`                           | Adds `!.env.schema` when Git would ignore the schema.                                                                                                                                          |
| `env.d.ts`                             | Writes the types of `ENV`. When the project has its own `env.d.ts`, the types go to `env.varlock.d.ts`.                                                                                        |
| `tsconfig.json` or `tsconfig.app.json` | Adds that file to `include` when nothing there covers it.                                                                                                                                      |
| `vite.config.ts`                       | Adds that file to `fmt.ignorePatterns`, because varlock writes it in its own format on each load.                                                                                              |
| `bunfig.toml`                          | Sets `env = false` when the project uses Bun, so that Bun does not load the env files itself.                                                                                                  |

When `init` cannot change a file, it prints what to add. In a workspace, the format setting belongs in the root config, so `init` prints the pattern for it.

With an existing `.env.schema`, `init` keeps the file, writes the types, and sets up the project. It does not write types over a file of yours: it names the decorator whose `path` to change.

### `vp dotenv check`

Validate the values without a value in the output, which makes the command safe in CI logs:

```bash
vp dotenv check
vp dotenv check --env production
```

```txt
pass: Found no errors in 8 config items (7 have a value), loaded from .env.schema, .env, .env.production
```

On an error, varlock prints the items that failed, and the exit code is not 0. When an env file has a syntax error, varlock prints the line of that file, which can have a value.

`check`, `print`, `explain`, `scan`, and `exec` take `--env <name>`, which adds `.env.[name]` and `.env.[name].local`. With `@currentEnv` in the schema, set its variable instead, as in `APP_ENV=production vp dotenv check`.

A command that loads the schema fails in a directory without one, so a check in the wrong directory cannot pass.

### `vp dotenv print`

Print the resolved values for other tools. Secrets are masked unless you pass `--reveal`:

```bash
vp dotenv print                           # KEY=value lines, secrets masked
vp dotenv print --format json             # a JSON object, secrets masked
vp dotenv print --reveal --format shell   # export lines in plaintext, for `eval`
vp dotenv print --reveal --format env     # plaintext, for a deploy step that needs it
```

Masked output is for reading. Do not `eval` it: the shell would get the masks. Treat the output of `--reveal` as the content of `.env.local`, and keep it out of logs.

### `vp dotenv explain`

List each item with its value and its warnings. With a key, show the definitions, sources, and overrides that lead to its value. Secrets are masked:

```bash
vp dotenv explain
vp dotenv explain VITE_API_URL
```

### `vp dotenv scan`

Look for plaintext copies of secrets in files. The output names the item, the file, and the position of the first copy, and the exit code is 1:

```bash
vp dotenv scan              # the files of the project that Git does not ignore
vp dotenv scan --staged     # the files in the next commit, for a pre-commit hook
vp dotenv scan dist         # a directory, also when Git ignores it
```

`--staged` reads the content in the Git index, for the whole repository. A scan of a directory leaves out `node_modules` and the env files that Git ignores. `--include-ignored` adds the other files that Git ignores to a scan without a path. The scan finds the same forms of a value as [the scan of the build output](#the-scan-of-the-build-output).

The scan needs the values, so it warns when varlock cannot resolve one.

### `vp dotenv exec`

Run a command with the resolved env, for scripts and tools other than Vite:

```bash
vp dotenv exec -- node scripts/seed.ts
vp dotenv exec --env production -- prisma migrate deploy
```

A command that the project installs, such as `prisma`, runs by name, as with [`vp exec`](/guide/vpx#vp-exec).

varlock masks secrets in output that goes to a pipe or a file, not to a terminal. It masks each occurrence, so the password `postgres` also hides a part of `"dialect":"postgres"`. It does not mask a value that the command escapes first, or colors in part. For a command with binary output, pass `--no-redact`.

### `vp dotenv encrypt`

Encrypt a secret with a key that stays on this device. Give the value on stdin, or type it in a terminal:

```bash
echo "$VALUE" | vp dotenv encrypt        # prints varlock("local:...")
vp dotenv encrypt --file .env.local      # encrypts the plaintext secrets of a file
```

To add an encrypted value to a file:

```bash
echo "STRIPE_SECRET_KEY=$(echo "$VALUE" | vp dotenv encrypt)" >> .env.local
```

See [Local encryption](#local-encryption).

### `vp dotenv lock`

End the biometric session of local encryption, so that the next decryption asks for Touch ID or Windows Hello again. A key without biometric support has no session, and the command says so.

### `vp dotenv keychain`

Manage the macOS Keychain items that `keychain()` reads. The arguments are those of `varlock keychain`:

```bash
vp dotenv keychain set STRIPE_SECRET_KEY --write-to .env.local   # store a secret, write keychain(...)
vp dotenv keychain import .env.local                             # move the plaintext secrets of a file
vp dotenv keychain list                                          # names and dates, never values
vp dotenv keychain fix-access --path .env.local                  # let varlock read the items
```

### Other varlock commands

`vp dotenv` has the varlock commands that most projects need. Run any other one, such as `audit`, `codegen`, `reveal`, or `freeze`, with the varlock of your project:

```bash
vp exec varlock audit
```

`vp exec` fails when the project has no varlock. The global `vpx` would download the latest version then.

## Local encryption

varlock can encrypt a secret with a key that stays on your device. The env file then has a reference and no plaintext:

```env [.env.local]
STRIPE_SECRET_KEY=varlock("local:AQQG...")
```

Every command that loads the schema decrypts the value. varlock keeps the key in the most secure store that the device has:

| Platform  | Store                                                         |
| --------- | ------------------------------------------------------------- |
| macOS     | The Secure Enclave, with Touch ID or the login password       |
| Windows   | The TPM, with Windows Hello                                   |
| Linux     | TPM2 or the Secret Service, with a polkit or PAM prompt       |
| Otherwise | A key file in your user config directory, `~/.config/varlock` |

Only the device that encrypted a value can decrypt it. Keep encrypted values in files that Git ignores, and give CI and other machines their values another way, for example as CI secrets.

To set a value, use [`vp dotenv encrypt`](#vp-dotenv-encrypt), or write `KEY=varlock(prompt)` and run a command through `vp dotenv exec`. varlock then asks for the value and writes the reference to the file. `vp dev`, `vp build`, `vp preview`, `vp test`, and `vp dotenv check` give varlock no terminal, so they fail with "No encrypted value found" instead. On macOS with Touch ID, varlock asks in a system dialog.

On macOS, a secret can also stay in the Keychain. The env file then has a reference such as `keychain(service="varlock", account="app:local:STRIPE_SECRET_KEY")`. Manage these items with [`vp dotenv keychain`](#vp-dotenv-keychain), or pick one with `KEY=keychain(prompt)`.

See the varlock guides for [local encryption](https://varlock.dev/guides/local-encryption/) and the [macOS Keychain](https://varlock.dev/plugins/macos-keychain/).

## Monorepos

Give each package its own `.env.schema`, and put shared variables in a directory that the packages import:

```txt
env/.env.schema         # shared items
env/.env.staging        # shared values of staging
env/.env.local          # your shared secrets, which Git ignores
apps/web/.env.schema
apps/api/.env.schema
```

```env-spec [env/.env.schema]
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# ---

# @public @type=url
API_URL=http://localhost:4000

# @required @type=string(startsWith=sk_)
STRIPE_SECRET_KEY=
```

```env-spec [apps/web/.env.schema]
# @import(../../env/, pick=[API_URL])
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @public @type=url
VITE_API_URL=$API_URL
```

```env-spec [apps/api/.env.schema]
# @import(../../env/)
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @public @dynamic @type=port
PORT=4000
```

A path that ends with `/` also loads the env files of that directory. `pick` limits what a package gets, so `apps/web` builds without the Stripe key. See the varlock guide for [imports](https://varlock.dev/guides/import/).

Each package has its own process and its own schema in these commands:

```bash
vp -C apps/web dotenv check
vp -C apps/web build --mode staging
vp run -r build
vp run -r test
```

### Test projects

`vp test` at the workspace root is one process, and one process loads one schema. When the projects of the run have different schemas, the command stops, because some tests would get the values of another project. Choose one of these:

- Run `vp run -r test`, which tests each package with its own schema.
- Run `vp test --project web`, which loads the schema of that project.
- Add a schema at the workspace root that imports the others. All projects then share one set of items. When two packages declare the same key, the last import wins.

  ```env-spec [.env.schema]
  # @import(./apps/web/)
  # @import(./apps/api/)
  # ---
  ```

- If the tests need no env, set `dotenv: { schema: false }` in the root config.

A project without a schema uses the one of the root config. A package without a config file loads no schema: add a `vite.config.ts` that exports `defineProject({})` from `vite-plus`.

## Coding agents

The schema has names, types, and descriptions, and the values are in files that Git ignores. Tell your coding agent to read `.env.schema`, and never `.env`, `.env.local`, or another file with values. The agent can add a variable, set its type, use it in code, and run `vp dotenv check`, without a secret in its context.

varlock has instructions for agents in `node_modules/varlock/skills/varlock/SKILL.md`, and a guide for [AI tools](https://varlock.dev/guides/ai-tools/). Where they name `varlock load`, use `vp dotenv check` or `vp dotenv print`.

## Move from `@varlock/vite-integration`

`vp migrate` moves a project that uses `varlockVitePlugin()` to the integration in Vite+. In a project that already uses Vite+, run `vp migrate --full`. See [varlock Rules](/guide/migrate-rules#varlock-rules).

Do not keep both: a config that adds `varlockVitePlugin()` runs the integration twice, and the Vite commands print a warning.

## Disabling

Delete `.env.schema`, and the Vite commands read `.env` files as Vite does. To keep the file and not load it, set [`dotenv.schema: false`](/config/dotenv#schema) in `vite.config.ts`.
