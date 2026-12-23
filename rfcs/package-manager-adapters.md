# RFC: Package Manager Definitions and Adapters

## Summary

Let Vite+ support a new package manager (PM) one command at a time. Each PM has one definition and **one Rust file per supported command**. The global `vp` binary and the local `vite-plus` package use the same definitions, argument types, and command runner.

The first adapter would let projects use `vp install`, `vp add`, `vp remove`, `vp update`, and `vp pm ci` with an existing `aube` executable on `PATH`. Vite+ can add downloads, shims, project creation, and migration independently.

## Motivation

In Vite+ 1.11.1, a project with `"packageManager": "aube@2.12.0"` can run a script with `vp run`, but `vp install` reports an unsupported manager. Remove the declaration and leave only `aube-lock.yaml`, and the local CLI can run `pnpm install` in that same project.

Requests for [utoo](https://github.com/voidzero-dev/vite-plus/issues/1379), [Aube](https://github.com/voidzero-dev/vite-plus/issues/1593), [Deno](https://github.com/voidzero-dev/vite-plus/issues/1886), and [Nub](https://github.com/voidzero-dev/vite-plus/issues/1959) raised the same maintenance question. How much work does Vite+ take on when it recognizes another PM?

The [first Aube PR](https://github.com/voidzero-dev/vite-plus/pull/1762) changed 24 Rust command files alongside detection, installation, shims, and project configuration. Since then, [#2140](https://github.com/voidzero-dev/vite-plus/pull/2140) consolidated command handling in `vp_pm_cli`, and [#2398](https://github.com/voidzero-dev/vite-plus/pull/2398) extended `vp env` to manage PM installations.

Two constraints remain in the current design.

- [`resolve_for_manager<A>`](../crates/vp_pm_cli/src/resolution/resolve.rs) requires every listed PM to implement `Resolve<A>`. Adding a fifth bound would require implementations across all 38 [command modules](../crates/vp_pm_cli/src/resolution/commands/mod.rs).
- [`PackageManagerType`](../crates/vp_pm_cli/src/package_manager.rs) identifies both project choices and families that Vite+ can manage. Adding a name to that list also affects environment setup and version management.

[Void #1108](https://github.com/voidzero-dev/void/pull/1108) centralized PM definitions while leaving specialized behavior with its implementation. [`ni`](https://github.com/made-in-common/ni/pull/348) added Aube integration after [its detector](https://github.com/made-in-common/package-manager-detector/pull/69) learned to recognize Aube. Vite+ can follow both examples while keeping its typed command translations.

## Design

### One definition per package manager

Keep a static list of `PackageManagerDefinition` values in `vp_pm_cli::managers`. Each PM declares its own definition in `managers/<name>/mod.rs`. Reserve the word _registry_ for package sources such as the npm registry.

| Definition field       | Purpose                                          | Initial Aube value                              |
| ---------------------- | ------------------------------------------------ | ----------------------------------------------- |
| Canonical name         | Match project declarations                       | `aube`                                          |
| Executable and aliases | Identify the executable for each tool name       | `aube`, with `aubr` and `aubx` as related tools |
| Detection markers      | Identify projects without a declaration          | `aube-lock.yaml`, `aube-workspace.yaml`         |
| Provisioning policy    | Choose how Vite+ obtains an executable           | `SystemOnly`                                    |
| Command adapter        | Dispatch supported operations                    | `aube::commands`                                |
| Optional integrations  | Enable shims, creation, and migration separately | All disabled                                    |

Keep canonical names separate from tool aliases. For example, `pnx` invokes `pnpx`, but a project declares `pnpm`. Recognizing an alias never creates a shim. Derive lookups and lists for each operation from the definitions. Keep file detection priority, menu order, and default shim order independent.

During migration, keep `PackageManagerType` for the four families with managed installations. A definition can refer to an existing family or use a system executable directly. A system-only PM cannot enter a download path or acquire a default shim through `PackageManagerType::ALL`.

### Source layout

The target layout below expands the first five Aube commands. The other PMs follow the same convention as their implementations move. The tree omits unrelated files.

```text
crates/vp_pm_cli/src/
├── cli.rs                         # Public commands and aliases
├── dispatch.rs                    # Shared dispatch for both CLIs
├── commands/                      # Typed arguments and common validation
│   ├── mod.rs
│   ├── install.rs
│   ├── add.rs
│   ├── remove.rs
│   ├── update.rs
│   ├── ci.rs
│   └── ...
├── managers/
│   ├── mod.rs                     # Definitions and lookups
│   ├── definition.rs
│   ├── adapter.rs                 # PackageManagerAdapter
│   ├── shared/
│   │   ├── mod.rs
│   │   └── frozen_install.rs
│   ├── npm/
│   ├── pnpm/
│   │   ├── mod.rs
│   │   ├── switch.rs
│   │   └── commands/
│   │       ├── mod.rs
│   │       ├── add.rs
│   │       ├── ci.rs
│   │       └── ...
│   ├── yarn/
│   ├── bun/
│   └── aube/
│       ├── mod.rs
│       └── commands/
│           ├── mod.rs             # Module declarations and dispatch only
│           ├── install.rs
│           ├── add.rs
│           ├── remove.rs
│           ├── update.rs
│           └── ci.rs
├── detection/                     # Project declarations and file selection
├── provision/                     # System lookup, downloads, cache, integrity
└── resolution/                    # Resolve, diagnostics, command builder, runner
```

- `commands/<command>.rs` owns the public argument type, conflicts, and normalization rules shared by all PMs.
- `managers/<pm>/commands/<command>.rs` owns that PM's option support, version checks, argument order, diagnostics, and unit tests. Even a one-line call to a shared helper gets its own file.
- `managers/<pm>/commands/mod.rs` routes typed commands to their modules. An unsupported command has no file and takes the default error path.
- `managers/shared/` holds reusable behavior with the same semantics across PMs. For example, `aube/commands/ci.rs` can call the same frozen-install helper as `pnpm/commands/ci.rs`. A future Aube-specific change stays in `ci.rs`.

Use the canonical operation as the file name. Aliases share a file. For example, `vp info` and `vp pm view` both use `view.rs`. A command group such as `vp pm config` keeps its typed subcommands in `config.rs`.

### Select the project's package manager once

Both CLIs use the same selection result. It carries the declared version requirement, optional integrity hash, selection source, project root, and discovered workspace and lockfile paths. Detection reads project metadata without starting a PM or accessing the network.

| Selection                         | Behavior                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| Known PM                          | Use its definition. If the command or executable is unavailable, report the problem and stop.    |
| Unknown explicit `packageManager` | Preserve the name. Allow operations that need no PM. Reject PM operations before changing files. |
| No selection                      | Keep the caller's existing default or prompt.                                                    |

Preserve [selection precedence](../docs/guide/env.md#package-manager-selection), including explicit overrides, `VP_PACKAGE_MANAGER`, `packageManager`, and `devEngines.packageManager`. Keep the existing version validation and the [array and `onFail` rules](./dev-engines.md) for `devEngines`. Once a supported entry wins, a missing executable cannot silently select another PM.

PM identity and file format are independent. [Aube can keep other managers' lockfiles](https://aube.sh/package-manager/lockfiles), so only Aube-specific files can select Aube through file detection. With no explicit selection, check Aube's own markers before the existing file checks. Keep the relative order of those checks unchanged.

| Project files                                                          | Selected PM | File to preserve    |
| ---------------------------------------------------------------------- | ----------- | ------------------- |
| `"packageManager": "aube@2.13.0"` and `pnpm-lock.yaml`                 | Aube        | `pnpm-lock.yaml`    |
| `devEngines.packageManager.name` set to `aube` and `package-lock.json` | Aube        | `package-lock.json` |
| `aube-lock.yaml` and `pnpm-workspace.yaml`                             | Aube        | Both files          |
| Only `pnpm-lock.yaml`                                                  | pnpm        | `pnpm-lock.yaml`    |

Keep workspace root discovery in `vt_workspace` so that commands run from a member and from the root agree. Coordinate the new marker with [Vite Task #423](https://github.com/voidzero-dev/vite-task/pull/423). When Aube is selected and both YAML files exist, follow [Aube's workspace precedence](https://aube.sh/package-manager/workspaces) and use `aube-workspace.yaml`. An explicit pnpm selection continues to use `pnpm-workspace.yaml`.

### Resolve only the commands a PM supports

1. Parse the shared `PackageManagerCommand`. Keep global package operations such as `vp add -g` in the global CLI's package store. The local CLI continues to reject them.
2. Validate the command mode before converting arguments. Normalize `vp install <packages>` to `AddArgs` once, so that both spellings use the same adapter and option checks.
3. Dispatch the normalized command to the selected PM's adapter. Each supported arm calls the existing typed `resolve(&dialect, args)` with its own `Resolve<Args>` implementation. This requires a bound only for the selected command and dialect.
4. Build a `CommandResolution` with the existing diagnostics and `CommandBuilder`. Share executable binding and the runner across adapters. Keep process execution and filesystem changes out of the resolver.

For example, the dispatch in `managers/aube/commands/mod.rs` would look like this. Each command file supplies one `Resolve<Args>` implementation for `Aube`.

```rust
use PackageManagerCommand::{Add, Install, Pm, Remove, Update};

match command {
    Install(args) => resolve(&aube, args),
    Add(args) => resolve(&aube, args),
    Remove(args) => resolve(&aube, args),
    Update(args) => resolve(&aube, args),
    Pm(PmCommand::Ci(args)) => resolve(&aube, args),
    other => unsupported_command("aube", other),
}
```

The existing four families can keep using the current four-way resolver while their `Resolve<Args>` implementations move. Switch each family to adapter dispatch when all its commands have moved. Preserve existing version checks, documented fallbacks, exit statuses, and native arguments after `--`.

New adapters must opt into each translated option. The current [`#[pm_args]` macro](../crates/vp_pm_cli_macros/src/lib.rs) only diagnoses fields marked `not_supported(...)`. A new PM would otherwise accept unreviewed flags. Start with exhaustive destructuring of the supported argument types, including flattened fields. Use the existing `ArgActivation` checks to report active unsupported options. Adding a field then forces a decision at compile time. Forward native arguments after `--` unchanged for supported commands.

Follow [#2775](https://github.com/voidzero-dev/vite-plus/pull/2775) for unsupported options. Reject the whole operation with a nonzero exit status before running the command. A missing command implementation also returns an error. A successful `Noop` would make CI report that an operation ran.

### Aube command behavior

| Vite+ request                                | Proposed result                                           |
| -------------------------------------------- | --------------------------------------------------------- |
| `vp install`                                 | `aube install`                                            |
| `vp install --frozen-lockfile`               | `aube install --frozen-lockfile`                          |
| `vp install -D vitest` or `vp add -D vitest` | `aube add -D vitest`                                      |
| `vp add --filter web react`                  | `aube --filter web add react`                             |
| `vp add -w react`                            | `aube add -w react`                                       |
| `vp add --workspace react`                   | Reject the option. No files change.                       |
| `vp remove react`                            | `aube remove react`                                       |
| `vp update react`                            | `aube update react`                                       |
| `vp pm ci`                                   | `aube install --frozen-lockfile`                          |
| `vp pm publish`                              | Report that the Aube adapter does not support publishing. |

Two differences explain why Aube needs its own adapter.

- [`vp add --workspace`](../docs/guide/package-management/add.md) requires the dependency to exist in the workspace. [`aube add --workspace`](https://aube.sh/cli/add) writes to the workspace root. Forwarding the flag could modify the wrong manifest.
- [`vp pm ci`](../docs/guide/package-management/ci.md) requests a frozen lockfile. [`aube ci`](https://aube.sh/package-manager/ci) also removes `node_modules`. The adapter uses the frozen install to preserve the existing installation when possible.

### Executable and environment management

Select the provisioning policy before the [global CLI prepares the PM on `PATH`](../crates/vp_global_cli/src/commands/mod.rs). Apply the same policy in the [local CLI](../crates/vp_pm_cli/src/local_cli.rs) even when a global installation exists. Keep Node.js selection independent.

For `SystemOnly`, look up the registered executable with `vp_command::find_external_tool`, skip Vite+ shims, and run the resolved absolute path. A missing executable gives an installation hint. Vite+ never uses a name from an unknown declaration as a program or package to download.

Aube handles [project version switching](https://aube.sh/settings/#setting-managepackagemanagerversions) and can download a version itself. Only probe the effective version for a supported PM operation that needs it. Fail before the operation if the version does not satisfy the requirement. The initial adapter cannot verify an integrity pin, so it must reject such pins before starting Aube. Reading project metadata or running an unrelated task must never start Aube.

Keep managed installation separate. [Aube's npm wrapper](https://aube.sh/installation#from-npm) needs a lifecycle script to fetch the native binary. A future managed provider must define how it obtains and verifies each platform binary before enabling downloads or shims. The first adapter leaves `vp env setup`, direct PM shims, and the managed cache unchanged.

### Project creation and migration

The [NAPI workspace detector](../packages/cli/binding/src/package_manager.rs) currently maps both an unsupported PM and an absent PM to an empty result. Expose the selection state, source, and actual file paths to TypeScript. Filter the PM choices by the requested operation and preserve the existing prompt order.

An existing project that selects Aube must get a clear error before `vp create` or `vp migrate` attempts unsupported PM-specific edits. Never substitute a default manager for that selection. When those integrations are ready, keep catalog, override, and build-script edits in TypeScript. Choose the editor by the actual file format and the write policy by the selected PM.

## Rollout and verification

1. Extract definitions for npm, pnpm, Yarn, and Bun. Test canonical names, alias targets, marker precedence, menu order, and the existing set of shims.
2. Share the project selection result across the global CLI, local CLI, and NAPI. Cover unknown declarations, absent declarations, overrides, and `devEngines` arrays.
3. Extract command normalization and executable binding. Add the adapter interface and port one command at a time. Compare argument vectors, diagnostics, and exit statuses for the original four PMs.
4. Add the five Aube command files and their unit tests. Coordinate workspace discovery with Vite Task before enabling the workspace marker. Add [CLI snapshot fixtures](../crates/vp_cli_snapshots/tests/cli_snapshots/README.md) for both CLI flavors using isolated homes, recording executables, and the local registry.
5. Evaluate managed installation, shims, `create`, and `migrate` separately. Each integration needs tests for its own behavior before it becomes available.

For Aube, test a pin alongside a pnpm lockfile, a workspace member, both YAML files, and a missing executable. Assert that rejected requests never invoke a fallback PM or modify the manifest or lockfile. Verify that `vp run` can execute a local script without Aube installed. The remote fallback in `vpx` must report unsupported `dlx` until that command has an adapter.

## Maintenance trade-offs

One file per command creates more small files and spreads comparisons across PM directories. A shared table of test cases can compare the same request across all adapters. The consistent path lets contributors find an implementation and its tests without deciding when a command is large enough to split.

A contributor adding a system-only PM registers one definition, adds files for the commands it supports, and supplies detection and command tests. Existing PM directories stay untouched unless two implementations can share a tested helper. All adapters ship with Vite+. This proposal introduces no runtime plugin API.
