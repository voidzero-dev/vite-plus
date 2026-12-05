# RFC: Re-apply Generators with `vp create --transition`

## Status

Draft. The first implementation covers local Bingo generators registered in `create.templates`. See [Delivery Plan](#delivery-plan).

## Summary

Add a `--transition` flag to `vp create` that runs a Bingo generator against an existing project in [transition mode](https://create.bingo/execution/#transition-mode). Template maintainers can then roll template changes into repositories that already use the template, with the same command that created them.

```bash
vp create base --transition
```

The flag only accepts Bingo generators. It requires a git work tree, refuses to run on uncommitted changes, shows what changed, and lets you keep or restore the result.

## Motivation

### The Problem

[RFC: Code Generator](./code-generator.md) chose Bingo partly for its two modes: setup creates a repository, transition updates one. `vp create` only exposes setup mode:

- The `vite:generator` starter (`packages/cli/templates/generator/bin/index.ts`) hardcodes `mode: 'setup'` and throws `Directory already exists` on its non-interactive path.
- `vp create` refuses a non-empty target directory and only offers to delete its contents (`checkProjectDirExists` in `packages/cli/src/create/prompts.ts`).

Teams that maintain a block-based template (repository conventions, CI, Renovate, TypeScript config, agent skills, editor settings) re-apply it to every repository that uses it when the template changes. Today they add a second runner next to `vp create`, for example a `vp run bingo` task that calls `prepareOptions` and `runTemplate` directly ([issue #3696](https://github.com/voidzero-dev/vite-plus/issues/3696)).

### Silent Mode Inference

Bingo's CLI infers the mode when `--mode` is absent (`readProductionSettings` in `bingo/lib/cli`): a `.git` entry in the target directory selects transition. The starter's interactive path calls `runTemplateCLI` without `--mode`. Run from a git root, the starter overwrites the root `package.json` and writes `src/` and `tsconfig.json` next to it, with no prompt. Any transition support has to start by making the mode explicit.

### Bingo's Fork Path

When the target `package.json#repository` names the same GitHub repository as the template's `about.repository`, Bingo's CLI treats the target as a fork of the template: it deletes every file, re-runs the template, amends HEAD, and runs `git push -u origin main --force` (`runModeTransition.js`, `createInitialCommit.js`). `vp create` must never reach that path.

## Goals

- Re-apply a Bingo generator to an existing project with one command, interactive or not.
- Make the mode explicit on every Bingo run that `vp create` starts.
- Show the changes before you keep them, and give you a one-step restore.
- Keep `vp create` setup behavior unchanged for every template type.

## Non-Goals

- Three-way merges between template versions. Bingo records no template version, so a transition overwrites the files the template emits.
- Transition for non-Bingo templates (`create-vite`, `vite:*` built-ins, GitHub templates, `@org` bundles).
- Moving a project onto Vite+. `vp migrate` owns that.

## Command

```
vp create [TEMPLATE] --transition [--directory <DIR>] [--allow-dirty] [--no-interactive] [-- TEMPLATE_OPTIONS]
```

| Flag               | Meaning                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `--transition`     | Re-apply `TEMPLATE` to an existing project in Bingo transition mode.                                    |
| `--directory`      | Target project, relative to the workspace root. It must exist and contain `package.json`. Default: cwd. |
| `--allow-dirty`    | Run with uncommitted changes. Disables the restore option.                                              |
| `TEMPLATE_OPTIONS` | Passed to the generator unchanged. `--mode` and `--directory` are reserved.                             |

`--transition` conflicts with flags that only make sense for a new project: `--agent`, `--no-agent`, `--editor`, `--no-editor`, `--git`, `--no-git`, `--hooks`, `--no-hooks`, `--package-manager`, and `--list`.

### Template Resolution

`create.templates` in `vite.config.ts` records which generators a repository uses, so transition resolves templates from it:

- `vp create base --transition` runs the entry named `base`.
- Without a name, interactive mode shows a picker over the `create.templates` entries. Non-interactive mode fails and lists the entry names.
- Transition reads `create.templates` in standalone projects as well as monorepos.
- `create.defaultTemplate` does not apply, because it names the template for new packages.

The entry must resolve to a local package (a workspace package or a `./path`) that depends on `bingo`. An installed generator works through its install path, for example `template: './node_modules/@acme/base'`, with the version pinned by the lockfile. Other template types fail before anything runs:

```
Template "vite:application" does not support --transition
  --transition re-applies a Bingo generator. To move an existing project onto Vite+, run `vp migrate`.
```

### Why a Flag

- `vp create` already resolves templates, passes template options, and integrates output. A flag reuses that path.
- `--update` is taken in spirit by `vp update` (dependencies), `vp upgrade` (the CLI), and `vp migrate` (moving onto Vite+).
- `vp create transition <template>` collides with the template positional, and a new top-level command needs its own routing and help for a Bingo-only feature.
- "Transition" is Bingo's term, so generator authors find the matching Bingo documentation. The help text spells it out: "Re-apply a Bingo generator to an existing project".

## Flow

1. Resolve the target directory and the template.
2. Check that the target is inside a git work tree with no uncommitted changes (unless `--allow-dirty`).
3. Run the generator with cwd set to the target and `--mode transition --skip-requests` appended. `VP_CREATE_INTERACTIVE` keeps its current meaning.
4. Fail if the generator moved HEAD.
5. Format the changed files with `vp fmt`.
6. Print the changed files from `git status`.
7. Interactive only: ask whether to keep the changes.
8. Run `vp install` when a `package.json` changed.

Interactive output:

```
$ vp create base --transition --directory packages/web
◇ Re-applying base (./tools/base) to packages/web
● Running: node tools/base/bin/index.ts --skip-requests --mode transition
◇ 3 files changed
  M packages/web/package.json
  M packages/web/tsconfig.json
  A packages/web/.vscode/extensions.json
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
◇ Re-applied base to packages/web
✓ Dependencies installed in 2.1s
→ Review: git diff
→ Undo: git restore --source=HEAD --staged --worktree :/ && git clean -fd :/
```

`--no-interactive` prints the same summary, keeps the changes, and exits with 0. When the generator changes nothing, `vp create` prints `packages/web is up to date with base` and skips install.

Checks before the generator runs exit with 1 and write nothing:

```
■ Cannot re-apply a template with uncommitted changes
● M src/index.ts
  ?? notes.md
● Commit or stash them, or pass --allow-dirty.
No files changed

■ web is not inside a git repository
● --transition overwrites files in place and uses git to review and restore them.
No files changed

■ A template name is required with --transition in non-interactive mode
● Registered templates: base, component
No files changed
```

## Safety

- **Explicit mode.** `vp create` appends `--mode setup` to interactive runs of local Bingo generators, and `--mode transition` to transition runs. The starter also defaults to `--mode setup` when it runs without the flag, which covers direct `node bin/index.ts` runs.
- **Clean tree.** `git status --porcelain --untracked-files=all` must be empty for the whole repository. Since the tree starts clean, git can show and restore every change the generator makes to tracked or untracked files. Files that `.gitignore` excludes stay out of the summary and the restore.
- **No push.** `vp create` runs the generator with `core.hooksPath` set to a temporary directory whose `pre-push` hook rejects every push. It also records HEAD before the run and fails with the previous commit when HEAD moved. The starter never calls Bingo's CLI in transition mode, so its own generators cannot reach the fork path.
- **Restore.** "No, restore the previous files" restores each file that the generator changed: `git restore --source=HEAD --staged --worktree` for tracked files, and deletion for new files. `--allow-dirty` on a dirty tree removes this option, because the previous state is not in HEAD.
- **Overwrites.** `vp create` adds no merge layer. Bingo replaces each file the template emits and deletes the paths a template lists as `previously`. Keep your version of one file with `git restore <path>`.

## Steps After the Generator Runs

Transition repeats the steps that integrate template output and skips one-time decisions about a new project.

| Setup step                                           | Transition                                        |
| ---------------------------------------------------- | ------------------------------------------------- |
| Package manager prompt                               | Skipped. The project's package manager applies.   |
| Target directory prompts, `checkProjectDirExists`    | Replaced by the target and git checks.            |
| Agent instructions, editor configs                   | Skipped. The template may own these files.        |
| `create.templates` registration                      | Skipped.                                          |
| ESLint and Prettier migration                        | Skipped. Run `vp migrate` when you need it.       |
| `rewriteMonorepoProject`, `rewriteStandaloneProject` | Skipped in the first version. See open questions. |
| Format                                               | Changed files only, before the summary.           |
| Install                                              | Only when a `package.json` changed.               |
| Git init, hooks                                      | Skipped.                                          |

## Generator Contract

`vp create` runs a transition as:

```
cwd: <target>
argv: node <generator bin> <TEMPLATE_OPTIONS> --skip-requests --mode transition
env: VP_CREATE_INTERACTIVE=0|1
```

A generator must accept `--mode`, must not commit or push, and exits with 0 on success. Bins built on Bingo's `runTemplateCLI` accept these flags today.

### Starter Changes

`packages/cli/templates/generator/bin/index.ts`:

- Accepts `--mode setup|transition` on both paths. Without the flag, it uses setup.
- Runs transition without Bingo's CLI. It reads the target with `intakeDirectory` from `bingo-fs`, infers options with `prepareOptions`, validates them with zod, and calls `runTemplate` with `mode: 'transition'`. Missing options fail with their names, and you pass them after `--`.

`packages/cli/templates/generator/src/template.ts`:

- `prepare()` infers `name` from the existing `package.json`.
- `produce()` writes `tsconfig.json`, the file the template owns. A transition writes it again.
- `setup()` writes `package.json` and the example source file. A transition keeps the project's own versions of these files.

The split shows the rule for template authors: `produce()` holds the files a transition updates, and `setup()` holds the files a project changes after creation. To update part of a project file, infer its content in `prepare()` and write the merged result in `produce()`.

### Options Between Runs

Options come from, in order: arguments after `--`, then `prepare()` inference from the files on disk. A template can read its own settings from `vite.config.ts` in `prepare()`. `vp create` stores no generator options in the first version.

## Alternatives Considered

- **Infer the mode like Bingo.** A `.git` directory says nothing about intent, and the inferred transition overwrote a root `package.json` in testing.
- **A restore-based `--dry-run`.** Running the generator and restoring afterward writes files, and gitignored output cannot be restored. A real dry run needs Bingo's `produceTemplate`, which computes the creation in memory. That needs generator cooperation, so it moves to a later step.
- **Run npm generators through `vp dlx`.** It works for setup, but transition benefits from a lockfile-pinned generator version. Installed generators already work through `./node_modules/<name>`.

## Delivery Plan

1. Explicit mode, starter transition support, and `vp create --transition` for local generators (this RFC's first implementation).
2. npm package names in `create.templates`, resolved to the installed package or run through `vp dlx`. This also fixes `docs/config/create.md`, which documents npm names that `discoverTemplate` rejects today.
3. Re-run `rewriteMonorepoProject` for monorepo package targets, gated by a test that a second transition reports no changes.
4. `--dry-run` through `produceTemplate` for generators that opt in.

## Open Questions

1. **Should transition re-run the Vite+ rewrite?** Recommendation: yes for monorepo packages once a test shows it is idempotent, so `catalog:` conversions survive a transition.
2. **Should `vp create` offer to register an unregistered generator after a transition?** Recommendation: interactive opt-in, in a later step.
3. **Should a non-interactive `--transition` without a name pick the only registered entry?** Recommendation: no. Scripts should name the template.
