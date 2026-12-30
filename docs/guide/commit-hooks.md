# Commit Hooks

Use `vp hooks` to manage the Git hook dispatcher, `vp config` for project setup (hooks + agent integration), and `vp staged` to run checks on staged files.

## Overview

Vite+ supports commit hooks and staged-file checks without additional tooling.

Use:

- `vp hooks enable` / `disable` / `status` to manage the generated hook dispatcher
- `vp config` to install the dispatcher (when not disabled) and update agent integration
- `vp staged` to run checks against the files currently staged in Git

If you use [`vp create`](/guide/create) or [`vp migrate`](/guide/migrate), Vite+ prompts you to set this up for your project automatically. When neither `prepare` nor `postinstall` already runs `vp config`, it adds `vp config || true` to `postinstall` in private Yarn 2+ projects and `vp config` to `prepare` otherwise.

### Quick start

```bash
# Install or refresh the dispatcher
vp hooks enable

# Check what is active in this clone
vp hooks status

# Turn hooks off in this clone (survives dependency installs)
vp hooks disable

# Turn them back on
vp hooks enable
```

## Commands

### `vp hooks`

Manage the Vite+ Git hook dispatcher for the current repository:

```bash
vp hooks enable
vp hooks enable --hooks-dir .custom-hooks
vp hooks disable
vp hooks status
```

