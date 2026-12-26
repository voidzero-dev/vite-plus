# RFC: Global `-C` Flag for Working-Directory Switching

## Summary

Add a global `-C <dir>` flag to vp, then use it to fix the app-command experience in monorepos. Everything is additive and backward compatible:

1. **`-C <dir>` global flag** (the feature): for every vp command, `vp -C <dir> <cmd>` behaves exactly like `cd <dir> && vp <cmd>`, following the `git -C` / `make -C` convention: the first-class "run there" form vp lacks. Positional semantics stay untouched: `vp dev <path>` keeps upstream Vite semantics (`root` only), and `vp pack` positionals stay tsdown entries.
2. **App-command UX built on `-C`**: running `vp dev` / `vp build` / `vp preview` / `vp pack` bare at a workspace root elicits the missing target instead of silently running against the root: an interactive fuzzy package picker in a TTY, a `defaultPackage` config for repos with one blessed target, and a clear listing plus exit 1 when non-interactive. All three are defined as an implicit `-C <dir>`.

In the common flows users never type `-C`: bare `vp dev` at the root goes through the picker or `defaultPackage`, and inside a package it runs there as today. `-C` is the explicit, teachable form underneath. The commands stay singular: `vp dev` still starts exactly one Vite dev server in one directory. Running a task across many packages at once remains the job of `vp run` (`-r`, `--filter`).

## Motivation

### Current Pain Points

**1. vp has no first-class "run this command in that directory" form.**

For `dev`/`build`/`preview`, the positional is forwarded verbatim to Vite's `[root]`, which re-bases config lookup and `.env` loading, but `process.cwd()` of the Vite process stays at the invocation directory. Any cwd-relative read in a config or plugin diverges even though `root` points at the right app:

```ts
// apps/admin/vite.config.ts
const cert = fs.readFileSync(path.resolve('certs/dev.pem')); // cwd-relative
```

```
$ cd apps/admin && vp dev          # cwd = apps/admin, cert found

  VITE+ v0.2.2

  ➜  Local:   http://localhost:5173/

$ vp dev apps/admin                # root is right, cwd is still the repo root
failed to load config from /acme/apps/admin/vite.config.ts
error when starting dev server:
Error: ENOENT: no such file or directory, open '/acme/certs/dev.pem'
```

For `pack`, directories do not work at all: the positional means entry files/globs (`packages/cli/src/pack-bin.ts`) and config always resolves from `process.cwd()`:

```
$ vp pack packages/ui
ℹ entry: packages/ui
ℹ Build start
error: Build failed with 1 error:

[UNRESOLVED_ENTRY] Cannot resolve entry module packages/ui.
```

So the only form that works for every command is `cd <path> && vp <cmd>`, and vp offers no flag equivalent of it.

**2. At a monorepo root, the app commands are silently wrong.**

The workspace root usually has no app, but `vp dev` starts a server pointed at it anyway:

```
$ vp dev

  VITE+ v0.2.2

  ➜  Local:   http://localhost:5173/        # opens to a 404, no index.html here
```

vp prints no error and no guidance, and the server exposes the whole repository tree. A fix has to elicit the missing target, and the elicited target needs a well-defined primitive to expand to: `-C`.

All of the failures above reproduce with `vite-plus@0.2.2`: https://github.com/why-reproductions-are-required/vite-plus-monorepo-app-commands-repro

## Proposed UX

Example workspace used throughout:

```
acme/
├── pnpm-workspace.yaml
├── vite.config.ts
├── apps/web          (Vite app)
├── apps/admin        (Vite app)
├── packages/ui       (library)
└── packages/utils    (library)
```

### 1. `-C`: run any vp command in another directory

These do the same thing, byte for byte:

```bash
vp -C apps/admin dev
cd apps/admin && vp dev
```

Every vp command accepts it, not just the app commands:

```bash
vp -C apps/web test
vp -C apps/web run build
```

Args after the subcommand pass through unchanged:

```
$ vp -C apps/admin dev --port 4000

  VITE+ v0.2.2

  ➜  Local:   http://localhost:4000/
```

