---
name: bump-vite-task
description: Bump vite-task git dependency to the prebuilt tag of the latest main commit. Use when you need to update the vite-task git-dependency crates (vt, fspy, vt_pty_terminal_test, and friends; the authoritative set lives in Cargo.toml) in vite-plus.
allowed-tools: Read, Grep, Glob, Edit, Bash, Agent, WebFetch
---

# Bump vite-task to Latest Main

Update the vite-task git dependency in `Cargo.toml` to the `prebuilt-<commit>` tag of the latest commit on the vite-task main branch, fix any breaking changes, and create a PR.

vite-task's `fspy` and `vt` build prebuilt files through Cargo artifact dependencies, which need nightly Cargo's `-Z bindeps`. A `prebuilt-<commit>` tag points at a commit on top of `<commit>` without them, whose build scripts download those files from the tag's GitHub Release, so vite-plus depends on vite-task by tag rather than by `rev`.

## Steps

### 1. Get current and target commits

- Read `Cargo.toml` and find the current `tag = "prebuilt-<old-hash>"` for any vite-task git dependency; enumerate the full set with `grep 'voidzero-dev/vite-task' Cargo.toml` instead of trusting a hardcoded list. They all share the same tag.
- Get the latest commit hash on vite-task's main branch:
  ```bash
  git ls-remote https://github.com/voidzero-dev/vite-task.git refs/heads/main
  ```

### 2. Make sure the target commit has a prebuilt tag

- Check whether the tag exists:
  ```bash
  git ls-remote https://github.com/voidzero-dev/vite-task.git refs/tags/prebuilt-<new-hash>
  ```
- If it prints nothing, trigger vite-task's `Prebuilt tag` workflow (`.github/workflows/prebuilt.yml`) from its main branch (it needs write access to vite-task) and watch the run it prints until it passes (about 10 minutes):
  ```bash
  gh workflow run prebuilt.yml --repo voidzero-dev/vite-task --ref main -f commit=<new-hash>
  gh run watch <run-id> --repo voidzero-dev/vite-task --exit-status
  ```
- The run builds the prebuilt files, checks them with stable Rust on every supported target, pushes the tag, and publishes its GitHub Release. If it fails, report the failing job instead of bumping; a failed run can leave a draft Release that must be deleted before a rerun. The workflow rejects commits older than `a83ab014`, which can't be tagged.

### 3. Update Cargo.toml

- Replace the version of **every** vite-task git dependency in `Cargo.toml` with `tag = "prebuilt-<new-hash>"`. The set of crates sharing the vite-task tag changes over time; the grep from step 1 is the authoritative list, so update every entry it returns.
- The commented `[patch."https://github.com/voidzero-dev/vite-task.git"]` section near the bottom of `Cargo.toml` mirrors the same crates for local vite-task development; keep it in sync when crates are added or removed (a plain tag bump does not touch it).

### 4. Ensure upstream dependencies are cloned

- `cargo check` requires the `./rolldown`, `./vite`, and `./oxc-node` directories to exist (many workspace path dependencies point to `./rolldown/crates/...`).
- Locally, clone them using the commit hashes from `packages/tools/.upstream-versions.json`, then run `node packages/tools/src/patch-oxc-node.ts` and `node packages/tools/src/vendored-vitest.ts` as `.github/actions/clone` does. Without the oxc-node patch, Cargo adds a second `oxc` version to `Cargo.lock`.
- CI handles this automatically via the `.github/actions/clone` action.

### 5. Verify compilation