| Command   | Behavior                                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enable`  | Install or refresh the generated dispatcher under `<hooks-dir>/_` and set `core.hooksPath`. Clears a previous disable preference.                                                                                  |
| `disable` | Tear down the dispatcher (unset `core.hooksPath` when it points at Vite+, remove `<hooks-dir>/_`) and **persist** the disable decision in local git config so `vp config` / lifecycle scripts do not reinstall it. |
| `status`  | Show preference, `core.hooksPath`, dispatcher presence, and project-owned hook scripts.                                                                                                                            |

By default, project hooks live in `.vite-hooks`. Pass `--hooks-dir` to use another subdirectory. After the first successful enable, the directory is remembered in local git config for later `enable` / `disable` / `status` / `vp config` calls in this clone.

`status` reports preference as:

- `not set` — no disable preference and no prior enable in this clone
- `enabled` — enable has run (or the dispatcher is currently owned)
- `disabled (local)` — after `vp hooks disable`

Check the `Dispatcher` and `core.hooksPath` lines to see whether hooks are actually active.

`disable` / `enable` do **not** delete project-owned hook scripts (for example `.vite-hooks/pre-commit`), the `staged` block in `vite.config.ts`, or lifecycle scripts that call `vp config`.

Supported project hooks under `.vite-hooks/` include `pre-commit`, `commit-msg`, `prepare-commit-msg`, `post-commit`, `pre-push`, `pre-merge-commit`, `pre-rebase`, `post-checkout`, `post-merge`, and `post-rewrite`. Each hook script runs via `sh -e` with all Git hook arguments forwarded (`$1`, `"$@"`), so Husky v9 hooks such as `commit-msg` move over unchanged.

### `vp config`

`vp config` configures Vite+ for the current project. It installs the generated Git hook dispatcher (unless hooks were disabled with `vp hooks disable`) and can also handle related project integration such as agent setup. The hooks directory defaults to `.vite-hooks`, or the last directory used by `vp hooks` / `vp config` in this clone:

```bash
vp config
vp config --hooks-dir .vite-hooks
vp config --no-hooks
vp config --no-agent
```

Use `--no-hooks` when you want `vp config` to leave the Git hook dispatcher unchanged. Use `--no-agent` when you want it to skip updates to existing coding agent instruction files. You can pass both flags when you want `vp config` to skip both setup steps. After `vp hooks disable`, `vp config` skips reinstalling the dispatcher and points you at `vp hooks enable` instead of prompting again.

If `core.hooksPath` points to another hook directory, `vp config` skips dispatcher installation to preserve the existing setup. Run `vp hooks status` to inspect the current configuration.

After migrating from Husky, existing clones can retain a local `core.hooksPath` of `.husky` or `.husky/_`. `vp config` and `vp hooks enable` automatically replace this stale setting when all of these conditions are met:

- The old directory is missing or empty, or `core.hooksPath` is `.husky/_` and that directory has only unchanged files that Husky 9.1.3 to 9.1.7 generated. Husky ignores these files in Git, so they stay in existing clones after pulling a migration commit.
- No other files remain in `.husky/`.
- The Vite+ hooks directory contains a hook script.
- The repository and ancestor package manifests no longer declare Husky dependencies, configuration, or scripts.

If other old files remain, such as a hook script, a changed or renamed Husky file, or the files of an older Husky version, both commands preserve the configuration and report that the migrated Vite+ hooks are not running. `vp hooks enable --replace-husky` requires `husky` (dependencies, config, and scripts) to already be removed from `package.json` and at least one supported hook file to exist in `.vite-hooks/` — otherwise it skips without changing `core.hooksPath`. Once those prerequisites are met, explicitly switch this clone:

```bash
vp hooks enable --replace-husky
# If your migrated hooks use a custom directory:
vp hooks enable --replace-husky --hooks-dir .custom-hooks
```

The explicit option changes `core.hooksPath` and preserves the old files. **Hooks from the old directory no longer run after switching.** The replacement notice explains this change. Do not add `--replace-husky` to `prepare` or other lifecycle scripts; it is a one-time choice for the current clone.

Both automatic and explicit replacement preserve global and worktree-scoped hook settings and refuse unsafe paths. Replacement is skipped when multiple worktrees are registered, because local Git configuration is shared and another checkout may still use Husky. The branches of a clone share this configuration too. After the switch, a branch that still uses Husky runs no Husky hooks until an install on that branch runs Husky again. Environment opt-outs such as `VP_GIT_HOOKS=0` and `HUSKY=0` remain effective even with `--replace-husky`.

You can also set `VP_GIT_HOOKS=0` to disable hook installation from lifecycle scripts such as `prepare` or `postinstall`.

When Git is not installed, for example in an Alpine or `node:*-slim` container image, `vp config` prints `skip install (git command not found)`, skips the dispatcher, and exits 0, so a `prepare` script does not fail the install. `vp hooks enable`, `vp hooks disable`, and `vp hooks status` exit 1 there.

Project-owned hook scripts such as `.vite-hooks/pre-commit` should be committed to the repository. The generated dispatcher and shims under `.vite-hooks/_` are ignored and recreated by `vp config` or `vp hooks enable`. Neither command creates or modifies project hook scripts or staged-file configuration.

### `vp staged`

`vp staged` runs staged-file checks using the `staged` config from `vite.config.ts`. A native engine runs the checks. It accepts the same rules as `lint-staged` 17 and requires Git `2.32.0` or later on developer machines and CI runners.

Before tasks run, `vp staged` backs up the index and working tree to a private ref, `refs/staged-backup/<id>`, and hides the unstaged changes of partially staged files. After the tasks, it stages the changes they made to tracked files, including files outside the matched set such as generated files, and merges the unstaged changes back. When a task fails or you press Ctrl+C, it restores the original index and working tree. With `--fail-on-changes`, the task changes stay in the working tree for review instead, unless you also pass `--revert`. Rules run in parallel, like in `lint-staged`. Rules that match the same file and look like fixers, such as `vp fmt` and `eslint --fix`, take turns in declaration order, so that one does not overwrite the changes of another.

If the process is killed before it can restore the original state, the next `vp staged` puts the hidden changes back. When a file has changed since then, it leaves the file alone, keeps the backup, and prints how to compare and delete it. List the backups with `git for-each-ref refs/staged-backup/`.

To check the files of a Git range instead, pass `--diff`, for example `vp staged --diff=main...HEAD`. It makes no backup. A file that only has unstaged changes gets its fixes on disk, but is not staged.

To run it before each commit, add it to the project-owned pre-commit hook:

```bash
vp staged
vp staged --verbose
vp staged --fail-on-changes
```

```sh [.vite-hooks/pre-commit]
vp staged
```

Hooks run in the root of the Git repository. If the project root is a subfolder, such as `web/`, change to it first:

```sh [.vite-hooks/pre-commit]
cd web
vp staged
```

In a workspace where only `web/` defines `staged`, use `vp staged --cwd web` instead.

`vp staged` fails if the config has no `staged` rules, and then Git stops the commit. If your config sets `staged` only under a condition, such as `process.env.CHECK_STAGED ? { ... } : undefined`, check the same condition in the hook:

```sh [.vite-hooks/pre-commit]
if [ -n "$CHECK_STAGED" ]; then
  vp staged
fi
```

#### Testing hooks without committing

```bash
vp staged                                # test staged-file rules directly
git hook run pre-commit                  # run the installed pre-commit hook
git hook run commit-msg -- /tmp/msg.txt  # run commit-msg against a message file
```

## Configuration

Define staged-file checks in the `staged` block in `vite.config.ts`:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    '*': 'vp check --fix',
  },
});
```