And `-C` gives pack its missing directory form:

```
$ vp -C packages/ui pack
ℹ entry: src/index.ts
ℹ Build start
ℹ dist/index.mjs  0.10 kB │ gzip: 0.11 kB
✔ Build complete in 9ms
```

`vp dev apps/admin` (the positional) is untouched: `root` is set, cwd is not, so the pain point 1 pitfall remains on that form (see Decisions).

### 2. `vp dev` at the workspace root (interactive terminal)

Same look and keybindings as the `vp run` task selector, listing packages instead of tasks:

```
$ vp dev
Select a package to dev (↑/↓, Enter to run, type to search):

  › web         apps/web
    admin       apps/admin
    ui          packages/ui
    utils       packages/utils
```

Typing filters fuzzily, with the query shown inline:

```
Select a package to dev (↑/↓, Enter to run, type to search): adm

  › admin       apps/admin
```

Enter confirms, prints the teaching hint once, then runs as an implicit `-C`:

```
Selected package: admin (apps/admin)
Tip: run this directly with `vp -C apps/admin dev`

  VITE+ v0.2.2

  ➜  Local:   http://localhost:5173/
  ➜  Network: use --host to expose
```

Escape clears the search, Ctrl+C cancels with exit code 130 and runs nothing (matching the task picker). `vp build`, `vp preview`, and `vp pack` at the root look the same, with `Select a package to build` / `preview` / `pack`.

### 3. Non-interactive at the root (CI, piped output, scripts)

No picker can appear, so the command fails fast with the same information the picker would have shown:

```
$ vp build
✗ `vp build` at the workspace root needs a target package.

  Packages in this workspace:
    web         apps/web
    admin       apps/admin
    ui          packages/ui
    utils       packages/utils

  Pass a directory:  vp -C apps/web build
  Or run every package's build script:  vp run -r build

$ echo $?
1
```

### 4. With `defaultPackage` configured

The motivating repo shape is a framework monorepo where the Vite app lives in a subdirectory of a repo that is not a JS workspace at all, for example a Laravel, Rails, or Go server with a `frontend/` directory:

```
shop/
├── app/               (PHP / Ruby / Go)
├── routes/
├── composer.json
├── vite.config.ts     (root config below)
└── frontend/          (the Vite app)
```

There is no `pnpm-workspace.yaml` or `workspaces` field to enumerate, so the picker cannot serve this shape. `defaultPackage` can:

```ts
// vp reads this key via static extraction and never executes this file, so
// the missing vite-plus install at this root is fine. Vite never loads this
// config either; at this root it is purely a pointer for vp.
export default {
  defaultPackage: './frontend',
};
```

Bare app commands at the root now behave as `vp -C ./frontend <cmd>`, with one line of output that keeps the redirect visible:

```
$ vp dev
vp dev: using ./frontend (defaultPackage in vite.config.ts)

  VITE+ v0.2.2

  ➜  Local:   http://localhost:5173/
```

An explicit `-C` still wins: `vp -C apps/admin dev` ignores `defaultPackage`.

### 5. Inside a sub-package: nothing changes

```
$ cd apps/web
$ vp dev

  VITE+ v0.2.2

  ➜  Local:   http://localhost:5173/
```

No picker ever appears below the root.

## Command Syntax

```
vp [-C <dir>] <command> [args...]
```

### The `-C <dir>` global flag

- A vp-global flag, parsed before the subcommand like `git -C` / `make -C`, never forwarded to the underlying tool. It works with every vp command.
- Semantics: run the command exactly as if invoked in `<dir>`. The directory is resolved against the invocation cwd; a missing directory errors with `directory not found`.
- The name follows pnpm: its global `-C <path>` is documented as "Run as if pnpm was started in `<path>` instead of the current working directory", which is this flag's semantics verbatim. Short form only in v1 (git style); pnpm's `--dir` long alias can be added compatibly later if wanted.
- Because it sits before the subcommand, it cannot collide with Vite or tsdown flags, present or future. The subcommands themselves gain zero flags.

### Positionals and forwarded args: unchanged

