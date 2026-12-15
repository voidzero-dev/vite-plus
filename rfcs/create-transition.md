# RFC: Re-apply Generators with `vp create --transition`

## Status

Implemented in [PR #3704](https://github.com/voidzero-dev/vite-plus/pull/3704) for local Bingo generators, by `create.templates` name or by path, and for generators installed from npm, by package name. The user guide is [Re-apply a generator](../docs/guide/create.md#re-apply-a-generator). The [Delivery Plan](#delivery-plan) lists the later steps.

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

Bingo's CLI infers the mode when `--mode` is absent (`readProductionSettings` in Bingo's `src/cli`): a `.git` entry in the target directory selects transition. The starter's interactive path calls `runTemplateCli` without `--mode`. Run from a git root, the starter overwrites the root `package.json` and writes `src/` and `tsconfig.json` next to it, with no prompt. Any transition support has to start by making the mode explicit.

### Bingo's Fork Path

When the target `package.json#repository` names the same GitHub repository as the template's `about.repository`, Bingo's CLI treats the target as a fork of the template: it deletes every file except `.git`, ignored files included, re-runs the template, amends HEAD, and runs `git push -u origin main --force` (`runModeTransition.js`, `clearTemplateFiles.js`, `createInitialCommit.js`). Bingo checks only `git status` first, so a clean tree with ignored files such as `.env.local` passes. `vp create` must never reach that path.

## Goals