- Run `cargo check` to ensure the new vite-task compiles without errors.
- If Cargo reports that a vite-task crate requires a newer Rust (vite-task's workspace `rust-version`) than `rust-toolchain.toml` pins, raise the pinned stable version to at least that version in the same PR, then run `just lint`: a newer Clippy can report new findings.
- If there are compilation errors, these are **breaking changes** from vite-task. Fix them in the vite-plus codebase (the consuming side), not in vite-task.
- Common breaking changes include: renamed functions/methods, changed function signatures, new required fields in structs, removed public APIs.

### 6. Run tests

- Run `cargo test -p vp_command -p vp_error -p vp_pm_cli -p vp_js_runtime -p vp_migration -p vp_shared -p vp_static_config -p vite-plus-cli -p vp_global_cli` to run the vite-plus crate tests.
- Note: Some tests require network access (e.g., `vp_pm_cli::package_manager` tests, `vp_global_cli::commands::env` tests). These may fail in sandboxed environments. Verify they also fail on the main branch before dismissing them.
- Note: `cargo test -p vt` will NOT work because vt is a git dependency, not a workspace member.
- The PTY snapshot suite (`crates/vp_cli_snapshots`) is excluded from `just test`; it is covered in step 7.

### 7. Update snapshot tests

vite-task changes often affect CLI output, which means snapshot tests need updating. Common output changes:

- **Status icons**: e.g., cache hit/miss indicators may change
- **New CLI options**: e.g., new flags added to `vp run` that show up in help output
- **Cache behavior messages**: e.g., new summary lines about cache status
- **Task output formatting**: e.g., step numbering, separator lines

**PTY snapshot suite (`crates/vp_cli_snapshots`):**

- A bump can break it two ways: runner compilation (it consumes vite-task's `vt_pty_terminal_test`, `vt_pty_terminal_test_client`, and `vt_snapshot_test` crates directly, so their API changes surface here; fix in the runner) and recorded CLI output.
- Update output locally with real assertions: `UPDATE_SNAPSHOTS=1 just snapshot-test`, then review the `.md` diffs like code. Without a built `packages/cli/dist`, run the global flavor only: `VP_SNAP_SKIP_FLAVORS=local UPDATE_SNAPSHOTS=1 just snapshot-test`.
- Windows runs in the `CLI snapshot test (Windows)` CI job via a cross-compiled nextest archive; snapshots are OS-shared, so a Windows-only diff there means a redaction gap, not a re-record.
- Reference: `crates/vp_cli_snapshots/tests/cli_snapshots/README.md`.

### 8. Review changelog and update docs

- Fetch the vite-task `CHANGELOG.md` diff between old and new commits to see what changed:
  ```
  https://raw.githubusercontent.com/voidzero-dev/vite-task/<new-hash>/CHANGELOG.md
  ```
- Review each changelog entry and determine if it affects user-facing behavior: new CLI options, changed defaults, new config fields, removed features, etc.
- The changelog contains links to the corresponding vite-task PRs. For complex changes, check the PR description and code diff (especially any docs changes in the PR) to understand the full scope of the change.
- If user-facing changes are found, update the relevant docs in `docs/` (e.g., `docs/guide/`, `docs/config/`).
- Common doc updates include:
  - **New CLI flags/options**: Update the relevant config doc (e.g., `docs/config/run.md`, `docs/config/build.md`)
  - **New features or commands**: Add or update the relevant guide page (e.g., `docs/guide/cache.md`)
  - **Changed defaults or behavior**: Update any docs that describe the old behavior
  - **Removed/deprecated options**: Remove or mark as deprecated in the relevant docs
- If no user-facing changes are found, skip this step.
- Docs also link to files in the vite-task repo, such as the JSON Schemas for `vp run --json`, by permalinks that carry the full vite-task commit hash. Find them with `grep -rn 'github.com/voidzero-dev/vite-task/blob/' docs/`, replace the old hash with the new full hash, and check that each linked path still exists at the new commit (for example `gh api "repos/voidzero-dev/vite-task/contents/<path>?ref=<new-hash>" --silent`). If a file moved or its content changed in a way the docs describe, update the link target or the surrounding text too.

### 9. Create the PR

- Commit message: `chore: bump vite-task to <short-hash>`
- PR title: `chore: bump vite-task to <short-hash>`
- PR body: Link to vite-task CHANGELOG.md diff between old and new commits:
  ```
  https://github.com/voidzero-dev/vite-task/compare/<old-hash>...<new-hash>#diff-06572a96a58dc510037d5efa622f9bec8519bc1beab13c9f251e97e657a9d4ed
  ```

### 10. Verify CI

After creating the PR, automatically watch CI without asking the user first. Ensure the `done` check passes. Key checks to monitor:

- **Lint**: Clippy and format checks
- **Test** (Linux, Mac, Windows): Rust unit tests
- **CLI snapshot test** (Linux, Mac, Windows): the PTY snapshot suite - most likely to fail on a vite-task bump (runner compiles against vite-task crates AND asserts CLI output)
- **Run task**: Task runner integration tests
- **Security Analysis**: Fix any `cargo deny` advisories. It runs only when `Cargo.lock` changes, so a green `main` does not mean the lockfile is clean.

The only **required** status check for merging is `done`, which aggregates the other checks (excluding Security Analysis).

## Notes

- Building the full CLI locally (`pnpm bootstrap-cli`) requires the rolldown Node.js package to be built first, which is complex. Prefer the global-only snapshot command above or CI when no local CLI build is available.
- `Cargo.lock` is automatically updated by cargo when you change the revision in `Cargo.toml`.
