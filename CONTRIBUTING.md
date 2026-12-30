# Contributing Guide

## Initial Setup

You'll need the following tools installed on your system:

- Node.js (version specified in [`.node-version`](.node-version))
- pnpm (version specified in the `packageManager` field of [`package.json`](package.json))
- Just
- CMake
- Rust and Cargo
- cargo-binstall

The root `.node-version` also supplies the Node.js version used to install the global CLI's JavaScript dependencies.
The dependency-upgrade workflow keeps this shared development, CI, and installer pin on Node.js 24.

If you haven't installed Node.js and pnpm, we recommend using Vite+ to manage them. See [environment management](https://viteplus.dev/guide/env) for details.

### macOS / Linux

If you haven't installed Node.js and pnpm, we recommend installing them with Vite+:

```bash
curl -fsSL https://vite.plus | VP_NODE_MANAGER=yes VP_PM_MANAGER=yes bash
```

After installing Vite+, restart your terminal to activate the `node` and `pnpm` shims.

You'll also need Just and CMake:

```bash
brew install just cmake
```

Install Rust & Cargo using rustup:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
cargo install cargo-binstall
```

Initial setup to install dependencies for Vite+:

```bash
just init
```

### Nix (optional)

If you use [Nix](https://nixos.org/) with flakes enabled, you can use the dev shell defined in [`flake.nix`](flake.nix) instead of installing the tools above manually:

```bash
nix develop
just init
```

Known limitation: on NixOS, the browser-mode cases of `just snapshot-test` do not run because the Chromium binary downloaded by `playwright install` cannot start without its system libraries. These cases are covered by CI; every other check works in the dev shell.

### Windows

If you haven't installed Node.js and pnpm, we recommend installing them with Vite+:

```powershell
$env:VP_NODE_MANAGER = "yes"
$env:VP_PM_MANAGER = "yes"
irm https://viteplus.dev/install.ps1 | iex
```

After installing Vite+, restart your terminal to activate the `node` and `pnpm` shims.

You'll also need Just and CMake. You can install them using [winget](https://learn.microsoft.com/en-us/windows/package-manager/):

```powershell
winget install Casey.Just Kitware.CMake
```

Install Rust & Cargo from [rustup.rs](https://rustup.rs/), then install `cargo-binstall`:

```powershell
cargo install cargo-binstall
```

Initial setup to install dependencies for Vite+:

```powershell
just init
```

**Note:** Run commands in PowerShell or Windows Terminal. Some commands may require elevated permissions.

## Build Vite+ and upstream dependencies

To create a release build of Vite+ and all upstream dependencies, run:

```bash
just build
```

## Git Hooks (optional)

Pre-commit checks are opt-in. Run `vp config` after a build to install the hook dispatcher; each commit then runs `vp staged` on staged files. `vp staged` loads its config from `vite.config.ts` and needs the built JS packages, so build first. Opt out with `vp hooks disable`, or skip one run with `VP_GIT_HOOKS=0`. If husky was active in your clone before, run `git config --unset core.hooksPath` once first.

## Install the Vite+ Global CLI from source code

```bash
pnpm bootstrap-cli
vp --version
```

This builds all packages, compiles the Rust `vp` binary, and installs the CLI. The location depends on your platform and on any existing installation. See [`VP_HOME`](docs/guide/global-cli.md#vp_home) for the default directories.

To switch back to a release version, use `vp upgrade --force` (`current` points to `local-dev-*` but the binary version may still match the release, so `--force` is needed)

```bash
vp upgrade --force
```

### Isolated CLI installation

For temporary local validation, use a separate installation and disable persistent shell/PATH changes. This applies to `pnpm bootstrap-cli`, `pnpm bootstrap-cli:ci`, and `pnpm install-global-cli`. `VP_HOME` alone and `CI=true` do not prevent shell profile changes.

Apply the required build environment first. Run the installation and its checks in one subshell:

```sh
(
  set -e
  test_vp_home="$(mktemp -d)"
  trap 'rm -rf -- "$test_vp_home"' EXIT
  export VP_HOME="$test_vp_home"
  export VP_SELF_SETUP_NO_MODIFY_PATH=1
  pnpm bootstrap-cli
  export PATH="$VP_HOME/bin:$PATH"
  vp --version
  # Run further checks that use this installation here.
)
```

### Stale `VP_HOME` and shell profiles

The `node`, `npm`, `pnpm`, and `vp` commands on `PATH` can be shims of your installed Vite+. An installation that a package manager owns, such as Homebrew, runs first-use setup for each new root. If such a shim starts with a temporary `VP_HOME`, setup installs into that root and adds a `# Vite+ bin` block to your shell profiles. The block sources `<VP_HOME>/env`, which exports `VP_HOME`, so each new shell starts with that stale value.

