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

The lines above `# ---` are the header, which sets the rules for all items. Here, `VITE_*` variables are public, as in Vite, and all others are secrets, unless the schema marks them `@public`. The comment above an item has its type and its marks. `@dynamic` says that the server reads the value [at run time](#build-time-and-run-time).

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

2. Review the marks in `.env.schema`: `@sensitive` for a secret, and `@public` for another variable without the `VITE_` prefix. An item can have only one of the two, so replace a wrong mark. Put `# @required` above each variable that must have a value: a new schema accepts missing values.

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

`KEY=` sets no value, so it does not override an earlier file. `KEY=""` sets an empty value, which counts as missing for a required item. An item with a default in the schema is required, unless it has `@optional`.

Your `.gitignore` decides which files Git ignores. A project from `vp create` ignores `.env` and each `.env.*` file, except `.env.example` and `.env.schema`. To commit a file without secrets, add an exception such as `!.env.production`. Without it, a build in CI uses the defaults of the schema.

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

To follow a deploy platform, add its variable, as in `APP_ENV=fallback($VERCEL_ENV, $NODE_ENV, development)`. Declare that variable as a `@public` item too. Add each environment of the platform to the enum, such as `preview` for Vercel.

With `@currentEnv`, `--mode` and `--env` do not select env files. `vp dotenv check --env staging` fails, and so does `vp build --mode staging` when `.env.staging` exists and the schema selects another environment. Both name the variable to set. The other commands print a warning when the mode and the environment differ and one of them has env files. A variable that you set for the run turns the warning off.

### Where the schema is

`vp dev`, `vp build`, `vp preview`, and `vp test` look for `.env.schema` in the root of the app: the `root` of the config, the directory on the command line, as in `vp build apps/web`, or else the working directory. When the root has none, they look in Vite's `envDir`. The `vp dotenv` commands look in the working directory.

Several apps can have the same `envDir`, such as the root of a workspace. Run `vp dotenv init` in that directory. It also sets up the apps.

varlock reads the env files next to the schema. When the schema is in the root and `envDir` is another directory with env files, a warning names the files that varlock does not load.

To keep the schema in another directory, set [`varlock.loadPath`](https://varlock.dev/reference/cli-commands/) in `package.json`, which all commands use. It can also be a list, such as `["./", "./env/"]` for a schema in the root and env files in `env/`. `vp dotenv init` does not support this layout. Write the schema there yourself, and add the dependency with `vp add "varlock@^1.26.0"`.

### Changes while a command runs

`vp dev` restarts when you change, add, or delete an env file. Values from a secret manager or an `exec()` call stay the same until the next change or start. `vp build --watch` and `vp test --watch` do not watch env files: start them again.

## Secrets

An item is a secret when the schema marks it `@sensitive`, or through `@defaultSensitive`: `inferFromPrefix('VITE_')` makes each item without the prefix sensitive. Its value stays out of these places:

| Place                    | What happens                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `ENV` in client code     | The read throws an error that names the key. The bundle has only the values of public items.  |
| `import.meta.env`        | Vite+ removes a key that has a public prefix, with a warning that names it.                   |
| `%KEY%` in `index.html`  | For a key with a public prefix, `vp build` fails, and `vp dev` shows an error.                |
| The output of `vp build` | The build fails when a client file has the value. See [below](#the-scan-of-the-build-output). |
| The console              | `console.log` and the other console methods print a masked value.                             |
| HTTP responses           | A response of `vp dev` or of your server that has the value fails with status 500.            |

These are guardrails against accidents, not a sandbox: the process still has the plaintext. To log a value on purpose, use `revealSensitiveConfig()` from `varlock/env`. A response with that value still fails, and `vp dotenv exec` still masks it in output to a pipe or a file. Know these limits:

- varlock masks only text. The console shows a number or a boolean that is sensitive by default, and `@sensitive` on one is an error. Give such a secret `@type=string`.
- `process.stdout.write` and the assertion errors of `vp test` print the plaintext. In a test, so do `console.dir()` and `console.log()` of a `Map`, a `Headers`, or an instance of a class. To mask everything that does not go to a terminal, such as the log of a CI job, add `# @redact={stdout=true}` to the header of the schema.
- The checks of the console and of responses look for the exact value. They miss a value that JSON escapes, and the HTTP/2 responses of an HTTPS dev server.
- A short secret, such as `localhost`, also occurs in other text, and then a response of `vp dev` or of your server fails. Mark the item `@public` when the value is no secret.
- In your own server, `res.write()` or `res.end()` throws for a response with a secret. Catch the errors of your request handlers: an uncaught error ends the server process.

### The scan of the build output

`vp build` looks for the value of each secret in the files of the client output, also in the forms that JavaScript, JSON, HTML, URLs, source maps, and data URLs give it. When a file has one, the build fails and names the item and the position, without the value:

```txt
The client output has the values of sensitive env items:
  STRIPE_SECRET_KEY: dist/assets/index-BcbmNX7m.js:1:4021
```

The scan skips binary files. It also skips values that other text can have by accident: booleans, text with fewer than 5 characters, and numbers and entries of a list with fewer than 12. It does not find a value that your code encodes in another way, and it does not see files that a later step writes, such as the pages of VitePress. Run [`vp dotenv scan dist`](#vp-dotenv-scan) after such a step. To turn the scan off, set [`dotenv.scanBuildOutput: false`](/config/dotenv#scanbuildoutput).

## `ENV` and `import.meta.env`

Both work in client code:

|                                         | `ENV` from `varlock/env`                            | `import.meta.env` |
| --------------------------------------- | --------------------------------------------------- | ----------------- |
| Types                                   | From the schema: numbers, booleans, enums, and text | Text              |
| Public items without the `VITE_` prefix | Yes                                                 | No                |
| Secrets                                 | In server code                                      | No                |
| Cost in a client bundle                 | About 8 kB (4 kB gzip) for the runtime of varlock   | About 0.1 kB      |
| In `index.html`                         | `%ENV.VITE_API_URL%`                                | `%VITE_API_URL%`  |

Use `import.meta.env` for a small page that needs only `VITE_*` values. Use `ENV` for the rest. `vp build` adds the script that sets up `ENV` to each page, about 0.1 kB, also to a page without a script.

The schema decides which `VITE_*` keys `import.meta.env` has. A public item has its validated value. Declare each `VITE_*` variable that client code reads: varlock treats an item that only an env file has as a secret, so Vite+ removes its key, with a warning. A key that only the shell sets stays. With another `envPrefix`, the same rules apply to that prefix, and the header needs it too, as in `inferFromPrefix('APP_')`.

Web workers read public values, as client code does. Code that another tool bundles, such as some service workers, cannot read `ENV`.

### Build time and run time

`vp build` writes the value of a public item into the code that reads it, in client code and also in server code. A server then has the values of the machine that built it. Mark a public item `@dynamic` when the server must read it at run time, as `API_PORT` in the [Overview](#overview). `ENV` then throws an error for that item in client code, and in code that the build runs, such as a prerender step. A step that starts a server for this, as TanStack Start does, gets no error, and the page has the value of the machine that builds it. Secrets are dynamic without the mark. See [dynamic config](https://varlock.dev/guides/dynamic-config/) in the varlock documentation.

A build in CI or in a [Docker image](/guide/docker) often does not have the secrets of the server. Mark these items `@dynamic=boot`:

```env-spec [.env.schema]
# @required @dynamic=boot @type=url
DATABASE_URL=
```

`vp build` then accepts that the value is missing, and varlock checks it when the server starts. Code that the build runs reads `undefined`. The other commands, such as `vp dev` and `vp dotenv check`, still need the value. No other item can use it in its own value.

### Values in tests

Put the values for all tests in `.env.test`, or in [`test.env`](https://vitest.dev/config/env) of `vite.config.ts`, which overrides the env files and the variables of your shell. A [`globalSetup`](https://vitest.dev/config/globalsetup) file can also set a variable in `process.env`, such as the URL of a test container. That overrides the env files and the shell, but not `test.env`. varlock validates all these values. A server that a setup or a test starts with `createServer()` or `preview()` runs in the same process, so its server code gets them too. A `build()` there gets the env files of its own mode, and the tests keep their values. A test run has one env: when several projects set a variable to different values in `test.env`, each test gets the value of the first project, with a warning.

To change a secret or a `@dynamic` item in one test file, mock the module:

```ts [src/payment.test.ts]
import { vi } from 'vite-plus/test';

vi.mock('varlock/env', () => ({ ENV: { STRIPE_SECRET_KEY: 'sk_test_other' } }));
```

The mock replaces `ENV` in this file, so give it each secret and `@dynamic` item that the code reads. It does not change another public item, because its value is already in the code. `vi.stubEnv()` changes `import.meta.env` and `process.env`, but not `ENV`. The same applies to a setup file that writes to `process.env`.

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

Without the import, the config file runs before the schema loads, so `ENV` and `process.env` do not have the values. Most plugins need no import, because their hooks run later. In `vp build`, a hook reads a public `@dynamic` item from `process.env`, because `ENV` throws an error there. A plugin needs the import when it reads `process.env` as the config calls it, such as `sentryVitePlugin()` without `authToken`, or `sveltekit()` when `svelte.config.js` reads a value.

For the types of `ENV` in this file, one tsconfig must include both `vite.config.ts` and `env.d.ts`. In a project from a Vite template, add `env.d.ts` to `include` in `tsconfig.node.json`. When the template has only a `tsconfig.json`, add `vite.config.ts` to `include` there.

The import has costs:

- Every command that runs `vite.config.ts` loads the schema, also `vp lint`, `vp fmt`, `vp run`, and `vp staged` when they cannot read their settings from the text of the file. When the env is invalid, `varlock/auto-load` prints the errors and ends the process, so these commands fail too. `vp dev` then shows no error in the browser.
- `vp build` then needs a value for each `@dynamic=boot` item too, because the import does not know which command runs.
- The import loads the schema of the working directory and does not know the Vite mode. When `.env.[mode]` files exist, a warning says that the config did not get their values. [Select the environment in the schema](#select-the-environment-in-the-schema) to load the same files in both places.
- varlock sends [anonymous usage data](https://varlock.dev/guides/telemetry/) when the config file or a script starts it. The `vp` commands turn that off only for the runs that they start themselves. Set `VARLOCK_TELEMETRY_DISABLED=1` to turn it off everywhere.

Prefer `ENV` to `loadEnv()`, which reads the env files without the schema. It does not validate or convert a value, and it returns a function such as `exec()` as text. Import it from `vite-plus`: in a script that runs several builds, the one from `vite` returns values of an earlier build.

You do not need to copy the result of `loadEnv()` into `process.env`, or to use it as `test.env`: the Vite commands and the tests have the validated values. Such a copy counts as a part of its env file, not as a variable of your shell. A warning names each copied variable that another env file overrides.

A variable that `vite.config.ts` sets in `process.env` counts as one of your shell: it overrides the env files, and varlock validates it. A plugin that sets one in its `config` hook needs `enforce: 'pre'` and `order: 'pre'`. If you merge configs, also write `defineConfig(mergeConfig(shared, app))`, because the first `defineConfig` loads the schema. The `vp dotenv` commands do not run the config, so make the item optional when no file has a value for it. A `define` for `import.meta.env.VITE_COMMIT` does not change `ENV.VITE_COMMIT` in `vp dev` and `vp build`. It does in `vp test`, because Vitest puts the value into `process.env`.

## Add a variable

1. Add an item to `.env.schema`, with a comment, a type, and a default value if there is one.
2. Put your value in `.env.local`. For a secret, tell your team and set it in CI.
3. Run `vp dotenv check`, or save the files while `vp dev` runs. Both validate the values and write the types.
4. Commit `.env.schema` and `env.d.ts`.

After a clone, run `vp dotenv check`. It lists each required variable without a value. Put these values in `.env.local`.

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

A value can use other items and functions, as in `VITE_API_URL=http://localhost:${API_PORT}`. Each name in it needs an item, also a variable of the shell such as `HOME`. Put a plain value with `$` or `(` in single quotes. The varlock documentation has every [root decorator](https://varlock.dev/reference/root-decorators/), [item decorator](https://varlock.dev/reference/item-decorators/), [type](https://varlock.dev/reference/data-types/), and [function](https://varlock.dev/reference/functions/), and [plugins](https://varlock.dev/guides/plugins/) for secret managers such as 1Password.

::: warning
A schema can run code, as `vite.config.ts` can: `exec()` runs a command, and `@plugin()` loads a package. Read the schema of a repository that you do not trust before you run a command that loads it, such as `vp dotenv check`.
:::

## Server-side rendering

`vp build` adds startup code to each server entry, which sets up `ENV`. A framework that is a Vite plugin, such as SvelteKit or TanStack Start, needs no other setup. The startup code imports `varlock` at run time, so keep `varlock` in `dependencies`, where `vp dotenv init` adds it.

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

Deploy `.env.schema` and the file with the types together with the output. When the schema imports a directory, deploy that one too, at the same relative path. varlock reads the schema when the server starts. It writes the types when their file is missing or out of date, which fails without write permission. The Docker guide has [an example](/guide/docker#production-ssr-node-js-server-app).

To let the server load the schema itself, or to write the values into the server output, set [`dotenv.ssrInjectMode`](/config/dotenv#ssrinjectmode).

For Cloudflare Workers, use [the Cloudflare integration of varlock](https://varlock.dev/integrations/cloudflare/), and set `dotenv: { schema: false }` so that only one integration runs. That also turns off the checks of `import.meta.env` and of the build output, so run `vp dotenv scan dist` after the build.

### Servers without Vite

A server such as an Express app has no client bundle. `vp dotenv init` then writes `@defaultSensitive=false`, so only the items with `@sensitive` are secrets. Start the server with `vp dotenv exec -- node src/main.ts`, or with `varlock run -- node src/main.ts` in a script.

## Using env files in tasks

A [`vp run`](/guide/run) task that runs `vp dev`, `vp build`, or `vp test` needs no setup. These commands load the schema themselves. A cached task starts in a [clean environment](/guide/cache#environment-variables), so they ask the runner for the variables that the schema declares. `APP_ENV=staging vp run build` and secrets of CI work without more settings. For a schema that uses `$VARLOCK_ENV` or another [built-in variable](https://varlock.dev/reference/builtin-variables/), they also ask for the variables of the CI platform.

The task does not get other variables of your shell. When an `exec()` command or a plugin of the schema reads one, name it in [`cache.env`](/config/run#cache-env), or in [`cache.untrackedEnv`](/config/run#cache-untrackedenv) if it is a secret.

The cache tracks the env files and the values of public variables, so a change runs the task again. It does not track the value of a secret. In these cases, the output can depend on a variable that the cache does not see, so name it in `cache.env`:

- A public item gets its value from a secret, from an `@internal` item, or from an item that `varlock.filter` leaves out.
- The schema uses a secret as a condition, as in `@import(./eu/, enabled=eq($REGION, eu))`. You can also mark the item `@public`.
- The runner gives the variable to every task, such as `TZ` or `PLAYWRIGHT_BASE_URL`.

Outside CI, `$VARLOCK_BRANCH` is the branch of your checkout, which the cache does not track either. Set `cache: false` for a task that puts it into its output.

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

The cache tracks the env files that varlock reads here too. Variables of your shell do not reach varlock in this task. Name a public one in `cache.env`, so that a change runs the task again. Name a secret in `cache.untrackedEnv`, so that its value stays out of the cache key. The same applies to the code of a config that imports `varlock/auto-load`. A schema that uses `$VARLOCK_ENV` needs the variables of your CI in `cache.env`. For GitHub Actions, these are `GITHUB_ACTIONS`, `GITHUB_REF`, `GITHUB_REF_NAME`, and `GITHUB_HEAD_REF`.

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

The scan looks for the values that your machine has, in all staged files of the repository. In a monorepo, name each package whose schema has secrets, as in `vp -C apps/api dotenv scan --staged`. See [Commit Hooks](/guide/commit-hooks).

In a CI job that has the secrets, check the env of the build first:

```bash
vp dotenv check --env production
vp build
```

A job without the secrets, such as one for a pull request from a fork, fails in `vp build` and `vp test` when a required secret has no value:

- For `vp build`, mark the secrets of the server [`@dynamic=boot`](#build-time-and-run-time).
- For `vp test`, commit `.env.test` with values that are no secrets, such as `STRIPE_SECRET_KEY=sk_test_dummy`. In a project from `vp create`, add `!.env.test` to `.gitignore`, because Git ignores `.env.*` there. Do not pass the secret to the test job: GitHub Actions sets a missing secret to an empty text, which overrides `.env.test`.

`vp check` reads the file with the types and does not write it, so a CI job needs that file in Git.

## Commands

### `vp dotenv init`

Create `.env.schema`, and set up the project for it. `init` has no prompts, so it works the same way in CI and for a coding agent. It prints the names of variables, and never a value.

The new schema starts with the text of `.env.example`, with its comments, its order, and its marks. Below that, it has an item for each other variable in the env files, and for each variable that a value refers to. Without an example file, it also has those that the source code reads. In an `envDir`, that is the code of each app that uses it, also of an app in another package. For each variable without a mark, `init` looks at the name and at the values. The first row that matches decides:

| Variable                                                                                        | In the schema of a client app                                      |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| The value is a URL with a password, or has the format of a known key, such as `sk_live_…`       | `@sensitive`                                                       |
| The name has a public prefix, such as `VITE_` or `NUXT_PUBLIC_`                                 | Public                                                             |
| The value is `true`, `false`, or another switch, such as `on`                                   | `@public @dynamic`                                                 |
| The name says that it is a secret, such as `*_SECRET`, `*_TOKEN`, or `DATABASE_URL`             | `@sensitive`                                                       |
| It is another setting, such as a port or a local URL, or the value has fewer than 12 characters | `@public @dynamic`                                                 |
| None of these                                                                                   | A secret, through the prefix rule. The output lists it as unclear. |

The prefix rule uses `VITE_`, the first `envPrefix` of `vite.config.ts`, or the prefix of Next.js, Nuxt, or Astro. In the schema of a server, all variables except the secrets are public and dynamic, also the unclear ones.

The values in `.env` files stay out of the schema. A value in `.env.example` becomes the default in each environment. The output names the variables that had no value until now, in all environments or in one, such as production. When Git ignores `.env.example`, the schema gets only the names of its variables. A placeholder, such as `<your key>` or `https://api.example.com`, becomes `@example`, and so does the example value of a secret. A type, such as `url` or `port`, fits all values that `init` finds. The digits of an ID, a phone number, or a ZIP code get `@type=string`, because a number loses a zero at its start.

The output also says whether you can delete the example file. varlock can still load it as an env file, for example `.env.default` when `@currentEnv` selects the environment `default`. Then its secrets have their values only there.

`init` stops when varlock cannot read an env file, and names the position. Before it creates a schema, it also stops when a decorator in an env file, such as `@generatePythonEnv(path=env.py)`, would replace a file of yours. It warns when Git does not ignore an env file with a secret, also an example file that varlock loads. It also warns when a public variable has the name of a secret, and when the app gets another value than before, because varlock reads a text in another way than Vite or loads other files.

Next.js, Nuxt, and Astro do not read `vite.config.ts`, so they do not load the schema. Start such a framework with [`vp dotenv exec`](#vp-dotenv-exec), or add the varlock integration that `init` names.

| File                                   | What `init` changes                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                         | Adds `varlock` to `dependencies` with `vp add "varlock@^1.26.0"`, the range that this version of Vite+ supports. A `varlock` in `devDependencies` moves, also in an app with this `envDir`, because built server code imports it. An app with this `envDir` that does not find that varlock gets its own one. |
| `.gitignore`                           | Adds `!.env.schema` when Git would ignore the schema.                                                                                                                                                                                                                                                         |
| `env.d.ts`                             | Writes the types of `ENV`. When the project has its own `env.d.ts`, `env.ts`, or `env/index.ts`, the types go to `env.varlock.d.ts`.                                                                                                                                                                          |
| `tsconfig.json` or `tsconfig.app.json` | Adds that file to `include` when nothing there covers it, for each app that uses the schema. A referenced `tsconfig.vitest.json` that extends `tsconfig.app.json` gets it too. A warning names an entry of `exclude` that covers it.                                                                          |
| `vite.config.ts`                       | Adds that file to `fmt.ignorePatterns`, because varlock writes it in its own format on each load. In a workspace, the pattern goes into the config at the root.                                                                                                                                               |
| `bunfig.toml`                          | Sets `env = false` when the project uses Bun, so that Bun does not load the env files itself.                                                                                                                                                                                                                 |

When `init` cannot change a file, it prints what to add.

Without Vite+, `oxfmt` reads `.oxfmtrc.json` or `oxfmt.config.ts`, and not `vite.config.ts`. When the project has such a file without an entry for the types file, `init` leaves it unchanged and names the entry that its `ignorePatterns` needs.

With an existing `.env.schema`, `init` keeps the file, writes the types, and sets up the project. It does not write types over a file of yours: it names the decorator whose `path` to change, also one in an env file or in an imported schema.

### `vp dotenv check`

Validate the values. A check that passes prints no value:

```bash
vp dotenv check
vp dotenv check --env production
```

```txt
pass: Found no errors in 8 config items (7 have a value), loaded from .env.schema, .env, .env.production
```

On an error, the exit code is not 0, and varlock prints the items that failed: the value of a public item, and the first two characters of a secret. The output can have more of a secret in these cases:

- An env file has a syntax error. varlock prints the line.
- The command of an `exec()` fails. varlock prints the command and its error output. Give the command a token through its environment, and do not let it print the token, as `sh -x` and `curl -v` do.
- The value of an item with `@type=duration` is invalid. varlock prints the value.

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

Masked output is for reading. Do not `eval` it: the shell would get the masks. Treat the output of `--reveal` as the content of `.env.local`, and keep it out of logs. The `env` format cannot write every value, such as one with a single quote and the text `\n`. The command then fails and names the item, and `--format json` works.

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

`--staged` reads the content in the Git index, for the whole repository. A scan of a directory leaves out `node_modules` and the env files of your machine, because they are the place of the values. It does search a copy of an env file in the output of a build. `--include-ignored` adds the other files that Git ignores to a scan without a path.

The scan looks for the values of the loaded env, which also decides which items are secrets. It adds the plain values in the env files of your machine for other environments, such as `.env.production.local`. A value there that varlock has to resolve, such as an `exec()` or a list, needs `--env production`.

The scan finds the same forms of a value as [the scan of the build output](#the-scan-of-the-build-output), and skips the same values. It names each secret that it does not look for: one that varlock has to resolve, one without a value, or one with a short value. The exit code is also 1 when the scan cannot read a file.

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
printf '%s' "$VALUE" | vp dotenv encrypt   # prints varlock("local:...")
vp dotenv encrypt --file .env.local        # asks which secrets of a file to encrypt
```

To add an encrypted value to a file:

```bash
echo "STRIPE_SECRET_KEY=$(printf '%s' "$VALUE" | vp dotenv encrypt)" >> .env.local
```

`--file` needs a terminal. See [Local encryption](#local-encryption).

### `vp dotenv lock`

End the biometric session of local encryption, so that the next decryption asks for Touch ID or Windows Hello again. A key without biometric support has no session, and the command says so.

### `vp dotenv keychain`

Manage the macOS Keychain items that `keychain()` reads. The arguments are those of `varlock keychain`:

```bash
vp dotenv keychain set STRIPE_SECRET_KEY --write-to .env.local   # store a secret, write keychain(...)
vp dotenv keychain import .env.local                             # move the plaintext secrets of a file
vp dotenv keychain list                                          # service and account names, never values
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
| Windows   | The TPM, or else DPAPI, with Windows Hello                    |
| Linux     | TPM2 or the Secret Service, without a prompt                  |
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

If your `.gitignore` has `.env.*`, add `!.env.schema` and `!env/.env.staging`, so that your team gets the schemas and the shared values.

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
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @public @type=url
VITE_API_URL=$API_URL
```

```env-spec [apps/api/.env.schema]
# @import(../../env/)
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @public @dynamic @type=port
PORT=4000
```

A path that ends with `/` also loads the env files of that directory. `pick` limits what a package gets, so `apps/web` builds without the Stripe key. The defaults of a header count only for its own file, so each schema has them. See the varlock guide for [imports](https://varlock.dev/guides/import/).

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
- Add a schema at the workspace root that imports the directory of each package, without `pick`. All projects then share one set of items. When two packages declare the same key, the last import wins.

  ```env-spec [.env.schema]
  # @import(./apps/web/)
  # @import(./apps/api/)
  # ---
  ```

- If the tests need no env, set `dotenv: { schema: false }` in the root config.

A project without a schema uses the one of the root config. If the root has none either, or the project sets `dotenv: { schema: false }`, Vite reads the env files of that project for `import.meta.env`. All projects of a run share `process.env`, which is also `import.meta.env` in a test that runs in Node.js. So its tests can still read a variable that only another project sets.

All projects of a run get the env files of one mode, and one value for each variable in `test.env`. When a project sets another `mode` that has env files, or another value, a warning names the files or the variables. Run that project alone with `--project`.

A package without a config file loads no schema: add a `vite.config.ts` that exports `defineProject({})` from `vite-plus`.

## Coding agents

The schema has names, types, and descriptions, and the values are in files that Git ignores. Tell your coding agent to read `.env.schema`, and never `.env`, `.env.local`, or another file with values. The agent can add a variable, set its type, use it in code, and run `vp dotenv check`, without a secret in its context.

varlock has instructions for agents in `node_modules/varlock/skills/varlock/SKILL.md`, and a guide for [AI tools](https://varlock.dev/guides/ai-tools/). Where they name `varlock load`, use `vp dotenv check` or `vp dotenv print`.

## Move from `@varlock/vite-integration`

`vp migrate` moves a project that uses `varlockVitePlugin()` to the integration in Vite+. In a project that already uses Vite+, run `vp migrate --full`. See [varlock Rules](/guide/migrate-rules#varlock-rules).

Do not keep both: a config that adds `varlockVitePlugin()` runs the integration twice, and the Vite commands print a warning.

## Disabling

`ENV` has no values without a schema, so first replace it in your code, for example with `import.meta.env`. Then delete `.env.schema`, and the Vite commands read `.env` files as Vite does. To keep the file and not load it, set [`dotenv.schema: false`](/config/dotenv#schema) in `vite.config.ts`.

`vp dev` and `vp build` print a warning while client code imports `varlock/env`, because each value is `undefined` there. In a test, and in a server that starts without `varlock run`, `ENV` throws an error.
