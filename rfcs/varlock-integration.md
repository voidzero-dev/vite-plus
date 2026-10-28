# RFC: Varlock Integration - Schema-Validated `.env` Files for Vite+

## Summary

This RFC proposes first-class `.env` support for Vite+ through [varlock](https://github.com/dmno-dev/varlock). Varlock replaces plain dotenv loading with a git-committed `.env.schema` file, validation, type generation, secret redaction, and leak prevention. Vite+ bundles varlock the same way it bundles Oxlint or Vitest, exposes it as a new `vp dotenv` command family, and injects its Vite plugin automatically when a project has a `.env.schema` file.

The integration ships in three phases. Phase 1 bundles the tool and wires the Vite/Vitest plugin. Phase 2 adds scaffolding in `vp create` and `vp migrate`, plus secret scanning in the git-hooks flow. Phase 3 connects varlock-resolved env to `vp run` task caching.

## Background

### What varlock provides

Varlock (MIT, TypeScript, built with tsdown, zero runtime dependencies) is built on **@env-spec**, a DSL that attaches schema metadata to `.env` files through JSDoc-style comments:

```env-spec
# @defaultSensitive=false @generateTsTypes(path='env.d.ts')
# @currentEnv=$APP_ENV
# ---

APP_ENV=enum(development, preview, production, test)

# @required @sensitive @type=string(startsWith=sk-)
STRIPE_SECRET_KEY=

# @type=port
API_PORT=3000

API_URL=http://localhost:${API_PORT}
```

The committed `.env.schema` replaces `.env.example` and stays authoritative: every load validates against it. Local `.env` / `.env.local` / `.env.<env>` files layer values on top.

Relevant capabilities:

- **CLI**: `init` (scaffold a schema from existing `.env` files), `load` (validate and print, with `--format json|env|shell`), `run -- <cmd>` (inject resolved env into a subprocess, with stdout redaction), `scan` (find plaintext secrets in files and build output, with `--staged` and git-hook install), `explain`, plus encryption and secret-manager plugin commands.
- **`@varlock/vite-integration`**: a Vite plugin that replaces Vite's own dotenv loading, inlines non-sensitive values as `ENV.xxx` at build time (no `VITE_` prefix needed), supports `%ENV.X%` in HTML, scans build output for leaked sensitive values, and patches `console` for redaction in dev/SSR.
- **Runtime API**: `import { ENV } from 'varlock/env'` with generated TypeScript types via `@generateTsTypes`.
- **Sensitivity is declared, not inferred from prefixes** (`@sensitive`, `@defaultSensitive`, or `@defaultSensitive=inferFromPrefix('VITE_')` for compatibility).

Constraints that shape this design:

- The parser (`@env-spec/parser`) and resolver are **JavaScript only**. No Rust implementation exists.
- The varlock package requires **Node >= 22.3**.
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

- Add both packages to `packages/cli/package.json` dependencies and declare varlock in `packages/cli/toolchain.config.json`, so `vp --version` reports the bundled version and the upstream-bump automation covers it.
- Re-export the runtime entry as **`vite-plus/env`** (and `vite-plus/env/auto-load`), mirroring the `vite-plus/test*` pattern. User code imports `import { ENV } from 'vite-plus/env'`. The injected Vite plugin aliases `varlock/env` to the bundled copy, so varlock's generated types and docs examples also work unchanged.
- The CLI command (section 2) executes the bundled JS package through the managed Node runtime. The standalone Bun-compiled varlock binary is not used: it would add a second distribution channel and bypass the runtime that `vp` already manages.
- Disable varlock's upstream telemetry when Vite+ invokes it, consistent with how Vite+ treats other bundled tools.
- Node floor: varlock requires Node >= 22.3. `vp` manages Node per project. The dotenv feature must fail with a clear message ("requires Node 22.3+, current project pins X") instead of a module crash when the pinned runtime is older.

### 2. CLI surface: `vp dotenv`

A new command family named **`vp dotenv`**. Naming rationale: `vp env` is taken by runtime management, `vp secrets` undersells the feature (schema and validation apply to non-secret config too), and `dotenv` names exactly the file family the command manages. Subcommand names follow the Vite+ vocabulary rather than varlock's: `check` validates like `vp check`, `exec` runs a command in an environment like `vp exec`, and `print` is separate from `check` so plaintext secrets only ever leave one command, behind an explicit `--reveal` flag.

| Command                   | Wraps              | Behavior                                                                                                                           |
| ------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `vp dotenv init`          | `varlock init`     | Scaffold `.env.schema` from existing `.env` files, add the `.gitignore` exception, offer type generation.                          |
| `vp dotenv check`         | `varlock load`     | Validate schema plus local values. No output on success, exit non-zero on errors. Never prints values. This is the CI entry point. |
| `vp dotenv print`         | `varlock printenv` | Print resolved values as `env`, `json`, or `shell`. Sensitive values are masked unless `--reveal` is passed.                       |
| `vp dotenv explain`       | `varlock explain`  | Pretty-print every item with type, source, and sensitivity, values masked.                                                         |
| `vp dotenv scan`          | `varlock scan`     | Find plaintext secrets in files, staged changes, or build output.                                                                  |
| `vp dotenv exec -- <cmd>` | `varlock run`      | Inject resolved env into a subprocess with stdout redaction.                                                                       |

Implementation follows the `staged` template exactly:

- A branch in `packages/cli/src/bin.ts` that lazy-imports `./dotenv/bin.js`.
- A tsdown entry `'dotenv/bin': './src/dotenv/bin.ts'` in `packages/cli/tsdown.config.ts`.
- A `Commands::Dotenv` variant in `crates/vp_global_cli/src/cli.rs` delegating through `commands/delegate.rs`, with `disable_help_flag` and trailing var args.
- Help rows in both `help.rs` files (section "Develop" or a new "Config" row), plus `skip_clap_unified_help`.
- Output through `packages/cli/src/utils/terminal.ts`, prompts through `@voidzero-dev/vite-plus-prompts`.

The wrapper stays thin: it resolves the bundled varlock, maps Vite+ conventions (project root, managed Node, telemetry off), and forwards everything else. `vp help dotenv` documents the mapping. Power users can always run `vpx varlock <args>` for upstream commands Vite+ does not surface (encryption, plugins, proxy).

### 3. Vite and Vitest integration

**Activation**: `defineConfig` injects `@varlock/vite-integration` through the existing `injectPluginIntoInlineConfig` path when both hold:

1. A `.env.schema` file exists at the project root (or at the configured path).
2. The project config does not disable it.

Config key, grouped under one Vite+ extension to keep the surface small:

```ts
export default defineConfig({
  dotenv: {
    schema: true, // default: auto (true when .env.schema exists)
    scanBuildOutput: true, // default: true when schema is active
  },
});
```

Rules:

- **Metadata-resolution guard**: the injection is skipped when `VP_RESOLVING_CONFIG_METADATA` is set, like every other built-in plugin. Schema errors must not break `vp run` config extraction.
- **Static extractor**: `crates/vp_static_config` is unchanged. It never reads `.env` files today and continues not to. The `dotenv` key is a plain literal in most configs, so the extractor can report it statically, which Phase 3 uses.
- **Mode mapping**: when the schema declares `@currentEnv` (e.g. `$APP_ENV`) and that variable is unset in the ambient environment, the integration derives it from Vite's `mode` (`development` for dev, `production` for build, `test` under Vitest). An explicit ambient value always wins. This gives upstream varlock semantics while keeping `vp build --mode staging` meaningful.
- **`envDir`**: the varlock plugin ignores Vite's `envDir` and warns. Vite+ surfaces that warning through its own output helper and documents `dotenv.schema: '<path>'` as the replacement.
- **Vitest**: the same injection applies to `vp test`, via the existing test-side plugin injection. Two test-specific defaults: console-patch redaction is **disabled under Vitest** by default (patched console methods would interfere with test reporters and snapshot output), and validation failures fail fast before the run starts. A `dotenv.redactInTests: true` escape hatch re-enables redaction.
- **`vp pack` (tsdown)**: out of scope for Phase 1. tsdown keeps its `--env-file` flags. A later phase can add an equivalent tsdown integration, tracked as an open question.

What users get with zero config beyond the schema file: validated env on every dev/build/test, `ENV.xxx` build-time inlining without the `VITE_` prefix, build-output leak scanning, and generated types.

### 4. Secret scanning and git hooks

- `vp dotenv scan` wraps `varlock scan` (section 2).
- **`vp staged` / git hooks**: when a project has `.env.schema`, the hook flow installed by `vp create` (`installGitHooks`) adds `varlock scan --staged` as a pre-commit step. Existing projects opt in through the same hooks configuration.
- **`vp check`**: add `dotenv` as a check step that runs `vp dotenv check` plus `vp dotenv scan`, active only when `.env.schema` exists. This keeps "the one command CI runs" accurate.
- Build-output scanning is already part of the Vite plugin (section 3), so bundled client secrets are caught at `vp build` time even without hooks.

### 5. `vp create` and `vp migrate`

**`vp create`**:

- Fix `DOTENV_GITIGNORE_LINES` to add `!.env.schema` (`packages/cli/src/create/utils.ts:222`). This change ships unconditionally and first: without it, a scaffolded schema silently disappears from git.
- Add an opt-in prompt ("Set up a typed .env schema?") alongside the existing agents/editors/hooks prompts. On yes: write a starter `.env.schema` with `@generateTsTypes` enabled, add `env.d.ts` to `tsconfig.json` include, and extend the generated agent instructions (`writeAgentInstructions`) with one rule: _read `.env.schema` for env structure, never read `.env` or `.env.local`_. This is the "AI-safe" half of the feature and a genuine differentiator for Vite+ projects.

**`vp migrate`**:

- Add `varlock` to `KNOWN_RUNNER_WRAPPERS` so existing `varlock run --` wrappers in scripts are recognized and preserved (inner command rewritten, wrapper kept).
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

**Rejected alternative**: a Rust env-spec parser (a `vp_env_spec` crate) for the static-config fast path. The grammar is young and still moving (varlock is at 1.x with an open RFC), a second implementation would drift, and no hot path needs it: config extraction does not depend on env values, and `vp run` resolution happens once per invocation where Node startup is already paid. Revisit only if a future feature needs schema data before any JS runs.

### 8. Documentation

- New guide `docs/guide/dotenv.md` (schema workflow, sensitivity model, environments, agents) and reference `docs/config/dotenv.md` (the `dotenv` config key, task `dotenv` option).
- `docs/guide/run.md` and `docs/guide/cache.md` gain a short "env schemas" cross-reference.
- The bundled varlock version joins the version table maintained by the upstream-dependency docs sync.

## Rollout

| Phase | Scope                                                                                                                                                         | Risk                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1     | Bundle varlock + plugin, `vite-plus/env` re-export, `vp dotenv init/check/explain/scan/run`, auto plugin injection for dev/build/test, `.gitignore` fix, docs | Low: additive, inert without `.env.schema` |
| 2     | `vp create` prompt + agent guidance, `vp migrate` module + wrapper recognition, git-hook scan step, `vp check` step                                           | Low-medium: touches scaffolding flows      |
| 3     | `vp run` task injection + sensitive-value fingerprinting, tsdown/`vp pack` integration decision                                                               | Medium: cache format and NAPI surface      |

Every phase is inert for projects without a `.env.schema` file. Existing dotenv behavior (Vite's `loadEnv`, `VITE_` prefix) is untouched until a project adopts the schema, and `@defaultSensitive=inferFromPrefix('VITE_')` gives a no-behavior-change adoption path.

## Risks and mitigations

- **Upstream velocity.** Varlock is pre-2.0 and the env-spec RFC is open. Mitigation: pin the version in `toolchain.config.json`, cover the `vp dotenv` surface and plugin injection with CLI snapshot fixtures, and route upgrades through the existing upstream-bump flow.
- **Node >= 22.3 floor.** Projects pinned to older Node get a clear actionable error from `vp dotenv` and from plugin injection, not a crash (section 1).
- **Console/stream patching side effects.** Redaction patches global `console` and can patch `process.stdout.write`. Mitigation: disabled under Vitest by default, and the `dotenv` config key can disable redaction while keeping validation.
- **Two sources of truth during adoption.** A project with both `.env.example` and `.env.schema` is confusing. `vp dotenv init` and the migrator offer to delete `.env.example` after generating the schema, and `vp dotenv check` warns when both exist.
- **`envDir` users.** The varlock plugin ignores `envDir`. The injection detects a configured `envDir` and surfaces a migration hint before the upstream warning fires.
- **Snapshot-test flakiness.** `vp dotenv` fixtures must avoid network (no plugin installs) and keep caches isolated per case, per the snapshot-runner rules.

## Open questions

1. **`vp pack` / tsdown**: should library builds get the same schema loading (replacing `--env-file`)? Depends on an upstream tsdown integration or a small Vite+-owned shim.
2. **`vp check` default**: should the dotenv step be on by default when a schema exists, or opt-in for one release first?
3. **Mode mapping details**: exact precedence between `--mode`, `APP_ENV`, and `@currentEnv` for preview environments (e.g. `vite preview`).
4. **`vpx --env-file`**: deprecate in favor of `vp dotenv exec --` once Phase 1 lands, or keep both indefinitely?
5. **Monorepos**: varlock's `loadPath` is cwd-based. How schema files compose across workspace packages (one root schema with `@import` vs per-package schemas) needs a worked example before the docs ship.
6. **Reclaiming the `env` name**: `env` is the most accurate name for this feature, and users will ask why `vp env` does not manage `.env` files. A future major release could rename runtime management to `vp runtime` (or fold it into `vp toolchain`, which has its own RFC) and make `vp env` the dotenv family, with `vp dotenv` kept as an alias. This is a breaking change and is out of scope here, but the `vp dotenv` surface should avoid any design that would make such a rename harder.

## Rejected alternatives

- **`vp env` subcommands** (`vp env check`): collides with runtime management, both in dispatch and in user mental model.
- **Inline varlock as a devDependency** (the `lint-staged` pattern): breaks the shared-copy requirement between plugin and runtime `ENV`, and breaks native optional dependencies.
- **Ship the standalone varlock binary**: duplicates distribution and bypasses the managed Node runtime for no capability gain.
- **Vite+-owned schema format**: env-spec is tool-agnostic, has editor support (VS Code extension), an ecosystem of secret-manager plugins, and an upstream community. Owning a format would buy control and cost compatibility.
- **Rust parser port**: see section 7.
