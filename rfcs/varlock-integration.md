# RFC: Varlock Integration - Schema-Validated `.env` Files for Vite+

## Summary

This RFC proposes first-class `.env` support for Vite+ through [varlock](https://github.com/dmno-dev/varlock). Varlock replaces plain dotenv loading with a git-committed `.env.schema` file, validation, type generation, secret redaction, and leak prevention. A project with a schema depends on varlock directly, and `vite-plus` declares it as an optional peer dependency. Vite+ includes varlock's Vite integration in its own build, exposes the varlock CLI as a new `vp dotenv` command family, and injects the integration automatically when a project has a `.env.schema` file.

The integration ships in three phases. Phase 1 wraps the CLI, wires the Vite/Vitest integration, and moves existing varlock Vite setups to Vite+ in `vp migrate`. Phase 2 adds schema scaffolding to `vp create` and `vp migrate`, plus secret scanning in the git-hooks flow. Phase 3 connects varlock-resolved env to `vp run` task caching.

## Background

### What varlock provides

Varlock (MIT, TypeScript, built with tsdown, zero runtime dependencies) is built on **@env-spec**, a DSL that attaches schema metadata to `.env` files through JSDoc-style comments:

```env-spec
# @defaultSensitive=inferFromPrefix('VITE_') @generateTsTypes(path='env.d.ts', importMetaEnv=none)
# @currentEnv=$APP_ENV
# ---

# @public @type=enum(development, staging, production, test)
APP_ENV=development

# @required @sensitive @type=string(startsWith=sk-)
STRIPE_SECRET_KEY=

# @public @type=port
API_PORT=3000

VITE_API_URL=http://localhost:${API_PORT}
```

The committed `.env.schema` replaces `.env.example` and stays authoritative: every load validates against it. Local `.env` / `.env.local` / `.env.<env>` files layer values on top.

Relevant capabilities:

- **CLI**: `init` (scaffold a schema from existing `.env` files), `load` (validate and print, with `--format json|env|shell`), `run -- <cmd>` (inject resolved env into a subprocess, with stdout redaction), `scan` (find plaintext secrets in files and build output, with `--staged` and git-hook install), `explain`, plus encryption and secret-manager plugin commands.
- **`@varlock/vite-integration`**: a Vite plugin that loads env through the varlock CLI, inlines non-sensitive values as `ENV.xxx` at build time (no `VITE_` prefix needed), supports `%ENV.X%` in HTML, guards SSR HTTP responses against leaks, and patches `console` for redaction in dev/SSR. It does not scan build output.
- **Runtime API**: `import { ENV } from 'varlock/env'` with generated TypeScript types via `@generateTsTypes`.
- **Sensitivity is declared, not inferred from prefixes** (`@sensitive`, `@defaultSensitive`, or `@defaultSensitive=inferFromPrefix('VITE_')` for compatibility).

Constraints that shape this design:

- The parser (`@env-spec/parser`) and resolver are **JavaScript only**. No Rust implementation exists.
- The varlock package requires **Node >= 22.3**, which the `vite-plus` engine range already exceeds.
- The Vite plugin **ignores Vite's `envDir`** and uses its own `loadPath` convention.
- Varlock selects environments through `@currentEnv` (e.g. `$APP_ENV`), not through Vite's `mode`.

### Current state in Vite+

Vite+ has no `.env` handling of its own today. The relevant facts:

- **The `vp env` name is taken.** It manages Node.js runtimes and package managers (`crates/vp_global_cli/src/cli.rs:228`, `rfcs/env-command.md`). A dotenv feature needs another name.
- **Upstream tools do all dotenv work.** Vite's `loadEnv` runs inside `resolveConfig`, tsdown has `--env-file` (forwarded by `vp pack`), and `vpx` forwards Node's `--env-file` flags (`crates/vp_global_cli/src/commands/vpx_script.rs:58`).
- **`vp run` tasks get a filtered environment.** Only `cache.env` / `cache.untrackedEnv` patterns pass through, `cache.env` values are hashed into the cache fingerprint, and cache-miss messages print variable names only (`docs/config/run.md`, `docs/guide/cache.md`). fspy tracks file reads automatically, so `.env` files a task reads already become cache inputs. Env-var reads are not tracked.
- **Plugin injection precedent exists.** `defineConfig` injects built-in plugins through `injectPluginIntoInlineConfig` (`packages/cli/src/define-config.ts:865`), and `lazyPlugins` skips user plugin factories during config-metadata resolution (`VP_RESOLVING_CONFIG_METADATA`).
- **JS command precedent exists.** `vp staged` is a JS command that inlines `lint-staged` as a devDependency, with a lazy tsdown entry and a thin Rust delegate (`packages/cli/src/bin.ts:115`, `packages/cli/tsdown.config.ts:68`).
- **`vp create` writes a conflicting `.gitignore`.** `DOTENV_GITIGNORE_LINES` ignores `.env.*` and un-ignores only `.env.example` (`packages/cli/src/create/utils.ts:222`). This would git-ignore `.env.schema`.
- **`vp migrate` knows dotenv wrappers.** `KNOWN_RUNNER_WRAPPERS` includes `dotenv` and `dotenvx` but not `varlock` (`crates/vp_migration/src/script_rewrite.rs:301`).
- **No secret redaction or scanning exists** anywhere in product code.

## Goals

1. A Vite+ project with a `.env.schema` file gets validated, typed env in `vp dev`, `vp build`, and `vp test` with zero configuration.
2. One command family covers schema scaffolding, validation, inspection, secret scanning, and subprocess injection.
3. Secrets stay out of client bundles, logs, and git history by default.
4. `vp create` and `vp migrate` make `.env.schema` the default path for new and migrated projects.
5. Agents that work in a Vite+ project can read env structure from the schema without reading secret values. This matches the agent-guidance direction of `packages/cli/src/utils/agent.ts`.

## Non-goals

- A Rust implementation of the env-spec parser. All resolution runs in the JS layer (see "Rust/JS boundary").
- Replacing `vp env`. Runtime management keeps its name and scope.
- Bundling varlock's secret-manager plugins (1Password, AWS, Vault, ...). Projects install those themselves, and their varlock loads them as it does upstream.
- A Vite+ credential proxy or any security boundary stronger than varlock's own guardrails.

## Design

### 1. Distribution: a project dependency and an optional peer

A project with `.env.schema` depends on `varlock` itself, as varlock's documentation and its other framework integrations expect. `vite-plus` declares `varlock` as an optional peer dependency and includes `@varlock/vite-integration` in its own build, with every `varlock` and `varlock/*` import left external. The project's copy is then the only varlock:

1. User code imports `ENV` from `varlock/env`, and the generated `env.d.ts` augments that module, which TypeScript resolves from the project.
2. The varlock CLI, the integration's `ENV` transforms, and the runtime `ENV` object use the same copy. Under pnpm, the peer dependency links the project's copy into the `node_modules` of `vite-plus`, so the inlined integration resolves it from there.
3. varlock's platform-specific native helpers (`optionalDependencies`) install with the project's copy.
4. The server code that a build emits imports `varlock/init` or `varlock/auto-load` at run time, and `varlock run` starts a production server, so a production install needs varlock anyway.

Mechanics:

- `packages/cli/package.json` lists `varlock` in `peerDependencies` (`^1.25.0`, the peer range of `@varlock/vite-integration` 1.5.6) and marks it optional in `peerDependenciesMeta`, because a project without a schema needs no varlock. `@varlock/vite-integration` is a devDependency at an exact catalog version, which tsdown inlines. `varlock` is also a devDependency, at the catalog version that the tests run against.
- No `vite-plus/dotenv` export. User code imports `varlock/env`, as varlock documents it. An alias would need a resolve plugin for SSR imports and a varlock plugin to generate types for it, and server code would need `vite-plus` at run time.
- `vp dotenv` and the integration import find the project's varlock with `require.resolve('varlock/env')` from the project directory. A missing varlock fails with the command that adds it (`vp add varlock@^1.25.0`), and a version outside the peer range prints a warning with the same command. `vp --version` and `vp toolchain` do not list varlock, because Vite+ does not ship it.
- The CLI command (section 2) runs the `bin` script of the project's varlock with the current Node runtime. The standalone Bun-compiled varlock binary is not used: it would add a second distribution channel and bypass the runtime that `vp` already manages.
- varlock telemetry is opt-out (PostHog). Vite+ sets `VARLOCK_TELEMETRY_DISABLED=1` when it runs varlock, unless the user set the variable.
- Node floor: varlock requires Node >= 22.3 and its Vite integration Node >= 22. The `vite-plus` package already requires `^22.18.0 || ^24.11.0 || >=26.0.0`, so no extra runtime check is necessary.

### 2. CLI surface: `vp dotenv`

A new command family named **`vp dotenv`**. Naming rationale: `vp env` is taken by runtime management, `vp secrets` undersells the feature (schema and validation apply to non-secret config too), and `dotenv` names exactly the file family the command manages. Subcommand names follow the Vite+ vocabulary rather than varlock's: `check` validates like `vp check`, `exec` runs a command in an environment like `vp exec`, and `print` is separate from `check` so plaintext secrets only ever leave one command, behind an explicit `--reveal` flag.

The command that runs another command is `vp dotenv exec`, not `vp dotenv run` after varlock's `varlock run`. `vp run` is the task runner, and a task command often contains this command (`command: 'vp dotenv exec -- node seed.ts'`), so a second `run` with another meaning would appear next to it. Vite+ already uses `exec` for one command in a prepared environment: `vp exec` runs a binary from `node_modules/.bin`, and `vp env exec` runs a command with a chosen Node.js or package manager. The cost is a name that differs from `varlock run`, which Vite+ accepts because it names commands by what they do, not by the upstream tool.

| Command                        | Runs                                                                                           | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dotenv init`               | `varlock init`, or `varlock init --agent` with `--no-interactive` or an existing `.env.schema` | Add `varlock` to `dependencies`, scaffold `.env.schema` from existing `.env` files and code, add the `.gitignore` exception when needed, and adapt a new schema to Vite (see below).                                                                                                                                                                                                                                              |
| `vp dotenv check`              | `varlock load --format json-full --compact --agent`                                            | Validate schema plus local values. Print a `pass:` line with the number of items, how many have a value, and the files that varlock loaded, read from the graph without values. varlock reports errors on stderr. This is the CI entry point. Fails, like every subcommand that loads the config, when the directory has no schema, and also when varlock loads no file, as with a `varlock.loadPath` directory without a schema. |
| `vp dotenv print`              | `varlock load --format json --agent`                                                           | Vite+ renders the redacted JSON as `env`, `json`, or `shell`. varlock rejects `--agent` with `env` and `shell`, so Vite+ does the rendering.                                                                                                                                                                                                                                                                                      |
| `vp dotenv print --reveal`     | `varlock load --format <format>`                                                               | Plaintext output in varlock's own format.                                                                                                                                                                                                                                                                                                                                                                                         |
| `vp dotenv explain [KEY]`      | `varlock explain KEY`, or `varlock load` without a key                                         | `varlock explain` requires a key. The pretty `load` output is the all-items view, and it masks sensitive values.                                                                                                                                                                                                                                                                                                                  |
| `vp dotenv scan`               | `varlock scan`                                                                                 | Find plaintext secrets in files, staged changes, or build output. `--install-hook` is not exposed: Vite+ owns hooks.                                                                                                                                                                                                                                                                                                              |
| `vp dotenv exec -- <cmd>`      | `varlock run -- <cmd>`                                                                         | Inject resolved env into a subprocess with stdout redaction. `varlock run` has no `--env` option, so the environment comes from `@currentEnv`.                                                                                                                                                                                                                                                                                    |
| `vp dotenv encrypt`            | `varlock encrypt [--file <file>]`                                                              | Encrypt a value from stdin or a prompt into `varlock("local:...")`, or the sensitive plaintext values of a file, with a key stored on the device. It needs no schema without `--file`. The terminal stays attached for the prompts.                                                                                                                                                                                               |
| `vp dotenv lock`               | `varlock lock`                                                                                 | End the biometric session of local encryption. It needs no schema, and reports when the key has no biometric support.                                                                                                                                                                                                                                                                                                             |
| `vp dotenv keychain [args...]` | `varlock keychain [args...]`                                                                   | Manage the macOS Keychain items that `keychain()` reads (`set`, `import`, `fix-access`, `list`). macOS only. Every argument, `--help` included, goes to varlock unchanged, so Vite+ does not declare the subcommands and options again and does not follow their changes.                                                                                                                                                         |

`vp dotenv check`, `print`, and `explain` take `--env <name>`, varlock's fallback that selects `.env.[name]` for a schema without `@currentEnv`. varlock ignores the flag when the schema sets `@currentEnv`, so `vp dotenv` then fails and names the variable to set instead. It reads the header of the schema that varlock loads: `.env.schema` of the working directory, or the entries of `varlock.loadPath`, and fails when any entry sets `@currentEnv`, because varlock then ignores the flag for every entry. There is no `--mode`: the Vite mode does not select the varlock environment in Phase 1 (see "Environment selection" in section 3), so a `--mode` here would promise a match that `vp build --mode` does not make.

`varlock init` runs its own `<package manager> add varlock`, without a range, unless `package.json` lists `varlock` in `dependencies`. So `vp dotenv init` makes that field list it first: `vp add varlock@<peer range>` when `package.json` does not list it (also in a workspace package when only the root has it), or a move from `devDependencies` or `optionalDependencies` with its range, then `vp install`, because bun and Yarn keep an existing dev dependency in place on `add`. The project's package manager and lockfile record the dependency, and `varlock init` skips its own install. When `varlock init` writes a new schema, `vp dotenv init` adds `importMetaEnv=none` to `@generateTsTypes(...)`, which leaves `import.meta.env` to Vite's types, and in a project that serves or builds a client app with Vite (a `vp dev`, `vp build`, `vp preview`, or `vite` script, or an `index.html`), replaces `@defaultSensitive=false` with `@defaultSensitive=inferFromPrefix('VITE_')`. A server without a client bundle keeps `@defaultSensitive=false`, because the prefix rule would make every variable sensitive. It also removes the unchanged `EXAMPLE_ITEM` placeholder that `varlock init` writes, marks the items for values that Vite and Node.js tools set (`NODE_ENV`, `MODE`, `DEV`, `PROD`, `SSR`, `BASE_URL`, which the code scan of `varlock init` adds) `@public` in a client app, and lists the items that the prefix rule makes sensitive, so that a value such as `HOST=localhost` does not become a secret unnoticed; for a server it says that every item is public by default. `varlock init` always picks `env.d.ts` for the types in a JavaScript project, and the first load would replace a file of the user there, such as the one of create-vue, which holds the `vite/client` reference. So when that file exists and varlock did not generate it, `vp dotenv init` points `@generateTsTypes` at `env.varlock.d.ts`. `varlock codegen` then writes the types, which reads the schema without resolving values. `vp dotenv init` adds the types file to the `include` of `tsconfig.app.json` or `tsconfig.json` when that list does not cover it, and asks the user to check when the tsconfig inherits `include` or lists `files`. As in TypeScript, `*` and `**` skip hidden files and directories (the rule of `includePatternCoversDotFiles` in `utils/tsconfig.ts`), so a types file in a hidden directory is not covered by a wildcard, and a tsconfig without `include` gets a request to check it. It adds the file to `fmt.ignorePatterns` in the Vite config, because varlock rewrites the file in its own style on every load. In a workspace package, it prints the root-relative pattern for the root config instead: `vp check` reads `fmt` from the root, and a `fmt` block in the package would replace the root settings in `vp fmt` there. A types file outside the workspace root gets no pattern: the formatter does not look there, and it rejects `..` in `ignorePatterns`. The edits go through the AST and keep the quotes (those of the first string in the file, else double quotes), indentation, semicolons, comments, and one-line arrays and objects of each file; the native `mergeJsonConfig` drops semicolons and fixes the indentation at two spaces. Formatter ignore patterns follow `.gitignore` rules: a pattern with a `/` before its end is anchored to the root, one that ends in `/` matches directories only, the last match decides, a `!` pattern includes the file again, and extglobs such as `@(env).d.ts` are plain text. When the workspace root cannot be found, `init` asks the user to add the pattern to the root config. When `varlock codegen` fails or writes no file, `init` warns, names `vp exec varlock codegen`, and skips the tsconfig and formatter setup. It points out env files of an environment, such as `.env.production`, when the schema has no `@currentEnv`, and says that `vp build` stops for them. `varlock init` writes a new schema before its first prompt and lets the user edit it, so when it fails later, for example on a syntax error in that edit, `init` keeps the file and names the next steps. A later run treats a schema that still has the unchanged `EXAMPLE_ITEM` placeholder as new and adapts it. varlock exits with code 0 on a cancelled prompt, so `init` cannot tell a cancel apart and finishes the setup of the schema that varlock wrote. An existing schema stays unchanged, and `init` sets up its types file, also for the deprecated `@generateTypes(lang=ts, ...)`. `varlock init` skips a schema that it cannot parse and writes a new one in its place, so `init` puts the original back, byte for byte, and exits with code 1. With a schema, `init` always runs `varlock init --agent`: in an interactive run, varlock would offer to delete the example file and the values of other env files that went into the new schema, and the restore would then lose them. When the types file is a file of the user, `init` skips `codegen` and the setup and asks the user to set another path, because any command that loads the schema, such as `vp dev` or `vp dotenv check`, would replace the file, and it leaves out the hint to run `vp dotenv check`. In a client app, it points out an existing schema with `@defaultSensitive=false`.

Implementation follows the `hooks` and `staged` template:

- A clap grammar in `packages/cli/binding/src/js_command_args/commands/dotenv.rs` with a NAPI `parseDotenvArgs`, per `rfcs/napi-clap-cli-args.md`.
- A branch in `packages/cli/src/bin.ts` that lazy-imports `./dotenv/bin.js`, and a tsdown entry `'dotenv/bin'`.
- A `Commands::Dotenv` variant in `crates/vp_global_cli/src/cli.rs` delegating through `commands/delegate.rs`, with `disable_help_flag` and trailing var args.
- A help row in the "Develop" section, plus `skip_clap_unified_help`.
- Output through `packages/cli/src/utils/terminal.ts`.

The wrapper stays thin: it resolves the project's varlock, maps Vite+ conventions (project root, current Node, telemetry off), and forwards everything else. `vp exec varlock <args>` runs the project's varlock for the commands that `vp dotenv` does not wrap, such as `codegen`, `audit`, `reveal`, or `printenv`. The guide documents it, because `vpx varlock` would download the latest varlock.

### 3. Vite and Vitest integration

**Activation**: `defineConfig` adds the dotenv plugins to root configs (not `defineProject` or nested test projects, which inherit the root plugins) when all hold:

1. The project root (the config's `root`, or the working directory) has `.env.schema`, or its `package.json` sets `varlock.loadPath`.
2. `dotenv.schema` is not `false`.
3. The config is not being read only for metadata (`VP_RESOLVING_CONFIG_METADATA`), like every other built-in plugin. Schema errors must not break `vp run` config extraction.

Config key, grouped under one Vite+ extension to keep the surface small:

```ts
export default defineConfig({
  dotenv: {
    schema: 'auto', // or true (require a schema) / false (never load)
    scanBuildOutput: true,
    ssrInjectMode: 'init-only', // passed to the integration: or 'auto-load' / 'resolved-env'
  },
});
```

Facts about `@varlock/vite-integration` 1.5.6 that shape the injection:

- **Import has side effects.** The module runs `varlock load --format json-full --compact` through the CLI as soon as it is imported, in the working directory, unless `varlock/auto-load` already resolved the env there. It adopts that graph as valid, because `varlock/auto-load` exits the process on an invalid env. Vite+ adds the plugins as a `Promise<PluginOption[]>` and imports the integration only when a schema is present. When the Vite root differs from the working directory, the integration's `config` hook loads again from the root, and a successful load clears the earlier error before the build-exit check, so the final load uses the root. The extra load can still print a stale error when the working directory has its own invalid schema.
- **Dev restarts reload only changed env.** On a dev restart, the `config` hook loads again only when an env file changed or was created, or when the last load failed. Remote values (secret managers, `exec()`) refresh only when the dev server starts again.
- **It finds the CLI through `node_modules/.bin`, then `PATH`.** The search starts at the project root and stops at the first `.git` directory. Every package manager links the bin of a direct dependency into the project's `node_modules/.bin`, so the integration finds the project's varlock without help.
- **Its generated SSR code imports `varlock/*` from the user's project.** The project depends on varlock, so these imports resolve, and server environments keep them external like any dependency. `dotenv.ssrInjectMode` passes the integration's `ssrInjectMode`: `init-only` (the default) reads the env that `varlock run` injects, `auto-load` loads the schema when the server starts, and `resolved-env` writes the resolved values into the server output. The integration reads the option when it builds the SSR init code, so Vite+ passes it one options object and sets the option from the merged config in the `apply` gate, as for the other `dotenv` options.
- **No options for redaction or build-output scanning.** Console patching follows the schema's `@redact` settings, read by the varlock runtime; no environment variable or plugin option controls it. The integration has no `generateBundle` or `writeBundle` hook, so it does not scan build output.

Rules:

- **Composed configs**: each `defineConfig` call adds one dotenv entry: a tagged thenable that starts the integration import only when Vite awaits it. `defineConfig` drops the entries of the configs it wraps before it decides, so `defineConfig(defineConfig(a))` keeps one entry, and `defineConfig(mergeConfig(defineConfig(base), { dotenv: { schema: false } }))` never starts the import. A plain `mergeConfig(defineConfig(a), defineConfig(b))` export has no outer `defineConfig`, so it can carry two entries, and Vite awaits both before `apply`. For that case every plugin in a group gets an `apply` gate: Vite passes one `ConfigEnv` object to every `apply` call in a resolution, so the first group claims the resolution and later groups with the same schema root stay out. A later group with a different schema root, as when `app` overrides `root`, fails the resolution instead of silently using the first schema. The gate also reads `dotenv` from the merged config that `apply` receives, so `dotenv.schema: false` and `dotenv.scanBuildOutput: false` still turn the plugins off, but the import has already run.
- **Schema only in the final root**: `defineConfig` runs before Vite applies a root given on the command line (`vp build app`), and the integration cannot be imported speculatively because its import runs `varlock load`. With `'auto'`, a schema that exists only in that root is therefore not loaded; this is documented. A warning would need a plugin in every Vite+ config, which changes the fixed set of three injected Vite+ plugins for an edge case, so Vite+ does not add one. With `dotenv.schema: true` and no schema found, Vite+ adds a `vite-plus:dotenv-require-schema` plugin. In `configResolved` it fails, and when the final root has a schema, the error names it and the command-line root as the cause. It is not a promise, so a merged `dotenv.schema: false` still disables it.
- **Client env filter**: varlock writes every resolved value into `process.env`, sensitive ones included, and Vite's `loadEnv` copies each `process.env` key with an env prefix (`VITE_`) into `config.env`, which becomes `import.meta.env` in the browser. A `vite-plus:dotenv-client-env` plugin removes the keys with an env prefix (`envPrefix`, `VITE_` by default) that varlock treats as sensitive from `config.env` in `configResolved`, after the integration's load. Vite's own keys (`MODE`, `DEV`, `PROD`, `SSR`, `BASE_URL`) stay, even when the schema declares a sensitive item of that name. varlock treats a key as sensitive when the schema marks it or `@defaultSensitive` makes it sensitive, and also when an env file sets it without a declaration in the schema, whatever `@defaultSensitive` says. The warning therefore tells users to declare public `VITE_*` variables in the schema. The filter also removes keys with an env prefix that neither the varlock graph nor the process environment has: values that come only from an env file that varlock did not load, such as `.env.staging` without `@currentEnv`, which varlock does not validate. The define plugin, the dev client env module, and the dev HTML transform read `config.env` later, so they never see the removed keys. The build-time HTML plugin copies `config.env` when it is created, earlier, so the filter plugin also has a `transformIndexHtml` hook with `order: 'pre'`, which runs before Vite's `%KEY%` replacement in dev and build, and fails on a `%KEY%` for a removed key.
- **Build-output scan**: a `vite-plus:dotenv-scan-build-output` plugin runs `varlock scan --include-ignored <outDir>` in `writeBundle`, for client environments only (server bundles may embed resolved env in varlock's `resolved-env` mode). A non-zero exit fails the build; the message separates a spawn error and a signal from a scan result. `dotenv.scanBuildOutput: false` turns it off. `varlock scan` resolves the schema again in its own process, because varlock reuses an injected env only for `run` and `auto-load`.
- **Static extractor**: `crates/vp_static_config` is unchanged. It never reads `.env` files today and continues not to.
- **Environment selection**: varlock picks `.env.[env]` files from the variable that `@currentEnv` names. Without `@currentEnv`, only its `--env` CLI option selects them, and the integration does not pass it. Vite still reads `.env.[mode]`, but the values that varlock injects into `process.env` win in `loadEnv`. So `vp build` does not load `.env.production`, which plain Vite loads.
  - Phase 1 does not map the mode. `vp dotenv init` writes no `@currentEnv`, and the guide shows `@currentEnv=$APP_ENV` with `APP_ENV=production vp build` for a project that needs files per environment.
  - The `vite-plus:dotenv-validation` plugin warns in `configResolved` when the mode and the varlock environment differ and an env file of either one exists. With `@currentEnv`, it checks the resolved value, unless the user set the variable in the environment (varlock's `getPreInjectionProcessEnv()`). Without `@currentEnv`, it checks whether `.env.[mode]` or `.env.[mode].local` exists. The text names the files that varlock loads and the command that loads the files of the mode. With `varlock.loadPath`, it reads the schema and env files of a single directory entry. Several entries, each with its own environment, and a file entry, next to which varlock loads no env files, get no warning.
  - A build is where values that varlock did not validate would ship, so `vp build` stops instead of warning when the schema has no `@currentEnv` and `.env.[mode]` or `.env.[mode].local` exists. The `config` hook of `vite-plus:dotenv-mode-files`, with `order: 'pre'`, throws before the build starts, and the error names `@currentEnv` and `dotenv.schema: false`. A schema with `@currentEnv` selects its files on purpose and keeps the warning.
  - Follow-up: varlock's Next.js integration passes the framework environment to varlock as `--env`, the fallback that applies only without `@currentEnv`. If `@varlock/vite-integration` passed Vite's `mode` the same way, `vp build` would load `.env.production` and `vp test` `.env.test` as in plain Vite, a schema with `@currentEnv` would keep full control, and neither Vite+ nor the schema would need code for the mode. The build would then not need to stop. The integration loads the schema at import time with `varlock load`, before it knows the mode, so this needs an upstream change; Vite+ takes it upstream after Phase 1.
  - Rejected: a `viteMode()` resolver function from a Vite+ varlock plugin (`@plugin(vite-plus)`), with `APP_ENV=fallback(viteMode(), development)`. The schema then needs `vite-plus` wherever it loads, a production server that starts with `varlock run` included, and there `viteMode()` returns nothing, so `APP_ENV` falls back to `development`. Also rejected: setting the `@currentEnv` variable itself from the mode. A process environment value overrides every file and schema expression in varlock, so it would replace a developer's `.env.local` choice and a value that the schema derives from the platform, and a preview deployment that runs `vp build` would get production values.
- **`envDir`**: the integration ignores Vite's `envDir` and warns. Users keep schema files elsewhere with `varlock.loadPath` in `package.json`, which both the CLI and the integration read. `dotenv.schema` therefore has no path form.
- **Vitest**: `vp test` loads the same root config, so the schema loads there too. Vitest resolves its config with `command: 'serve'`, and for `serve` the integration only installs a dev-server error page instead of exiting. A `vite-plus:dotenv-validation` plugin therefore fails the run in `configResolved`, after the integration's `config` hook has loaded the schema, when the integration's exported load state (`varlockLastError`, or `errors` in `varlockLoadedEnv`) reports a failure. `vp preview`, which Vite also resolves as `serve` with `isPreview`, and which never calls the integration's `configureServer` error page, only warns: it serves the existing build output, and upstream does not stop it either. The same plugin warns when the config adds `varlockVitePlugin()` itself, so the integration runs twice. It detects Vitest through the `__vitest__` environment, so `vp dev` keeps the error page. `configureVitest` would not work: Vitest calls it for runnable projects only, not for a root config that only lists file-based projects. Vite+ passes `rootDir`, the root where `defineConfig` detected the schema, to the integration. Its `config` hook reloads only when `rootDir ?? config.root` differs from the loaded root, so Vitest projects that change `root` (inline projects, or file-based projects whose root Vitest sets in a `config` hook) keep the loaded env, the `ENV` transforms, and the init code. One process can hold one schema root: the integration keeps its loaded env in module state, and varlock's runtime env lives in `process.env` and on `globalThis`. A process-wide record on `globalThis` keeps the schema root that owns the integration. A config evaluated again for the same schema root (a dev restart, or Vitest loading the parent config for an inline project) passes, and a config with a different schema root fails the resolution instead of mixing values. Independent Vitest projects (`defineProject` files, and inline projects with `extends: false` or `extends: <file>`) get their own Vite server without the root plugins. Each gets a follower entry instead: when Vite awaits it, it installs the integration's transforms (with the same `rootDir`) and the client env filter for the claimed schema, while validation and the build-output scan stay with the root. An inline project learns the schema from the root config that declares it; a `defineProject` file is loaded after the root config claimed its schema, so it uses the process-wide owner. A project without a known schema gets no follower, so its plugin list does not change. Redaction behaves as the schema configures it; a test-specific default would need an upstream control.
- **`vp pack` (tsdown)**: out of scope for Phase 1. tsdown keeps its `--env-file` flags.

What users get with zero config beyond the schema file and the `varlock` dependency: validated env on every dev/build/preview/test, `ENV.xxx` build-time inlining without the `VITE_` prefix, client build-output leak scanning, and generated types.

### 4. Secret scanning and git hooks

- `vp dotenv scan` wraps `varlock scan` (section 2).
- **`vp staged` / git hooks** (Phase 2, opt-in): a project can add `vp dotenv scan --staged` as a pre-commit step through its hooks configuration. `vp create` does not add it by default, because the scan resolves the schema on every commit, which can call secret managers or ask for a biometric unlock.
- **`vp check`** (Phase 2): a `dotenv` step, active only when `.env.schema` exists, with `check.dotenv: false` to turn it off. It runs only checks that read no values: the type generation (`varlock codegen`) before the type-check, so that a stale or missing types file does not fail it, the schema errors, and `varlock audit`, which compares the env references in the code with the schema. It does not run `vp dotenv check` or `vp dotenv scan`. Both resolve values, so they would call secret managers or ask for a biometric unlock, fail in lint-only CI jobs that have no secrets, and fail inside a cached `vp run check` with its filtered environment. `vp dev`, `vp build`, `vp preview`, and `vp test` already validate the values, and a CI job with the secrets runs `vp dotenv check`.
- Client build-output scanning runs in `vp build` (section 3), so bundled client secrets are caught even without hooks.

### 5. `vp create` and `vp migrate`

**`vp create`**:

- Phase 1: fix `DOTENV_GITIGNORE_LINES` to add `!.env.schema` (`packages/cli/src/create/utils.ts:222`). This change ships unconditionally and first: without it, a scaffolded schema silently disappears from git.
- Phase 2: add an opt-in prompt ("Set up a typed .env schema?") alongside the existing agents/editors/hooks prompts. On yes: add `varlock` to the dependencies, write a starter `.env.schema` with `@generateTsTypes` enabled, add `env.d.ts` to `tsconfig.json` include, and extend the generated agent instructions (`writeAgentInstructions`) with one rule: _read `.env.schema` for env structure, never read `.env` or `.env.local`_. This is the "AI-safe" half of the feature and a genuine differentiator for Vite+ projects.

**`vp migrate`**:

- Phase 2: add `varlock` to `KNOWN_RUNNER_WRAPPERS` so existing `varlock run --` wrappers in scripts are recognized and preserved (inner command rewritten, wrapper kept).
- Phase 1: migrator module `varlock.ts` in `packages/cli/src/migration/migrator/` moves an existing varlock Vite setup to Vite+: it removes `varlockVitePlugin()` from the Vite config (and an emptied `plugins` property), and removes `@varlock/vite-integration` when no source file imports it. Calls whose only option is `ssrInjectMode` move it to `dotenv.ssrInjectMode`. The calls go only all together: each must be an item of the `plugins` list of the one config object, and all must pass the same options, because a call under a condition would otherwise apply its options to every mode. They also stay when the config does not `export default defineConfig(...)` from `vite-plus` after the import rewrite, because Vite+ adds its integration only there. In each case the calls stay with a warning, and so does a call with other options, or in a config that already sets `dotenv`. The import of the integration loads the schema before the config runs, so when the config imports `varlock/env`, `import 'varlock/auto-load'` takes the place of the removed import. It keeps `varlock`, and adds it to `dependencies` when the project had it only as the integration's peer. `.env.schema` stays unchanged, so the project loads the same values, and imports from `varlock/env` keep working. It asks in interactive mode (default yes), migrates in non-interactive mode, and runs with `--full` on a project that already uses Vite+.
- Phase 2: new migrator module `env-schema.ts` in `packages/cli/src/migration/migrator/`: detect `.env.example`, `dotenv`/`dotenvx` dependencies, or `VITE_`-prefixed usage, and offer to generate `.env.schema` through varlock's init logic, with `@defaultSensitive=inferFromPrefix('VITE_')` as the compatibility default so behavior does not change silently. `dotenv -e` script wrappers are reported in the migration summary with a suggested `vp dotenv exec --` replacement, but are not rewritten automatically in the first release.
- A corresponding entry in `docs/guide/migrate-rules.md` and the migration report.

### 6. `vp run` task integration (Phase 3)

Tasks today run in a filtered, fingerprinted environment, which is the right default. Varlock integration extends it in two steps:

**Step A - no engine changes (works from Phase 1):**

- A task that itself runs Vite/Vitest gets validation through the injected plugin.
- Any other task can be wrapped: `command: 'vp dotenv exec -- node script.js'`. fspy already records the `.env*` file reads as cache inputs, so edits to `.env` or `.env.schema` correctly invalidate the cache.

**Step B - first-class injection (opt-in):**

```ts
run: {
  tasks: {
    deploy: {
      command: 'node deploy.js',
      dotenv: true, // or a filter: { dotenv: ['STRIPE_*', '!*_SECRET'] }
    },
  },
}
```

- Resolution runs once per `vp run` invocation in the JS layer and reaches the Rust runner through the existing resolver env merge (`merge_resolved_envs`, `packages/cli/binding/src/cli/resolver.rs:311`), before the child env is assembled.
- **Fingerprinting**: non-sensitive resolved values are fingerprinted by value, like `cache.env` today. Sensitive values are fingerprinted as a salted hash so a rotated secret invalidates the cache without the plaintext entering fingerprint storage or logs. Cache-miss output keeps printing names only (already the behavior).
- Keys selected by `dotenv` behave as if listed in `cache.env`: visible to the task and tracked. `untrackedEnv` semantics are unchanged.
- Resolution cost is paid once per invocation, not per task, and varlock's own disk cache (`@cache=disk`) applies.

Step B is the largest engineering item in this RFC (it crosses the NAPI boundary and the fingerprint format) and is deliberately last.

### 7. Rust/JS boundary

All env-spec parsing and resolution stays in the JS layer:

- `vp dotenv` is a delegated JS command (like `staged`), so the global Rust CLI never parses schemas.
- The Vite/Vitest plugin runs inside Node anyway.
- Phase 3 injection resolves in JS and hands Rust a resolved map through the existing resolver-env channel.

**Rejected alternative**: a Rust env-spec parser (a `vp_env_spec` crate) for the static-config fast path. The grammar is young and still moving (varlock is at 1.x with an open RFC), a second implementation would drift, and no hot path needs it: config extraction does not depend on env values, and `vp run` resolution happens once per invocation where Node startup is already paid. Revisit only if a future feature needs schema data before any JS runs.

### 8. Documentation

- New guide `docs/guide/dotenv.md` (schema workflow, sensitivity model, environments, agents) and reference `docs/config/dotenv.md` (the `dotenv` config key; the task `dotenv` option joins it in Phase 3).
- `docs/guide/cache.md` links to the guide's section on env files in tasks, and the varlock migration rules join `docs/guide/migrate-rules.md`.
- The guide names the supported varlock range. The version of the inlined integration follows the upstream-bump flow.

## Rollout

| Phase | Scope                                                                                                                                                                                                                                                               | Risk                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1     | varlock as an optional peer + inlined Vite integration, `vp dotenv init/check/print/explain/scan/exec/encrypt/lock/keychain`, auto plugin injection for dev/build/preview/test, client build-output scan, varlock migration in `vp migrate`, `.gitignore` fix, docs | Low: additive, inert without `.env.schema` |
| 2     | `vp create` prompt + agent guidance, `vp migrate` schema scaffolding + wrapper recognition, opt-in git-hook scan step, static `vp check` step                                                                                                                       | Low-medium: touches scaffolding flows      |
| 3     | `vp run` task injection + sensitive-value fingerprinting, tsdown/`vp pack` integration decision                                                                                                                                                                     | Medium: cache format and NAPI surface      |

Phase 1 ships as an experimental feature: the user docs (the Env Files guide, the `dotenv` config reference, the varlock migration rules, and the README command lists) say so, and commands, options, and the schema setup that `vp dotenv init` writes may change before it is stable.

Every phase is inert for projects without a `.env.schema` file. Existing dotenv behavior (Vite's `loadEnv`, `VITE_` prefix) is untouched until a project adopts the schema, and `@defaultSensitive=inferFromPrefix('VITE_')` gives a no-behavior-change adoption path.

## Risks and mitigations

- **Upstream velocity.** Varlock is pre-2.0 and the env-spec RFC is open. Mitigation: pin the inlined integration to an exact version, take the peer range from the integration's own peer range, cover the `vp dotenv` surface and plugin injection with CLI snapshot fixtures, and route upgrades through the existing upstream-bump flow.
- **Coupling to integration internals.** Vite+ reads the integration's exported load state (`varlockLastError`, `varlockLoadedEnv`) and relies on its `rootDir` option. Mitigation: the integration is inlined at a pinned version, so a project's varlock upgrade cannot change it, and unit tests and snapshot fixtures cover the injection.
- **Console/stream patching side effects.** Redaction patches global `console` and can patch `process.stdout.write`, also under `vp test`. Mitigation: the schema's `@redact` decorator turns it off; an upstream control would allow a Vite+ default for tests.
- **varlock version skew.** The inlined integration runs the project's varlock CLI and reads its output, so a project version outside the peer range can change what the integration parses. Mitigation: package managers warn about the peer range on install, and Vite+ warns at run time with the `vp add` command that fixes it.
- **Two sources of truth during adoption.** A project with both `.env.example` and `.env.schema` is confusing. `varlock init` offers to delete `.env.example` in interactive mode; the Phase 2 migrator does the same.
- **`envDir` users.** The integration ignores `envDir` and prints its own warning, which points to `varlock.loadPath`.
- **Snapshot-test flakiness.** The fixtures keep caches isolated per case and install no varlock plugins, per the snapshot-runner rules. The `vp dotenv` command fixtures resolve varlock from `packages/cli`, where it is a devDependency, and the migration fixtures install local stub packages. Only the `vp build` and `vp test` fixture and the `vp dotenv init` fixture download packages: the real `varlock` and its optional platform helper (`@varlock/native-helper-*`), through the runner's caching registry, because the integration runs the project's varlock CLI, test code imports its runtime, and `init` runs `varlock init` and `varlock codegen`.
- **Agent skill shipped by varlock.** The `varlock` package publishes a `skills/` directory. pnpm 12 (checked with 12.11.2) asks for approval of agent skills from direct dependencies only: an install that resolves dependencies prints "Agent skills awaiting approval: varlock" and points to `pnpm approve`, and an install with an unchanged lockfile prints nothing. A project with a schema depends on varlock directly, so it sees the prompt once, as any varlock project does, and this repository sees it for the `packages/cli` devDependency. `pnpm approve '!varlock'` writes `permissions: { varlock: { skills: false } }` to `pnpm-workspace.yaml`.

## Follow-ups

Known gaps after Phase 1, outside the phases above:

- **Undeclared `VITE_*` keys**: the client env filter removes a `VITE_*` key that the schema does not declare, with a warning, so the app breaks at run time after someone adds a key to `.env.local`. `vp build` should fail instead.
- **`envPrefix`**: `vp dotenv init`, the client env filter warning, and the docs assume `VITE_`. A project with another `envPrefix`, or several, needs it in `inferFromPrefix`, which takes one prefix.
- **In-process build-output scan**: the scan plugin spawns `varlock scan`, which resolves the schema a second time, and reads the files that the build wrote. A scan of the bundle in `generateBundle` with the values that the integration already loaded (`varlock/env` exports `scanForLeaks`) avoids the second resolution, can skip short values, and also covers a build that writes no files (`write: false`).
- **Init output**: `vp dotenv init` prints the agent notes of `varlock init`, two validation commands, and the Vite+ setup details. One summary of the changed files, the sensitivity decisions, the environment risks, and the next command would be shorter, with the upstream notes available separately.
- **Credentials in server projects**: a server keeps `@defaultSensitive=false`, so a `DATABASE_URL` with a password in it stays public, and `vp dotenv print` shows it. `init` could mark URLs with credentials `@sensitive`, and point out keys whose sensitivity is unclear without printing their values. This changes the current default for servers.
- **`explain` for troubleshooting**: `vp dotenv explain` could show the selected environment, the loaded files, the source that wins, the visibility, and the override order, with masked values, and say when a CLI check and a Vite command select different files. The guide should cover the env filtering of `vp run` there.
- **Quick start order**: the guide could start with `vp dotenv init`, the schema review, `vp dotenv check`, `vp dev`, and a short `ENV` example, and move the dependency, formatter, and migration details to reference sections.
- **Cancelled init**: varlock ends a cancelled prompt with `gracefulExit(0)`, so `vp dotenv init` cannot tell a cancel apart and finishes the setup. A non-zero exit code on a cancel would let `init` stop (an upstream ask).
- **Web Workers**: the integration sets up `ENV` in client and server code, but not in worker bundles, so a worker that reads `ENV` throws `varlock ENV not initialized`. The guide documents the limit.
- **Function `external`**: the main plugin of the integration returns `build.rollupOptions.external: ['cloudflare:workers']`, and Vite merges a function `external` of the user with it into an array, which Rolldown rejects. Vite+ wraps the config hook so that a function stays a function that also excludes the ids of the integration. The fix belongs upstream.
- **Merged opt-out**: in `mergeConfig(defineConfig(base), { dotenv: { schema: false } })`, the inner `defineConfig` adds the integration, which loads the schema when Vite awaits the entry, before the merged option applies. The guide asks for an outer `defineConfig`. A check of the merged option before the import would need the entry to see the final config.
- **Task env**: `vp run` does not pass the `@currentEnv` variable or the schema keys to a task, so `APP_ENV=staging vp run build` builds with the default environment unless the task lists `APP_ENV` in `cache.env`. Before Step B of section 6, the plugin could read these keys with the tracked `getEnv` of the task client before the load.
- **Agent rule**: the agent instructions that Vite+ writes into projects (`packages/cli/AGENTS.md`, `packages/cli/src/utils/agent.ts`) do not mention `.env.schema` yet (section 5, Phase 2). `vp dotenv init` also prints the guidance of `varlock init --agent`, which tells agents to run `varlock load`: with `--no-interactive`, and in a terminal too when varlock cannot parse an existing schema.
- **Monorepo example**: a worked example for open question 5.
- **Docker guide**: the SSR start command in `docs/guide/docker.md` does not start the server with `varlock run`, which `init-only` needs.
- **Workspace formatter setup**: `vp dotenv init` in a workspace package prints the pattern for the root config. Editing the root config needs a fixture for the root and package config shapes.
- **Missing varlock in a workspace**: the integration imports `varlock/*` from the location of `vite-plus`. With `vite-plus` at the workspace root and `varlock` only in a package, this depends on hoisting, and a failure is a raw `ERR_MODULE_NOT_FOUND`. Wrap it in a message that names the package, and add a monorepo fixture.
- **Integration registered by the user**: Vite+ warns when the config adds `varlockVitePlugin()` too. It could stand down instead, and let the user's call own the integration.
- **Formatter backstop**: `init` keeps the style of the files it edits by hand. An entry added to a one-line array or object can make the line too long, a CRLF file gets an LF line, and a spread before the config keys can override an inserted `dotenv`. `init` leaves a config with a spread, or with a `defineConfig` from `vite`, whose type has no `fmt`, and prints the pattern instead. Running `vp fmt` on the edited files, when they passed `--check` before, would replace these rules.
- **Types setup in `vp migrate`**: the migrate summary names `vp dotenv init`, which sets up the types file. Running the setup from `vp migrate` needs a fixture for migrated projects.
- **Init edges**: a bare `env.d.ts` ignore pattern also ignores `src/env.d.ts` (`/env.d.ts` anchors it); the formatter message names `vite.config.ts` in a project without a Vite config; the double-integration warning assumes a direct `varlockVitePlugin()` call. A file without a string gets double quotes, even when `fmt.singleQuote` is set.
- **Schema header**: Vite+ reads the header with regular expressions, and varlock parses it. They disagree when the header has two types decorators (varlock writes both files), when a decorator sits in an imported file or in `.env.local`, when `path` is a function, when a decorator is commented out, and with `auto=false`, which does not write the file on load. A way to list the paths that `varlock codegen` writes, such as a dry run, would replace this reading (an upstream ask).
- **`varlock.loadPath`**: `varlock init` always writes `.env.schema` in the working directory, so `vp dotenv init` fails when `package.json` sets `varlock.loadPath` to another path, and asks the user to write the schema there or remove `loadPath`. Running init in the directory of the schema does not help either: the dependency, the scripts, `index.html`, the tsconfig, and the Vite config are in the project root. Working on the schema that varlock loads would need `varlock init` to follow `loadPath` (an upstream ask). The Vite mode warning reads the schema of a single `loadPath` directory, and skips several entries and a file entry.
- **Package schemas from the workspace root**: Vite+ looks for the schema when `defineConfig` or `defineProject` runs, in `root` or the working directory. So `vp test` at the workspace root does not load the `.env.schema` of a package whose config sets no `root`, and nothing says so. The guide gives `root: import.meta.dirname`. A warning in `configResolved`, when the resolved project root has a schema that no config loaded, would catch it.
- **Empty schema**: in a project without env files and without env references in the code, removing the `EXAMPLE_ITEM` placeholder leaves a schema without items. `init` then warns that varlock could not write the types file and suggests running `init` again, which gives the same result, and every `vp dev` and `vp build` prints varlock's "No config items defined" warning. `init` should say that the schema is empty and skip the types.
- **User-file advice**: for a file of the user, `init` suggests a new `path` but not `importMetaEnv=none`. With `exposeEnv=local`, it suggests a path such as `src/env.ts.varlock.d.ts`, which varlock rejects.
- **Plugin comments in `vp migrate`**: when the migration removes the `plugins` property, a comment above it stays above the next property.
- **`runInit` structure**: `runInit` mixes the policy, the file system, and the messages across five branches, and has unit tests only for its parts. A pure plan (input: whether the schema existed, whether the project is a client app, the schema, and the types file state; output: the actions and the messages) would let unit tests cover each branch. No test runs the real `varlock codegen` against the generated-file marker.
- **Schema restore edges**: the restore leaves what `varlock init` wrote next to the schema, such as the `!.env.schema` line in `.gitignore` (and `bunfig.toml` in a Bun project). varlock cannot parse a schema that starts with a UTF-8 byte order mark, which some Windows editors write, so the restore error could name it (an upstream ask). On a schema that varlock cannot parse, its agent notes tell an agent to delete `.env.example` and the values of other env files before the Vite+ error says to ignore them. Capturing the output of `varlock init` on an existing schema, and printing it only when the schema stays, would drop those notes.
- **Ignore pattern edges**: `ignoresFile` does not model that a `!` pattern cannot include a file again below an ignored directory, or that trailing spaces are dropped. In both cases `init` adds a pattern that the config does not need. It also counts `types//env.d.ts` and a bare `!` as ignoring the file, which the formatter does not, so `init` leaves out a pattern that is needed. Both are degenerate patterns.
- **Range warning edges**: `>=1.25.0 <2.0.0` warns while `>=1.25.0 <2` does not, `npm:` aliases are not checked, and `*` warns while `latest` does not.
- **Shared config edits**: `dotenv/config-edit.ts` serves `vp dotenv init` and `vp migrate`. It belongs next to `migration/ast-utils.ts`, whose `objectProperty` overlaps its `propertyValues`.
- **Composition**: the tagged thenable entries, `claimResolution`, and the follower groups handle configs that compose several `defineConfig` calls. With one schema per process, they may reduce to the process-wide owner. The `vp build` and `vp test` fixtures make this refactor safer.

## Open questions

1. **`vp pack` / tsdown**: should library builds get the same schema loading (replacing `--env-file`)? Depends on an upstream tsdown integration or a small Vite+-owned shim.
2. **`vp check` default** (resolved): the dotenv step runs only checks that read no values (section 4), so it can be on whenever a schema exists. Value validation stays in `vp dotenv check`.
3. **Mode mapping** (follow-up): Phase 1 does not map the Vite mode to the varlock environment (see "Environment selection" in section 3). The proposed change belongs in `@varlock/vite-integration`: pass Vite's `mode` as the `--env` fallback, as the Next.js integration does with the Next.js environment.
4. **`vpx --env-file`**: deprecate in favor of `vp dotenv exec --` once Phase 1 lands, or keep both indefinitely?
5. **Monorepos**: varlock's `loadPath` is cwd-based, and Phase 1 allows one schema root per `vp` process (a second schema in the same `vp test` run fails, and a package config without `root` does not load the package schema when `vp test` runs at the workspace root). How schema files compose across workspace packages (one root schema with `@import` vs per-package schemas run separately) needs a worked example before the docs ship. Per-package schemas in one run would need an upstream integration that keeps state per root.
6. **Reclaiming the `env` name**: `env` is the most accurate name for this feature, and users will ask why `vp env` does not manage `.env` files. A future major release could rename runtime management to `vp runtime` (or fold it into `vp toolchain`, which has its own RFC) and make `vp env` the dotenv family, with `vp dotenv` kept as an alias. This is a breaking change and is out of scope here, but the `vp dotenv` surface should avoid any design that would make such a rename harder.
7. **Upstream asks** (issues to file with varlock, not patches):
   - Pass Vite's `mode` to `varlock load` as the `--env` fallback (open question 3).
   - A programmatic or environment control for console redaction, so Vite+ can choose a default under `vp test`.
   - Injected-env reuse for `varlock scan`, so the build-output scan does not resolve secrets a second time.
   - Keep sensitive values out of Vite's client env in the integration itself, instead of the Vite+ filter.
   - A minimum value length for redaction and `varlock scan`. Neither has one, so a short sensitive value such as `HOST=localhost` masks Vite's own "Local: http://localhost" line and gives false positives in the build-output scan.
   - Leave the source maps out of the published `varlock` package. They are about 3.2 MB of its 5.4 MB, and every project with a schema installs it.
   - Closed as no longer needed with the project's own varlock: an option for `varlock init` to skip the dependency install ([varlock#1330](https://github.com/dmno-dev/varlock/issues/1330)), since `vp dotenv init` puts varlock in `dependencies` first, and an option for `@generateTsTypes` to augment another module ([varlock#1329](https://github.com/dmno-dev/varlock/issues/1329)), since code imports `ENV` from `varlock/env`.
   - Resolved: the first dev restart kept stale values when the root differed from the working directory ([varlock#1261](https://github.com/dmno-dev/varlock/issues/1261)). `@varlock/vite-integration` 1.5.6 fixes it, so Vite+ no longer loads the schema root right after the import.
   - Keep the validity of an adopted graph in the integration (`adoptAutoLoadedEnv()` sets the config valid even when the graph has errors), and take the integration's copy of `process.env` from varlock's pre-injection env (`getPreInjectionProcessEnv()` in `varlock/env`) instead of `process.env` at import. Then a load before the import, such as `varlock/auto-load` in a config file, would not change what later loads see.
   - A way to list the files that `varlock codegen` writes, such as a dry run, so that Vite+ does not read the types decorators itself.
   - `varlock init` replaces a `.env.schema` that it cannot parse with a new one. It should stop with the parse error instead.
   - Parse a schema that starts with a UTF-8 byte order mark, in `varlock init` and `varlock load`.
   - A side-effect-free import of `@varlock/vite-integration`, with the first `varlock load` deferred to the `config` hook, where the final root is known. Vite+ could then always add the integration and gate it with `apply` on the final root, which removes the command-line root limitation.
8. **Generated types** (resolved): with a direct `varlock` dependency, `@generateTsTypes` augments `varlock/env`, which TypeScript resolves from the project, so Vite+ needs no type generator of its own. `vp dotenv init` adds `importMetaEnv=none`, so `import.meta.env` keeps Vite's own types.

## Rejected alternatives

- **`vp env` subcommands** (`vp env check`): collides with runtime management, both in dispatch and in user mental model.
- **Inline varlock itself as a devDependency** (the `lint-staged` pattern): breaks the shared-copy requirement between plugin and runtime `ENV`, and breaks native optional dependencies. Vite+ inlines only the Vite integration, whose `varlock` imports stay external.
- **varlock as a runtime dependency of `vite-plus`, without a project dependency** (the first Phase 1 prototype): under pnpm, the integration could not find the CLI or resolve the imports of its SSR code, so Vite+ needed a `PATH` change for the import, a resolve plugin, and `noExternal` for server environments. Types needed a `vite-plus/dotenv` re-export and a Vite+ varlock plugin (`@plugin(vite-plus)`, `@generateVitePlusTypes`), and `vp dotenv init` had to keep `varlock init` from adding the dependency. A production server still needed varlock for `varlock run`, and a schema with `@plugin(vite-plus)` needed `vite-plus` there too, so projects often ended up with two varlock copies.
- **Ship the standalone varlock binary**: duplicates distribution and bypasses the managed Node runtime for no capability gain.
- **Vite+-owned schema format**: env-spec is tool-agnostic, has editor support (VS Code extension), an ecosystem of secret-manager plugins, and an upstream community. Owning a format would buy control and cost compatibility.
- **Rust parser port**: see section 7.