`.cargo/config.toml` sets `VP_SELF_SETUP_NO_MODIFY_PATH=1` for the tests that cargo starts, and Rust tests spawn tools from `PATH` inside `EnvConfig::with_path_tools`. Outside cargo, set `VP_SELF_SETUP_NO_MODIFY_PATH=1` each time you set a temporary `VP_HOME`. `VP_SELF_SETUP_NO_MODIFY_PATH` stops shell profile writes, and `VP_HOME` selects the installation directory, so keep both set for the full [isolated installation](#isolated-cli-installation).

To repair a machine:

1. Run `unset VP_HOME` in the current shell.
2. Find the blocks in the Zsh and Bash profiles:

   ```sh
   grep -s -n -A1 '# Vite+ bin' "${ZDOTDIR:-$HOME}/.zshenv" "${ZDOTDIR:-$HOME}/.zshrc" ~/.bash_profile ~/.bashrc ~/.profile
   ```

3. Delete each block whose `env` path is in a temporary directory. Keep the block of your real installation.
4. Fish and Nushell each have one snippet file. Open `${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/vite-plus.fish`, and `vite-plus.nu` in the directory that `nu -c '$nu.vendor-autoload-dirs | last'` prints. Point them at the `env.fish` and `env.nu` of your real installation.

Setup reads `ZDOTDIR` and `XDG_CONFIG_HOME` only when they hold absolute paths.

## Validate the local build against a real project

Automated tests don't cover everything. Complex flows such as prompts, pickers, and scaffolding are also worth validating by running your work-in-progress CLI inside a real Vite+ project.

First, understand how `vp` picks which `vite-plus` to run: for JS-backed commands (such as `vp create`), the global `vp` binary resolves `vite-plus` from the project's `node_modules` first and only falls back to the global installation. If your test project has `vite-plus` installed from npm, `pnpm bootstrap-cli` alone will not make it run your local code.

Build the local CLI package after each change:

```bash
pnpm -F vite-plus build      # TypeScript + native NAPI binding
pnpm -F vite-plus build-ts   # faster, when only TypeScript changed
```

### `pnpm link` the local package

Link your checkout into the test project. The global `vp` then delegates to the project-local CLI, and re-entrant `vp` sub-commands (for example `vp create` running `vp install` and `vp fmt` after scaffolding) resolve back to the same linked checkout:

```bash
cd /path/to/test-project
pnpm link /path/to/vite-plus/packages/cli

vp create   # now runs your local checkout
```

Verify the link with `ls -l node_modules/vite-plus` (it should be a symlink into your checkout). Notes:

- pnpm records the link as a `vite-plus: link:...` override (in `pnpm-workspace.yaml` for workspace projects, otherwise under `pnpm.overrides` in `package.json`), so it survives later installs. Don't commit that override in the test project.
- `pnpm link` may also add a `packageManager` field to the test project's `package.json`; revert it if unwanted.
- Undo with `pnpm unlink vite-plus`, or remove the override and run `pnpm install`.

### Test `vp migrate` / `vp create` through a local npm registry

`pnpm link` swaps the code inside an existing project, but `vp migrate` and `vp create` pin the exact CLI version and then _install_ it. Use the local npm registry to make your built checkout available to these commands.

```bash
pnpm build   # the served packages are built artifacts; rebuild after JS changes

# One-shot: wrap any command (from the project you want to migrate)
cd /path/to/test-project
node /path/to/vite-plus/packages/tools/src/local-npm-registry.ts --pack -- vp migrate --no-interactive
node /path/to/vite-plus/packages/tools/src/local-npm-registry.ts --pack -- vp create vite:application --no-interactive

# Or keep a server running for repeated commands (from the vite-plus checkout)
pnpm local-registry --pack --serve
# copy the printed `export ...` lines into the shell where you run vp
```

`pnpm local-registry:ps` lists any registry processes still running; `pnpm local-registry:kill` stops them all and removes their leftover temp caches. See the [tool documentation](packages/tools/README.md#local-npm-registry) for implementation details and test integration.

The core package has its own version, which encodes the bundled Vite version (see [Core Version](packages/core/BUNDLING.md#core-version)). Between releases, `packages/core/package.json` can hold a version that npm does not have yet, for example after a bundled Vite upgrade. A locally built `vp create` or `vp migrate` without the local registry then writes a `vite` alias that npm cannot install. Use the local registry, which serves the packed core at that version.

### Global CLI (Rust) changes

`pnpm link` only swaps the JS side; the `vp` binary on `PATH` (and the Rust-backed commands it handles directly, such as package-manager commands) is still the installed binary. For changes to the Rust global CLI (`crates/`), follow [the source installation steps](#install-the-vite-global-cli-from-source-code), and combine with `pnpm link` when the change spans both layers.

## Workflow for build and test

You can run this command to build, test and check if there are any snapshot changes:

```bash
pnpm bootstrap-cli && pnpm test && git status
```

## CLI Snapshot Tests (PTY runner)

CLI output and interactive flows (prompts, pickers, keystrokes, ctrl-c) are tested with the PTY snapshot suite in `crates/vp_cli_snapshots/`. Every step runs in a real pseudo-terminal; snapshots are Markdown files compared with real pass/fail semantics. **Write new CLI tests here**, one fixture directory per scenario with a `snapshots.toml` declaring the cases.

```bash
# Build vp and run the whole suite
just snapshot-test

# Filter by trial name substring
just snapshot-test create

# Record or accept snapshot changes, then review the .md diffs like code
UPDATE_SNAPSHOTS=1 just snapshot-test create
```

The full case/step/interaction reference (including the `vpt` helper tool and milestone conventions for interactive tests) lives in `crates/vp_cli_snapshots/tests/cli_snapshots/README.md`; the design rationale is in `rfcs/interactive-snapshot-tests.md`.

## Submitting Pull Requests

Keep pull requests small and focused. Submit independent changes as separate PRs.

If one change depends on another, you can submit both for review before the first PR merges. Create each branch from the previous one and submit the PRs as a stack.

- If all branches are in this repository, use [GitHub's native stacked PRs](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-stacked-pull-requests) on GitHub.com or with `gh stack`.
- If you're working from a fork, we recommend [forkstack](https://forkstack.dev/). It opens each PR against `main` and adds a comment with the merge order and a link to just that PR's changes. See the [forkstack contributor guide](https://forkstack.dev/docs/contributing) to get started.

## Pull upstream dependencies

> [!NOTE]
>
> Sync upstream dependencies only when an ["upgrade upstream dependencies"](https://github.com/voidzero-dev/vite-plus/pulls?q=is%3Apr+feat%28deps%29%3A+upgrade+upstream+dependencies+merged) pull request is merged, or when you change a pin in `packages/tools/.upstream-versions.json`.

To sync upstream dependencies such as Rolldown and Vite to their pinned commits, run:

```bash
pnpm tool sync-remote
just build
```

## macOS Performance Tip

If you are using macOS, add your terminal app (Ghostty, iTerm2, Terminal, …) to the approved "Developer Tools" apps in the Privacy panel of System Settings and restart your terminal app. Your Rust builds will be about ~30% faster.
