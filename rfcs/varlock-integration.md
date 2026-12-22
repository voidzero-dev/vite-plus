# RFC: Varlock Integration - Schema-Validated `.env` Files for Vite+

## Summary

This RFC adds `.env` support to Vite+ through [varlock](https://github.com/dmno-dev/varlock). A project commits a `.env.schema` file that declares its environment variables: the type of each one, whether it needs a value, and whether it is a secret. `vp dev`, `vp build`, `vp preview`, and `vp test` load the `.env` files through the schema, validate them, and keep secrets out of client code. The config needs no plugin. The `vp dotenv` commands work with the same schema: they create it, check and explain values, look for leaked secrets, and run a command with the resolved env.

varlock is a dependency of the project. Vite+ bundles the Vite integration of varlock, and declares `varlock` as an optional peer dependency. A project without a schema sees no change.

| Phase | Scope                                                                                                                                                                                                                       | Risk                                          |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1     | `vp dotenv`, the Vite and Vitest integration, the scan of the client output, the shell variables of cached Vite tasks, the move from `@varlock/vite-integration` in `vp migrate`, the `.gitignore` of `vp create`, the docs | Low: no change without a `.env.schema`        |
| 2     | A schema prompt in `vp create` with guidance for agents, a schema from `.env.example` and `dotenv` usage in `vp migrate`, a `vp check` step that reads no values                                                            | Low to medium: touches the scaffolding        |
| 3     | A `dotenv` option for tasks of `vp run`, fingerprints of values in place of env files, a decision about `vp pack`                                                                                                           | Medium: changes the cache format and the NAPI |

Phase 1 ships as an experimental feature, and the docs say so. Commands, options, and the schema that `vp dotenv init` writes can change before it is stable.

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

Vite+ uses three parts of varlock:

- **The CLI**, which resolves and validates the env, writes the types, and encrypts secrets.
- **`@varlock/vite-integration`**, a Vite plugin. It replaces `ENV.KEY` of a public item with its value, sets up `ENV` in server code, stops an HTTP response that has a secret, and shows an error page in `vp dev`.
- **The runtime** in `varlock/env`, with the `ENV` object, its types, and the redaction of console output.

Until now, Vite+ had no `.env` support of its own. Vite, tsdown, and Node.js read the files, without validation.

## Goals

1. A project with a `.env.schema` file gets validated and typed env in `vp dev`, `vp build`, `vp preview`, and `vp test` without more configuration.
2. One command family covers the creation of the schema, validation, inspection, the search for leaked secrets, and commands with the resolved env.
3. Secrets stay out of client bundles, logs, and the Git history by default.
4. `vp create` and `vp migrate` offer `.env.schema` for new and migrated projects.
5. A coding agent can read the structure of the env from the schema, without the secrets.

## Non-goals

- A Rust implementation of the env-spec parser. The JS layer resolves the env.
- A new meaning for `vp env`, which manages Node.js and package-manager versions.
- The secret-manager plugins of varlock (1Password, AWS, and others). Projects install them, and their varlock loads them.
- A credential proxy, or a security boundary stronger than the guardrails of varlock.

## Decisions

| Decision                                                                                                                               | Reason                                                                                                                                                                                                                     | Rejected                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| varlock is a dependency of the project, and an optional peer of `vite-plus`                                                            | The CLI, the `ENV` transforms, user code, and a production server must use one copy. The types augment `varlock/env`, which TypeScript resolves from the project. A project without a schema needs no varlock.             | varlock inside `vite-plus`: under pnpm, it needs a `PATH` change, a resolve plugin for server code, and a type generator. The server needs varlock anyway, so projects get two copies.                                                   |
| Vite+ bundles `@varlock/vite-integration` at an exact version                                                                          | The config needs no plugin. An upgrade in a project cannot change the code that Vite+ hooks into.                                                                                                                          |                                                                                                                                                                                                                                          |
| Vite+ declares the types of the integration itself, and a type test compares them                                                      | A type import would put `import "varlock"` into the published declarations, which fails the type check of a project without varlock. An upgrade that changes the types fails `vp check` in this repository.                |                                                                                                                                                                                                                                          |
| No `vite-plus/dotenv` export                                                                                                           | User code imports `varlock/env`, as varlock documents it. An alias needs a resolve plugin, a type generator, and `vite-plus` on the server.                                                                                |                                                                                                                                                                                                                                          |
| The name is `vp dotenv`                                                                                                                | `vp env` manages Node.js versions. `vp secrets` leaves out public config.                                                                                                                                                  | `vp env check`: two meanings in one command family                                                                                                                                                                                       |
| `exec` runs a command, not `run`                                                                                                       | `vp run` is the task runner, and a task often contains this command. `vp exec` and `vp env exec` have the same meaning already.                                                                                            |                                                                                                                                                                                                                                          |
| Only `print --reveal` prints secrets                                                                                                   | One flag to look for in a script or a log.                                                                                                                                                                                 |                                                                                                                                                                                                                                          |
| The schema of the final Vite root loads, or else the one in `envDir`                                                                   | Vite reads its env files from the same directory. The command line and Vitest can change the root, so Vite+ looks for the schema in a `config` hook, after them.                                                           | A search in `defineConfig`, which does not know the root of `vp build apps/web`. A path option: the CLI and Vite+ both read `varlock.loadPath` in `package.json`.                                                                        |
| The Vite mode selects the env files of a schema without `@currentEnv`                                                                  | A project with `.env.production` gets the same files as in Vite without a schema.                                                                                                                                          | A `viteMode()` function for the schema: the schema then needs `vite-plus` on the server. A value for the `@currentEnv` variable: the process environment wins over `.env.local` and over values that the schema takes from the platform. |
| A schema with `@currentEnv` selects the environment itself, and `vp build --mode <name>` stops when `.env.<name>` would have no effect | A deploy platform or a server can select the environment without Vite. A build that ignores the environment in its own command is a mistake.                                                                               | A warning for that build: a CI log hides it                                                                                                                                                                                              |
| `vp build` accepts a missing value of an item with `@dynamic=boot`                                                                     | A build in CI or in a container image often has no secrets of the server. The schema names the values that arrive later, and varlock checks them when the server starts. The Next.js integration of varlock does the same. | An option that turns the validation of a build off: a wrong value then passes too                                                                                                                                                        |
| The resolved env decides which `VITE_*` keys `import.meta.env` has                                                                     | varlock writes each value to `process.env`, and Vite copies the keys with an env prefix to the browser.                                                                                                                    |                                                                                                                                                                                                                                          |
| `vp build` scans the client output by default                                                                                          | It finds a copy of a secret that no transform can stop, for example in the source code or in a file of `public/`.                                                                                                          |                                                                                                                                                                                                                                          |
| Vite+ has its own scan                                                                                                                 | It uses the env that the build has loaded, so no secret manager gets a second request. It finds escaped values and multi-line keys, reads staged files from the Git index, and prints no part of a line.                   | `varlock scan`: a second load for each build, and none of these                                                                                                                                                                          |
| One schema per process, with an error for a second one                                                                                 | The integration keeps one env in module state, and the runtime uses `process.env` and `globalThis`. With a second schema, tests would get the values of another project.                                                   | A warning, which a test log hides. State per root: varlock has to support it.                                                                                                                                                            |
| `vp dotenv init` has no prompts                                                                                                        | It works the same way for a person, an agent, and CI. The result is a file that the user reviews in Git.                                                                                                                   | The prompts of `varlock init`, which offer to delete env files, and which know nothing about the edits of Vite+                                                                                                                          |
| `init` decides from names and values, and prints only names                                                                            | `DATABASE_URL=postgres://user:password@host/db` is a secret, and `MAX_TOKENS=4096` is not. A name alone does not say so.                                                                                                   | The name rules of `varlock init` alone                                                                                                                                                                                                   |
| A new schema has `@defaultRequired=infer`, the default of `varlock init`                                                               | A required secret would stop `vp build` in each CI job without secrets. `init` tells the user to mark the variables that the app needs.                                                                                    | `@required` on each item                                                                                                                                                                                                                 |
| The types cover `ENV` only (`importMetaEnv=none`)                                                                                      | `vite/client` types `import.meta.env`, and Vite gives it only the keys with an env prefix.                                                                                                                                 |                                                                                                                                                                                                                                          |
| Vite+ asks `vp run` for the shell variables that the schema declares                                                                   | A cached task starts in a clean environment, so `APP_ENV=staging vp run build` would build with the defaults of the schema.                                                                                                | `cache.env` in each project, which repeats the schema                                                                                                                                                                                    |
| `vp check` gets only steps that read no values (phase 2)                                                                               | The values can need a secret manager or Touch ID, and a CI job for lint has none. The Vite commands validate them already.                                                                                                 | `vp dotenv check` or `vp dotenv scan` in `vp check`                                                                                                                                                                                      |
| No Rust parser, no schema format of Vite+, and no standalone varlock binary                                                            | A second parser would drift from a young format, and no hot path needs it. env-spec has editor support and plugins. The binary bypasses the Node.js that `vp` manages.                                                     |                                                                                                                                                                                                                                          |

## Design

### 1. Distribution

- `packages/cli/package.json` lists `varlock` as an optional peer dependency, with the peer range of the bundled integration. `varlock` and `@varlock/vite-integration` are dev dependencies at exact catalog versions.
- tsdown bundles the integration and leaves the imports of `varlock` and `varlock/*` external. They resolve from the varlock of the project, also in a workspace with `vite-plus` in the root and `varlock` in one package.
- The integration loads the env as soon as it is imported, in the working directory, before Vite+ knows the root and the mode. The bundle therefore has a Vite+ version of one module, `varlock/exec-sync-varlock`, which runs the CLI. It refuses the load at import. To the later ones, it adds `--env <mode>`, and `--defer-boot-required` in a build. The build of `vite-plus` fails when the integration no longer imports that module.
- `vp dotenv` runs the CLI script of the project's varlock with the current Node.js.
- Without varlock, a command fails and prints the `vp add` command, with `-w` at the root of a pnpm or Yarn 1 workspace. A version outside the peer range gives a warning with the same command.
- varlock sends anonymous usage data. The `vp` commands set `VARLOCK_TELEMETRY_DISABLED=1` for each run that they start, unless the user set the variable.
- The daily upgrade workflow (`.github/scripts/upgrade-deps.ts`) takes the newest integration, copies its peer range to `vite-plus` and to the guide, and pins the newest varlock in that range for the tests. Renovate leaves both packages to that workflow.

### 2. Commands

| Command                     | What it does                                                                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dotenv init`            | Adds varlock, creates a schema from the env files and the code, and sets up the project ([Appendix](#appendix-vp-dotenv-init)).                                                         |
| `vp dotenv check`           | Validates the env. Prints the number of items and the loaded files, without a value.                                                                                                    |
| `vp dotenv print`           | Prints the env as `env`, `json`, or `shell`, with masked secrets. `--reveal` prints them.                                                                                               |
| `vp dotenv explain [KEY]`   | Runs `varlock explain`, or `varlock load` for all items. Both mask secrets.                                                                                                             |
| `vp dotenv scan [paths...]` | Looks for the values of secrets in the project, in the Git index (`--staged`), or in the named files and directories.                                                                   |
| `vp dotenv exec -- <cmd>`   | Runs `varlock run`, which finds the binaries of the project by name, as `vp exec` does. For `--env`, Vite+ loads the env first and gives it to `varlock run`, which has no such option. |
| `vp dotenv encrypt`         | Runs `varlock encrypt` for a value on stdin or for the secrets of a file.                                                                                                               |
| `vp dotenv lock`            | Runs `varlock lock`, which ends the biometric session of local encryption.                                                                                                              |
| `vp dotenv keychain ...`    | Passes all arguments to `varlock keychain`, so Vite+ does not repeat its options.                                                                                                       |

`check`, `print`, `explain`, `scan`, and `exec` take `--env <name>`. It is the environment for a schema without `@currentEnv`. For a schema with it, varlock ignores the option, so the command fails and names the variable to set. An environment without an env file gives a warning, because the name can be a mistake.

Each command that loads the schema fails when the directory has none, so a check in the wrong directory cannot pass. `check`, `print`, and `scan` also fail when varlock loads no file. varlock itself exits with code 0 in both cases.

A clap grammar parses the arguments (`packages/cli/binding/src/js_command_args/commands/dotenv.rs`), and `packages/cli/src/dotenv/bin.ts` runs the commands. `vp exec varlock <command>` runs the commands that `vp dotenv` does not have, such as `audit` or `codegen`. The guide names it, because `vpx varlock` would download the latest version.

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

With `'auto'`, Vite+ loads the schema when the root or `envDir` has `.env.schema`, or a `package.json` that sets `varlock.loadPath`. `vp run`, `vp lint`, and other commands also evaluate the config to read their settings. They set `VP_RESOLVING_CONFIG_METADATA`, and then nothing loads, so an invalid env does not break them.

A config without `defineConfig` from `vite-plus` has no entry, and a schema next to it validates nothing. `vp dotenv init` warns about it.

#### Plugins

| Plugin                               | Hooks                                                                                                             | Effect                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vite-plus:dotenv`                   | `config` (`order: 'pre'`), `configResolved`, `transformIndexHtml`; `configureVitest` and `transform` in `vp test` | Finds and loads the schema before other plugins read `process.env`. Filters `import.meta.env`. Checks the env, the root, and a second varlock plugin. Restarts `vp dev` for each env file, also for a new one. |
| `vite-plus:dotenv-integration`       | The hooks of the varlock integration                                                                              | Replaces `ENV.KEY` of public items, sets up `ENV` in server code, checks HTTP responses, and shows the error page.                                                                                             |
| `vite-plus:dotenv-scan-build-output` | `writeBundle`, `closeBundle`                                                                                      | Scans the client output.                                                                                                                                                                                       |
| `vite-plus:dotenv-worker`            | `resolveId`, `load`, `transform`, `renderChunk` in `worker.plugins` of a build                                    | Gives web workers the public values.                                                                                                                                                                           |

The first plugin gives the others their hooks when it finds a schema. A project without one does not import varlock, the integration, or the modules of Vite+ that use them.

Two hooks of the integration change. An id that it leaves out of a bundle goes through `resolveId`, because Vite merges its `external` list with a function `external` of the user into an array that Rolldown rejects. The setup module for server code does not load in the browser.

#### An invalid env

| Command      | Effect                                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dev`     | The terminal and the browser show the errors. The server restarts when an env file changes.                                                                                  |
| `vp build`   | Stops before the build with exit code 1. A missing value of an item with `@dynamic=boot` is no error, unless the build writes the values into the output (`'resolved-env'`). |
| `vp test`    | Stops before the tests. A test that does not read the invalid value would pass otherwise.                                                                                    |
| `vp preview` | Warns. It serves the output of an earlier build.                                                                                                                             |

#### Environments

|                                                         | Schema without `@currentEnv`                                                            | Schema with `@currentEnv=$APP_ENV`                                         |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| The Vite commands load                                  | `.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local`, as Vite does                  | The same files, with the value of `APP_ENV` as the environment             |
| `vp build --mode <name>`, when `.env.<name>` exists     | Loads `.env.<name>`                                                                     | Stops when `APP_ENV` is another environment, unless the run sets `APP_ENV` |
| Another difference between the mode and the environment | None: the mode is the environment                                                       | A warning when one of the two has env files, unless the run sets `APP_ENV` |
| `vp dotenv check --env <name>`                          | Loads `.env.<name>`                                                                     | Fails and names `APP_ENV`                                                  |
| `varlock run` on a server                               | Loads no file of an environment. `vp build` names the values that a server misses then. | Loads the files that `APP_ENV` selects                                     |

A schema with `APP_ENV=fallback($NODE_ENV, development)` follows the Vite commands, because Vite sets `NODE_ENV`. It also follows a server with `NODE_ENV=production`, and each variable of the platform can take its place. The guide shows this schema. `vp dotenv init` does not write it, because the mode is enough for most projects.

#### Client code

varlock writes each resolved value to `process.env`, secrets too. `loadEnv` of Vite copies the keys with an env prefix into `config.env`, which becomes `import.meta.env` in the browser. In `configResolved`, before other plugins read that object, Vite+ makes the env of varlock decide:

- A public item sets the key to its validated value.
- A sensitive item, and a key that only an env file has, goes with a warning. varlock treats an item without a declaration as sensitive.
- A key that varlock does not know, and that the shell or the config set, stays.
- `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL` stay as Vite set them.

Vite replaces `%KEY%` in HTML from an earlier copy of the env. So the first plugin fails on `%KEY%` for a removed key before Vite sees the page.

The scan runs after each client bundle, before a plugin can upload it, and again when the build closes, for the files that changed since. It reads all files of the output directory, so it covers `public/` and the pages that a framework renders. It looks for each secret of 5 characters or more, also as an escaped string, an HTML entity, a URL component, a line of a multi-line key, or in a base64 data URL. The error names the item and the position. `vp dotenv scan` uses the same code.

#### Vitest

`vp test` can resolve many configs in one process: the root config and one for each project. varlock holds one env per process. Vite+ applies these rules:

- The first config with a schema loads it, so that its plugins find the values.
- When Vitest has the list of projects and has applied `--project`, Vite+ compares the schemas of the projects that run. Different ones stop the run. The error names the files and the ways out: a root schema with `@import`, `vp run -r test`, `--project`, or `schema: false`.
- Two projects have the same schema when one schema imports the other, or when both use one `varlock.loadPath`.
- A project without a schema uses the one of the root config. `schema: false` in the root config counts for each project that does not set `true`.

The integration sets up `ENV` in the first module that Vitest transforms. Each test file runs in an environment of its own, so Vite+ marks every test file and setup file as an entry. The module cache of Vitest stores the modules with their inlined values, so the cache key of a module that reads `ENV` has these values too. `ssrInjectMode` is always `'init-only'` in tests, because the cache would store the secrets of `'resolved-env'` on disk.

#### Server code

`dotenv.ssrInjectMode` passes the option of the integration. `'init-only'` reads the env that `varlock run` gives to the process, `'auto-load'` loads the schema when the server starts, and `'resolved-env'` writes the values into the output. The build also writes public values into server code, unless they are `@dynamic`. `vp dotenv init` therefore marks settings such as ports `@dynamic`, and writes `@defaultDynamic=true` for a server without a client app.

### 4. Tasks

`vp run` starts a cached task in a clean environment, and tracks the files that it reads. The env files of a task are inputs of its cache entry, without configuration.

- **Tasks with `vp dev`, `vp build`, or `vp test`.** Before the load, Vite+ asks the runner for the shell variables that the schema declares, and for those that configure varlock. It tracks the value of a public item, so that a change runs the task again. It does not track a secret, because the runner stores a digest of each tracked value. With `'resolved-env'`, the output has the secrets, so Vite+ tracks them and warns that the cache stores that output.
- **Other tasks.** `varlock run -- node scripts/seed.ts` loads the schema in the task, and the runner caches it. Shell variables need `cache.env` or `cache.untrackedEnv`. `vp dotenv exec` works too, but the runner does not cache a task with that command.
- **Limit.** The inputs include `.env.local`. The cache stores a hash of the file, and each edit of it runs the task again. `cache.input` can exclude the file. A cache hit can then have the old values.

### 5. `vp create` and `vp migrate`

`vp create` writes `.env.*` and the exceptions `!.env.example` and `!.env.schema` to `.gitignore`. When a template or an existing repository has a `.gitignore`, the exceptions come after the new rule, because the last matching pattern decides.

`vp migrate` moves a project from `varlockVitePlugin()` to the integration in Vite+. [The migration rules](../docs/guide/migrate-rules.md#varlock-rules) list each case. Two rules need a reason:

- **All calls move, or none.** `dotenv` applies to each mode, so the options of a call under a condition would apply everywhere. When Vite+ would not add its integration to the config, the calls stay, because nothing would load the schema then.
- **`import 'varlock/auto-load'`.** The import of the integration put the values into `process.env` before the config ran. Vite+ loads them later. When the config, or a module that it imports, reads a value of the schema, the migration adds this import in place of the old one. The import has a cost: an invalid env then breaks each command that evaluates the config. So the migration adds it only for such a read, or when it cannot rule one out, and prints the reason.

## Phase 2

- **`vp create`**: a prompt ("Set up a typed .env schema?") next to those for agents, editors, and hooks. It adds varlock, a first schema, and the types. The agent instructions get one rule: read `.env.schema`, and never `.env` or `.env.local`.
- **`vp migrate`**: detect `.env.example`, `dotenv`, `dotenvx`, and `VITE_*` usage, and offer the steps of `vp dotenv init`. Keep a `varlock run --` wrapper in a script, and migrate the command in it. Report `dotenv -e` wrappers with the `vp dotenv exec --` command that can replace them.
- **`vp check`**: a `dotenv` step for a project with a schema, with `check.dotenv: false` to turn it off. It writes the types before the type check, reports schema errors, and runs `varlock audit`, which compares the env references in the code with the schema. It reads no values.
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
- **Internals of the integration.** Vite+ reads its loaded state, calls its hooks, and replaces one module of it. A contract test runs the published integration, a type test compares the types, and the build fails when the replaced module is gone.
- **Different varlock versions.** The bundled integration runs the varlock of the project and reads its output. The package manager and Vite+ warn about a version outside the peer range.
- **Redaction.** varlock patches `console` in the process of `vp dev` and `vp test`. `@redact=false` in the schema turns that off.

## Limits and follow-ups

**One env per process**

- A test run cannot have a schema per project. A solution needs state per root in varlock. It must not put secrets into the config that Vitest sends to its workers, and must keep the error for an unknown key.
- When `vp dev` restarts with `schema: false`, the values of the last load stay in `process.env`. Builds in one process with different modes share one env.
- When a plugin changes `root` after the `config` hook of Vite+, and the new root has a schema, `vp build` fails with a hint to set `root` in the config or on the command line.

**Client code**

- Fail `vp build` when client code reads a key that Vite+ removed from `import.meta.env`. Now it warns, and the code gets `undefined`.
- Support another `envPrefix` in `init`. `inferFromPrefix` takes one prefix.
- Code that another tool bundles, such as a service worker, does not get `ENV`.
- `vp test --watch` does not restart for a changed env file.

**Activation**

- Warn in the Vite commands when the config does not load the schema next to it. Now only `vp dotenv init` does.
- Leave the integration to the user when the config adds a varlock plugin. Vite+ warns now, because its own checks of `import.meta.env` and of the output must stay on for the plugin of the user first.

**`vp dotenv init`, `vp migrate`, and `explain`**

- Support `varlock.loadPath` in `init` (request 9).
- Edit the `fmt.ignorePatterns` of a workspace root. `init` prints the pattern now.
- Run `vp fmt` on a file that passed `--check` before the edit, in place of the style rules in `config-edit.ts`.
- Set up the types file in `vp migrate`, which names `vp dotenv init` now. Move the comments of a removed `varlockVitePlugin()` call. Follow a config object or a plugin list in a variable, and an alias of `defineConfig`.
- Vite+ reads the header of a schema with regular expressions to find the files that varlock writes. It does not see a decorator in an imported file (request 8).
- Show the environment, the loaded files, and the source of each value in `vp dotenv explain`.

## Requests to varlock

| #   | Request                                                                                                                                                 | What Vite+ can then remove or fix                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 1   | Import the integration without a load, with options for the root, the environment, and missing values of `@dynamic=boot` items                          | The replaced module                                     |
| 2   | One env per root in the integration and the runtime                                                                                                     | The limit of one schema per test run                    |
| 3   | Keep sensitive values out of the client env of Vite                                                                                                     | The filter for `import.meta.env`                        |
| 4   | `varlock run --env <name>`                                                                                                                              | The load before `vp dotenv exec --env`                  |
| 5   | Below `varlock run`, keep a variable that the child process set itself, such as the `NODE_ENV` of Vite                                                  | A restore of `NODE_ENV` after the import of the runtime |
| 6   | Set up `ENV` in each Vitest test file                                                                                                                   | The entries for test files                              |
| 7   | Return `external` in a form that keeps a function of the user                                                                                           | The change of `resolveId`                               |
| 8   | List the files that `codegen` writes                                                                                                                    | The regular expressions for generator decorators        |
| 9   | `varlock init` follows `loadPath`, stops at a schema that it cannot parse, and writes a valid `@example` for a placeholder with a space                 | An error of `init`, and corrections of its schema       |
| 10  | `varlock init` infers `number` only for a value that keeps its text, so not for `1.10`                                                                  | A correction of its schema                              |
| 11  | Scan the staged content, find escaped and multi-line values, honor `preventLeaks=false`, print no part of a line, and fail for a wrong path             | The scan of Vite+                                       |
| 12  | Check HTTP/2 responses, and find a value that JSON escapes                                                                                              | A limit in the guide                                    |
| 13  | A minimum length for redaction, the scan, and the response check. varlock warns below 12 characters, and rejects an explicit `@sensitive` value below 3 | Wrong matches for values such as `localhost`            |
| 14  | Mask numbers and booleans, or reject them for each sensitive item                                                                                       | A limit in the guide                                    |
| 15  | Reject `@static` on a sensitive item, or inline it in server code only                                                                                  |                                                         |
| 16  | Put the warnings of items into the JSON output, also without an error                                                                                   | The summary file that `vp dotenv check` reads           |
| 17  | Print no source line of an env file for a parse error                                                                                                   | A limit in the guide                                    |
| 18  | Types that do not depend on the values of the machine                                                                                                   |                                                         |
| 19  | Let a bundler drop the runtime of `varlock/env` when each read is inlined                                                                               | About 8 kB in a client bundle                           |
| 20  | A control for redaction that is not in the schema                                                                                                       | Masked values in the output of `vp test`                |
| 21  | Parse a schema that starts with a byte order mark                                                                                                       |                                                         |
| 22  | Start with a warning when a generated file cannot be written, as in a read-only container. Now the server does not start                                | The types file in the Docker guide                      |
| 23  | Publish without source maps, which are more than half of the package                                                                                    |                                                         |
| 24  | Types of `import.meta.env` for the public items with the env prefix only                                                                                | `importMetaEnv=none` in a new schema                    |

## Open questions

1. **`vp pack`**: should library builds load the schema, in place of `--env-file` of tsdown?
2. **`vpx --env-file`**: keep it, or point to `vp dotenv exec --`?
3. **`--env` with `@currentEnv`**: `vp dotenv check --env staging` fails for such a schema and names the variable. It could set the variable for the run. The process environment then wins over a value that the schema computes, which is what the user asked for in that command.
4. **The name `env`**: users can expect that `vp env` manages `.env` files. A major release could rename the runtime commands to `vp runtime`, and give `vp env` to this feature, with `vp dotenv` as an alias. `vp dotenv` must not make that harder.

## Appendix: `vp dotenv init`

`init` runs these steps. It names variables and files in its output, and never prints a value.

1. **Check the layout.** Stop before a change when the directory is not the one whose schema loads: a subdirectory without `package.json` and env files, a root whose config sets another `envDir`, or a `varlock.loadPath`.
2. **Add varlock to `dependencies`**, because built server code imports it.

   | varlock in `package.json`                   | Action                                                                             |
   | ------------------------------------------- | ---------------------------------------------------------------------------------- |
   | Not listed, or only in the workspace root   | `vp add varlock@<peer range>`, with `-w` at the root of a pnpm or Yarn 1 workspace |
   | `devDependencies` or `optionalDependencies` | Move it with its range, then `vp install`                                          |
   | `dependencies`                              | `vp install` when it is not installed                                              |

3. **Read the env files with varlock.** Stop when one does not parse.
4. **Write the draft** with `varlock init --agent`, the mode without prompts. It takes the variables from the env files and the example file. Without an example file, it also reads the code.
5. **Adapt the draft** (next table), and write the schema.
6. **Load the schema** for each environment that has env files, and report the items with errors. The load writes the types.
7. **Set up the project**: the `.gitignore` exception, `include` in the tsconfig, and `fmt.ignorePatterns` in the Vite config, because varlock writes the types in its own format on each load. The edits go through the syntax tree and keep the style of the file. When `init` cannot edit a config, it prints the entry to add.
8. **Report**: the items by kind, the changed files, the notes, the warnings, and the next step.

| Edit of the draft                                                                        | Reason                                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Client app: `@defaultSensitive=inferFromPrefix('VITE_')`                                 | The rule of Vite. A client app has a Vite script, an `index.html`, a client framework, or a variable with a public prefix.                             |
| Server: `@defaultSensitive=false @defaultDynamic=true`                                   | The prefix rule would make each item a secret. A build would write the public values of the build machine into the server code.                        |
| `@sensitive` for a secret by its value or its name                                       | A key, a token, or a URL with a password. A name such as `*_SECRET` or `DATABASE_URL`.                                                                 |
| Client app: `@public @dynamic` for a setting, such as a port, a boolean, or a local URL  | A short text such as `localhost` as a secret would stop each response that has the word. It differs between machines, so the build does not inline it. |
| Client app: other items stay sensitive, and the output lists them as unclear             | The user decides.                                                                                                                                      |
| Remove a type that a value does not fit, and give a numeric secret `@type=string`        | varlock would change `1.10` to `1.1`, and does not mask a number.                                                                                      |
| Move an example value of a secret, and a placeholder such as `<your key>`, to `@example` | A value in the schema is the default.                                                                                                                  |
| Remove `EXAMPLE_ITEM`, the notes of varlock, and the keys of Vite such as `MODE`         | They are no variables of the project.                                                                                                                  |
| Add `importMetaEnv=none` to `@generateTsTypes`                                           | `vite/client` types `import.meta.env`.                                                                                                                 |
| Write the types to `env.varlock.d.ts` when `env.d.ts` or an `env.ts` of the user exists  | varlock replaces the file on each load, and TypeScript skips an `env.d.ts` next to `env.ts`.                                                           |

An existing schema stays as it is, and `init` runs only `varlock codegen` and step 7. varlock replaces the file at the `path` of each generator decorator. So `init` reads every path first, and names the decorator when a path has a file of the user or no plain value. A schema that still has the `EXAMPLE_ITEM` of `varlock init` counts as new.