Everything after the subcommand is forwarded verbatim, exactly as today. `vp dev <path>` keeps upstream Vite semantics (positional = `root` option), `vp pack` positionals stay tsdown entries, and relative option values keep resolving against the process cwd (the invocation directory, or `<dir>` under `-C`). There is no directory-vs-entry disambiguation anywhere.

Rejected alternatives: repurposing the app-command positional to mean "run there" (breaks Vite CLI parity; see Decisions), a per-command picker-forcing flag, and `-F`-style name filters (`-F` already has other meanings on `pack` and `run`/`exec`).

## Behavior

### Target directory resolution

An app command is **bare** only when the user does not specify `-C` and does not pass arguments to the subcommand. Before bare-command resolution, Vite+ applies these rules:

1. An explicit `-C <dir>` runs the command in `<dir>`.
2. Any argument passed to the subcommand is explicit command intent. Vite+ forwards it and runs the command in the current directory.

Vite+ does not parse Vite or tsdown options for target selection. For an exact bare `vp dev` / `build` / `preview` / `pack`, Vite+ uses this order:

1. Apply **`defaultPackage`** in the directory that contains the root config. This directory can be a workspace root or a non-workspace repo root. Run with an implicit `-C` and print a one-line note.
2. Run directly when the workspace root has a root intent signal.
3. At another workspace root, show the interactive picker or the non-interactive list. Put the `.` fallback last.
4. Anywhere else, run in the current directory.

This feature protects exact bare invocations only. Commands such as `vp dev --host` and `vp build --watch` do not use workspace target selection.

"Workspace root" means the current directory's package is the workspace root package, as determined by `vt_workspace::find_workspace_root` (already called on every invocation in `packages/cli/binding/src/cli/mod.rs`).

### Equivalence invariant

For every vp command:

```
vp -C <dir> <cmd> [args...]  ===  cd <dir> && vp <cmd> [args...]
```

The tool's cwd is `<dir>`, so config lookup, `.env` loading, `process.cwd()` reads in configs and plugins, and relative CLI args all behave as if the user had `cd`'d. The POSIX `PWD` environment variable is refreshed too (by both entry points and for elicitation-retargeted tools), so `process.env.PWD` readers match the `cd` form. Both entry points apply `-C` by changing their own process cwd at startup, before any argument normalization, picker, or command logic runs, which is indistinguishable from having been started in `<dir>`: the global binary consumes the flag first thing in `main` (so command aliases, the no-command picker, and in-process helpers that read the process cwd are all covered), and the local `vp` bin does the same before dispatch.

The global binary also resolves the local `vite-plus` install from `<dir>`, matching `cd` exactly; through the package's own `vp` bin the executing CLI is already chosen, so there the invariant assumes a single Vite+ version per workspace (the supported monorepo model). `vp run` keeps the invariant for task scripts: a task's built-in command, with or without `-C <dir>`, runs in the `vite-plus` that `<dir>` or the task's directory resolves, also when pnpm installs a separate instance for a package with other peer versions. Both spellings then run the command in a child `vp`, so a global CLI on the task's `PATH` also selects the Node.js runtime for `<dir>`. The exception is a bare app command that selects its target at the root, described next. The implicit `-C` forms (picker, auto-select, `defaultPackage`) get the same resolution through the global binary. It selects the target before it chooses the local `vite-plus` install, the managed Node.js runtime, and the tool paths, and then runs the command as `vp -C <dir> <cmd>` would. Through the package's own `vp` bin, the selected tool gets the target's cwd and `PWD`, but it runs in the already-chosen CLI and runtime, also when `vp run` starts that bin for a root script such as `"dev": "vp dev"`.

### Entry points and version assumption

- `-C` is parsed by both the global binary and the local bin. Both use `crates/vp_app_target` for the picker and `defaultPackage`. For a bare app command without `-C`, the global binary selects the target itself and delegates with `VP_EXPLICIT_CHDIR=1`, so the local CLI does not select again. The local CLI's NAPI binding (`execute_direct_subcommand`) selects the target when the package's own `vp` bin runs, for example from a root-level `"dev": "vp dev"` script.

### Picker contents