When you opt into hooks during `vp create`, Vite+ scaffolds this configuration and the corresponding pre-commit hook. `vp migrate` adds the default only when the project has no existing hook policy.

This rule checks only the staged files. To check the other files too after a change to `vite.config.ts` or a lockfile, see [Check the whole project after a config change](/config/staged#check-the-whole-project-after-a-config-change).

If you [migrate from Husky](./migrate.md#git-hook-tools), copy your `lint-staged` rules into `staged` and switch the pre-commit hook to `vp staged`. Verify that `vp hooks status` reports the new hooks directory and that `git hook run pre-commit` and any other migrated hooks pass. Then remove `.husky/`, the `lint-staged` dependency, and its old configuration (`.lintstagedrc*`, `lint-staged.config.*`, or the `lint-staged` field in `package.json`).

`vp staged` reads literal commands without evaluating the config when possible. For dynamic rules, it runs the config function. Node.js runs function commands and `{ title, task }` objects, and the native engine runs everything else. It skips Vite plugin hooks in both cases. If a plugin supplies your rules, move them to the exported [`staged` block](/config/staged). Setting `VP_SKIP_STATIC_CONFIG=1` forces config evaluation but does not enable plugin hooks.

## Disabling Hooks in Specific Environments

The installed hooks check the environment on every run, so you can disable them per machine or per process without uninstalling anything. This is useful when commits happen outside development, for example through a flat file CMS or other processes.

### Environment variable

Set `VP_GIT_HOOKS=0` in the environment of the process that runs `git commit`, and every Vite+ hook exits immediately without running:

```bash
VP_GIT_HOOKS=0 git commit -m "content update"
```

`HUSKY=0` is honored the same way for ecosystem tooling compatibility. Setting `VP_GIT_HOOKS=0` in an environment also keeps `vp config` / `vp hooks enable` from reinstalling hooks there when a lifecycle script such as `prepare` runs.

### Init script

Before checking the environment variable, each hook sources an init script if one exists:

1. `$XDG_CONFIG_HOME/vite-plus/hooks-init.sh` (defaults to `~/.config/vite-plus/hooks-init.sh`)
2. `$XDG_CONFIG_HOME/husky/init.sh` as a fallback

To disable hooks for a whole machine, create the init script and export the variable there:

```sh [~/.config/vite-plus/hooks-init.sh]
export VP_GIT_HOOKS=0
```

Because the hook itself reads this file, it works even when the committing process does not inherit your shell environment, for example if a daemon or web server is making commits.

The init script can also set `PATH` by loading the Vite+ environment file. Without it, hooks cannot find `node` when Node.js comes only from Vite+ and you commit from a GUI Git client or editor that does not load your shell profile:

```sh [~/.config/vite-plus/hooks-init.sh]
if [ -f "$HOME/.config/vite-plus/env" ]; then
  . "$HOME/.config/vite-plus/env"
fi
```

The `env` file is in `$XDG_CONFIG_HOME/vite-plus` if you set that variable, and in `<VP_HOME>` or `~/.vite-plus` for an installation there.

## Removing commit hooks

To stop using the Vite+ hook dispatcher in this clone (and keep `vp config` from reinstalling it):

```bash
vp hooks disable
# or, if you used a custom directory:
vp hooks disable --hooks-dir .custom-hooks
```

This:

1. Unsets `core.hooksPath` when it points at the Vite+ dispatcher
2. Removes the generated `<hooks-dir>/_` directory
3. Records a **local** disable preference so lifecycle scripts skip reinstall until you run `vp hooks enable` again

To re-enable:

```bash
vp hooks enable
```

If you no longer want hooks for the project at all (shared with teammates), also remove `vp config` from the `prepare` or `postinstall` script in `package.json`.

### Manual equivalent

If you prefer to do it by hand:

```bash
git config --unset core.hooksPath
rm -rf .vite-hooks/_
# optional: prevent vp config from reinstalling in this clone
git config --local vp.hooks.disabled true
# optional: remembered hooks directory (set by enable/disable)
# git config --local vp.hooks.dir .vite-hooks
```

Project-owned scripts such as `.vite-hooks/pre-commit` and the `staged` block in `vite.config.ts` can remain for later use, or you can remove them separately if the project no longer needs them. `vp hooks disable` does **not** delete those project-owned files.
