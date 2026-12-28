# RFC: Varlock Integration - Schema-Validated `.env` Files for Vite+

## Summary

This RFC adds `.env` support to Vite+ through [varlock](https://github.com/dmno-dev/varlock). A project commits a `.env.schema` file that declares its environment variables: the type of each one, whether it needs a value, and whether it is a secret. `vp dev`, `vp build`, `vp preview`, and `vp test` load the `.env` files through the schema, validate them, and keep secrets out of client code. The config needs no plugin. The `vp dotenv` commands work with the same schema: they create it, check and explain values, look for leaked secrets, and run a command with the resolved env.

varlock is a dependency of the project. Vite+ bundles the Vite integration of varlock, and declares `varlock` as an optional peer dependency. A project without a schema sees no change.

| Phase | Scope                                                                                                                                                                                                                       | Risk                                          |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1     | `vp dotenv`, the Vite and Vitest integration, the scan of the client output, the shell variables of cached Vite tasks, the move from `@varlock/vite-integration` in `vp migrate`, the `.gitignore` of `vp create`, the docs | Low: no change without a `.env.schema`        |
| 2     | A schema prompt in `vp create` with guidance for agents, a schema from `.env.example` and `dotenv` usage in `vp migrate`, a `vp check` step that resolves no values                                                         | Low to medium: touches the scaffolding        |
| 3     | A `dotenv` option for tasks of `vp run`, fingerprints of values in place of env files, a decision about `vp pack`                                                                                                           | Medium: changes the cache format and the NAPI |

Phase 1 ships as an experimental feature, and the docs say so. Commands, options, and the schema that `vp dotenv init` writes can still change. The feature is stable when:

- the [open questions](#open-questions) about its commands have an answer,
- varlock has an entry for its Vite integration that loads nothing at import ([request 1](#requests-to-varlock)), so that Vite+ replaces no module of it,
- and two minor releases in a row had no breaking change in the commands, the options, or the new schema.

## Background

varlock (MIT, TypeScript) reads [@env-spec](https://varlock.dev/env-spec/), a format that adds decorators to the comments of a `.env` file:

```env-spec
# @currentEnv=$APP_ENV
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

# @public
NODE_ENV=

# @public @type=enum(development, staging, production, test)
APP_ENV=fallback($NODE_ENV, development)

# @type=url
VITE_API_URL=http://localhost:3000

# @required @type=string(startsWith=sk_)
STRIPE_SECRET_KEY=
```

The committed `.env.schema` takes the place of `.env.example` and stays right, because every load validates against it. The values come from `.env`, `.env.local`, `.env.[env]`, `.env.[env].local`, and the process environment. The schema says what is a secret. `inferFromPrefix('VITE_')` keeps the rule of Vite, where `VITE_*` variables are public.

This format is the reason to choose varlock. The schema is an env file, so a person, an agent, or another tool can read it without the code of the app, and a server without Vite+ uses the same file. varlock also has a Vite integration that stops a response with a secret, and plugins for secret managers. [dotenvx](https://dotenvx.com/docs) encrypts env files, and has no schema with types. [T3 Env](https://env.t3.gg/docs/core) validates a schema in TypeScript, so each check has to run code of the app. The docs of neither describe a search for secrets in the output.

Vite+ uses three parts of varlock:

- **The CLI**, which resolves and validates the env, writes the types, and encrypts secrets.
- **`@varlock/vite-integration`**, a Vite plugin. It replaces `ENV.KEY` of a public item with its value, sets up `ENV` in server code, stops an HTTP response that has a secret, and shows an error page in `vp dev`.
- **The runtime** in `varlock/env`, with the `ENV` object, its types, and the redaction of console output.

Until now, Vite+ had no `.env` support of its own. Vite, tsdown, and Node.js read the files, without validation.

## Goals

1. A project with a `.env.schema` file gets validated and typed env in `vp dev`, `vp build`, `vp preview`, and `vp test` without more configuration.
2. One command family covers the creation of the schema, validation, inspection, the search for leaked secrets, and commands with the resolved env.
3. Secrets stay out of client bundles and logs by default, and out of the Git history with a commit hook.
4. `vp create` and `vp migrate` offer `.env.schema` for new and migrated projects.
5. A coding agent can read the structure of the env from the schema, without the secrets.

## Non-goals

- A Rust implementation of the env-spec parser. The JS layer resolves the env.
- A new meaning for `vp env`, which manages Node.js and package-manager versions.
- The secret-manager plugins of varlock (1Password, AWS, and others). Projects install them, and their varlock loads them.
- A credential proxy, or a security boundary stronger than the guardrails of varlock. The guide lists [what they do not cover](../docs/guide/dotenv.md#secrets).

## Decisions

| Decision                                                                                                                               | Reason                                                                                                                                                                                                                              | Rejected                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| varlock is a dependency of the project, and an optional peer of `vite-plus`                                                            | The CLI, the `ENV` transforms, user code, and a production server must use one copy. The types augment `varlock/env`, which TypeScript resolves from the project. A project without a schema needs no varlock.                      | varlock inside `vite-plus`: under pnpm, it needs a `PATH` change, a resolve plugin for server code, and a type generator. The server needs varlock anyway, so projects get two copies.                                                   |
| Vite+ bundles `@varlock/vite-integration` at an exact version                                                                          | The config needs no plugin. An upgrade in a project cannot change the code that Vite+ hooks into.                                                                                                                                   |                                                                                                                                                                                                                                          |
| Vite+ declares the types of the integration itself, and a type test compares them                                                      | A type import would put `import "varlock"` into the published declarations, which fails the type check of a project without varlock. An upgrade that changes the types fails `vp check` in this repository.                         |                                                                                                                                                                                                                                          |
| No `vite-plus/dotenv` export                                                                                                           | User code imports `varlock/env`, as varlock documents it. An alias needs a resolve plugin, a type generator, and `vite-plus` on the server.                                                                                         |                                                                                                                                                                                                                                          |
| The name is `vp dotenv`                                                                                                                | `vp env` manages Node.js versions. `vp secrets` leaves out public config.                                                                                                                                                           | `vp env check`: two meanings in one command family                                                                                                                                                                                       |
| `exec` runs a command, not `run`                                                                                                       | `vp run` is the task runner, and a task often contains this command. `vp exec` and `vp env exec` have the same meaning already.                                                                                                     |                                                                                                                                                                                                                                          |
| Only `print --reveal` prints the resolved secrets                                                                                      | One flag to look for in a script or a log.                                                                                                                                                                                          |                                                                                                                                                                                                                                          |
| The schema of the final Vite root loads, or else the one in `envDir`                                                                   | Vite reads its env files from the same directory. The command line and Vitest can change the root, so Vite+ looks for the schema in a `config` hook, after them.                                                                    | A search in `defineConfig`, which does not know the root of `vp build apps/web`. A path option: the CLI and Vite+ both read `varlock.loadPath` in `package.json`.                                                                        |
| The Vite mode selects the env files of a schema without `@currentEnv`                                                                  | A project with `.env.production` gets the same files as in Vite without a schema.                                                                                                                                                   | A `viteMode()` function for the schema: the schema then needs `vite-plus` on the server. A value for the `@currentEnv` variable: the process environment wins over `.env.local` and over values that the schema takes from the platform. |
| A schema with `@currentEnv` selects the environment itself, and `vp build --mode <name>` stops when `.env.<name>` would have no effect | A deploy platform or a server can select the environment without Vite. A build that ignores the environment in its own command is a mistake.                                                                                        | A warning for that build: a CI log hides it                                                                                                                                                                                              |
| A variable that `vite.config.ts` or `test.env` sets overrides the env files, and a copy of an env file in `process.env` does not       | `process.env.VITE_APP_VERSION = version` gives a value to the app. A copy, as from `Object.assign(process.env, loadEnv(mode, cwd, ''))`, would win over the files of the selected environment, and would turn `exec()` into a text. | The environment of the shell only: the load then drops what the config set                                                                                                                                                               |
| `vp build` accepts a missing value of an item with `@dynamic=boot`                                                                     | A build in CI or in a container image often has no secrets of the server. The schema names the values that arrive later, and varlock checks them when the server starts. The Next.js integration of varlock does the same.          | An option that turns the validation of a build off: a wrong value then passes too                                                                                                                                                        |
| The resolved env decides which `VITE_*` keys `import.meta.env` has                                                                     | varlock writes each value to `process.env`, and Vite copies the keys with an env prefix to the browser.                                                                                                                             |                                                                                                                                                                                                                                          |
| `vp build` scans the client output by default                                                                                          | It finds a copy of a secret that no transform can stop, for example in the source code or in a file of `public/`.                                                                                                                   |                                                                                                                                                                                                                                          |
| Vite+ has its own scan                                                                                                                 | It uses the env that the build has loaded, so no secret manager gets a second request. It finds escaped values and multi-line keys, reads staged files from the Git index, and prints no part of a line.                            | `varlock scan`: a second load for each build, and none of these                                                                                                                                                                          |
| One schema per process, with an error for a second one                                                                                 | The integration keeps one env in module state, and the runtime uses `process.env` and `globalThis`. With a second schema, tests would get the values of another project.                                                            | A warning, which a test log hides. State per root: varlock has to support it.                                                                                                                                                            |
| `vp dotenv init` has no prompts                                                                                                        | It works the same way for a person, an agent, and CI. The result is a file that the user reviews in Git.                                                                                                                            | The prompts of `varlock init`, which offer to delete env files, and which know nothing about the edits of Vite+                                                                                                                          |
| `init` writes the schema itself, from the text of the example file                                                                     | The comments, the order, and the marks of the user stay. No value of an env file can enter the file that Git tracks.                                                                                                                | The draft of `varlock init`: it takes marks and types from names and from single values, copies a value such as `<text>` from any env file into the schema, and has no place for a change of its rules                                   |
| `init` decides from names and values, and prints only names                                                                            | `DATABASE_URL=postgres://user:password@host/db` is a secret, and `MAX_TOKENS=4096` is not. A name alone does not say so.                                                                                                            | The name rules of `varlock init` alone                                                                                                                                                                                                   |
| A new schema has `@defaultRequired=infer`, the default of `varlock init`                                                               | A required secret would stop `vp build` in each CI job without secrets. `init` tells the user to mark the variables that the app needs.                                                                                             | `@required` on each item                                                                                                                                                                                                                 |
| The types cover `ENV` only (`importMetaEnv=none`)                                                                                      | `vite/client` types `import.meta.env`, and Vite gives it only the keys with an env prefix.                                                                                                                                          |                                                                                                                                                                                                                                          |
| Vite+ asks `vp run` for the shell variables that the schema declares                                                                   | A cached task starts in a clean environment, so `APP_ENV=staging vp run build` would build with the defaults of the schema.                                                                                                         | `cache.env` in each project, which repeats the schema                                                                                                                                                                                    |
| `vp check` gets only steps that resolve no values (phase 2)                                                                            | The values can need a secret manager or Touch ID, and a CI job for lint has none. The Vite commands validate them already.                                                                                                          | `vp dotenv check` or `vp dotenv scan` in `vp check`                                                                                                                                                                                      |
| No Rust parser, no schema format of Vite+, and no standalone varlock binary                                                            | A second parser would drift from a young format, and no hot path needs it. env-spec has editor support and plugins. The binary bypasses the Node.js that `vp` manages.                                                              |                                                                                                                                                                                                                                          |

## Design

### 1. Distribution

- `packages/cli/package.json` lists `varlock` as an optional peer dependency, with the peer range of the bundled integration. `varlock`, `@varlock/vite-integration`, and `@varlock/ci-env-info` are dev dependencies at exact catalog versions.
- tsdown bundles the last two, and leaves the imports of `varlock` and `varlock/*` external. A resolve hook of Node.js points them to the varlock of the app, also in a workspace with `vite-plus` in the root and `varlock` in one package, and for a CommonJS config. The CommonJS build loads varlock with `require()`: in the Vitest pools `vmThreads` and `vmForks`, an `import()` of a package in a CommonJS file fails.
- The integration loads the env as soon as it is imported, in the working directory, before Vite+ knows the root and the mode. The bundle therefore has a Vite+ version of one module, `varlock/exec-sync-varlock`, which runs the CLI. It refuses the load at import. To the later ones, it adds `--env <mode>`, the variables that the config set, those of `test.env` in a test run, and `--defer-boot-required` in a build. It gives the integration only the JSON of varlock, because a plugin of the schema can print to stdout too. The build of `vite-plus` fails when the integration no longer imports that module.
- `vp dotenv` runs the CLI script of the project's varlock with the current Node.js.
- Without varlock, a command fails and prints the `vp add` command, with `-w` at the root of a pnpm or Yarn 1 workspace. A version outside the peer range gives a warning with the same command.
- varlock sends anonymous usage data. The `vp` commands set `VARLOCK_TELEMETRY_DISABLED=1` for each run that they start, unless the user set the variable.
- The daily upgrade workflow (`.github/scripts/upgrade-deps.ts`) takes the newest integration, copies its peer range to `vite-plus` and to the guide, and pins the newest varlock in that range for the tests. Renovate leaves the three packages to that workflow.

### 2. Commands

| Command                     | What it does                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vp dotenv init`            | Adds varlock, creates a schema from the env files and the code, and sets up the project ([Appendix](#appendix-vp-dotenv-init)).                                                                                                                  |
| `vp dotenv check`           | Validates the env. A check that passes prints the number of items and the loaded files. One that fails prints the errors of varlock, which can have the value of a public item, or a part of a secret (request 17).                              |
| `vp dotenv print`           | Prints the env as `env`, `json`, or `shell`, with masked secrets. `--reveal` prints them.                                                                                                                                                        |
| `vp dotenv explain [KEY]`   | Runs `varlock explain`, or `varlock load` for all items. Both mask secrets.                                                                                                                                                                      |
| `vp dotenv scan [paths...]` | Looks for the values of secrets in the project, in the Git index (`--staged`), or in the named files and directories. It also takes the plain values from the env files of other environments that Git ignores, such as `.env.production.local`. |
| `vp dotenv exec -- <cmd>`   | Runs `varlock run` with each `node_modules/.bin` of the project on `PATH`, as `vp exec` does. For `--env`, Vite+ loads the env first and gives it to `varlock run`, which has no such option.                                                    |
| `vp dotenv encrypt`         | Runs `varlock encrypt` for a value on stdin. With `--file`, varlock asks which secrets of the file to encrypt.                                                                                                                                   |
| `vp dotenv lock`            | Runs `varlock lock`, which ends the biometric session of local encryption.                                                                                                                                                                       |
| `vp dotenv keychain ...`    | Passes all arguments to `varlock keychain`, so Vite+ does not repeat its options.                                                                                                                                                                |

`check`, `print`, `explain`, `scan`, and `exec` take `--env <name>`. It is the environment for a schema without `@currentEnv`. For a schema with it, varlock ignores the option, so the command fails and names the variable to set. An environment without an env file gives a warning, because the name can be a mistake. `explain` finds both in the text of the schema, so that varlock calls each function only once. When an import has a condition or takes only some items, a load of no item tells which files varlock reads. That load calls only the functions of the header, which then run twice.

Each command that loads the schema fails when the directory has none, and also when varlock loads no file, so a check in the wrong directory cannot pass. The JSON output of varlock, which Vite+ reads, has exit code 0 in both cases.

A clap grammar parses the arguments (`packages/cli/binding/src/js_command_args/commands/dotenv.rs`), and `packages/cli/src/dotenv/bin.ts` runs the commands. `vp exec varlock <command>` runs the commands that `vp dotenv` does not have, such as `audit` or `codegen`. The guide names it, because `vpx varlock` would download the latest version in a project without varlock.

### 3. Vite and Vitest

#### Activation

`defineConfig` and `defineProject` from `vite-plus` add one entry to `plugins`. Vite resolves the entry to new plugins for each config that it resolves. When configs are composed, the first entry of a resolution wins, and the merged `dotenv` options count:

```ts
export default defineConfig({
  dotenv: {
    schema: 'auto', // `true` requires a schema, `false` never loads one
    scanBuildOutput: true,
    ssrInjectMode: 'init-only', // or 'auto-load', 'resolved-env'
  },
});
```

With `'auto'`, Vite+ loads the schema when the root or `envDir` has `.env.schema`, or a `package.json` that sets `varlock.loadPath`. `vp run`, `vp lint`, and other commands also evaluate the config to read their settings, without the hooks of its plugins. `vp migrate` and `resolveConfigFromFile` resolve the whole config for that, in the async scope `rawConfigScope`, where the plugin loads nothing. So an invalid env breaks none of them.

When you delete the schema of a running `vp dev`, or turn it off, the server restarts and takes the values out of the process. It keeps them when the config itself loads the env with `varlock/auto-load`.

Without a schema, each value of `ENV` is `undefined` in a browser, without an error. This happens in a container build when `.dockerignore` has `.env*`. So `vp dev` and `vp build` warn when client code imports `varlock/env` and no schema loads.

A config without `defineConfig` from `vite-plus` has no entry, and a schema next to it validates nothing. `vp dotenv init` warns about it.

#### Plugins

| Plugin                               | Hooks                                                                                                                                                                                                                                      | Effect                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vite-plus:dotenv`                   | `config` (`order: 'pre'`); `configResolved` and `transformIndexHtml`, but not in `vp test`; `configEnvironment` and `buildStart` in `vp build` and `vp dev`; `configureServer` in `vp dev`; `configureVitest` and `transform` in `vp test` | Finds and loads the schema before other plugins read `process.env`. Filters `import.meta.env`. Checks the env, the root, and a second varlock plugin. Restarts `vp dev` for each env file, also for a new one, and loads the changed env before the config runs again. |
| `vite-plus:dotenv-integration`       | The hooks of the varlock integration, and `config` (`order: 'post'`) for VitePress 1                                                                                                                                                       | Replaces `ENV.KEY` of public items, sets up `ENV` in server code, checks HTTP responses, and shows the error page.                                                                                                                                                     |
| `vite-plus:dotenv-scan-build-output` | `configResolved`, `writeBundle`, `closeBundle`                                                                                                                                                                                             | Scans the client output.                                                                                                                                                                                                                                               |
| `vite-plus:dotenv-worker`            | `resolveId`, `load`, `transform`, `renderChunk` in `worker.plugins` of a build                                                                                                                                                             | Gives web workers the public values.                                                                                                                                                                                                                                   |

The first plugin gives the others their hooks when it finds a schema. A project without one does not import varlock, the integration, or the modules of Vite+ that use them. A schema adds the time of one varlock process: on an Apple M4 Max, `vp build` of a page with one module takes 129 ms without a schema and 211 ms with one (median of 15 runs). varlock takes 5.5 MB in `node_modules`.

VitePress 1 loads `vite.config.ts` with its own Vite 5. That version has no environments and no hook filters, so the plugins work without them. For a build, it also copies the values of `import.meta.env` before `configResolved`, where Vite+ filters them. There, the `config` hook of `vite-plus:dotenv-integration` applies the filter first and adds a `define` entry for each key that stays. Until `configResolved`, it also sets an `envPrefix` that no variable has, so Vite 5 itself copies none.

One process can have several copies of Vite+. Vite loads the config of a package without `"type": "module"` with `require()`, which gets the CommonJS build, and other configs with `import`. So the plugins keep on `globalThis` what they loaded, and all copies use one varlock integration. With a state for each copy, a script that builds two apps would put the values of the first one into the output of the second one, secrets too.

The hooks of the integration get five changes:

- An id that the integration leaves out of a bundle goes through `resolveId`. Vite merges its `external` list with a function `external` of the user into an array that Rolldown rejects.
- With `'resolved-env'`, the setup module for server code has the secrets. So it does not load in the browser. With `@encryptInjectedEnv`, a build stops when the user did not set the key. varlock creates a key for a dev server and for `varlock/auto-load`, but no server gets that one.
- Each hook that writes values into code or a page first checks that the process has the env of this build or dev server, and loads it again if not. Another build can run at the same time, a plugin can start a dev server in a build, and a plugin of `vp dev` can call `build()`, each with the env of its own mode. `vp dev` also checks this before it handles a request, for server code that reads `ENV`.
- In Vite 5, which has no environments, the integration takes the mode of the last config in the process. For a dev server, it writes the names of all items into client code. So `load` and `transform` get the mode of their own config.
- `transformIndexHtml` runs before Vite takes the module scripts out of a page. So the integration replaces `%ENV.KEY%` in these scripts too.

The integration sets up `ENV` in the first module that `vp dev` transforms, which is not a part of every page. So Vite+ adds the setup script to each page.

#### An invalid env

| Command      | Effect                                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dev`     | The terminal and the browser show the errors. The server restarts when an env file changes.                                                                                  |
| `vp build`   | Stops before the build with exit code 1. A missing value of an item with `@dynamic=boot` is no error, unless the build writes the values into the output (`'resolved-env'`). |
| `vp test`    | Stops before the tests. A test that does not read the invalid value would pass otherwise.                                                                                    |
| `vp preview` | Warns. It serves the output of an earlier build.                                                                                                                             |

#### Environments

|                                                         | Schema without `@currentEnv`                                                            | Schema with `@currentEnv=$APP_ENV`                                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| The Vite commands load                                  | `.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local`, as Vite does                  | The same files, with the value of `APP_ENV` as the environment                                                                |
| `vp build --mode <name>`, when `.env.<name>` exists     | Loads `.env.<name>`                                                                     | Stops when `APP_ENV` is another environment, unless the run sets `APP_ENV`. For `production`, the default mode, it only warns |
| Another difference between the mode and the environment | None: the mode is the environment                                                       | A warning when one of the two has env files, unless the run sets `APP_ENV`                                                    |
| `vp dotenv check --env <name>`                          | Loads `.env.<name>`                                                                     | Fails and names `APP_ENV`                                                                                                     |
| `varlock run` on a server                               | Loads no file of an environment. `vp build` names the values that a server misses then. | Loads the files that `APP_ENV` selects                                                                                        |

A schema with `APP_ENV=fallback($NODE_ENV, development)` follows the Vite commands, because Vite sets `NODE_ENV`. It also follows a server with `NODE_ENV=production`, and each variable of the platform can take its place. The guide shows this schema. `vp dotenv init` does not write it, because the mode is enough for most projects.

varlock reads the env files next to the schema, and Vite reads those in `envDir`. When the two are different directories, a warning names the files in `envDir` that varlock does not load.

#### Variables of the config

`vite.config.ts` runs before the load, and it can change `process.env`:

- **A variable that the config sets**, or a plugin when the config creates it, counts as one of the shell. It overrides the env files, and varlock validates it. It also stays after `varlock/auto-load` and after a restart of `vp dev`, which load the env before the config sets it. A plugin that sets one in its `config` hook needs `enforce: 'pre'` and `order: 'pre'`, so that the hook runs before the load. In `mergeConfig(defineConfig(shared), app)`, the entry of the first config comes before the plugins of the second one, so it loads the schema before their hooks run. `defineConfig(mergeConfig(shared, app))` moves the entry behind all plugins.
- **A copy of an env file** does not count. When the value of a variable is the text of an env file, Vite+ removes the variable before varlock reads the files. This covers `loadEnv()`, `process.loadEnvFile()`, and `dotenv` in the config. When a file with a higher precedence sets the variable too, that file decides, and a warning names both files. An import before the one of `vite-plus` can copy a file too early for that: its plain texts count as variables of the shell. A plugin can also make the copy after the load, as React Router does in its `config` hook, and a script can copy a value itself, as in `process.env.KEY = ENV.KEY`. Such a copy belongs to the env of that load and does not override the next one.
- **`loadEnv` from `vite-plus`** reads the env files and the shell, as Vite documents it. The function of Vite prefers `process.env`. In a script that runs several builds, the config of the second build would then get the values that varlock wrote for the first one. A config with `varlock/auto-load` asks for the resolved values, and gets them.
- **A value that a parent process resolved**, such as `vp dotenv exec` or `varlock run` in the workspace root, does not count as one of the shell. When the schema of the app has the item too, that schema decides. varlock knows only the values of the nearest parent. So each Vite+ process that loads a schema passes on what it knows, with a digest in place of each value.

#### Client code

varlock writes each resolved value to `process.env`, secrets too. `loadEnv` of Vite copies the keys with an env prefix into `config.env`, which becomes `import.meta.env` in the browser. In `configResolved`, before other plugins read that object, Vite+ makes the env of varlock decide:

- A public item sets the key to its validated value.
- A sensitive item, and a key that only an env file has, goes with a warning. varlock treats an item without a declaration as sensitive. A secret that the process got from `vp dotenv exec` also goes when the schema of the app does not declare it, unless its value comes from the shell.
- A key that varlock does not know, and that the shell or the config set, stays.
- `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL` stay as Vite set them.

Vite replaces `%KEY%` in HTML from an earlier copy of the env, which still has the removed keys. So the first plugin fails on `%KEY%` for a removed key before Vite sees the page, and replaces the other keys itself in a build.

The scan runs after each client bundle, before a plugin can upload it, and again when the build closes, for the files that changed since. It reads all files of the output directory, so it covers `public/`, the pages that a framework renders before the build closes, and a copy of an env file. VitePress renders its pages later. It looks for each secret of 5 characters or more, also as an escaped string, an HTML entity, a URL component, a line of a multi-line key, or in a base64 data URL. A number, and an entry of a list or an object, needs 12 characters, because a short one is also a part of other code. The scan does not look for booleans. The error names the item and the position. `vp dotenv scan` uses the same code. It loads one environment, because each load can ask a secret manager or for Touch ID. For the other ones, it takes the texts from the env files that stay on the machine. A value that varlock must resolve there needs `--env <name>`.

#### Vitest

`vp test` can resolve many configs in one process: the root config and one for each project. varlock holds one env per process. Vite+ applies these rules:

- Each config loads its schema in its `config` hook, so that its plugins find the values. Vitest resolves the projects in parallel, before it applies `--project`. So this load is a guess, and its errors stay silent for a project. The `test.env` of a project does not stay in `process.env` after this load, because the config of another project can read it. The plugins of the project then find the text that its env file or schema has for such a variable, or none when only varlock can resolve it.
- In `configureVitest`, Vitest has applied `--project`, and the projects that run decide. Vite+ loads the schema that includes all of theirs, from the root config or from one of the projects. Without one, the run stops. The error names the files and the ways out: a root schema with `@import`, `vp run -r test`, `--project`, or `schema: false`.
- A schema includes another one when it imports the whole directory of it, or when both have one `varlock.loadPath`. An `@import` of a file, or with `pick`, leaves out values, so it does not count.
- The run has one mode: the one of the root config when a project has it, or else the one of the first project. A warning names the env files of a project with another mode.
- The variables of `test.env` count as variables of the shell, because Vitest gives them to its workers in that way. So varlock validates them, and `ENV` has them. They win over the real shell, a global setup, and the env files. That includes an empty text, where `KEY=` in a file is no value for varlock. When the file that varlock reads has the same text, varlock gets it from the file, because it finds the type of `false` or `[a, b]` only there. So a test never gets the database of the shell in place of the one in `test.env`. Three kinds of copies leave the decision to varlock. The first one is a text that only varlock can resolve: a function, a reference, or what `loadEnv` makes of a reference to an item that only the schema has. The second one is a result of `loadEnv`. `defineConfig` sees when a config or an inline project has a result of the function that `vite-plus` exports as its `test.env`. In `vp test`, it notes which config sets each variable, in an option next to `test.env` that Vite and Vitest merge in the same way. The option has only a number for each name, because users print their config. So a value that another project sets itself still wins, also when it is the same as in the env file. In the other cases, only the full result of `loadEnv(mode, cwd, '')` counts, which has all variables of the shell and of the files. The third one is a value of another load, in such a result or next to all variables of the shell: `vp dotenv exec` and `varlock run` give their env to the tests below them, and `varlock/auto-load` in vite.config.ts writes the values of no mode into `process.env`. A value that the config adds next to such a copy still wins, also when an env file has the same text, but only when `process.env` does not have that text yet. A variable that is no item of the schema stays when the config sets it itself, or when the shell or an env file of the project has the same text. The value of another schema goes. In Node.js, a project without a schema keeps what the root config sets, also when varlock decides about the variable for the other projects. Its browser tests get only the `test.env` of the project, as in Vitest. Vite+ also takes the variables that hold the state of varlock, such as `__VARLOCK_ENV`, out of `test.env`, because Vitest writes `test.env` over the env of the tests in each worker. For a browser test, Vitest also writes `test.env` into `define`. There, Vite+ gives each copy the value of the final load, and removes the entry of a secret, also one of a parent process. When the projects of a run set an item to different values, the first project wins, with a warning.
- A global setup can set variables, such as the URL of a test container. Vitest gives them to its workers, and there varlock would replace them with the values of its last load. So Vite+ adds one more global setup after those of the user. It loads the env of the tests again before the workers start, with the variables that the setups set. These count as variables of the shell, so varlock validates them. In the main process, the module that sets up `ENV` does the same in place of the runtime of varlock, because that also resets the variables.
- A global setup or a test file can call `build()` or `createServer()`, which loads the env of another mode into its process. Then it goes on, for example with a migration of the test database, and must not find the one of `.env.production` in `process.env`. So the env of the tests comes back when the output of the build is complete, or when the dev server has its config. The hooks of that server still get its own env. `preview()` loads no env there. The worker of a test file gets the env of the tests from the main process, in `__VARLOCK_ENV`. A second variable tells it from the env of `varlock run`, which a worker has there when the tests use no schema. Because the env comes back, such a command can also use another schema than the tests.
- The test server can transform a module while a setup runs. Its hooks get the env of the tests in a copy of `process.env`, so a variable that the setup set stays.
- A project without a schema uses the one of the root config. `schema: false` in the root config counts for each project that does not set `true`. A project that uses no schema gets the values of its own env files in `import.meta.env`.

The integration sets up `ENV` in the first module that Vitest transforms. Each test file runs in an environment of its own, so Vite+ marks every test file and setup file as an entry. A test with jsdom or happy-dom is client code for Vite, but it runs in Node.js. Its entry therefore gets the setup for server code, which masks secrets in `console`.

The module cache of Vitest stores the modules with their inlined values, so the cache key of a module that reads `ENV` has these values too. `ssrInjectMode` is always `'init-only'` in tests, because the cache would store the secrets of `'resolved-env'` on disk.

#### Server code

`dotenv.ssrInjectMode` passes the option of the integration. `'init-only'` reads the env that `varlock run` gives to the process, `'auto-load'` loads the schema when the server starts, and `'resolved-env'` writes the values into the output. The build also writes public values into server code, unless they are `@dynamic`. `vp dotenv init` therefore marks settings such as ports `@dynamic`, and writes `@defaultDynamic=true` for a server without a client app.

### 4. Tasks

`vp run` starts a cached task in a clean environment, and tracks the files that it reads. The env files of a task are inputs of its cache entry, without configuration.

- **Tasks with `vp dev`, `vp build`, or `vp test`.** Before the load, Vite+ asks the runner for the shell variables that the schema declares, and for those that configure varlock. The first load can name more: those of an imported schema, the `@internal` items, and the variables of the CI platform behind `$VARLOCK_ENV` and the other built-in variables. When the shell has one of them, varlock loads again with it.
- **What the cache tracks.** Vite+ tracks the values that the output can have: those of public items, and the variables that select the environment. A change of one runs the task again. It does not track a secret, because the runner stores a digest of each tracked value. It also leaves out a value that is new in each CI run, such as the run ID, unless the schema uses it. With `'resolved-env'`, the output has the secrets, so Vite+ tracks them and warns that the cache stores that output.
- **Other tasks.** `varlock run -- node scripts/seed.ts` loads the schema in the task, and the runner caches it. Shell variables need `cache.env` or `cache.untrackedEnv`, as do those that an `exec()` or a plugin of the schema reads. `vp dotenv exec` works too, but the runner does not cache a task with that command.
- **Local env files.** The inputs include `.env.local`. The cache stores a hash of the file, and each edit of it runs the task again. `cache.input` can exclude the file. A cache hit can then have the old values.
- **CI platforms.** With `$VARLOCK_ENV`, the cache key has the variables that tell the platform. On AWS CodeBuild, Codefresh, Codemagic, and a CI with only `BUILD_ID`, one of them is the ID of the run, so each run is a cache miss (request 27).

### 5. `vp create` and `vp migrate`

`vp create` writes `.env` and `.env.*` to `.gitignore`, and this phase adds the exception `!.env.schema`. The last pattern that matches decides. So when the `.gitignore` of a project has an exception that can match an env file, such as `!.env.defaults`, the new rules for env files go before the existing ones, which keep their order and their effect. The new exceptions come last.

`vp migrate` moves a project from `varlockVitePlugin()` to the integration in Vite+. [The migration rules](../docs/guide/migrate-rules.md#varlock-rules) list each case. Three rules need a reason:

- **All calls move, or none.** `dotenv` applies to each mode, so the options of a call under a condition would apply everywhere. When Vite+ would not add its integration to the config, the calls stay, because nothing would load the schema then.
- **`import 'varlock/auto-load'`.** The import of the integration put the values into `process.env` before the config ran. Vite+ loads them later. When the config, or a module that it imports, reads a value of the schema, the migration adds this import in place of the old one. The import has a cost: an invalid env then breaks each command that evaluates the config. So the migration adds it only for such a read, or when it cannot rule one out, and prints the reason.
- **Env files of an environment.** `varlockVitePlugin()` does not know the Vite mode, so a schema without `@currentEnv` never loaded a `.env.production`. Vite+ loads it in `vp build`. A warning names these files, because their values can be old.

## Phase 2

- **`vp create`**: a prompt ("Set up a typed .env schema?") next to those for agents, editors, and hooks. It adds varlock, a first schema, and the types. The agent instructions get one rule: read `.env.schema`, and never `.env` or `.env.local`.
- **`vp migrate`**: detect `.env.example`, `dotenv`, `dotenvx`, and `VITE_*` usage, and offer the steps of `vp dotenv init`. Keep a `varlock run --` wrapper in a script, and migrate the command in it. Report `dotenv -e` wrappers with the `vp dotenv exec --` command that can replace them.
- **`vp check`**: a `dotenv` step for a project with a schema, with `check.dotenv: false` to turn it off. It writes the types before the type check, reports schema errors, and runs `varlock audit`, which compares the env references in the code with the schema. It resolves no values.
- **Commit hooks**: the guide shows `vp dotenv scan --staged`. `vp create` does not add it, because the scan resolves the values on each commit, which can ask a secret manager or for Touch ID.

## Phase 3

A task can get the env without a wrapper command:

```ts
run: {
  tasks: {
    deploy: {
      command: 'node deploy.js',
      dotenv: true, // or a filter: ['STRIPE_*', '!*_SECRET']
    },
  },
}
```

- `vp run` resolves the env once per invocation in the JS layer, and gives it to the Rust runner through the env merge of the resolver (`merge_resolved_envs`).
- The fingerprint has each public value, and a salted hash of each secret. A new secret then runs the task again, and no plaintext enters the cache or a log.
- The files with values (`.env`, `.env.local`, `.env.[env]`, `.env.[env].local`) are no inputs of such a task. An edit that changes none of its values keeps the cache hit. `.env.schema` stays an input, because a decorator changes the result too.

This phase crosses the NAPI boundary and changes the format of the fingerprint, so it comes last. It has to decide whether `dotenv` is on for each task of a project with a schema. Then `vp run` resolves the schema each time, which can ask a secret manager.

## Risks

- **Upstream velocity.** varlock releases often, and env-spec can change. Vite+ pins the integration and takes the peer range from it. The daily upgrade workflow runs the tests of the commands and of the integration against each new version.
- **Internals of the integration.** Vite+ reads its loaded state, calls its hooks, and replaces one module of it. In a test run, it also replaces the call in the module that sets up `ENV`. A contract test runs the published integration, a type test compares the types, and the build fails when the replaced module is gone.
- **Different varlock versions.** The bundled integration runs the varlock of the project and reads its output. Vite+ warns about a version outside the peer range. npm refuses to install an exact or `~` version outside it.
- **Redaction.** varlock patches `console` in the process of each Vite command that loads a schema. `@redact=false` in the schema turns that off.

## Limits and follow-ups

**One env per process**

- A test run cannot have a schema per project. A solution needs state per root in varlock. It must not put secrets into the config that Vitest sends to its workers, and must keep the error for an unknown key.
- A variable that the config no longer sets keeps its value after a restart of `vp dev`, until `vp dev` starts again. Below `vp dotenv exec`, so does an item that the user deletes in the schema.
- When a script sets a variable, builds an app, and then restarts a dev server of the same app, the server keeps its old value. Vite+ cannot tell this variable from one that the config sets for the build. A variable that the script sets after the build reaches the server.
- Configs with different modes in one process, such as two builds at the same time, share `process.env`. Each build writes its own values into the output, but a plugin that reads `process.env` can get those of the other one. So can `%KEY%` in HTML, for a key without a value in its own build.
- When a script builds an app with a schema and then a VitePress 1 site without one, Vite+ reads the env files of the site, and not Vite 5. The parser of Vite 8 reads a few lines in another way, such as `KEY: value` and `\"` in quotes.
- After a build, its values stay in `process.env` for tools that render pages then. The config of the next build in the process gets them when it reads `process.env.KEY` itself, when it takes `defineConfig` or `loadEnv` from `vite`, or when it imports `varlock/auto-load`. One process per app, as in `vp run -r build`, prevents this.
- A server in the process of a build, such as one that a framework starts to render pages, does not report a missing value of an item with `@dynamic=boot`. In its pages, `ENV` returns a public `@dynamic` item of the build machine, where another prerender step gets an error. After `build()` in a script, `ENV` throws that error for the rest of the process (request 26).
- A server that a global setup or a test file starts has the env of the tests in its server code, because both run in one process. The pages that a framework renders there after the last bundle of a build have it too.
- An app without a schema loses a variable that its config sets to the same text as a schema that the process loaded before. Vite+ cannot tell the two values apart, so `import.meta.env` does not have the key. An env file, `define`, or one process per app keeps the value.
- When the tests use a schema, another env stays in the process after `resolveConfig()` in a global setup or a test file, and after a command there that fails before its bundle starts or in a `closeBundle` hook. It stays until the next command ends or the next isolated test file starts. In the pools `vmThreads` and `vmForks`, its variables stay longer when the next command in the file has another schema and an invalid env. When a setup sets a variable before a build, and the config of the tests sets it too, the tests get the value of the config.
- When the tests use no schema, the env of a build or a server in a global setup or a test file stays in the process, because the built server can start there. The tests then get these values. In the pools `vmThreads` and `vmForks`, the values that a test file left also stay for the next test file of the worker, until that file or its setup file imports `vite-plus`. This import also takes away a variable of the shell that has the text of the env file of the app, when a test turned the variable off for a build. The values of a global setup stay for all test files.
- `loadEnv()` from `vite-plus` gives a test file the resolved values of the tests for their mode. When the test builds an app with this mode, a call at the top level of its vite.config.ts or in a plugin gets them too: Vite+ cannot tell it from a call in the test file. In the function that `defineConfig` gets, `loadEnv()` reads only the env files and the shell.
- Vitest sets `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL=/` in its workers. When a test sets one of them, a build in a child process does not get it, except another `BASE_URL`. When the tests have no schema, a build in the test file does not get it either.
- A variable that a global setup or a test file sets to the text of an env file of the app, for example with `process.loadEnvFile('app/.env')`, counts as a copy of that file. A build of the app there takes it out of the process.
- A variable that a script, a global setup, or vite.config.ts sets to the value of the last env in the process, or to the text of its last env file, counts as a copy too. The next build with another mode or another schema does not get it.
- A config can spread a result of `loadEnv()` with a prefix into `test.env`, as in `{ ...loadEnv(mode, cwd), TZ: 'UTC' }`, or take the function from `vite`. An empty text in it then looks like one that the config sets, so `KEY=` in an env file turns off the value or the default of the item, and stops the run for a required one. `mergeConfig(viteConfig, { test: { env: loadEnv(mode, cwd) } })` without `defineConfig` around it has the same limit. In the other direction, a value that the config sets counts as a copy in two cases: when it is the same as what `loadEnv` makes of a reference to an item that only the schema has, and next to all variables of the shell, as in `{ ...process.env, KEY: '' }`, when the env files have no other variable. The same applies to a value that is equal to the one of another load, such as the env of `vp dotenv exec` above the tests, or the one that the root config loaded before the config of a project copies `process.env`. In watch mode, a variable of `test.env` keeps its value after an edit of the config removes it next to `...process.env`, until the tests start again. So does one that the root config or another project sets, when a project copies `process.env`.
- A global setup that copies `loadEnv()` of `vite-plus` into `process.env` turns off the value or the default of each item that the last env file has as `KEY=`. Vite+ cannot tell this text from an empty one that the setup sets on purpose. With `@disableProcessEnvInjection`, an empty text that a plugin copied stays after an edit of the env file, until `vp dev` starts again.
- With `@injectUndefinedAsEmpty`, server code writes an empty text for a variable of the shell that the schema refuses. After the next edit of an env file in `vp dev`, the item is empty, without an error.
- varlock reads a plain number for `@type=duration` as milliseconds. With `output=seconds` and `5m` in the shell, `process.env` has `300` after a build. A script that deletes the variable, builds, and sets it back to `300` gets `0.3` in the next build. So does a build in a test file. In the pools `vmThreads` and `vmForks`, the next test file of the worker can start with `300`.
- In a test that runs in Node.js, `import.meta.env` is `process.env`. So it has the keys that Vite+ removes in client code, and the values of other projects.
- In a run with `test.projects`, the root config prints the errors of its own schema, also when no project that runs uses it.
- With `NODE_ENV=development` in an env file, such as `.env.staging`, `vp build` makes a development build, as Vite does. `ENV.NODE_ENV` is `production` there: Vite sets the variable before the config runs, and takes the text of the file after the `config` hooks.
- When a plugin changes `root` or `envDir` after the `config` hook of Vite+, and the new directory has a schema, `vp build` fails with a hint to set the option in the config.
- `vp test --watch` and `vp build --watch` do not load a changed env file.
- Vitest has no resolve hooks in the pools `vmThreads` and `vmForks`. A test there can build an app with a schema only when `vite-plus` reaches a varlock from its own directory. When `vite.config.ts` loads as CommonJS, the test also needs Node.js 24.9 or later, with or without a schema.

**Client code**

- Fail `vp build` when client code reads a key that Vite+ removed from `import.meta.env`. Now it warns, and the code gets `undefined`.
- Code that another tool bundles, such as a service worker, does not get `ENV`.
- Vite+ knows only the values of the command that started it. When the script of a package has a `varlock run` or `vp dotenv exec` below the one of the workspace root, a secret of the root stays in `import.meta.env`, unless the schema of the package declares it. Without the inner command, or with an import of the root schema, the key goes.

**Server code**

- The check for the key of `@encryptInjectedEnv` does not see a key that `varlock/auto-load` creates after the first config of the process loaded a schema, such as in the second build of a script. The server reports the missing key when it starts.
- When the env is invalid at the start of `vp dev`, a hook in vite.config.ts that reads `ENV` throws `varlock ENV not initialized`, and the server ends. The terminal shows the errors of the env before that.

**Activation**

- Warn in the Vite commands about a schema next to a config without `defineConfig` from `vite-plus`. Now only `vp dotenv init` does. A config with it warns about a schema in the working directory that the root of the app does not use.
- Leave the integration to the user when the config adds a varlock plugin. Vite+ warns now, because its own checks of `import.meta.env` and of the output must stay on for the plugin of the user first.
- The Vite commands run varlock as its integration does: they need `node_modules/.bin/varlock`, and `node` on `PATH`. `vp dotenv` needs neither (request 25).

**`vp dotenv init`, `vp migrate`, and `explain`**

- Support `varlock.loadPath` in `init`.
- Find an app with an `envDir` in another package also when Vite+ cannot read the option, such as after a spread or in a function with two returns, or when the app is more than two levels below the project or its package of the workspace. `init` names a config that has the option in a form that it cannot read. For another app, the schema has only the variables of the env files. In the other direction, a template or a test fixture with such an `envDir` counts as an app.
- Look for variables in an app whose directory has a name that `varlock audit` always skips, such as `vendor` or `build`. `init` names such an app.
- Run `vp fmt` on a file that passed `--check` before the edit, in place of the style rules in `config-edit.ts`.
- Set up the types file in `vp migrate`, which names `vp dotenv init` now. Follow a config object or a plugin list in a variable, and an alias of `defineConfig`.
- Vite+ reads the header of a schema with a parser of its own to find the files that varlock writes, because varlock has no command that lists them. It follows an `@import` with a plain path, also from an env file, but not one whose path is an expression (request 8).
- Show the environment, the loaded files, and the source of each value in `vp dotenv explain`.

## Requests to varlock

| #   | Request                                                                                                                                                 | What Vite+ can then remove or fix                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | Import the integration without a load, with options for the root, the environment, and missing values of `@dynamic=boot` items                          | The replaced module                                                                      |
| 2   | One env per root in the integration and the runtime                                                                                                     | The limit of one schema per test run                                                     |
| 3   | Keep sensitive values out of the client env of Vite                                                                                                     | The filter for `import.meta.env`                                                         |
| 4   | `varlock run --env <name>`                                                                                                                              | The load before `vp dotenv exec --env`                                                   |
| 5   | Below `varlock run`, keep a variable that the child process set itself, such as the `NODE_ENV` of Vite                                                  | A restore of `process.env` after each import of the runtime                              |
| 6   | Set up `ENV` in each Vitest test file                                                                                                                   | The entries for test files                                                               |
| 7   | Return `external` in a form that keeps a function of the user                                                                                           | The change of `resolveId`                                                                |
| 8   | List the files that `codegen` writes                                                                                                                    | The parser for generator decorators                                                      |
| 9   | `varlock audit` with JSON output, also without a schema                                                                                                 | The parser for its text in `init`, and a schema that `init` writes only for this command |
| 10  | `varlock load --path <file>` without the variables of the shell                                                                                         | A second load in `init` for each env file with a name that the shell has                 |
| 11  | Scan the staged content, find escaped and multi-line values, honor `preventLeaks=false`, print no part of a line, and fail for a wrong path             | The scan of Vite+                                                                        |
| 12  | Check HTTP/2 responses, and find a value that JSON escapes                                                                                              | A limit in the guide                                                                     |
| 13  | A minimum length for redaction, the scan, and the response check. varlock warns below 12 characters, and rejects an explicit `@sensitive` value below 3 | Wrong matches for values such as `localhost`                                             |
| 14  | Mask numbers and booleans, or reject them for each sensitive item                                                                                       | A limit in the guide                                                                     |
| 15  | Reject `@static` on a sensitive item, or inline it in server code only                                                                                  | A secret in the server output, and a failed build for client code                        |
| 16  | Put the warnings of items into the JSON output, also without an error                                                                                   | The summary file that `vp dotenv check` reads                                            |
| 17  | Print no source line of an env file for a parse error, and no text of a secret for an `exec()` that fails or a wrong `@type=duration`                   | A limit in the guide                                                                     |
| 18  | Types that do not depend on the values of the machine                                                                                                   | Changes of the types file between machines                                               |
| 19  | Let a bundler drop the runtime of `varlock/env` when each read is inlined                                                                               | About 8 kB in a client bundle                                                            |
| 20  | A control for redaction that is not in the schema                                                                                                       | Masked values in the output of `vp test`                                                 |
| 21  | Parse an env file that starts with a byte order mark                                                                                                    | An error of `init` for such a file                                                       |
| 22  | Start with a warning when a generated file cannot be written, as in a read-only container. Now the server does not start                                | The types file in the Docker guide                                                       |
| 23  | Publish without source maps, which are more than half of the package                                                                                    | About 3 MB in each project                                                               |
| 24  | Types of `import.meta.env` for the public items with the env prefix only                                                                                | `importMetaEnv=none` in a new schema                                                     |
| 25  | An option for the path of the CLI in `execSyncVarlock`, or a run with the Node.js of the process                                                        | The need for `node_modules/.bin/varlock` and for `node` on `PATH`                        |
| 26  | Keep the build phase for each instance of the integration, not in `process.env`. A server in a build ends the phase, and it stays after `build()`       | A limit of the guide, and a correction in `vp dotenv exec`                               |
| 27  | The ID of the run for CodeBuild, Codefresh, and Codemagic in `@varlock/ci-env-info`                                                                     | A cache miss in each run of these platforms                                              |
| 28  | Reset only the variables that the runtime injected. Now it sets every variable of the process back to its first value                                   | A copy of the variables outside the schema around each load                              |
| 29  | Mask an object such as a `Map` or a class instance, and `console.dir`, also when a tool replaced the global console, as Vitest does in its workers      | A limit in the guide                                                                     |
| 30  | Load an env file whose environment has a dot in its name, such as `.env.prod.eu`                                                                        | A warning of `init`, which asks for another name                                         |

## Open questions

1. **`vp pack`**: should library builds load the schema, in place of `--env-file` of tsdown?
2. **`vpx --env-file`**: keep it, or point to `vp dotenv exec --`?
3. **`--env` with `@currentEnv`**: `vp dotenv check --env staging` fails for such a schema and names the variable. It could set the variable for the run. The process environment then wins over a value that the schema computes, which is what the user asked for in that command.
4. **The name `env`**: users can expect that `vp env` manages `.env` files. A major release could rename the runtime commands to `vp runtime`, and give `vp env` to this feature, with `vp dotenv` as an alias. `vp dotenv` must not make that harder.

## Appendix: `vp dotenv init`

`init` runs these steps. It names variables and files in its output, and never prints a value.

1. **Check the layout.** Stop before a change when the directory is not the one whose schema loads: a subdirectory without `package.json` and env files, a root whose config sets another `envDir`, or a `varlock.loadPath`. A draft of `varlock init` in the root does not count as its schema, but the Vite commands load it in place of the one in the `envDir`. So `init` stops there too, and says where to move the draft. `init` reads a text and calls such as `resolve(import.meta.dirname, '..')`. For another expression, it warns and goes on. Also stop for a directory with a name such as `.env.d`, which varlock reads as a file.
2. **Add varlock to `dependencies`**, because built server code imports it.

   | varlock in `package.json`                   | Action                                                                               |
   | ------------------------------------------- | ------------------------------------------------------------------------------------ |
   | Not listed, or only in the workspace root   | `vp add "varlock@<peer range>"`, with `-w` at the root of a pnpm or Yarn 1 workspace |
   | `devDependencies` or `optionalDependencies` | Move it with its range, then `vp install`                                            |
   | `dependencies`                              | `vp install` when it is not installed                                                |

   In an `envDir` above the apps or next to them, an app that does not find this varlock gets its own one, because its code imports it too. Without a `package.json` at the `envDir` or above it, only the apps get varlock.

3. **Read the env files with varlock**, the example files too. Each file loads alone, because a later file hides the values of an earlier one. It loads without the variables of the shell that have the same names, because these would win over the file. varlock writes the output of a generator decorator on each load. So an example file loads through an `@import`, for which varlock runs only a generator with `executeWhenImported=true`. `init` stops before the first load when a decorator in one of these files, or in a file that they import, would replace a file of the user, and also when the new schema would keep such a decorator of the example file. It also stops when a file does not parse.
4. **Check Git.** When Git ignores the schema, add an exception to `.gitignore`. Warn about a `.local` file that Git does not ignore.
5. **Collect the variables**: those of the example files and of the env files, and each name that a value refers to, because varlock rejects a reference to a name without an item. When the example file has no variable, add the names that `varlock audit` finds in the code. In an `envDir`, that is the code of each app that uses it. The Vite config of such an app can be above the directory, in another package of the workspace, in a directory below such a package, or in one near the `envDir`.
6. **Write the schema**: a header, the text of the example file with new marks (next table), and an empty item for each other variable. An example file that Git ignores gives only the names of its variables. In a project that uses Bun, set `env = false` in `bunfig.toml`. Bun would give the values of the env files to each script, where they win over the files that varlock reads.
7. **Load the schema** for each environment that has env files, and report the items with errors. One load follows the other, because the `.env` of 1Password is a named pipe for one reader. The load writes the types. In a client app, compare the values with those that Vite reads, and warn about each public item that changes.
8. **Set up the project**: `include` in the tsconfig of each app that uses the schema, and `fmt.ignorePatterns` in the Vite config of the workspace root or of the project, because varlock writes the types in its own format. The edits go through the syntax tree and keep the style of the file. An app that finds another copy of varlock than the `envDir` gets its own types file, because the types extend those of one copy. A tsconfig that only has `references` stands for the ones that it names: a file in it would make `tsc -b` ask for `composite` in each of them. For an app that joins later, the next `init` prints the decorator to add. When `init` cannot edit a config, it prints the entry to add. It never adds an `include` to a tsconfig without one, because that replaces the default. It also prints the entry for a config of Oxfmt itself, such as `.oxfmtrc.json`, which `oxfmt` reads without Vite+ in place of the Vite config.
9. **Report**: the items by kind, the changed files, the notes, the warnings, and the next step. A warning names an env file with a secret that Git does not ignore, and a public name with the value or the name of a secret.

| In the new schema                                                                                                                  | Reason                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The comments, the order, and each mark of the example file                                                                         | The user knows more than the rules.                                                                                                                                                                                                                                                            |
| The values of the example file as defaults, and no value of another env file                                                       | Git tracks the schema. A note names the defaults that no env file sets, in any environment or in some, because the app gets these values now.                                                                                                                                                  |
| Client app: `@defaultSensitive=inferFromPrefix('VITE_')`                                                                           | The rule of Vite. A client app has a Vite script, an `index.html`, a client framework, or a variable with a public prefix. The prefix is the first one in `envPrefix`, or the one of Next.js, Nuxt, or Astro. An item with another prefix gets `@public`, because `inferFromPrefix` takes one. |
| Server: `@defaultSensitive=false @defaultDynamic=true`                                                                             | The prefix rule would make each item a secret. A build would write the public values of the build machine into the server code.                                                                                                                                                                |
| `@sensitive` for a secret by its value or its name                                                                                 | A URL with a password, or the format of a known key or token. A name such as `*_SECRET` or `DATABASE_URL`.                                                                                                                                                                                     |
| Client app: `@public @dynamic` for a setting, such as a port, a boolean, or a local URL                                            | A short text such as `localhost` as a secret would stop each response that has the word. It differs between machines, so the build does not inline it.                                                                                                                                         |
| Client app: `@public @dynamic` for an item whose value a public item has, as in `VITE_APP_KEY=$APP_KEY`                            | Client code has the value already. As a secret, it would stop each build.                                                                                                                                                                                                                      |
| Client app: other items stay sensitive. Server: they are public. The output lists them as unclear                                  | The user decides. Some secrets have neither a known format nor a clear name.                                                                                                                                                                                                                   |
| A type that each known value fits. `@type=string` for a numeric secret, and for the digits of an ID, a zip code, or a phone number | `@type=number` would change `1.10` to `1.1`. varlock does not mask a number, and a later ID can start with a zero.                                                                                                                                                                             |
| `@optional` for an item with a default that an env file sets to an empty text                                                      | `@defaultRequired=infer` requires a value for each item with a default.                                                                                                                                                                                                                        |
| `@example` for the example value of a secret, and for a placeholder such as `<your key>`                                           | A value in the schema is the default.                                                                                                                                                                                                                                                          |
| Single quotes around a list or an object                                                                                           | varlock changes `["en","de"]` without quotes to `en,de`.                                                                                                                                                                                                                                       |
| `importMetaEnv=none` in `@generateTsTypes`                                                                                         | `vite/client` types `import.meta.env`.                                                                                                                                                                                                                                                         |
| The types in `env.varlock.d.ts` when `env.d.ts` or an `env.ts` of the user exists                                                  | varlock replaces the file when its text differs, and TypeScript skips an `env.d.ts` next to `env.ts`.                                                                                                                                                                                          |

An existing schema stays as it is. `init` then checks `varlock.loadPath`, adds varlock (step 2), and runs `varlock codegen`. It also sets up Git, Bun, the tsconfig, and the formatter (steps 4, 6, and 8), and prints the report. varlock replaces the file at the `path` of each generator decorator. It also does so for the decorators in the env files, and for those with `executeWhenImported=true` in the files that the schema or an env file imports. So `init` reads every path first, and names the decorator and its file when a path has a file of the user or no plain value. Then it does not run `varlock codegen`.

A schema that still has the `EXAMPLE_ITEM` of `varlock init` counts as the example file: `init` removes the item and the guesses of varlock, and writes the schema again.
