# Vite+

Vite+ is the web toolchain behind `vp`: Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, Vite Task, runtime and package-manager workflows, and project creation/migration.

For changes to the guidance shipped to user projects, use `packages/cli/AGENTS.template.md` and `packages/cli/src/utils/agent.ts`. Leave those files unchanged for root-guide tasks.

Keep the generated instructions concise and version-independent. Assume the project already uses Vite+ and focus on everyday development. Put installation, migration, upgrade, troubleshooting, and feature-specific guidance in bundled docs, CLI help, or diagnostics. Every addition consumes context even in unrelated agent sessions.

## Context by Task

- **CLI routing**: `packages/cli/src/bin.ts` dispatches JS commands; `packages/cli/binding/src/lib.rs` and `packages/cli/binding/src/cli/mod.rs` handle local NAPI commands. Global routing starts at `crates/vp_global_cli/src/main.rs` and `crates/vp_global_cli/src/cli.rs`. Compare global and local paths for routing bugs.
- **Package managers and runtimes**: use `crates/vp_pm_cli/` and `crates/vp_js_runtime/`. The Windows shim trampoline lives in `crates/vp_trampoline/`.
- **Config loading**: compare the [static extractor](crates/vp_static_config/README.md) with the JS fallback in `packages/cli/src/resolve-vite-config.ts`.
- **Migration**: follow the [migrator instructions](packages/cli/src/migration/migrator/README.md) when changing `vp migrate`; use [migration rules](docs/guide/migrate-rules.md) for expected behavior.
- **Bundled tools and exports**: use [CLI bundling](packages/cli/BUNDLING.md) and [core bundling](packages/core/BUNDLING.md). Test resolution starts at `packages/cli/src/resolve-test.ts`; `packages/cli/build.ts` generates test API shims.
- **Testing a local build in a project**: follow [CONTRIBUTING.md](CONTRIBUTING.md) for linking and installation. For `vp migrate` / `vp create`, use the local registry in `packages/tools/src/local-npm-registry.ts`, which also serves PTY fixtures and ecosystem tests.
- **Product documentation**: start at `README.md` and the VitePress site in `docs/guide/` and `docs/config/`.
- **Setup and build commands**: use `CONTRIBUTING.md`, `justfile`, and `package.json`. Start with `just init` for initial setup. Repository lint, format, and test configuration lives in `vite.config.ts`; TypeScript settings live in `tsconfig.json`.

## Repository Constraints

- The `vite-plus` package (`packages/cli`) and the global `vp` CLI (`crates/vp_global_cli`) work independently: projects can install `vite-plus` without the global CLI, and the global CLI can run without a local `vite-plus`. Before fixing an issue, identify which part owns the behavior and keep the fix inside that boundary. When developing `vite-plus`, do not assume the global `vp` is installed.
- Distinguish built-ins from tasks: `vp test` executes upstream Vitest; `vp run test` executes a script or configured task named `test`. `vpr` is shorthand for `vp run`. Inspect command surfaces with `vp help` / `vp <command> --help`, and bundled versions with `vp --version`.
- Keep task configuration under `run` in `vite.config.ts`; do not introduce `vite-task.json`. Existing `package.json` scripts are `vp run` targets without caching by default. Use `run.tasks` for explicit command configuration, default caching, dependencies, or input/environment tracking. A task name must occur in only one of these files. See the [run guide](docs/guide/run.md) and [run configuration](docs/config/run.md).
- Keep public test imports on `vite-plus/test*`, which wraps upstream `vitest` and `@vitest/browser*`. Do not recreate `packages/test` or `@voidzero-dev/vite-plus-test`.
- Vite Task crates are git dependencies in `Cargo.toml`; there is no local `crates/vt`. Do not run `cargo test -p vt` here.
- Use `vp_shared::VpDirs` for Vite+ directory roots. See `crates/vp_shared/src/dirs.rs` and `crates/vp_shared/src/dirs/resolution.rs`. Call sites must not construct category paths or read `VP_HOME` or `XDG_*` directly.
- Define new `VP_*` environment variables as constants in `crates/vp_shared/src/env_vars.rs`, and follow its "Adding a new variable" note to decide whether `vp run` should pass the variable to cached tasks.
- Follow [`.clippy.toml`](.clippy.toml) for Rust restrictions and replacements. Use `crates/vp_shared/src/output.rs` for user-facing output; command output that can be piped must use `print_and_flush` or another broken-pipe-safe helper instead of `print!` or `println!`. Enable `clippy::print_stdout` in migrated modules so CI prevents direct stdout macros from returning. Use `crates/vp_shared/src/env_config.rs` for test-scoped environment configuration. See `crates/vp_command/src/lib.rs` for `vt_path` usage.
- For TypeScript CLI output, use `packages/cli/src/utils/terminal.ts` and match the surrounding command style.
- Before printing advice that the result of a command does not need, ask `vp_shared::OptionalNote` (`shouldPrintTip` in TypeScript). It holds the rules for terminals, CI, git hooks, tasks, and quiet output. Do not check them in the code of one note.
- Keep changes scoped to the task and leave unrelated tracked and untracked files alone. Prefer source references over duplicated instructions in this guide.