- Re-apply a Bingo generator to an existing project with one command, interactive or not.
- Pass the mode explicitly to every transition run and to every interactive setup run of a local Bingo generator, so Bingo never infers transition. Non-interactive setup runs keep their arguments; see [Safety](#safety).
- Show the changes before you keep them, and give you a one-step restore.
- Keep `vp create` setup behavior unchanged for every template type.

## Non-Goals

- Three-way merges between template versions. Bingo records no template version, so a transition overwrites the files the template emits.
- Transition for non-Bingo templates (`create-vite`, `vite:*` built-ins, GitHub templates, `@org` bundles).
- Moving a project onto Vite+. `vp migrate` owns that.

## Command

```
vp create [TEMPLATE] --transition [--directory <DIR>] [--allow-dirty] [--approve-builds] [--no-interactive] [-- TEMPLATE_OPTIONS]
```

| Flag               | Meaning                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `--transition`     | Re-apply `TEMPLATE` to an existing project in Bingo transition mode.                             |
| `--directory`      | An existing package directory, relative to cwd. It must contain `package.json`.                  |
| `--allow-dirty`    | Run with uncommitted changes. A snapshot records them, so restore still puts them back.          |
| `--approve-builds` | Approve the gated build scripts of the target's direct dependencies after the install, as setup. |
| `TEMPLATE_OPTIONS` | Passed to the generator unchanged. `--mode`, `--directory`, and `--remote` are reserved.         |

Without `--directory`, the target is the package that contains cwd. At the root of a monorepo, interactive mode asks for the package, and non-interactive mode fails with a hint to pass `--directory`. The picker lists the root package once, also when the workspace patterns include `.`. `--directory .` selects the root package. A workspace file without packages, such as a `pnpm-workspace.yaml` that holds only `allowBuilds`, does not make a monorepo: pnpm writes that file in a single-package project. A transition never creates the target, so `--directory` resolves like `cd` and skips the package-name checks of setup mode. The target cannot be the generator package: `cd tools/base && vp create base --transition` fails, because a transition updates a project that the generator created. The target must be in the git repository of the workspace, and no symlink may lead to it: the snapshots cannot record a submodule, a nested repository, or a linked checkout.

Transition resolves the target before the generator, so an installed generator resolves from the target package.

`--transition` conflicts with flags that only make sense for a new project: `--keep-existing`, `--agent`, `--no-agent`, `--editor`, `--no-editor`, `--git`, `--no-git`, `--hooks`, `--no-hooks`, `--package-manager`, and `--list`.

### Template Resolution

`create.templates` in `vite.config.ts` records the local generators of a repository. A generator installed from npm needs no entry, because the dependency already records it. Transition looks up a name in this order:

1. The `create.templates` entry with that name.
2. A workspace package with that name.
3. A package in `node_modules`, found from the target package and from cwd up to the workspace root. Transition tries the name as given, then the `create-` form that `vp create <name>` uses for npm templates.

An installed generator runs at the version in the lockfile. A version in the name (`vp create @acme/base@1.2.0 --transition`) fails with a hint to install that version first.

Other forms:

- `vp create ./tools/base --transition` runs the generator at that path, relative to cwd, without an entry.
- Without a name, interactive mode shows a picker over the entries that resolve to local Bingo generators and the Bingo generators that the target or the root `package.json` depends on. The picker leaves out installed generators with a TypeScript `bin`, and those that an entry already names or points to. Non-interactive mode fails and lists those names.
- An org template name (`@acme:base`) fails with a hint to pass the npm package that the entry runs. An org entry can be hidden inside a monorepo (`monorepo: true`) or bundled in the manifest tarball, so mapping it to an installed package needs its own design.
- Transition reads `create.templates` in standalone projects as well as monorepos.
- `create.defaultTemplate` does not apply, because it names the template for new packages.

The generator must be a package that depends on `bingo`. Other template types fail before anything runs:

```
■ Template "app" does not support --transition
● --transition re-applies a Bingo generator from the workspace, such as one from vp create vite:generator, or from an installed npm package.
● To move an existing project onto Vite+, run vp migrate.
No files changed
```

An installed generator needs a JavaScript `bin`. Node.js does not strip TypeScript types under `node_modules`, so the starter's `bin/index.ts` fails there with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. Transition checks the real path of the `bin` and stops before the run, with a hint to publish a JavaScript `bin`. The picker and the list of names leave these generators out.

An installed generator with several `bin` entries and none named after the package also stops before the run. A local template gets the hint to add a `bin` with the package name. The user of an installed package cannot edit its `package.json`, so its hint asks for a dependency version that supports `--transition`, or for a `bin` with the package name from the package maintainer.

### Why a Flag

- `vp create` already resolves templates, passes template options, and integrates output. A flag reuses that path.
- `--update` is taken in spirit by `vp update` (dependencies), `vp upgrade` (the CLI), and `vp migrate` (moving onto Vite+).
- `vp create transition <template>` collides with the template positional, and a new top-level command needs its own routing and help for a Bingo-only feature.
- "Transition" is Bingo's term, so generator authors find the matching Bingo documentation. The help text spells it out: "Re-apply a Bingo generator to an existing project".

## Flow

1. Check that the workspace is inside a git work tree with no uncommitted changes (unless `--allow-dirty`).
2. Resolve the target package. Stop when it is in another git repository or behind a symlink.
3. Resolve the generator, from the target first. Stop when the target is the generator package, or when an installed generator names the repository of the target ([Bingo's fork path](#bingos-fork-path)).
4. Record the line endings of the text files, the index, the ignored paths, and the work tree in a snapshot.
5. Run the generator with cwd set to the target and `--mode transition --skip-requests` appended. `VP_CREATE_INTERACTIVE` keeps its current meaning.
6. Put the index back. Fail if the generator moved HEAD.
7. If the generator exits with a non-zero code, print the changed files and restore them. Interactive mode asks first, with the restore choice selected.
8. Format the changed files with `vp fmt`.
9. Record a second snapshot and print the files that differ from the first, with the count of each kind of change. Warn about changed files outside the target package.
10. Interactive only: ask whether to keep the changes. `Show the diff` runs `git diff` through the pager from the git configuration, then asks again. `vp` ignores Ctrl-C while the pager runs, so the prompt still returns.
11. Run `vp install` when a `package.json` changed, then handle the gated build scripts of the target's direct dependencies as setup does. In CI, the install passes `--no-frozen-lockfile`, because the generator can change the dependencies. A failed install keeps the changes and exits with 1, so a CI job stops there.

Interactive output:

```
$ vp create base --transition --directory packages/web
◇ Re-applying base (./tools/base) to packages/web
● Running: node /work/acme/tools/base/bin/index.ts --skip-requests --mode transition
◇ 3 files changed (1 added, 2 modified)
  M packages/web/package.json
  M packages/web/tsconfig.json
  A packages/web/.vscode/extensions.json
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
◇ Re-applied base to packages/web
✓ Dependencies installed in 2.1s
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

`--no-interactive` prints the same summary, keeps the changes, and exits with 0. Cancel at the prompt restores the previous files. When the generator changes nothing, `vp create` prints `No changes: packages/web matches base`, notes that files from `setup()` are not re-applied, and skips install.

The undo hint is `git stash --include-untracked` when the tree was clean before the run. Under `--allow-dirty`, `git stash` would also take the earlier uncommitted changes, so the hint restores the snapshot from before the run: `git restore --source=<tree> --worktree -- :/`, then deletion of the added files.

A generator that fails can leave part of its output. `--no-interactive` restores the previous files and exits with 1:

```
◇ Re-applying base (./tools/base) to packages/web
● Running: node /work/acme/tools/base/bin/index.ts --skip-requests --mode transition
■ The generator exited with code 1
● If the generator reports Unknown option '--mode', it predates --transition. Update it as described in https://viteplus.dev/guide/create#re-apply-a-generator
◇ 1 file changed
  A packages/web/src/partial.ts
◇ Restored the previous files in packages/web
Transition failed
```

Interactive mode shows the keep prompt with "No, restore the previous files" selected. A kept result prints the undo hint and also exits with 1.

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
● Generators that support --transition: base, component
● You can also pass a path: vp create ./tools/my-generator --transition
No files changed

■ Found no generator named @acme/base
● Generators that support --transition: base, component
● To run a generator from npm, install it first: vp add -D @acme/base
● Or pass its path: vp create ./path/to/generator --transition
No files changed

■ Choose the package to update with --directory
● For example: vp create <template> --transition --directory packages/web
● Pass --directory . to update the workspace root package.
No files changed

■ tools/base is the generator package
● --transition updates a project that the generator created, not the generator itself.
● Choose that project with vp create <template> --transition --directory <dir>
No files changed

■ packages/vendor is in another git repository
● --transition records and restores the files of the git repository at /work/acme. It does not update a submodule, a nested repository, or a directory behind a link.
No files changed

■ . is in the repository of @acme/template@1.0.0
● Both package.json files name the repository acme/app. Bingo's CLI then deletes every file in . except .git, ignored files included, and amends HEAD.
● --transition re-applies an installed generator only to projects from other repositories.
No files changed
```

## Safety

- **Explicit mode.** `vp create` appends `--mode setup` to interactive runs of local Bingo generators, and `--mode transition` to transition runs. The starter also defaults to `--mode setup` when it runs without the flag, which covers direct `node bin/index.ts` runs. Non-interactive setup runs get no `--mode`: starters scaffolded before this change reject unknown options on that path, and that path always runs setup. A generator that calls Bingo's CLI on its non-interactive path can still infer the mode there. Setup rejects `--mode transition` and `--mode=transition` after `--` for a local Bingo generator, because the starter would then update an existing directory without these checks.
- **Clean tree.** By default, `git status --porcelain --untracked-files=all` must be empty for the whole repository, so the result is easy to review and to undo with `git stash`.
- **Snapshots.** Before and after the generator runs, `vp create` writes the work tree to a git tree object through one temporary copy of the index (`GIT_INDEX_FILE`). The first snapshot runs `git add --all`. The later snapshots run `git add --update` for the files in the temporary index, and add the new files from `git ls-files --others --exclude-standard --exclude-from=<paths ignored before the run>`. The paths ignored before the run come from `git ls-files --ignored --directory`, which also lists a directory that holds only ignored files, such as `.vscode/` under the rules `.vscode/*` and `!.vscode/extensions.json`. `git check-ignore` keeps a directory entry only when a rule matches the directory itself, so a new `.vscode/extensions.json` stays in the comparison. The summary, the diff, and the restore compare these trees, so they cover uncommitted edits under `--allow-dirty`. A file that `.gitignore` excluded before the run stays out of the comparison when the generator removes the rule, so the restore never deletes it. A file that the first snapshot holds stays in the comparison when the generator adds it to `.gitignore`.
- **Index.** `vp create` saves the real index before the run and puts it back after the run, so a file that the generator stages with `git add` stays an unstaged change, and a restore leaves the staged versions as they were.
- **One repository.** The target must be in the work tree of the workspace's git repository, with no symlink on its path. A submodule, a nested repository, or a linked checkout fails before the generator runs.
- **No commit or push.** `vp create` runs the generator with `core.hooksPath` set to a temporary directory whose `pre-push` hook rejects every push, and with `status.showUntrackedFiles` set to an invalid value, which makes `git status` and `git commit` fail. It reserves Bingo's `--remote`, which amends HEAD and pushes. It also records HEAD before the run. A generator can still move HEAD with plumbing commands such as `git update-ref`. Then `vp create` prints the `git reset --soft` command for the previous commit and handles the files like those of a failed run. The undo hint after you keep such files uses `git restore`, because `git stash` would compare them with the new commit.
- **Fork path.** Bingo's CLI runs `git status` before it deletes the files of a project with the template's repository, and stops when that command fails. The failing `git status` therefore stops the fork path for every generator, before it deletes files or tags. The template's `about.repository` is only known inside the generator, so `vp create` also compares the `repository` of an installed generator's `package.json` with the target's, and stops early with a clear error when both name the same owner and repository. Workspace generators skip that early check: their `package.json` usually names the same repository as the target.
- **Interrupt.** While the generator runs, `vp create` ignores SIGINT and passes SIGTERM and SIGHUP on to the generator. Ctrl-C reaches both processes through the terminal, so the generator stops, and `vp create` then handles its files like those of a failed run.
- **Restore.** "No, restore the previous files", cancel, and a failed generator run restore each file that the generator changed: deletion for new files, then `git restore --source=<before tree> --worktree` for changed and deleted files. This order matters when the generator replaced a link, a file, or a directory with the other type: the deletion runs while the generator's directory is still there, and it skips a file when a directory on its path is a link. `git restore` converts line endings by `core.autocrlf` and the `eol` attributes, so each run first records the line endings of each text file with `git ls-files --eol`, and the restore gives each file back its recorded LF or CRLF line endings. When a git command fails after the generator ran, the error names `git restore --source=<before tree> --worktree -- :/`, because the generator may have changed files.
- **Overwrites.** `vp create` adds no merge layer. Bingo replaces each file the template emits and deletes the paths a template lists as `previously`. Keep your version of one file with `git restore <path>`.

## Steps After the Generator Runs

Transition repeats the steps that integrate template output and skips one-time decisions about a new project.

| Setup step                                           | Transition                                                                                   |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Package manager prompt                               | Skipped. See [Package Manager](#package-manager).                                            |
| Target directory prompts, `checkProjectDirExists`    | Replaced by `--directory`, the package around cwd, or a package picker, then the git checks. |
| Agent instructions, editor configs                   | Skipped. The template may own these files.                                                   |
| `create.templates` registration                      | Skipped.                                                                                     |
| ESLint and Prettier migration                        | Skipped. Run `vp migrate` when you need it.                                                  |
| `rewriteMonorepoProject`, `rewriteStandaloneProject` | Skipped in the first version. See open questions.                                            |
| Format                                               | Changed files only, before the summary.                                                      |
| Install                                              | Only when a `package.json` changed.                                                          |
| Git init, hooks                                      | Skipped.                                                                                     |

### Package Manager

Transition puts one package manager on the `PATH` of the generator and runs the install with it. It picks the first of:

1. `VP_PACKAGE_MANAGER`.
2. The package manager of the project.
3. The package manager that launched `vp`, from `npm_config_user_agent`.
4. pnpm. Only this default changes to npm when pnpm is not available.

The version comes from `VP_PACKAGE_MANAGER` when it names one, then from the project when the project uses the same package manager. Otherwise it is `latest`. `--package-manager` conflicts with `--transition`, because a transition keeps the package manager of the project.

## Generator Contract

`vp create` runs a transition as:

```
cwd: <target>
argv: node <generator bin> <TEMPLATE_OPTIONS> --skip-requests --mode transition
env: VP_CREATE_INTERACTIVE=0|1
```

A generator must accept `--mode`, must not commit or push, and exits with 0 on success. `git status` and `git commit` fail inside the generator, and `git add` does not change the index that the user sees after the run. On any other exit code, `vp create` restores the previous files. Bins built on Bingo's `runTemplateCli` accept these flags today.

### Starter Changes

`packages/cli/templates/generator/bin/index.ts`:

- Accepts `--mode setup|transition` on both paths. Without the flag, it uses setup.
- Runs transition without Bingo's CLI. It reads only the files in `EXISTING_FILES` (`package.json`) from the target, so a large build output such as `dist/` stays unread. It infers options with `prepareOptions`, validates them with zod, and calls `runTemplate` with `mode: 'transition'`. Missing options fail with their names, and you pass them after `--`.

`packages/cli/templates/generator/src/template.ts`:

- `prepare()` infers `name` and the existing `package.json` (the optional `packageJson` option, which Bingo neither prompts for nor reads from the command line).
- `produce()` writes `tsconfig.json`, and a `package.json` that keeps the existing fields and sets `type`. A transition writes both again.
- `setup()` writes the example source file. A transition keeps the project's own version.

The split shows the rule for template authors: `produce()` holds the files a transition updates, and `setup()` holds the files a project changes after creation. To update part of a file that the project also changes, infer its content in `prepare()` and write the merged result in `produce()`, as the starter does for `package.json`.

### Options Between Runs

Options come from, in order: arguments after `--`, then `prepare()` inference from the files on disk. A template can read its own settings from `vite.config.ts` in `prepare()`. `vp create` stores no generator options in the first version.

## Alternatives Considered

- **Infer the mode like Bingo.** A `.git` directory says nothing about intent, and the inferred transition overwrote a root `package.json` in testing.
- **A restore-based `--dry-run`.** Running the generator and restoring afterward writes files, and gitignored output cannot be restored. A real dry run needs Bingo's `produceTemplate`, which computes the creation in memory. That needs generator cooperation, so it moves to a later step.
- **Run npm generators through `vp dlx`.** It works for setup, but a transition should apply the template version that the project pins. Transition runs the installed package, so the lockfile decides the version, and a template upgrade is a dependency update.
- **Require a `create.templates` entry for installed generators.** The dependency in `package.json` already records which generator a project uses, so an entry repeats it.

## Delivery Plan

1. Done in [PR #3704](https://github.com/voidzero-dev/vite-plus/pull/3704): explicit mode, starter transition support, and `vp create --transition` for local generators and for generators installed from npm.
2. npm package names in `create.templates` entries: through `vp dlx` for setup, and through the installed package for transition. This also fixes `docs/config/create.md`, which documents npm names that `discoverTemplate` rejects today. Org template names (`@acme:base`) for transition belong to the same step.
3. Re-run `rewriteMonorepoProject` for monorepo package targets, gated by a test that a second transition reports no changes.
4. `--dry-run` through `produceTemplate` for generators that opt in.
5. A shared generator runner. Each generator copies the starter's `bin/index.ts`, 168 lines of argument and mode handling, and declares each option twice: in the `parseArgs` table and in the zod schema. An option that the table omits fails with `Unknown option`. A helper such as `runGenerator(template)` from `vite-plus` can derive the command-line options from the schema and pass Bingo's refinements and config files, which the starter's transition path does not pass today. Generators then get fixes through a `vite-plus` update instead of a copy. The helper adds a public API, so its name and location need a decision.
6. A transition test in the starter: `src/template.test.ts` calls `produceTemplate(template, { mode: 'transition', options })` and checks which files a transition writes. The test shows template authors the `produce()` / `setup()` split.
7. Template author docs for Bingo's `transition()` hook, `previously` for renamed and deleted files, and options passed after `--`, which `vp create` does not store between runs.
8. A record of the generator and options that created each package. Without it, any generator applies to any package, and a maintainer runs one command for each package. With the record, `--all` or repeated `--directory` can update every package that a generator created. The location of the record (the package's `package.json` or `create.templates`) is open. The record also answers Open Question 2 and removes the limit in [Options Between Runs](#options-between-runs).
9. Ref recovery. A generator can still move refs with plumbing commands such as `git update-ref` or `git tag -d`. The HEAD check reports a moved HEAD and suggests `git reset --soft <sha>`. Record the refs before the run (`git for-each-ref`), and restore moved and deleted refs and HEAD.

## Open Questions

1. **Should transition re-run the Vite+ rewrite?** Recommendation: yes for monorepo packages once a test shows it is idempotent, so `catalog:` conversions survive a transition.
2. **Should `vp create` offer to register an unregistered generator after a transition?** Recommendation: interactive opt-in, in a later step.
3. **Should a non-interactive `--transition` without a name pick the only registered entry?** Recommendation: no. Scripts should name the template.
