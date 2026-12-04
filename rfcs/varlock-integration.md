# RFC: Varlock Integration - Schema-Validated `.env` Files for Vite+

## Summary

This RFC proposes first-class `.env` support for Vite+ through [varlock](https://github.com/dmno-dev/varlock). Varlock replaces plain dotenv loading with a git-committed `.env.schema` file, validation, type generation, secret redaction, and leak prevention. Vite+ bundles varlock the same way it bundles Oxlint or Vitest, exposes it as a new `vp dotenv` command family, and injects its Vite plugin automatically when a project has a `.env.schema` file.

The integration ships in three phases. Phase 1 bundles the tool and wires the Vite/Vitest plugin. Phase 2 adds scaffolding in `vp create` and `vp migrate`, plus secret scanning in the git-hooks flow. Phase 3 connects varlock-resolved env to `vp run` task caching.

## Background

### What varlock provides

Varlock (MIT, TypeScript, built with tsdown, zero runtime dependencies) is built on **@env-spec**, a DSL that attaches schema metadata to `.env` files through JSDoc-style comments:

```env-spec
# @defaultSensitive=inferFromPrefix('VITE_') @plugin(vite-plus) @generateVitePlusTypes(path='env.d.ts', importMetaEnv=none)
# @currentEnv=$APP_ENV
# ---

# @public @type=enum(development, staging, production, test)
APP_ENV=fallback(viteMode(), development)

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
- Bundling varlock's secret-manager plugins (1Password, AWS, Vault, ...). Projects install those themselves, and the bundled varlock loads them as it does upstream.
- A Vite+ credential proxy or any security boundary stronger than varlock's own guardrails.

## Design

### 1. Bundling and distribution

Ship `varlock` and `@varlock/vite-integration` as **runtime dependencies** of `@voidzero-dev/vite-plus` (not inlined devDependencies), for three reasons:

1. User code imports `varlock/env` at runtime, and generated `env.d.ts` types reference the package.
2. The package carries platform-specific `optionalDependencies` (native helpers), which inlining would break.
3. The Vite plugin and the runtime `ENV` object must resolve to the **same copy** of varlock.

Mechanics:

- Add both packages to the catalog and to `packages/cli/package.json` dependencies, pinned to exact versions that move together: the plugin parses the output of the varlock CLI it runs. Declare varlock in `packages/cli/toolchain.config.json` and `versionExportIds`, so `vp --version`, `vp toolchain`, and `vite-plus/versions` report the bundled version.
- Re-export the runtime entry as **`vite-plus/dotenv`**, mirroring the `vite-plus/test*` pattern. The name matches `vp dotenv`. `vite-plus/env` would suggest a link to `vp env`, which manages runtimes. User code imports `import { ENV } from 'vite-plus/dotenv'`. Under the `node` export condition, the entry also loads the schema for a config file (see "Config-time `ENV`" in section 3). A small resolve plugin (section 3) sends `varlock` and `varlock/*` imports to the bundled copy, so varlock's generated types and docs examples also work unchanged.
- The CLI command (section 2) runs the bundled package's own `bin` script with the current Node runtime. The standalone Bun-compiled varlock binary is not used: it would add a second distribution channel and bypass the runtime that `vp` already manages.
- varlock telemetry is opt-out (PostHog). Vite+ sets `VARLOCK_TELEMETRY_DISABLED=1` when it runs varlock, unless the user set the variable.
- Node floor: varlock requires Node >= 22.3 and its Vite integration Node >= 22. The `vite-plus` package already requires `^22.18.0 || ^24.11.0 || >=26.0.0`, so no extra runtime check is necessary.

### 2. CLI surface: `vp dotenv`

A new command family named **`vp dotenv`**. Naming rationale: `vp env` is taken by runtime management, `vp secrets` undersells the feature (schema and validation apply to non-secret config too), and `dotenv` names exactly the file family the command manages. Subcommand names follow the Vite+ vocabulary rather than varlock's: `check` validates like `vp check`, `exec` runs a command in an environment like `vp exec`, and `print` is separate from `check` so plaintext secrets only ever leave one command, behind an explicit `--reveal` flag.

The command that runs another command is `vp dotenv exec`, not `vp dotenv run` after varlock's `varlock run`. `vp run` is the task runner, and a task command often contains this command (`command: 'vp dotenv exec -- node seed.ts'`), so a second `run` with another meaning would appear next to it. Vite+ already uses `exec` for one command in a prepared environment: `vp exec` runs a binary from `node_modules/.bin`, and `vp env exec` runs a command with a chosen Node.js or package manager. The cost is a name that differs from `varlock run`, which Vite+ accepts because it names commands by what they do, not by the upstream tool.

| Command                        | Runs                                                              | Behavior                                                                                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dotenv init`               | `varlock init`, or `varlock init --agent` with `--no-interactive` | Scaffold `.env.schema` from existing `.env` files and code, add the `.gitignore` exception when needed, pick a type-generation decorator.                                                                                                                                 |
| `vp dotenv check`              | `varlock load --format json --agent`                              | Validate schema plus local values. Discard stdout and print a `pass:` line. varlock reports errors on stderr. This is the CI entry point. Fails, like every subcommand that loads the config, when the directory has no schema.                                           |
| `vp dotenv print`              | `varlock load --format json --agent`                              | Vite+ renders the redacted JSON as `env`, `json`, or `shell`. varlock rejects `--agent` with `env` and `shell`, so Vite+ does the rendering.                                                                                                                              |
| `vp dotenv print --reveal`     | `varlock load --format <format>`                                  | Plaintext output in varlock's own format.                                                                                                                                                                                                                                 |
| `vp dotenv explain [KEY]`      | `varlock explain KEY`, or `varlock load` without a key            | `varlock explain` requires a key. The pretty `load` output is the all-items view, and it masks sensitive values.                                                                                                                                                          |
| `vp dotenv scan`               | `varlock scan`                                                    | Find plaintext secrets in files, staged changes, or build output. `--install-hook` is not exposed: Vite+ owns hooks.                                                                                                                                                      |
| `vp dotenv exec -- <cmd>`      | `varlock run -- <cmd>`                                            | Inject resolved env into a subprocess with stdout redaction. `varlock run` has no `--env` option, so the environment comes from `@currentEnv`.                                                                                                                            |
| `vp dotenv encrypt`            | `varlock encrypt [--file <file>]`                                 | Encrypt a value from stdin or a prompt into `varlock("local:...")`, or the sensitive plaintext values of a file, with a key stored on the device. It needs no schema without `--file`. The terminal stays attached for the prompts.                                       |
| `vp dotenv lock`               | `varlock lock`                                                    | End the biometric session of local encryption. It needs no schema, and reports when the key has no biometric support.                                                                                                                                                     |
| `vp dotenv keychain [args...]` | `varlock keychain [args...]`                                      | Manage the macOS Keychain items that `keychain()` reads (`set`, `import`, `fix-access`, `list`). macOS only. Every argument, `--help` included, goes to varlock unchanged, so Vite+ does not declare the subcommands and options again and does not follow their changes. |

`vp dotenv check`, `print`, `explain`, `scan`, and `exec` take `--mode <name>`, which sets `VP_VITE_MODE` for the varlock process, so `viteMode()` in the schema returns the same mode as in `vp build --mode <name>` (see "Environment selection" in section 3).

`varlock init` always installs `varlock` into `dependencies` unless that key exists, and no flag skips the step. `vp dotenv init` wraps it unchanged and afterwards reminds the user to keep that dependency at the bundled version. The direct dependency is useful: TypeScript resolves the generated `varlock/env` augmentation from the project, and pnpm and npm share one copy when the versions match. An upstream option to skip the install is listed under open questions.

Implementation follows the `hooks` and `staged` template:

- A clap grammar in `packages/cli/binding/src/js_command_args/commands/dotenv.rs` with a NAPI `parseDotenvArgs`, per `rfcs/napi-clap-cli-args.md`.
- A branch in `packages/cli/src/bin.ts` that lazy-imports `./dotenv/bin.js`, and a tsdown entry `'dotenv/bin'`.
- A `Commands::Dotenv` variant in `crates/vp_global_cli/src/cli.rs` delegating through `commands/delegate.rs`, with `disable_help_flag` and trailing var args.
- A help row in the "Develop" section, plus `skip_clap_unified_help`.
- Output through `packages/cli/src/utils/terminal.ts`.

The wrapper stays thin: it resolves the bundled varlock, maps Vite+ conventions (project root, current Node, telemetry off), and forwards everything else. Power users can run `vpx varlock <args>` for upstream commands Vite+ does not surface (encryption, plugins, proxy).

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
  },
});
```

Facts about `@varlock/vite-integration` 1.5.6 that shape the injection:

- **Import has side effects.** The module runs `varlock load --format json-full --compact` through the CLI as soon as it is imported, in the working directory, unless `varlock/auto-load` already resolved the env there. It adopts that graph as valid, because `varlock/auto-load` exits the process on an invalid env. Vite+ adds the plugins as a `Promise<PluginOption[]>` and imports the integration only when a schema is present, or earlier when a config file reads `ENV`. When the Vite root differs from the working directory, the integration's `config` hook loads again from the root, and a successful load clears the earlier error before the build-exit check, so the final load uses the root. The extra load can still print a stale error when the working directory has its own invalid schema.
- **Dev restarts reload only changed env.** On a dev restart, the `config` hook loads again only when an env file changed or was created, or when the last load failed. Remote values (secret managers, `exec()`) refresh only when the dev server starts again.
- **It finds the CLI through `node_modules/.bin`, then `PATH`.** The search starts at the project root and stops at the first `.git` directory. Under pnpm, a dependency of `vite-plus` gets no link there, so the integration would fail with "Unable to find varlock executable". pnpm does link the bins of a package's own dependencies into `<package>/node_modules/.bin`, so Vite+ prepends `vite-plus/node_modules/.bin` to `PATH` for the import. The integration copies `process.env` at import and passes that copy to every CLI call, so Vite+ restores `PATH` (and its telemetry default) right after the import, and the change does not reach other child processes. npm and Bun hoist the link to the project's `node_modules/.bin`, which the integration finds itself.
- **Its generated SSR code imports `varlock/*` from the user's project.** A pnpm project cannot resolve that when only `vite-plus` depends on varlock. A `vite-plus:dotenv-resolve` plugin (`enforce: 'pre'`, filtered on `varlock`, `varlock/*`, and `vite-plus/dotenv`) re-resolves these imports with `vite-plus/package.json` as the importer, and resolves `vite-plus/dotenv` to `varlock/env`, so each environment has one varlock runtime. Server environments externalize dependencies, and Vite's `fetchModule` then resolves the bare id again from the original importer, which skips `resolveId`. The plugin therefore marks `varlock` as `noExternal` for every non-client environment (`configEnvironment`), so the runtime is bundled and the server output does not import varlock at run time.
- **No options for redaction or build-output scanning.** Console patching follows the schema's `@redact` settings, read by the varlock runtime; no environment variable or plugin option controls it. The integration has no `generateBundle` or `writeBundle` hook, so it does not scan build output.

Rules:

- **Composed configs**: each `defineConfig` call adds one dotenv entry: a tagged thenable that starts the integration import only when Vite awaits it. `defineConfig` drops the entries of the configs it wraps before it decides, so `defineConfig(defineConfig(a))` keeps one entry, and `defineConfig(mergeConfig(defineConfig(base), { dotenv: { schema: false } }))` never starts the import. A plain `mergeConfig(defineConfig(a), defineConfig(b))` export has no outer `defineConfig`, so it can carry two entries, and Vite awaits both before `apply`. For that case every plugin in a group gets an `apply` gate: Vite passes one `ConfigEnv` object to every `apply` call in a resolution, so the first group claims the resolution and later groups with the same schema root stay out. A later group with a different schema root, as when `app` overrides `root`, fails the resolution instead of silently using the first schema. The gate also reads `dotenv` from the merged config that `apply` receives, so `dotenv.schema: false` and `dotenv.scanBuildOutput: false` still turn the plugins off, but the import has already run.
- **Schema only in the final root**: `defineConfig` runs before Vite applies a root given on the command line (`vp build app`), and the integration cannot be imported speculatively because its import runs `varlock load`. With `'auto'`, a schema that exists only in that root is therefore not loaded; this is documented. A warning would need a plugin in every Vite+ config, which changes the fixed set of four injected plugins for an edge case, so Vite+ does not add one. With `dotenv.schema: true` and no schema found, Vite+ adds a `vite-plus:dotenv-require-schema` plugin. In `configResolved` it fails, and when the final root has a schema, the error names it and the command-line root as the cause. It is not a promise, so a merged `dotenv.schema: false` still disables it.
- **Client env filter**: varlock writes every resolved value into `process.env`, sensitive ones included, and Vite's `loadEnv` copies each `process.env` key with an env prefix (`VITE_`) into `config.env`, which becomes `import.meta.env` in the browser. A `vite-plus:dotenv-client-env` plugin removes the keys that varlock treats as sensitive from `config.env` in `configResolved`, after the integration's load. varlock treats a key as sensitive when the schema marks it or `@defaultSensitive` makes it sensitive, and also when an env file sets it without a declaration in the schema, whatever `@defaultSensitive` says. The warning therefore tells users to declare public `VITE_*` variables in the schema. The define plugin, the dev client env module, and the dev HTML transform read `config.env` later, so they never see the removed keys. The build-time HTML plugin copies `config.env` when it is created, earlier; the client build-output scan covers that path.
- **Build-output scan**: a `vite-plus:dotenv-scan-build-output` plugin runs `varlock scan --include-ignored <outDir>` in `writeBundle`, for client environments only (server bundles may embed resolved env in varlock's `resolved-env` mode). A non-zero exit fails the build; the message separates a spawn error and a signal from a scan result. `dotenv.scanBuildOutput: false` turns it off. `varlock scan` resolves the schema again in its own process, because varlock reuses an injected env only for `run` and `auto-load`.
- **Static extractor**: `crates/vp_static_config` is unchanged. It never reads `.env` files today and continues not to.
- **Environment selection**: varlock picks `.env.[env]` files from the variable that `@currentEnv` names. Without `@currentEnv`, only its `--env` CLI option selects them, and the integration does not pass it. Vite still reads `.env.[mode]`, but the values that varlock injects into `process.env` win in `loadEnv`. So without help, `vp build` ignores `.env.production`, which plain Vite loads.
  - The local CLI's subcommand resolver sets `VP_VITE_MODE` for `vp dev`, `vp build`, `vp preview`, and `vp test` (also when a `vp run` task runs them): the last `--mode` value (or Vite's `-m`), or else the default mode of the command (`development`, `production`, `test`). It replaces an inherited value. `vp run` passes it to cached tasks, because the arguments in the cache key decide it. Every varlock load in the Vite process then sees it: the config-time load, the integration's copy of `process.env`, the build-output scan, and Vitest workers.
  - The vite-plus varlock plugin registers the resolver function `viteMode()`, which returns `VP_VITE_MODE`, or nothing outside these commands. A schema follows the mode with `APP_ENV=fallback(viteMode(), development)`, and `vp dotenv init` writes that item with `@currentEnv=$APP_ENV` when the schema has neither. The mode is the lowest-priority source: the process environment, env files, and earlier `fallback()` arguments win, so a CI or platform value and a developer's `.env.local` keep working. `vp build` and `vp build --mode production` load the same files.
  - The `vite-plus:dotenv-validation` plugin warns in `configResolved` when the resolved `@currentEnv` value differs from the mode: for a mode other than the default of the command, and for the default mode when `.env.[mode]` or `.env.[mode].local` exists and the user did not set the variable in the environment (varlock's `getPreInjectionProcessEnv()`). The text depends on the schema: add `@currentEnv` and `viteMode()`, use `viteMode()`, or name what takes priority over it. A schema at `varlock.loadPath` is not read, so it gets no warning.
  - Rejected: setting the `@currentEnv` variable itself from the mode. A process environment value overrides every file and schema expression in varlock, so it would replace a developer's `.env.local` choice and a value that the schema derives from the platform, and a preview deployment that runs `vp build` would get production values. Mapping only an explicit `--mode` avoids that, but then `vp build` and `vp build --mode production` behave differently. A schema item that reads `$VP_VITE_MODE` was also rejected: varlock rejects a reference to an undeclared key, so every schema would need an extra item, which then appears in `ENV` and its types.
- **`envDir`**: the integration ignores Vite's `envDir` and warns. Users keep schema files elsewhere with `varlock.loadPath` in `package.json`, which both the CLI and the integration read. `dotenv.schema` therefore has no path form.
- **Vitest**: `vp test` loads the same root config, so the schema loads there too. Vitest resolves its config with `command: 'serve'`, and for `serve` the integration only installs a dev-server error page instead of exiting. A `vite-plus:dotenv-validation` plugin therefore fails the run (and `vp preview`, which Vite also resolves as `serve`, with `isPreview`, and which never calls the integration's `configureServer` error page) in `configResolved`, after the integration's `config` hook has loaded the schema, when the integration's exported load state (`varlockLastError`, or `errors` in `varlockLoadedEnv`) reports a failure. It detects Vitest through the `__vitest__` environment, so `vp dev` keeps the error page. `configureVitest` would not work: Vitest calls it for runnable projects only, not for a root config that only lists file-based projects. Vite+ passes `rootDir`, the root where `defineConfig` detected the schema, to the integration. Its `config` hook reloads only when `rootDir ?? config.root` differs from the loaded root, so Vitest projects that change `root` (inline projects, or file-based projects whose root Vitest sets in a `config` hook) keep the loaded env, the `ENV` transforms, and the init code. One process can hold one schema root: the integration keeps its loaded env in module state, and varlock's runtime env lives in `process.env` and on `globalThis`. A process-wide record on `globalThis` keeps the schema root that owns the integration. A config evaluated again for the same schema root (a dev restart, or Vitest loading the parent config for an inline project) passes, and a config with a different schema root fails the resolution instead of mixing values. Independent Vitest projects (`defineProject` files, and inline projects with `extends: false` or `extends: <file>`) get their own Vite server without the root plugins. Each gets a follower entry instead: when Vite awaits it, it installs the resolver, the integration's transforms (with the same `rootDir`), and the client env filter for the claimed schema, while validation and the build-output scan stay with the root. An inline project learns the schema from the root config that declares it; a `defineProject` file is loaded after the root config claimed its schema, so it uses the process-wide owner. A project without a known schema gets no follower, so its plugin list does not change. Redaction behaves as the schema configures it; a test-specific default would need an upstream control.
- **`vp pack` (tsdown)**: out of scope for Phase 1. tsdown keeps its `--env-file` flags.

What users get with zero config beyond the schema file: validated env on every dev/build/preview/test, `ENV.xxx` build-time inlining without the `VITE_` prefix, client build-output leak scanning, and generated types.

### 4. Secret scanning and git hooks

- `vp dotenv scan` wraps `varlock scan` (section 2).
- **`vp staged` / git hooks**: when a project has `.env.schema`, the hook flow installed by `vp create` (`installGitHooks`) adds `varlock scan --staged` as a pre-commit step. Existing projects opt in through the same hooks configuration.
- **`vp check`**: add `dotenv` as a check step that runs `vp dotenv check` plus `vp dotenv scan`, active only when `.env.schema` exists. This keeps "the one command CI runs" accurate.
- Client build-output scanning runs in `vp build` (section 3), so bundled client secrets are caught even without hooks.

### 5. `vp create` and `vp migrate`

**`vp create`**:

- Fix `DOTENV_GITIGNORE_LINES` to add `!.env.schema` (`packages/cli/src/create/utils.ts:222`). This change ships unconditionally and first: without it, a scaffolded schema silently disappears from git.
- Add an opt-in prompt ("Set up a typed .env schema?") alongside the existing agents/editors/hooks prompts. On yes: write a starter `.env.schema` with `@generateTsTypes` enabled, add `env.d.ts` to `tsconfig.json` include, and extend the generated agent instructions (`writeAgentInstructions`) with one rule: _read `.env.schema` for env structure, never read `.env` or `.env.local`_. This is the "AI-safe" half of the feature and a genuine differentiator for Vite+ projects.

**`vp migrate`**:

- Add `varlock` to `KNOWN_RUNNER_WRAPPERS` so existing `varlock run --` wrappers in scripts are recognized and preserved (inner command rewritten, wrapper kept).
- Migrator module `varlock.ts` in `packages/cli/src/migration/migrator/` moves an existing varlock Vite setup to Vite+: it removes `varlockVitePlugin()` without options from the Vite config (and an emptied `plugins` property), switches `@generateTsTypes(...)` to `@plugin(vite-plus) @generateVitePlusTypes(...)` with the same options, and removes `@varlock/vite-integration` and `varlock` when nothing else uses them. It keeps `@defaultSensitive` and `@currentEnv`, so the project loads the same values. It asks in interactive mode (default yes), migrates in non-interactive mode, and runs with `--full` on a project that already uses Vite+. Imports from `varlock/env` stay, because server code that Vite does not bundle would then need `vite-plus` at run time.
- New migrator module `env-schema.ts` in `packages/cli/src/migration/migrator/`: detect `.env.example`, `dotenv`/`dotenvx` dependencies, or `VITE_`-prefixed usage, and offer to generate `.env.schema` through varlock's init logic, with `@defaultSensitive=inferFromPrefix('VITE_')` as the compatibility default so behavior does not change silently. `dotenv -e` script wrappers are reported in the migration summary with a suggested `vp dotenv exec --` replacement, but are not rewritten automatically in the first release.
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
- Rust only passes the Vite mode (`VP_VITE_MODE`), which it reads from the command line of the subcommand that it resolves. The JS resolver callbacks do not know the subcommand, so they cannot pick the default mode.

**Rejected alternative**: a Rust env-spec parser (a `vp_env_spec` crate) for the static-config fast path. The grammar is young and still moving (varlock is at 1.x with an open RFC), a second implementation would drift, and no hot path needs it: config extraction does not depend on env values, and `vp run` resolution happens once per invocation where Node startup is already paid. Revisit only if a future feature needs schema data before any JS runs.

### 8. Documentation

- New guide `docs/guide/dotenv.md` (schema workflow, sensitivity model, environments, agents) and reference `docs/config/dotenv.md` (the `dotenv` config key, task `dotenv` option).
- `docs/guide/run.md` and `docs/guide/cache.md` gain a short "env schemas" cross-reference.
- The bundled varlock version joins the version table maintained by the upstream-dependency docs sync.

## Rollout

| Phase | Scope                                                                                                                                                                                                                           | Risk                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1     | Bundle varlock + plugin, `vite-plus/dotenv` re-export, `vp dotenv init/check/print/explain/scan/exec/encrypt/lock/keychain`, auto plugin injection for dev/build/preview/test, client build-output scan, `.gitignore` fix, docs | Low: additive, inert without `.env.schema` |
| 2     | `vp create` prompt + agent guidance, `vp migrate` module + wrapper recognition, git-hook scan step, `vp check` step                                                                                                             | Low-medium: touches scaffolding flows      |
| 3     | `vp run` task injection + sensitive-value fingerprinting, tsdown/`vp pack` integration decision                                                                                                                                 | Medium: cache format and NAPI surface      |

Phase 1 ships as an experimental feature: the user docs (the Env Files guide, the `dotenv` config reference, the varlock migration rules, and the README command lists) say so, and commands, options, and the schema setup that `vp dotenv init` writes may change before it is stable.

Every phase is inert for projects without a `.env.schema` file. Existing dotenv behavior (Vite's `loadEnv`, `VITE_` prefix) is untouched until a project adopts the schema, and `@defaultSensitive=inferFromPrefix('VITE_')` gives a no-behavior-change adoption path.

## Risks and mitigations

- **Upstream velocity.** Varlock is pre-2.0 and the env-spec RFC is open. Mitigation: pin both packages to exact versions, cover the `vp dotenv` surface and plugin injection with CLI snapshot fixtures, and route upgrades through the existing upstream-bump flow.
- **Coupling to integration internals.** The `PATH` and resolve workarounds depend on how the integration finds the CLI and what its SSR code imports. Mitigation: snapshot fixtures for a pnpm project, and the upstream asks below, which would remove both workarounds.
- **Console/stream patching side effects.** Redaction patches global `console` and can patch `process.stdout.write`, also under `vp test`. Mitigation: the schema's `@redact` decorator turns it off; an upstream control would allow a Vite+ default for tests.
- **A second varlock version.** `varlock init` adds `varlock` to `dependencies`. When its version differs from the bundled one, the project gets two copies, and under npm the project's bin wins the integration's `.bin` search, so the CLI and the plugin can differ. Mitigation: `vp dotenv init` reminds the user to keep the bundled version; a future check could compare the versions.
- **Two sources of truth during adoption.** A project with both `.env.example` and `.env.schema` is confusing. `varlock init` offers to delete `.env.example` in interactive mode; the Phase 2 migrator does the same.
- **`envDir` users.** The integration ignores `envDir` and prints its own warning, which points to `varlock.loadPath`.
- **Snapshot-test flakiness.** `vp dotenv` fixtures must avoid network (no plugin installs) and keep caches isolated per case, per the snapshot-runner rules.
- **Agent skill shipped by varlock.** The `varlock` package publishes a `skills/` directory. pnpm 12 (checked with 12.11.2) asks for approval of agent skills from direct dependencies only: an install that resolves dependencies prints "Agent skills awaiting approval: varlock" and points to `pnpm approve`, and an install with an unchanged lockfile prints nothing. A project that depends only on `vite-plus` gets `varlock` as a transitive dependency and sees no prompt. A project that adds `varlock` itself, and this repository (`packages/cli` depends on it), see the prompt until they approve or deny the skill. `pnpm approve '!varlock'` writes `permissions: { varlock: { skills: false } }` to `pnpm-workspace.yaml`. The varlock migration in `vp migrate` removes a direct `varlock` dependency that the project no longer needs, which also removes the prompt.

## Open questions

1. **`vp pack` / tsdown**: should library builds get the same schema loading (replacing `--env-file`)? Depends on an upstream tsdown integration or a small Vite+-owned shim.
2. **`vp check` default**: should the dotenv step be on by default when a schema exists, or opt-in for one release first?
3. **Mode mapping** (resolved): Vite+ passes the mode to the schema as `viteMode()`, the lowest-priority default of the `@currentEnv` variable, instead of setting the variable (see "Environment selection" in section 3). `vp dotenv` commands take the same `--mode`, so CI can check the values of one mode, and `varlock run` without the mode uses the next `fallback()` value.
4. **`vpx --env-file`**: deprecate in favor of `vp dotenv exec --` once Phase 1 lands, or keep both indefinitely?
5. **Monorepos**: varlock's `loadPath` is cwd-based, and Phase 1 allows one schema root per `vp` process (a second schema in the same `vp test` run fails). How schema files compose across workspace packages (one root schema with `@import` vs per-package schemas run separately) needs a worked example before the docs ship. Per-package schemas in one run would need an upstream integration that keeps state per root.
6. **Reclaiming the `env` name**: `env` is the most accurate name for this feature, and users will ask why `vp env` does not manage `.env` files. A future major release could rename runtime management to `vp runtime` (or fold it into `vp toolchain`, which has its own RFC) and make `vp env` the dotenv family, with `vp dotenv` kept as an alias. This is a breaking change and is out of scope here, but the `vp dotenv` surface should avoid any design that would make such a rename harder.
7. **Upstream asks** (issues to file with varlock, not patches):
   - An option for `varlock init` to skip the dependency install, for toolchains that bundle varlock. Filed as [varlock#1330](https://github.com/dmno-dev/varlock/issues/1330). Until then, `vp dotenv init` writes the dependency first, so that `varlock init` skips its install, and then restores `package.json`.
   - An option for `@generateTsTypes` to set the module that the generated types augment, so they can target `vite-plus/dotenv` (see open question 8). Filed as [varlock#1329](https://github.com/dmno-dev/varlock/issues/1329). The Vite+ varlock plugin covers this for now.
   - `execSyncVarlock` could prefer the CLI script of its own package before the `.bin` search and `PATH`. That removes the Vite+ `PATH` workaround and the version-skew risk.
   - A way to resolve the integration's SSR imports from the integration's location, which removes the resolve plugin.
   - A programmatic or environment control for console redaction, so Vite+ can choose a default under `vp test`.
   - Injected-env reuse for `varlock scan`, so the build-output scan does not resolve secrets a second time.
   - Keep sensitive values out of Vite's client env in the integration itself, instead of the Vite+ filter.
   - Resolved: the first dev restart kept stale values when the root differed from the working directory ([varlock#1261](https://github.com/dmno-dev/varlock/issues/1261)). `@varlock/vite-integration` 1.5.6 fixes it, so Vite+ no longer loads the schema root right after the import.
   - Keep the validity of an adopted graph in the integration (`adoptAutoLoadedEnv()` sets the config valid even when the graph has errors), and take the integration's copy of `process.env` from varlock's pre-injection env (`getPreInjectionProcessEnv()` in `varlock/env`) instead of `process.env` at import. Then a load before the import, such as `varlock/auto-load` in a config file, would not change what later loads see.
   - A side-effect-free import of `@varlock/vite-integration`, with the first `varlock load` deferred to the `config` hook, where the final root is known. Vite+ could then always add the integration and gate it with `apply` on the final root, which removes the command-line root limitation.
8. **Generated types without a `varlock` dependency**: `@generateTsTypes` with the default `exposeEnv=global` augments the `varlock/env` module, which TypeScript resolves from the project. `ENV` gets its keys only from that augmentation, so without a direct `varlock` dependency every `ENV` property is a type error (TS2339 on the empty `TypedEnvSchema`). The generated file starts with `@ts-nocheck`, so the augmentation itself fails without an error.
   - Vite+ ships a varlock plugin in `vite-plus` (the `./plugin` export, which varlock requires) that registers `@generateVitePlusTypes` through the plugin API (`plugin.registerCodeGenerator`). The generator runs varlock's own `generateTsTypes` generator from `ctx.graph.codeGeneratorsRegistry` and adds the same augmentation for `vite-plus/dotenv`, or imports `ENV` from `vite-plus/dotenv` with `exposeEnv=local`. varlock writes the final file itself on every load, and leaves it alone when the text is the same.
   - TypeScript merges an augmentation of a module that only does `export * from 'varlock/env'` into varlock's own interfaces (checked with TypeScript 7.0.2 in a pnpm-like layout), so `vite-plus/dotenv` needs no change. The `varlock/env` block stays for code that imports from there.
   - The plugin is one CommonJS file. varlock runs `.cjs` plugins with its own `varlock/plugin-lib`, so the plugin works with whichever varlock copy loads it (checked with 1.24.0 and 1.25.0).
   - `vp dotenv init` writes `dependencies.varlock` before `varlock init` runs, so that `varlock init` skips its own `<package manager> add varlock`, then restores `package.json`. It then replaces the `@generateTsTypes(...)` that `varlock init` wrote with `@plugin(vite-plus) @generateVitePlusTypes(..., importMetaEnv=none)` and, in a project that serves or builds a client app with Vite (a `vp dev`, `vp build`, `vp preview`, or `vite` script, or an `index.html`), `@defaultSensitive=false` with `@defaultSensitive=inferFromPrefix('VITE_')`. In a project whose scripts run Vite or Vitest, it adds `@currentEnv=$APP_ENV` with `APP_ENV=fallback(viteMode(), development)` when the schema has no `@currentEnv`. A server without a client bundle keeps `@defaultSensitive=false`, because the prefix rule would make every variable sensitive. It then runs one load to write the types. It keeps the setup of a project that already depends on `varlock`, and runs `varlock init` unchanged in a project without `vite-plus` in `node_modules`.
   - The generator depends on the text of the built-in output (the `declare module 'varlock/env'` block). Without that block, it returns the output unchanged. A test runs the bundled varlock with the built plugin.
   - Rejected for this: post-processing the generated file after each load (varlock rewrites it on the next load, so every load writes twice, and a direct `varlock` command removes the change), and an ambient `declare module 'varlock/env'` bridge file (TypeScript prefers the ambient module over `node_modules`, also inside `vite-plus`, so the re-export becomes a cycle).

## Rejected alternatives

- **`vp env` subcommands** (`vp env check`): collides with runtime management, both in dispatch and in user mental model.
- **Inline varlock as a devDependency** (the `lint-staged` pattern): breaks the shared-copy requirement between plugin and runtime `ENV`, and breaks native optional dependencies.
- **Ship the standalone varlock binary**: duplicates distribution and bypasses the managed Node runtime for no capability gain.
- **Vite+-owned schema format**: env-spec is tool-agnostic, has editor support (VS Code extension), an ecosystem of secret-manager plugins, and an upstream community. Owning a format would buy control and cost compatibility.
- **Rust parser port**: see section 7.