## Checks and Tests

Prefer local fixtures or mock servers for tests that depend on external services. Use real network requests only when they are necessary to verify the behavior under test, and explain that need in the test. Reuse existing test infrastructure, preserve behavioral coverage, and keep mutable state isolated between cases.

For product behavior changes, find nearby tests before editing and add or update coverage in the same area.

For repository automation and test-support scripts (for example, `.github/scripts/`), do not add unit tests unless the user explicitly requests them. Validate changes with focused script runs and existing checks instead.

Choose checks for the changed layer:

For local CLI installation, use a fresh absolute temporary `VP_HOME` and set `VP_SELF_SETUP_NO_MODIFY_PATH=1`. Keep installation, checks, and `PATH` changes inside one subshell; remove the temporary installation on exit. Follow the [isolated installation procedure](CONTRIBUTING.md#isolated-cli-installation). Test shell setup through the snapshot runner's isolated homes.

The `node`, `npm`, `pnpm`, and `vp` commands on `PATH` can be shims of an installed Vite+. A shim that gets a new `VP_HOME` can run first-use setup for that root and write the shell profiles. Before ordinary commands, unset a stale temporary `VP_HOME` that the shell inherited from an earlier test. In an isolated installation, keep the fresh `VP_HOME` in the same subshell until installation and checks finish: `VP_HOME` selects the installation directory, and without it `pnpm bootstrap-cli` installs the local build into the developer's real installation. Each time you set a temporary `VP_HOME`, also set `VP_SELF_SETUP_NO_MODIFY_PATH=1`, which stops the shell profile writes. In Rust tests, spawn tools from `PATH` inside `EnvConfig::with_path_tools`. See [stale `VP_HOME` and shell profiles](CONTRIBUTING.md#stale-vp_home-and-shell-profiles) for the cause and the repair.

| Change                         | Validation                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Documentation / agent guidance | Verify referenced paths, commands, and links; `git diff --check -- <files>`                                                        |
| TypeScript / JS CLI            | `vp check`, `pnpm test:unit`, and focused package tests                                                                            |
| Rust CLI / crates              | `just check`, `just test`, `just lint`                                                                                             |
| CLI output / interactions      | Focused tests and `just snapshot-test <filter>`; review snapshot diffs                                                             |
| Global CLI                     | `pnpm bootstrap-cli` and `vp --version` for installed end-to-end checks; `just snapshot-test-global <filter>` for global snapshots |
| Release / build                | `just build`                                                                                                                       |
| Full pre-merge check           | `pnpm bootstrap-cli && pnpm test && git status`                                                                                    |

Validate `vp check`, lint, format, and type-check changes end-to-end: bundled-tool routing can hide config drift. Use `vp check --fix` only when you intend to apply formatting or lint fixes. Documentation-only changes need no unrelated test suites.

### CLI Snapshots

Write new CLI tests, including interactive flows, in `crates/vp_cli_snapshots/tests/cli_snapshots/fixtures/`. Keep related cases together when they share a starting project. Read the [snapshot runner instructions](crates/vp_cli_snapshots/tests/cli_snapshots/README.md) before adding cases; they define `snapshots.toml`, CLI flavors, `vpt` helpers, and prompt milestones. See [the RFC](rfcs/interactive-snapshot-tests.md) for design rationale.

- Steps are argv arrays without an implicit shell. Use `vpt` helpers instead of coreutils for portable file operations.
- For package-manager cases, prefer the runner's local registry, [shared registry fixtures](crates/vp_cli_snapshots/tests/cli_snapshots/registry/README.md), and response cache over new public-registry requests. Keep package-manager caches isolated per case, and refresh recorded fixtures only through the explicit maintenance command.
- For changes to network use or scheduling, compare request counts and elapsed time with the same cases, worker count, and initial cache state. Do not remove assertions or share mutable case state to improve speed.
- Local-flavor cases require a fresh `packages/cli/dist`. Use `just snapshot-test-global <filter>` when no JS build is available.
- For intended snapshot changes, run `UPDATE_SNAPSHOTS=1 just snapshot-test <filter>`. Review and commit the recorded `.md` files with the fixture; mismatches fail the run and produce `.md.new` files.

## Pull Requests

Prefer [stacked PRs](CONTRIBUTING.md#submitting-pull-requests) for changes that build on each other. For branches in this repository, use the `gh-stack` extension or GitHub.com. We recommend [forkstack](https://forkstack.dev/) for stacks from forks.