- One row per workspace member: name plus relative path. Nothing is filtered out. Likely-runnable members rank first, then by path.
- If the workspace root has no root intent signal, a `.` row appears after all member rows. This row is a fallback. It does not count when Vite+ checks for one likely-runnable member to auto-select. Selecting it runs the command in the original workspace root. The non-interactive list also shows this row last.
- Fuzzy search over name and path via `vt_select::fuzzy_match`, paging identical to the task picker.
- A workspace root with a root intent signal never elicits. The command runs in place, with or without a TTY.
- With exactly one likely-runnable member, the picker auto-selects it, printing only the `Selected package:` line and the tip.
- An explicit `-C` always runs in the selected directory. Target classification does not run again after either CLI entry point consumes the option.

### Root intent signals and member ranking

Vite+ uses root intent signals to select the workspace root. A signal identifies the intended target. It does not prove that the command will succeed.

For `pack`, the root has an intent signal when `src/index.ts` exists or the root config declares `pack`.

The `dev`, `build`, and `preview` commands use the same root intent signals. The config can declare `root`, `build`, `input`, `environments`, or `appType`. A source `index.html` is also sufficient. Vite+ does not validate declared values. Vite reports invalid values after the command starts.

Member-package signals are used only for ranking and single-member auto-select. They never hide a member. Vite+ checks each member directory. It does not execute the config, and parent directories do not count.

| Command                     | A package is likely runnable when                                                                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev` / `build` / `preview` | its directory directly contains one of Vite's config file names (`vite.config.{js,mjs,ts,cjs,mts,cts}`, the exact list Vite probes), **or** an `index.html` at the package root (Vite's default app entry)                                   |
| `pack`                      | its `vite.config.*` explicitly declares a `pack` block (read via static extraction; neither a config without `pack` nor one that merely might contain it behind a spread counts), **or** `src/index.ts` exists (tsdown's only default entry) |

Both file-based signals are upstream defaults, not vp inventions: `index.html` at the project root is Vite's entry point ([index.html and Project Root](https://vite.dev/guide/#index-html-and-project-root)), the config file names are the list Vite resolves ([Configuring Vite](https://vite.dev/config/), mirrored by `vp_static_config::CONFIG_FILE_NAMES` with the upstream source link), and `src/index.ts` is tsdown's default entry when none is configured ([tsdown Entry](https://tsdown.dev/options/entry); `src/features/entry.ts` in tsdown resolves exactly this one path).

"Exactly one likely-runnable package" means that the first row is likely runnable and the second row is not after sorting. Auto-select also requires an interactive terminal.

Accepted trade-offs, tolerable because the signal never hides anything and a wrong auto-select is visible at once (the `Selected package:` line, with the `Tip:` line showing the explicit `-C` form):

- A library whose `vite.config.*` exists only for Vitest or lint settings ranks as likely runnable for `dev`/`build`/`preview`. A refinement could demote configs whose only top-level keys are tool blocks, via the same static extraction; deferred until it bites in practice.
- Static extraction cannot see values that a plugin adds. If no other root intent signal exists, a bare command starts package selection. The workspace-root fallback row keeps the root selectable.

### `defaultPackage` config

```ts
export default defineConfig({
  // Relative to the config file's directory. Used by vp dev/build/preview/pack
  // when invoked bare next to this config: an implicit -C.
  defaultPackage: './frontend',
});
```

- Type: `string` (one directory for all four commands) or a per-command object (`{ dev: './apps/web', pack: './packages/ui' }`, added on review demand). A command absent from the object falls through to the picker/listing resolution.
- Consulted when a bare app command runs in the directory containing the root config: a workspace root, or a non-workspace repo root. The non-workspace shape has no package list, so `defaultPackage` is the only mechanism that covers it. An explicit `-C` always wins.
- A missing directory errors: `defaultPackage points to a missing directory: ./frontend`.
- Read via static extraction (`vp_static_config` + the loader in `packages/cli/binding/src/cli/handler.rs`), like `run` config. At a non-workspace root there is no install to execute the config, so the file must work unexecuted: a plain default-export object with a static string value.
- Only an explicitly declared `defaultPackage` changes behavior. A declared but non-static value (e.g. `process.env.DIR`) errors; a config that is unanalyzable or hides fields behind a spread is treated as not declaring the key and falls through to the picker or current-dir resolution, so an exotic config can never break unrelated bare commands.
- Consulted only at the invocation root (a workspace root, a standalone package root, or a directory with no `package.json` ancestry). Below a workspace root the current directory already identifies the target, so a member package's own config never redirects.

## Decisions

### Vite CLI parity preserved; `-C` carries the `cd` semantics

The core tension: parity with `vite <path>` (positional sets `root` only, cwd untouched) and parity with `cd <path> && vp dev` cannot both hold on the same positional. An earlier draft repurposed the positional and accepted a permanent divergence from the upstream CLI. This RFC keeps the positional Vite-compatible and puts the `cd` semantics on a new, explicitly named channel instead. Nothing existing changes meaning, pack needs no directory-vs-entry heuristic, and the primitive generalizes to every vp command instead of four.

The accepted cost: two ways to pass a directory with different semantics. Mitigation: users rarely type either (bare `vp dev` plus picker or `defaultPackage` covers the common flows), and every hint, error, and doc teaches only `-C`.

Mechanism: a project-local app command runs its tool in the launcher process. The NAPI binding returns the tool's entry point and cwd (`packages/cli/binding/src/cli/execution.rs`), and `packages/cli/src/bin.ts` calls `process.chdir()` and then imports the entry point. The launcher runs no command logic of its own after that call, so the new cwd affects only the tool. A Worker cannot change its cwd, so there the binding starts a child process with that cwd. Both forms need no upstream change.

### Root-only interactivity

Below the root the cwd already identifies the project, so prompting would be noise. At the root the command is ambiguous and silently wrong today; that is where a prompt earns its keep. Unlike bare `vp run`'s informational listing, the app commands exit 1 when non-interactive, because building or serving the wrong directory is worse than failing loudly.

### Elicitation scope

`-C` is global and works with every command. The elicitation behaviors (picker, `defaultPackage`, root error) apply only to the single-target app commands, because only they are ambiguous at the root. Tree-scoped commands (`test`, `lint`, `fmt`, `check`) mean "the whole repo" there, which is their desired behavior. Workspace-state commands (`install`, `add`, `outdated`, ...) have the root as their natural home. Orchestrators (`run`, `exec`) own their selection models and remain the way to run one task across many packages. A future command joins the elicitation set exactly when its subject is one package directory.

## Implementation Architecture

No upstream Vite or tsdown changes are required.

- `crates/vp_global_cli/src/main.rs` / `cli.rs`: parse the global `-C <dir>`, resolve the local install from `<dir>`, and delegate with `<dir>` as the effective cwd. Preserve an explicit-target marker for the local CLI.
- `packages/cli/src/bin.ts`: parse `-C` for direct local invocations and pass the explicit-target marker to the binding.
- `crates/vp_app_target`: apply the exact-bare command resolution order. The global CLI (`crates/vp_global_cli/src/commands/delegate.rs`) and the binding (`packages/cli/binding/src/cli/mod.rs`) call it, and skip target selection when `-C` or a subcommand argument is present.
- `packages/cli/binding/src/cli/execution.rs`: return the tool's entry point and the target directory to the launcher, or start a child process with that cwd.
- Picker: reuse `vt_select` and `vt_workspace`, both already dependencies via the `vt` crates.
- `defaultPackage`: extend the `VitePlusConfigLoader` static extraction the same way `run` config is loaded, and add `defaultPackage?: string` to `packages/cli/src/define-config.ts`.
- `packages/cli/src/pack-bin.ts` needs no change: positional handling is untouched and `-C` never reaches it.
- Docs: a `-C` entry in the global CLI docs, `docs/guide/monorepo.md` "App Commands", and a `docs/config/` page for the new key.

## Compatibility

The behavior change applies to an exact bare app command at a workspace root. A root intent signal makes the command run in place. Otherwise, Vite+ shows the picker or a clear non-interactive error. The workspace root is the last fallback target. Use `vp -C . <command>` or `defaultPackage: '.'` to select it directly.

## Snap Tests

Snapshot cases cover:

- `vp -C <dir> build` / `vp -C <dir> pack` / `vp -C <dir> run <task>`, plus `-C` with a missing directory.
- Parity regression: `vp dev <dir>` still forwards the positional as Vite `root` with cwd untouched.
- Bare app commands at a workspace root without a TTY: package listing and exit code.
- Workspace-root fallback: last picker and listing row, direct selection, and explicit `vp -C . build`.
- Vite root intent signals: declared `root`, build inputs, custom app type, and the `preview` command.
- Explicit arguments: `build --ssr <entry>` and pack `--root` bypass target selection.
- `defaultPackage`: happy path and missing-directory error.
- Equivalence checks: `vp -C <dir> build` and `cd <dir> && vp build` produce the same output in a fixture whose config reads `process.cwd()`.

The interactive picker gets pty snapshot coverage in the `vt` repo style (`task_select` fixtures) if the picker lands near `vt_select`, or manual verification via tmux-driven interactive runs otherwise.

## Open Questions

1. Does ranking plus search suffice, or is filtering of lower-ranked packages ever wanted?
2. Add a `VP_DEFAULT_PACKAGE` env override later? Env companions are an established pattern (`NX_DEFAULT_PROJECT`); deferred from v1.
3. Should `vp test` join the elicitation set? Probably not: Vitest already has first-class `projects` semantics at the root (`-C` works with it regardless).
4. Exact non-interactive gate: the `vp run` picker's TTY check plus the `CI` check used by the global command picker?
5. Resolved during review: any subcommand argument bypasses target selection. Vite+ does not add positional-path guidance.

## Appendix: Naming Survey for `defaultPackage`

How comparable tools name "the member a root-level command targets when none is specified":

| Tool                       | Field                                | Notes                                                |
| -------------------------- | ------------------------------------ | ---------------------------------------------------- |
| Ionic CLI                  | `defaultProject`                     | active; root config with a `projects` map            |
| Nx                         | `defaultProject`                     | deprecated in favor of `NX_DEFAULT_PROJECT` env var  |
| Angular CLI                | `defaultProject`                     | deprecated in favor of cwd inference                 |
| Cargo                      | `workspace.default-members`          | plural: root `cargo build` builds all listed members |
| Salesforce DX              | `default: true` on the member        | marker pattern; needs member enumeration             |
| Vercel / Netlify / Amplify | `rootDirectory` / `base` / `appRoot` | per-app deploy config, not a default among many      |
| GitHub Actions             | `defaults.run.working-directory`     | names the mechanism (cwd)                            |

The pattern is `default` plus the tool's own noun for the unit: Angular, Nx, and Ionic say "project", Cargo says "members", Salesforce says "package directories". vp's noun is "package" (the picker, `vp run` docs, `vt_workspace`, pnpm vocabulary), hence `defaultPackage`.

Rejected: `defaultProject` (collides with Vitest `test.projects`, and the picker says "package"), `defaultWorkspace` ("workspace" means the whole monorepo in vp/pnpm vocabulary), `defaultMembers` (plural, implies running in many packages; meaningless without a workspace), `appRoot`/`rootDirectory`/`base` (collide with Vite's `root`/`base` options), member markers (need enumeration, impossible without workspace metadata). The Angular and Nx deprecations do not transfer: cwd inference is built into the resolution order, and per-environment flexibility is open question 2.

The `-C` scheme does not change this conclusion. Tools with `-C`-style flags (git, make, tar, ninja, terraform, pnpm, yarn, bun) ship the flag with no config-file default at all, and tools that do have a directory config name it after the mechanism precisely because it applies to everything they run (just's `set working-directory`, GitHub Actions' `defaults.run.working-directory`, per-task `cwd` in vp's own `run.tasks`). `defaultPackage` is neither: it selects a member, only for the app commands, only when bare at the root. A mechanism name like `defaultCwd` or `defaultDir` would promise vp-wide effect it does not have; the member-selection name matches its member-selection scope.
