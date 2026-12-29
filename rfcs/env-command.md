# RFC: `vp env` - Unified JavaScript Environment Management

## Summary

This RFC defines system-wide, IDE-safe Node.js and package-manager management through a shim-based architecture. The environment contains one Node.js runtime and one selected package manager; npm, pnpm, Yarn, and Bun remain independently callable families.

## Breaking revision: unified environments

The original Node.js-only command model was extended as a breaking change. Bare component-wide commands now operate on Node.js and package managers together, while unqualified version arguments remain Node.js for compatibility:

```bash
vp env pin 22.0.0               # Node.js only (legacy-compatible)
vp env pin pnpm@10.18.0         # Package manager only
vp env pin 22.0.0 pnpm@10.18.0  # Both
```

Selectors are `node`, `pm`, `npm`, `pnpm`, `yarn`, and `bun`. `pm` selects every family for listing and cleanup, but the single project-selected manager for `current`, `pin`, `unpin`, `use`, and execution.

Node and package-manager modes persist independently. `nodeShimMode` stores the Node mode and accepts the legacy `shimMode` field while reading older configurations. Missing package-manager modes default to managed without inheriting Node state, and only package-manager mode commands or first-use choices persist them.

Package-manager resolution priority is explicit override, `VP_PACKAGE_MANAGER` or `.session-package-manager`, top-level `packageManager`, `devEngines.packageManager`, lockfile/config detection, `defaultPackageManager`, then the existing fallback. The resolver is non-mutating and shared by env inspection, shims, `vp install`, `use`, and `exec`.

The JSON contracts for `current`, `list`, and `list-remote` are intentionally breaking. `current` exposes `node` and `package_manager` objects. Local and remote lists expose `node` plus a `package_managers` object keyed by family. Scoped calls omit unselected fields, and multi-registry remote listing emits no partial output on failure.

## Motivation

### Current Pain Points

1. **IDE Integration Issues**: GUI-launched IDEs (VS Code, Cursor) often don't see shell-configured Node versions because they inherit PATH from the system environment, not shell rc files.

2. **Version Manager Fragmentation**: Users must choose between nvm, fnm, volta, asdf, or mise - each with different setup requirements and shell integrations.

3. **Inconsistent Behavior**: Terminal-launched vs GUI-launched applications may use different Node versions, causing subtle bugs.

4. **Manual Version Switching**: Users must remember to run `nvm use` or similar when entering projects.

### Proposed Solution

[`VpDirs`](./directory-layout.md#category-mapping) resolves the directories used
throughout this RFC. For shell setup, use the paths printed by `vp env setup`.

- Shell setup prepends `<BIN>` to `PATH` and appends `<DATA>/fallback-bin`.
- `<BIN>` contains the `vp` launcher and managed-mode shims. System-first shims live in the fallback directory so system tools take precedence.
- Unix uses symlinks and Windows uses trampoline executables to dispatch calls to `vp`.
- The CLI resolves and installs Node.js through `vp_js_runtime`.

## Command Usage

### Setup Commands

```bash
# Initial setup - creates shims and shows PATH configuration instructions
vp env setup

# Force refresh shims (after vp binary upgrade)
vp env setup --refresh

# Set the global default Node.js version (used when no project version file exists)
vp env default 20.18.0
vp env default lts        # Use latest LTS version
vp env default latest     # Use latest version (not recommended for stability)

# Show current default version
vp env default

# Control shim mode
vp env on             # Enable managed mode (shims always use vite-plus Node.js)
vp env off            # Enable system-first mode (shims prefer system Node.js)
```

### Diagnostic Commands

```bash
# Comprehensive system diagnostics
vp env doctor

# Show which node binary would be executed in current directory
vp env which node
vp env which npm
vp env which pnpm

# Output current environment info as JSON
vp env current --json
# Output includes Node.js and the selected package manager, if any.

# Print shell snippet for current session (fallback for special environments)
vp env --print
```

### Version Management Commands

```bash
# Pin a specific version in current directory (creates .node-version)
vp env pin 20.18.0

# Pin using version aliases (resolved to exact version)
vp env pin lts        # Resolves and pins current LTS (e.g., 22.13.0)
vp env pin latest     # Resolves and pins latest version

# Pin using semver ranges
vp env pin "^20.0.0"

# Show current pinned version
vp env pin

# Remove pin (delete .node-version file)
vp env pin --unpin
vp env unpin          # Alternative syntax

# Skip pre-downloading the pinned version
vp env pin 20.18.0 --no-install

# List installed Node.js and package-manager versions
vp env list
vp env ls             # Alias

# List Node.js and package-manager versions from their registries
vp env list-remote
vp env list-remote --lts     # Show only LTS versions
vp env list-remote 20        # Show versions matching pattern
```

### Session Version Override

```bash
# Use a specific Node.js version for this shell session
vp env use 24          # Switch to Node 24.x
vp env use lts         # Switch to latest LTS
vp env use             # Install & activate project's configured version
vp env use --unset     # Remove session override

# Options
vp env use --no-install           # Skip auto-install if version not present
vp env use --silent-if-unchanged  # Suppress output if version already active
```

**How it works:**

1. `<CONFIG>/env` includes a `vp()` shell function that intercepts `vp env use` calls
2. The wrapper sets `VP_ENV_USE_EVAL_ENABLE=1` before calling `command vp env use ...`
3. When the env var is present (wrapper active), `vp env use` outputs shell commands to stdout for eval
4. When the env var is absent in CI, `vp env use` writes a session file (`<STATE>/.session-node-version`) instead
5. The shim dispatch checks `VP_NODE_VERSION` env var first, then the session file, in the resolution chain

In PowerShell, dot-source `<CONFIG>/env.ps1` so the selection stays in the
current shell. For the default Windows split layout, use the following line.

```powershell
. "$env:APPDATA\vite-plus\env.ps1"
```

For a custom or existing single-root installation, use the script path from
`vp env setup`.

Add the matching line to the end of the PowerShell `$PROFILE` to apply it automatically in new shells:

```powershell
if (-not (Test-Path $PROFILE)) { New-Item $PROFILE -Force }
Invoke-Item $PROFILE
```

**Automatic session file (for CI):**

When `vp env use` detects a CI environment and the shell eval wrapper is not active (i.e., `VP_ENV_USE_EVAL_ENABLE` is not set), it automatically writes the resolved version to `<STATE>/.session-node-version`. Shims read this file directly from disk, so CI jobs can keep using `vp env use` without shell setup. The env var still takes priority when set, so the shell wrapper experience is unchanged.

```bash
# GitHub Actions example (no shell wrapper, session file written automatically)
- run: vp env use 20
- run: node --version   # v20.x via shim reading session file
- run: vp env use --unset  # Clean up
```

**Shell-specific output:**

| Shell            | Set                                | Unset                                 |
| ---------------- | ---------------------------------- | ------------------------------------- |
| POSIX (bash/zsh) | `export VP_NODE_VERSION=20.18.1`   | `unset VP_NODE_VERSION`               |
| Fish             | `set -gx VP_NODE_VERSION 20.18.1`  | `set -e VP_NODE_VERSION`              |
| PowerShell       | `$env:VP_NODE_VERSION = "20.18.1"` | `Remove-Item Env:VP_NODE_VERSION ...` |
| cmd.exe          | `set VP_NODE_VERSION=20.18.1`      | `set VP_NODE_VERSION=`                |

**Shell function wrappers** are included in env files created by `vp env setup`:

- `<CONFIG>/env` (POSIX - bash/zsh): `vp()` function
- `<CONFIG>/env.fish` (fish): `function vp`
- `<CONFIG>/env.ps1` (PowerShell): `function vp`
- `<BIN>/vp-use.cmd` (cmd.exe): dedicated wrapper since cmd.exe lacks shell functions

### Node.js Version Management

```bash
# Install a Node.js version
vp env install 20.18.0
vp env install lts
vp env install latest

# Uninstall a Node.js version
vp env uninstall 20.18.0

# Clean unused managed caches
vp env clean
```

`vp env clean` keeps the current and configured default versions of Node.js and each package manager. It removes all cached copies of unused versions. See [Clean Command](#clean-command) for details.

### Global Package Commands

```bash
# Install a global package
vp install -g typescript
vp install -g typescript@5.0.0

# Install with specific Node.js version
vp install -g --node 22 typescript
vp install -g --node lts typescript

# Force install (auto-uninstalls conflicting packages)
vp install -g --force eslint-v9    # Removes 'eslint' if it provides same binary

# List installed global packages
vp list -g
vp list -g --json

# Example output (table format with colored package names):
# Package            Node version   Binaries
# ---                ---            ---
# pnpm@10.28.2      22.22.0        pnpm, pnpx
# serve@14.2.5      22.22.0        serve
# typescript@5.9.3  22.22.0        tsc, tsserver

# Uninstall a global package
vp remove -g typescript

# Update global packages
vp update -g              # Update all global packages
vp update -g typescript   # Update specific package
```

### Daily Usage (After Setup)

```bash
# These commands are intercepted by shims automatically
node -v           # Uses project-specific version
npm install       # Uses packageManager npm@<version> when explicitly configured, otherwise Node-bundled npm
npx vitest        # Uses packageManager npm@<version> when explicitly configured, otherwise Node-bundled npx
```

Package-manager shims use `packageManager` only when the invoked command matches the configured manager or one of its generated aliases. For example, `packageManager: "npm@11.14.0"` makes the `npm` and `npx` shims run npm 11.14.0, while `packageManager: "pnpm@10.19.0"` does not turn `npm install` into `pnpm install`; `npm` falls back to the npm available through the resolved Node.js runtime. Alias pairs follow the package-manager download layout: `npm`/`npx`, `pnpm`/`pnpx`, `yarn`/`yarnpkg`, and `bun`/`bunx`.

## Architecture Overview

### Single-Binary Multi-Role Design

The `vp` binary serves dual purposes based on `argv[0]`:

```
argv[0] = "vp"        → Normal CLI mode (vp env, vp build, etc.)
argv[0] = "node"      → Shim mode: resolve version, exec node
argv[0] = "npm"       → Shim mode: resolve version, exec npm
argv[0] = "npx"       → Shim mode: resolve version, exec npx
```

### Shim dispatch and storage

For example, when a shell runs `node app.js` in managed mode, it finds
`<BIN>/node` on Unix or `<BIN>/node.exe` on Windows. The shim dispatches to
`vp`, which [resolves the Node.js version](#version-resolution-priority),
ensures the runtime is installed, and runs the selected binary with `app.js`.

The [directory layout](./directory-layout.md#resolution-chain) supports both
split installations and single-root installations. An absolute `VP_HOME` selects
a single root. Existing installations with `~/.vite-plus/current` also keep
their single root. The presence of `~/.vite-plus` alone is insufficient.

### config.json Format

```json
// <CONFIG>/config.json

{
  // Default Node.js version when no project version file is found
  // Set via: vp env default <version>
  "defaultNodeVersion": "20.18.0",

  // Alternatively, use aliases:
  // "defaultNodeVersion": "lts"     // Always use latest LTS
  // "defaultNodeVersion": "latest"  // Always use latest (not recommended)
  // "defaultNodeVersion": "system"  // Use the next node on PATH after the shims

  // Node.js mode: controls how all vp commands and shims resolve Node.js
  // Set via: vp env on (managed) or vp env off (system_first)
  // - "managed" (default): All vp commands and shims use vite-plus managed Node.js
  // - "system_first": All vp commands and shims prefer system Node.js, fallback to managed if not found
  "nodeShimMode": "managed",

  // `shimMode` is accepted as the legacy Node.js field name but is no longer written.
  "packageManagerShimModes": {
    "pnpm": "managed"
  }
}
```

## Version Specification

This section documents the supported version formats for `.node-version` files, `package.json` engines, and CLI commands.

### Supported Version Formats

vite-plus supports the following version specification formats, compatible with nvm, fnm, and actions/setup-node:

| Format              | Example                           | Resolution                     | Cache Expiry        |
| ------------------- | --------------------------------- | ------------------------------ | ------------------- |
| **Exact version**   | `20.18.0`, `v20.18.0`             | Used directly                  | mtime-based         |
| **Partial version** | `20`, `20.18`                     | Highest matching (prefers LTS) | time-based (1 hour) |
| **Semver range**    | `^20.0.0`, `~20.18.0`, `>=20 <22` | Highest matching (prefers LTS) | time-based (1 hour) |
| **LTS latest**      | `lts/*`                           | Highest LTS version            | time-based (1 hour) |
| **LTS codename**    | `lts/iron`, `lts/jod`             | Highest version in LTS line    | time-based (1 hour) |
| **LTS offset**      | `lts/-1`, `lts/-2`                | nth-highest LTS line           | time-based (1 hour) |
| **Wildcard**        | `*`                               | Highest matching (prefers LTS) | time-based (1 hour) |
| **Latest**          | `latest`                          | Absolute latest version        | time-based (1 hour) |

When a project declares a range, an installed release that matches comes before a newer one from the release index.

### Exact Versions

Exact three-part versions are used directly without network resolution:

```
20.18.0      → 20.18.0
v20.18.0     → 20.18.0 (v prefix stripped)
22.13.1      → 22.13.1
```

### Partial Versions

Partial versions (major or major.minor) are resolved to the highest matching version at runtime. LTS versions are preferred over non-LTS versions:

```
20           → 20.19.0 (highest 20.x LTS)
20.18        → 20.18.3 (highest 20.18.x)
22           → 22.13.0 (highest 22.x LTS)
```

### Semver Ranges

Standard npm/node-semver range syntax is supported. LTS versions are preferred within the matching range:

```
^20.0.0      → 20.19.0 (highest 20.x.x LTS)
~20.18.0     → 20.18.3 (highest 20.18.x)
>=20 <22     → 20.19.0 (highest in range, LTS preferred)
18 || 20     → 20.19.0 (highest LTS in either range)
18.x         → 18.20.5 (highest 18.x)
```

### LTS Aliases

LTS (Long Term Support) versions can be specified using special aliases, following the pattern established by nvm and actions/setup-node:

**`lts/*`** - Resolves to the latest (highest version number) LTS version:

```
lts/*        → 22.13.0 (latest LTS as of 2025)
```

**`lts/<codename>`** - Resolves to the highest version in a specific LTS line:

```
lts/iron     → 20.19.0 (highest v20.x)
lts/jod      → 22.13.0 (highest v22.x)
lts/hydrogen → 18.20.5 (highest v18.x)
lts/krypton  → 24.x.x (when available)
```

Codenames are case-insensitive (`lts/Iron` and `lts/iron` both work).

**`lts/-n`** - Resolves to the nth-highest LTS line (useful for testing against older supported versions):

```
lts/-1       → 20.19.0 (second-highest LTS, when latest is 22.x)
lts/-2       → 18.20.5 (third-highest LTS)
```

### LTS Codename Reference

| Codename | Major Version | LTS Status                   |
| -------- | ------------- | ---------------------------- |
| Hydrogen | 18.x          | Maintenance until 2025-04-30 |
| Iron     | 20.x          | Active LTS until 2026-04-30  |
| Jod      | 22.x          | Active LTS until 2027-04-30  |
| Krypton  | 24.x          | Will be LTS starting 2025-10 |

New LTS codenames are added dynamically based on the Node.js release schedule. vite-plus fetches the version index from nodejs.org to resolve codenames, ensuring new LTS versions are supported automatically.

### Version Resolution Priority

When resolving which Node.js version to use, vite-plus checks the following sources in order. 2–5 are checked in the current directory, walking up to the filesystem root; the first directory with any of them wins. 6–7 apply only when none is found. Global package commands skip 2–5:

0. **`VP_NODE_VERSION` env var** (session override, highest priority)
   - Set by `vp env use` via shell wrapper eval
   - Overrides all file-based resolution

1. **`.session-node-version`** file (session override)
   - Written by `vp env use` to `<STATE>/.session-node-version` in CI
   - Preserves wrapper-less CI behavior without making Windows interactive shells global
   - Deleted by `vp env use --unset`

2. **`.node-version`** file
   - Simple format: one version per file

3. **`package.json#devEngines.runtime`**
   - Development-environment requirement field (see [RFC: devEngines Support](./dev-engines.md))

4. **`package.json#engines.node`**
   - Consumer-facing npm constraint field

5. **`.nvmrc`** file
   - nvm-compatible version file

6. **User default** (`<CONFIG>/config.json`)
   - Set via `vp env default <version>`
   - `system` selects the next `node` on PATH after the shims (see [Default `system`](#default-system))

7. **System default** (latest LTS)
   - Fallback when no version source is found

### Node.js Selection for npm Templates in `vp create`

`vp create` runs an npm template on the resolved version, with one exception. When that version comes from source 6 or 7 and is outside the `engines.node` range of the template, `vp create` selects a release that both the template and `vite-plus` support. It prefers an installed release, then the newest LTS, then the highest version.

The range of the version that the registry reports for the tag decides whether a selection is necessary. A package manager can run another version of the template: it can reuse a cached version, or hold back a new one with a minimum release age. If the range excludes the resolved Node.js version, `vp create` therefore asks the package manager for its version with `vp add --save-exact --lockfile-only`. This command runs in a temporary directory with the project settings that `vp dlx` applies, and runs no install script. `vp create` then selects Node.js for the range of that version, and passes the exact version to `vp dlx`. If the package manager reports no exact version, `vp create` uses the range from the registry.

Without a system npm, the npm of the selected Node.js release runs the template for Yarn Classic, and for npm after `vp env off npm`. `vp create` then asks that npm too. An older npm ignores newer settings such as `min-release-age`, so the two can select different versions.

After `vp env off npm`, a system npm on PATH goes before the npm of each Node.js release. It keeps that position on the selected release, whichever package manager the new project uses. A new npm project gets the version of that system npm.

Sources 0 to 5 are a choice for the session or the project, so `vp create` keeps them. It also keeps the system Node.js of the default `system`, and it keeps the resolved version in an existing monorepo, and when it finds no matching release, cannot download it, or cannot start it. If no release is available for the version that the package manager selected, `vp create` passes the original specifier to `vp dlx`. For a template without a version, npm can then select an older version that supports the resolved Node.js version.

The selection does not change the user default and writes no Node.js version to the new project. If the project declares no version, the summary suggests a `vp env pin` command. After `vp env off npm`, and without such a system npm, a new project gets the npm version of the Node.js release that installs it, also when `VP_PACKAGE_MANAGER` names another version. With `--keep-existing`, the version files that the target already has can select that release. If that release cannot be downloaded, `vp create` declares npm without a version, so a later install accepts its npm.

After `vp env off npm`, and without such a system npm, a template can declare an npm version in `devEngines.packageManager` that excludes the npm of the selected release. If the npm of the resolved version matches, `vp create` runs only the template on the selected release. The resolved version then installs and formats the project, and the summary suggests no pin.

### Cache Behavior

Version resolution results are cached for performance:

- **Exact versions**: Cached until the source file mtime changes
- **Range versions** (partial, semver, LTS aliases): Cached with 1-hour TTL, or until the installed releases that match a project's range change

This ensures that:

- Exact version pins are fast and deterministic
- LTS aliases automatically use newer patch versions

### File Format Compatibility

The `.node-version` file format is intentionally simple and compatible with other tools:

```
# Supported content (one per file):
20.18.0
v20.18.0
20
lts/*
lts/iron
^20.0.0

# Comments are NOT supported
# Leading/trailing whitespace is trimmed
# Only the first line is used
```

**Compatibility matrix:**

| Tool               | `.node-version` | `.nvmrc` | LTS aliases | Semver ranges |
| ------------------ | --------------- | -------- | ----------- | ------------- |
| vite-plus          | ✅              | ✅       | ✅          | ✅            |
| nvm                | ❌              | ✅       | ✅          | ✅            |
| fnm                | ✅              | ✅       | ✅          | ✅            |
| volta              | ✅              | ❌       | ❌          | ❌            |
| actions/setup-node | ✅              | ✅       | ✅          | ✅            |
| asdf               | ✅              | ❌       | ❌          | ❌            |

See [Runtime Directory Structure](./js-runtime.md#runtime-directory-structure)
for the location of installed Node.js versions and the version index.

## Implementation Architecture

### File Structure

```
crates/vp_global_cli/
├── src/
│   ├── main.rs                       # Entry point with shim detection
│   ├── cli.rs                        # Add Env command
│   ├── shim/
│   │   ├── mod.rs                    # Shim module root
│   │   ├── dispatch.rs               # Main shim dispatch logic
│   │   ├── exec.rs                   # Platform-specific execution
│   │   └── cache.rs                  # Resolution cache
│   └── commands/
│       └── env/
│           ├── mod.rs                # Env command module
│           ├── config.rs             # Configuration and version resolution
│           ├── setup.rs              # setup subcommand implementation
│           ├── doctor.rs             # doctor subcommand implementation
│           ├── which.rs              # which subcommand implementation
│           ├── current.rs            # current implementation
│           ├── default.rs            # default subcommand implementation
│           ├── on.rs                 # on subcommand implementation
│           ├── off.rs                # off subcommand implementation
│           ├── pin.rs                # pin subcommand implementation
│           ├── unpin.rs              # unpin subcommand implementation
│           ├── list.rs               # list subcommand implementation
│           └── use.rs                # use subcommand implementation
```

### Shim Dispatch Flow

1. Check `VP_PATH_INJECTED_TOOLS` for the invoked tool. If present, find its real binary in PATH, excluding Vite+ shims.
2. Check `VP_BYPASS` and the configured managed/system-first mode.
3. Resolve and install the requested runtime or package manager when needed.
4. Prepare child PATH through the shared tool-path helper, recording each supplied tool and its aliases.
5. Execute the real binary with both PATH and `VP_PATH_INJECTED_TOOLS`.

### Injected Tool Tracking

`VP_PATH_INJECTED_TOOLS` is a comma-separated set such as `node,npm,npx,pnpm,pnpx`.
It records tools whose real binary directories Vite+ has prepared in PATH, rather
than whether any ancestor has run a shim. A tool missing from the set goes through
normal resolution. A recorded tool uses PATH lookup with the existing self/shim
exclusions, preventing recursive execution of Vite+ itself.

The shared helper constructs PATH and the tool set together. Injection of another
manager adds its tools without discarding the inherited set. Explicit
`vp env exec --node` and `--package-manager` selections prepend the requested
versions and update the child environment. Ordinary Unix shims, Windows
trampolines, and `vp env exec` shim mode share the same dispatch behavior.

Package-manager installations report the executables available in their bin
directory; a system installation may lack an alias. Bundled npm follows the
selected Node runtime, while an independently selected npm keeps its own bin
directory ahead of the runtime's bundled npm.
A system-first npm on PATH keeps its position, whichever package manager the
project selects: neither the bundled npm nor the npm that the project pins goes
before it. For a managed runtime, a directory with only the selected `node` then
goes first on PATH. The bin directory of the runtime goes last, so its other
tools, such as Corepack, stay available. The shims, the package-manager commands
such as `vp install` and `vp dlx`, the commands that run in JavaScript such as
`vp run` and `vp exec`, and `vp env exec` follow this rule. An npm version in the
arguments of `vp env exec` wins over the system npm.

The system npm runs on the selected `node`. Some npm installs start a fixed
Node.js instead: on Windows, the launchers prefer the `node.exe` beside them, and
Fedora writes the path of one Node.js into `npm-cli.js`. For these, a directory in
`<CACHE>/npm-launcher` goes before the directory of the system npm. Its `npm` and
`npx` start the same npm on the `node` of PATH, so `devEngines.runtime` and
`npm_node_execpath` agree with the selected Node.js.

JS delegation retains the order of directories already on PATH. Explicit version
selection promotes its selected directories instead; both use the shared helper's
existing `PrependOptions` policy.

`VP_BYPASS` remains a separate PATH-style list of Vite+ directories to exclude.
It prevents loops between multiple installations in system-first mode and is
preserved through `vp env exec`.

Under `VP_BYPASS` and for the [default `system`](#default-system), the managed
shims can come before another version manager on PATH. A manager without a
selected version runs the next tool on PATH, which is the Vite+ shim again. Each
shim therefore records the system tool that it runs in `VP_BYPASS_HANDOFF`, and
the next shim reads the record:

- If the tool, the arguments, or the working directory differ, a program ran. The
  shim searches PATH from the start, because a manager can select a version for a
  child in another directory.
- If they are the same, the manager came back, or a program started itself again.
  The process ID does not tell them apart: `process.execve` keeps it, and a
  manager can start a new process. The file does not either, because the shim of a
  manager can be a script, a link, or a copy. The Vite+ shim therefore runs that
  tool once with `--version` and `VP_SYSTEM_TOOL_QUERY`. If the manager comes back
  again, the shim that it runs prints a fixed answer, and the first shim skips the
  manager. A version means that the tool itself ran.
- If that tool is no longer on PATH, and both answers lead to the same next tool,
  the shim does not run this check. Volta, for example, removes its directory from
  PATH before it comes back.
- The manager can also run other commands while the shim asks it, such as
  `node -p process.version`. The shims of the asked tool then skip the directory of
  the manager. The shims of other tools search all of PATH, because `npm` can need
  the `node` beside it. No shim asks a tool during a question, or the questions
  could start each other without end.
- If the tool gives no answer, the shim skips the directory only in the same
  process. The shim asks only Node.js and the package managers. The binary of a
  global package can ignore `--version` and start its normal work, so the same rule
  applies to it.
- After 50 nested tools, each within 10 seconds of the previous one, the shim
  fails and names the directory. Under `VP_BYPASS`, the user can add it to the
  variable. This stops a manager that adds an argument to every call, or that
  starts a new process for the binary of a global package.

The limit counts nested runs. A manager without a version that runs several
different `node` commands for each call can therefore still start many processes.
The shim cannot stop a manager that clears the environment, because the record is
lost. A manager that runs the next `node` with the arguments of the question, to
select a version from the output, gets the fixed answer. Vite+ can then skip the
manager although it selects a version.

## Design Decisions

### 1. Single Binary with argv[0] Detection

**Decision**: Use a single `vp` binary that detects shim mode from `argv[0]`.

**Rationale**:

- Simplifies upgrades (update one binary, refresh shims)
- Reduces disk usage vs separate binaries
- Consistent behavior across all tools
- Already proven pattern (used by fnm, volta)

### 2. Symlinks for Shims (Unix)

**Decision**: Use symlinks for all shims on Unix, pointing to the vp binary.

**Rationale**:

- Symlinks preserve argv[0] - executing a symlink sets argv[0] to the symlink path, not the target
- Proven pattern used by Volta successfully
- A single binary handles all managed shims
- No binary accumulation issues (symlinks are just filesystem pointers)

### 3. Trampoline Executables for Windows

**Decision**: Use lightweight trampoline `.exe` files on Windows instead of `.cmd` wrappers. Each trampoline detects its tool name from its own filename, sets `VP_SHIM_TOOL`, and spawns `vp.exe`. See [RFC: Trampoline EXE for Shims](./trampoline-exe-for-shims.md).

**Rationale**:

- `.cmd` wrappers cause "Terminate batch job (Y/N)?" prompt on Ctrl+C
- `.exe` files work in all shells (cmd.exe, PowerShell, Git Bash) without needing separate wrappers
- Single trampoline binary (~100-150KB) copied per tool — no `.cmd` + shell script pair needed
- Ctrl+C handled cleanly via `SetConsoleCtrlHandler`

### 4. execve on Unix, spawn on Windows

**Decision**: Use `execve` (process replacement) on Unix, `spawn` on Windows.

**Rationale**:

- `execve` preserves PID, signals, and process hierarchy on Unix
- Windows doesn't support `execve`-style process replacement
- `spawn` on Windows with proper exit code propagation is standard practice

### 5. Keep installed tools separate from disposable caches

Managed runtimes and package managers live under `<DATA>` so clearing
`<CACHE>` leaves installed tools available. See [Directory Layout](./directory-layout.md#category-mapping).

### 6. mtime-Based Cache Invalidation

**Decision**: Invalidate resolution cache when version file mtime changes.

**Rationale**:

- Fast O(1) validation (stat call)
- No need to re-parse files on every invocation
- Content changes trigger mtime updates
- Simple and reliable

## Error Handling

### No Version File Found (Default Fallback)

When no version file is found, vite-plus uses the configured default version:

```bash
$ node -v
v20.18.0  # Uses user-configured default (set via 'vp env default 20.18.0')

# If no default configured, uses latest LTS
$ node -v
v22.13.0  # Falls back to latest LTS
```

The resolution order is below. 2–5 are checked in the current directory, walking up to the filesystem root; the first directory with any of them wins. 6–7 apply only when none is found:

0. `VP_NODE_VERSION` env var (session override)
1. `.session-node-version` file (session override)
2. `.node-version`
3. `package.json#devEngines.runtime`
4. `package.json#engines.node`
5. `.nvmrc`
6. **User Default**: Configured via `vp env default <version>` (stored in `<CONFIG>/config.json`), or the system Node.js for `system`
7. **System Default**: Latest LTS version

### Installation Failure

```bash
$ node -v
vp: Failed to install Node 20.18.0: Network error: connection refused
vp: Check your network connection and try again
vp: Or set VP_BYPASS=1 to use system node
```

### Tool Not Found

```bash
$ npx vitest
vp: Tool 'npx' not found in Node 14.0.0 installation
vp: npx is available in Node 5.2.0+
```

### PATH Misconfiguration

Run `vp env doctor` to check which binaries the shell finds. In managed mode,
the shim directory should come before system tools. In system-first mode,
the fallback directory should come after them.

## User Experience

### First-Time Setup via Install Script

The [installers](./directory-layout.md#installers) set up the global launcher.
[Shell setup](../crates/vp_global_cli/src/commands/env/setup.rs) writes the
environment scripts under `<CONFIG>` and places shims according to the selected
mode. The scripts use the resolved paths even when `<BIN>` is outside `<DATA>`.

### Manual Setup

Run `vp env setup` and follow its instructions for your shell. After changing
the configuration, `vp env setup --refresh` regenerates the scripts and shims.
Restart your terminal and IDE, then run `vp env doctor` to verify the result.

### Doctor Output

**Doctor Output with Session Override:**

```bash
$ vp env doctor
...

Configuration
  ✓ Node.js           managed mode
  ✓ IDE integration   env sourced in ~/.zshenv
  ⚠ Session override  VP_NODE_VERSION=20.18.0
                      Overrides all file-based resolution.
                      Run 'vp env use --unset' to remove.
  ⚠ Session override (file)  .session-node-version=20.18.0
                      Written by 'vp env use'. Run 'vp env use --unset' to remove.

...

⚠ Some warnings found.
```

Warnings describe setups that still work, so they keep the exit code at 0. Errors take precedence: when both appear, the summary is `✗ Some issues found.` and the exit code is 1.

**Doctor Output with System-First Mode:**

```bash
$ vp env doctor
...

Configuration
  ✓ Node.js           system-first mode
    System Node.js    /usr/local/bin/node
  ✓ IDE integration   env sourced in ~/.zshenv

...

Version Resolution
    Directory         /Users/user/projects/my-app
    Source            system PATH
    Version           v22.22.0
  ✓ Node binary       /usr/local/bin/node

...
```

**Doctor Output with System-First Mode (No System Node):**

```bash
$ vp env doctor
...

Configuration
  ✓ Node.js           system-first mode
  ⚠ System Node.js    not found (will fall back to managed)

...
```

If the shell cannot find `vp` or a managed shim, check whether the profile
loads the generated script for that shell. See [Troubleshooting PATH Issues](#troubleshooting-path-issues).

## Shell Configuration Reference

This section documents shell configuration file behavior for PATH setup and troubleshooting.

### Zsh Configuration Files

| File        | When Loaded                                                              | Use Case                           |
| ----------- | ------------------------------------------------------------------------ | ---------------------------------- |
| `.zshenv`   | **Always** - every zsh instance (login, interactive, scripts, subshells) | PATH and environment variables     |
| `.zprofile` | Login shells only                                                        | Login-time initialization          |
| `.zshrc`    | Interactive shells only                                                  | Aliases, functions, prompts        |
| `.zlogin`   | Login shells, after `.zshrc`                                             | Commands after full initialization |

**Loading Order (Login Interactive Shell):**

```
1. /etc/zshenv     → System environment
2. ~/.zshenv       → User environment (ALWAYS loaded)
3. /etc/zprofile   → System login setup
4. ~/.zprofile     → User login setup
5. /etc/zshrc      → System interactive setup
6. ~/.zshrc        → User interactive setup
7. /etc/zlogin     → System login finalization
8. ~/.zlogin       → User login finalization
```

**Key Point:** `.zshenv` is the **most reliable** location for PATH configuration because:

- Loaded for ALL zsh instances including IDE-spawned processes
- Loaded even for non-interactive scripts and subshells

### Bash Configuration Files

| File            | When Loaded                  | Use Case                                        |
| --------------- | ---------------------------- | ----------------------------------------------- |
| `.bash_profile` | Login shells only            | macOS Terminal, SSH sessions                    |
| `.bash_login`   | Login shells only (fallback) | Used if `.bash_profile` absent                  |
| `.profile`      | Login shells only (fallback) | Used if neither above exists; also read by `sh` |
| `.bashrc`       | Interactive non-login shells | Linux terminal emulators, subshells             |

**Loading Order (Login Shell):**

```
1. /etc/profile           → System profile
2. FIRST found of:        → User profile (ONLY ONE is loaded)
   - ~/.bash_profile
   - ~/.bash_login
   - ~/.profile
3. ~/.bashrc              → ONLY if explicitly sourced by above
```

**Critical Behavior:**

- Bash reads **only the first** profile file found (`.bash_profile` > `.bash_login` > `.profile`)
- `.bashrc` is **NOT automatically loaded** in login shells - the profile file must source it
- Standard pattern: `.bash_profile` should contain `source ~/.bashrc`

### Fish Configuration Files

Fish shell uses a simpler configuration model than bash/zsh.

| File                              | When Loaded                                                    | Use Case                         |
| --------------------------------- | -------------------------------------------------------------- | -------------------------------- |
| `~/.config/fish/config.fish`      | **Always** - every fish instance (login, interactive, scripts) | All configuration including PATH |
| `~/.config/fish/conf.d/*.fish`    | **Always** - before config.fish                                | Modular configuration snippets   |
| `~/.config/fish/functions/*.fish` | On-demand when function called                                 | Autoloaded function definitions  |

**Key Points:**

- Fish has **no distinction** between login and non-login shells for configuration
- `config.fish` is always loaded, similar to zsh's `.zshenv`
- This makes Fish more reliable for IDE integration than bash
- Universal variables (`set -U`) persist across sessions without config files

Fish loads the generated `<CONFIG>/env.fish` script with `source`.

### When Configuration Files May NOT Load

| Scenario                 | Zsh Behavior    | Bash Behavior                       | Fish Behavior        |
| ------------------------ | --------------- | ----------------------------------- | -------------------- |
| Non-interactive scripts  | Only `.zshenv`  | **NOTHING** (unless `BASH_ENV` set) | `config.fish` loaded |
| IDE-launched processes   | Only `.zshenv`  | **NOTHING** (critical gap)          | `config.fish` loaded |
| SSH sessions             | All login files | `.bash_profile` only                | `config.fish` loaded |
| Subshells                | Only `.zshenv`  | `.bashrc` (interactive) or nothing  | `config.fish` loaded |
| macOS Terminal.app       | All login files | `.bash_profile` → `.bashrc`         | `config.fish` loaded |
| Linux terminal emulators | `.zshrc`        | `.bashrc` only                      | `config.fish` loaded |

### IDE Integration Challenges

GUI-launched IDEs (VS Code, Cursor, JetBrains) have special PATH inheritance issues:

**macOS:**

- GUI apps inherit environment from `launchd`, not shell rc files
- IDE terminals may spawn login or non-login shells (varies by IDE settings)
- Solution: `.zshenv` for zsh; for bash, both `.bash_profile` and `.bashrc` needed

**Linux:**

- GUI apps inherit from display manager session
- `~/.profile` is often sourced by display managers (GDM, SDDM, etc.)
- Non-login terminals only read `.bashrc`

**Windows:**

- PATH is system/user environment variable
- No shell rc file complications

### Install Script Shell Configuration

The generated scripts set up both shim directories and the shell wrapper for
`vp env use`. See [Setup](../docs/guide/env.md#setup) for shell-specific instructions.

### Troubleshooting PATH Issues

**Symptom: `vp` not found after installation**

1. Check which shell you're using:

   ```bash
   echo $SHELL
   ```

2. Verify the PATH entry was added:

   ```bash
   # For zsh
   grep "vite-plus" ~/.zshenv ~/.zshrc

   # For bash
   grep "vite-plus" ~/.bash_profile ~/.bashrc ~/.profile

   # For fish
   grep "vite-plus" ~/.config/fish/config.fish
   ```

3. If the entry is missing, use the shell setup instructions printed during installation.
   The profile should load `<CONFIG>/env` for zsh or bash, or `<CONFIG>/env.fish` for fish.

4. Source the file or restart terminal:
   ```bash
   source ~/.zshrc  # or ~/.bashrc
   # For fish: source ~/.config/fish/config.fish
   ```

**Symptom: IDE terminal doesn't see `vp` or `node`**

1. For VS Code, check terminal profile settings (login shell recommended)
2. Ensure `~/.zshenv` contains the PATH entry (most reliable for zsh)
3. For bash users: may need to configure IDE to use login shell (`bash -l`)
4. Fish users: `config.fish` is always loaded, so PATH should work in IDEs
5. Run `vp env doctor` to diagnose PATH configuration

**Symptom: Shell scripts can't find `node`**

For bash scripts, non-interactive execution doesn't load rc files. Options:

- Use `#!/usr/bin/env bash` with `BASH_ENV` set
- Source the rc file explicitly: `source ~/.bashrc`
- In managed mode, use the absolute path to the `<BIN>/node` shim

Note: Fish scripts (`#!/usr/bin/env fish`) always load `config.fish`, so this issue doesn't apply.

### Default Version Command

```bash
# Show current default version
$ vp env default
Default Node.js version: 20.18.0
  Set via: <CONFIG>/config.json

# Set a specific version as default
$ vp env default 22.13.0
✓ Default Node.js version set to 22.13.0

# Set to latest LTS
$ vp env default lts
✓ Default Node.js version set to lts (currently 22.13.0)

# Use the system Node.js in directories without a project version
$ vp env default system
✓ Default Node.js version set to system (currently 22.13.0)

# When no default is configured
$ vp env default
No default version configured. Using latest LTS (22.13.0).
  Run 'vp env default <version>' to set a default.
```

#### Default `system`

A user can have a system Node.js and want managed versions only in projects that
declare one. `vp env default system` does this without a new mode: the shims stay
first on PATH, and only the last step of the resolution changes. The default
applies only in managed mode, because system-first mode already searches PATH, in
projects with a version too.

- **`node` shim**: It runs the next `node` on PATH outside Vite+, with the
  `VP_BYPASS_HANDOFF` record. PATH stays the same for the child, so a process that
  starts another `node` in a pinned project gets the managed version. If PATH has
  no other `node`, the shim runs the latest LTS.
- **npm shims and `vp` commands**: These need the path of the executable. If the
  file on PATH has no Node.js headers beside it, Vite+ asks it with
  `-p process.execPath` and `VP_SYSTEM_TOOL_QUERY`, because it can be a version
  manager that selects another file for each directory. If the manager comes back
  to the shim, Vite+ skips it and asks the next `node` on PATH. A failure of the
  manager is an error.
- **Child PATH**: Scripts of a package manager or a task keep the Node.js of their
  parent. The shims come before the system Node.js, so on Unix a directory in
  `<CACHE>/system-node` that contains only a link to `node` goes first. The
  directory of the system Node.js can contain unrelated tools. Windows restricts
  links, so its directory goes first there, and its global packages come before
  the shims in scripts. `vp env print` prints the same directory, so npm and the
  other tools stay the shims.
- **Ignored version**: An invalid project version, such as `lts/*` in
  `devEngines.runtime` with `onFail` set to `warn`, selects no version. A shim
  reports it at most once an hour, because the output of the tool must stay as it
  is. `vp` commands report it each time.
- **`node_modules`**: The `engines.node` of an installed package is the range that
  it supports. The search for a project version starts at the directory that
  contains `node_modules`.
- **Directory without `package.json`**: Package manager commands such as `vp dlx`
  run on the managed Node.js of the CLI there, with every other default. The
  default `system` applies to them, because it needs no managed version.
- **No managed version**: Global packages and the JavaScript of the global CLI
  need a managed version, and use the latest LTS.
- **`VP_ENV_FORBIDDEN=1`**: The shims fail and search no PATH, so the default
  `system` does not apply. `vp env default` checks only the first `node` on PATH. If
  that is the shim, the command suggests `vp env off node`.

### Node.js Mode Commands

The Node.js mode controls how all vp commands and shims resolve Node.js:

| Mode                | Description                                                                       |
| ------------------- | --------------------------------------------------------------------------------- |
| `managed` (default) | All vp commands and shims use vite-plus managed Node.js                           |
| `system_first`      | All vp commands and shims prefer system Node.js, fallback to managed if not found |

```bash
# Enable managed mode (always use vite-plus Node.js)
$ vp env on
✓ Node.js management set to managed.

All vp commands and shims will now always use Vite+ managed Node.js.
Run 'vp env off' to prefer system Node.js instead.

# Enable system-first mode (prefer system Node.js)
$ vp env off
✓ Node.js management set to system-first.

All vp commands and shims will now prefer system Node.js, falling back to managed if not found.
Run 'vp env on' to always use Vite+ managed Node.js.

# If already in the requested mode
$ vp env on
Node.js management is already set to managed.
All vp commands and shims will always use Vite+ managed Node.js.
```

**Use cases for system-first mode (`vp env off`)**:

- NixOS / GNU Guix where downloaded binaries are dynamically linked and fail to run
- Air-gapped environments with no network access to download Node.js
- Container images where Node.js is already installed
- Users managing Node.js via other tools (mise, nvm, fnm, etc.)
- When debugging version-related issues by comparing system vs managed Node.js

### Commands under `VP_ENV_FORBIDDEN=1`

`VP_ENV_FORBIDDEN=1` stops Vite+ from managing Node.js and package managers. A
`vp env` command that only applies to managed tools exits with code 1 before it
changes a setting, a project file, or an install. The value must be `1`.

| Command                | Rejected                                       | Still runs                                                        |
| ---------------------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| `use`                  | With or without a version                      | `--unset`                                                         |
| `default`              | With a version                                 | Without a version, with a component name, `--unset`, and `system` |
| `pin`                  | With a version                                 | Without a version, and `--unpin`                                  |
| `exec`                 | With `--node`, `--npm`, or `--package-manager` | Without these flags, for shim tools                               |
| `install`, `uninstall` | Always                                         |                                                                   |
| `clean`                | Always                                         |                                                                   |
| `list-remote`          | Always                                         |                                                                   |
| `on`                   | Always                                         |                                                                   |

- **`--no-install`**: The flag does not change the result for `use`, `default`,
  and `pin`. These commands select a version that Vite+ cannot provide.
- **`clean` and `uninstall`**: To remove old managed versions, run the command
  without the variable. In a POSIX shell, `VP_ENV_FORBIDDEN= vp env clean` sets
  it to an empty value for one command.

```bash
$ VP_ENV_FORBIDDEN=1 vp env use 22
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env use` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

### Which Command

Shows the path to the tool binary that would be executed. The first line is always the bare path (pipe-friendly, copy-pastable).

**Core tools** - shows the resolved Node.js binary path with version and resolution source:

```bash
$ vp env which node
<DATA>/js_runtime/node/20.18.0/bin/node
  Version:    20.18.0
  Source:     /Users/user/projects/my-app/.node-version

$ vp env which npm
<DATA>/js_runtime/node/20.18.0/bin/npm
  Version:    20.18.0
  Source:     /Users/user/projects/my-app/.node-version
```

When using session override:

```bash
$ vp env which node
<DATA>/js_runtime/node/18.20.0/bin/node
  Version:    18.20.0
  Source:     VP_NODE_VERSION (session)
```

**Global packages** - shows binary path plus package metadata:

```bash
$ vp env which tsc
<DATA>/packages/typescript/<install-id>/lib/node_modules/typescript/bin/tsc
  Package:    typescript@5.7.0
  Binaries:   tsc, tsserver
  Node:       20.18.0
  Installed:  2024-01-15

$ vp env which eslint
<DATA>/packages/eslint/<install-id>/lib/node_modules/eslint/bin/eslint.js
  Package:    eslint@9.0.0
  Binaries:   eslint
  Node:       22.13.0
  Installed:  2024-02-20
```

| Tool Type        | Resolution                          | Output                                                         |
| ---------------- | ----------------------------------- | -------------------------------------------------------------- |
| Core tools       | Node.js version from project config | Binary path + Version + Source                                 |
| Package managers | Matching `packageManager` field     | Binary path + Package version + Source                         |
| Global packages  | Package metadata lookup             | Binary path + Package version + Node.js version + Install date |

**Error cases:**

```bash
# Unknown tool (not core tool, not in any global package)
$ vp env which unknown-tool
error: tool 'unknown-tool' not found
Not a core tool (node, npm, npx) or installed global package.
Run 'vp list -g' to see installed packages.

# Node.js version not installed
$ vp env which node
error: node not found
Node.js 20.18.0 is not installed.
Run 'vp env install 20.18.0' to install it.

# Global package binary missing
$ vp env which tsc
error: binary 'tsc' not found
Package typescript may need to be reinstalled.
Run 'vp install -g typescript' to reinstall.
```

## Pin Command

The `vp env pin` command provides per-directory Node.js version pinning. The write target follows the compatibility-first rule from [RFC: devEngines Support](./dev-engines.md): an existing `.node-version` keeps being updated, as does an existing `.nvmrc` when it is the effective Node source in the current directory; otherwise the pin is written to `package.json#devEngines.runtime` (creating the node entry with `onFail: "download"` when absent); `.node-version` is only created when the directory has no `package.json`. An explicit `--target node-version` / `--target nvmrc` / `--target dev-engines` flag overrides the selection.

### Behavior

**Pinning a Version:**

```bash
$ vp env pin 20.18.0
✓ Pinned Node.js version to 20.18.0
  Created .node-version in /Users/user/projects/my-app
✓ Node.js 20.18.0 installed
```

**Pinning with Aliases:**

Aliases (`lts`, `latest`) are resolved to exact versions at pin time for reproducibility:

```bash
$ vp env pin lts
✓ Pinned Node.js version to 22.13.0 (resolved from lts)
  Created .node-version in /Users/user/projects/my-app
✓ Node.js 22.13.0 installed
```

**Showing Current Pin:**

```bash
$ vp env pin
Pinned version: 20.18.0
  Source: /Users/user/projects/my-app/.node-version

# Pinned via devEngines.runtime in the current directory's package.json
$ vp env pin
Pinned version: 24.1.0
  Source: /Users/user/projects/my-app/package.json (devEngines.runtime)

# If no pin in current directory but found in a parent (.node-version or
# devEngines.runtime, checked in resolution order per directory)
$ vp env pin
No version pinned in current directory.
  Inherited: 22.13.0 from /Users/user/projects/.node-version

$ vp env pin
No version pinned in current directory.
  Inherited: ^24.0.0 from /Users/user/projects/package.json (devEngines.runtime)

# If no pin anywhere
$ vp env pin
No version pinned.
  Using default: 20.18.0 (from <CONFIG>/config.json)
```

**Removing a Pin:**

```bash
$ vp env pin --unpin
✓ Removed .node-version from /Users/user/projects/my-app

# Alternative syntax
$ vp env unpin
✓ Removed .node-version from /Users/user/projects/my-app
```

`vp env unpin` removes the pin from the same source that `vp env pin` would write: it deletes `.node-version` when present, otherwise `.nvmrc` when it is the effective Node source in the current directory, otherwise it removes the node entry from `package.json#devEngines.runtime`.

### Version Format Support

| Input     | Written to the target | Behavior                                       |
| --------- | --------------------- | ---------------------------------------------- |
| `20.18.0` | `20.18.0`             | Exact version (validated against the registry) |
| `20.18`   | e.g. `20.18.3`        | Resolved to exact at pin time                  |
| `20`      | e.g. `20.19.0`        | Resolved to exact at pin time                  |
| `lts`     | e.g. `22.13.0`        | Resolved to exact at pin time                  |
| `latest`  | e.g. `24.0.0`         | Resolved to exact at pin time                  |
| `^20.0.0` | e.g. `20.19.0`        | Resolved to exact at pin time                  |

Both write targets receive the same exact resolved version; the devEngines spec only allows semver range syntax in `devEngines.runtime.version`, and exact versions satisfy that. See [RFC: devEngines Support](./dev-engines.md).

### Flags

| Flag                                          | Description                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `--unpin`                                     | Remove the pin from its current source (`.node-version`, `.nvmrc`, or `devEngines.runtime`) |
| `--no-install`                                | Skip pre-downloading the pinned version                                                     |
| `--force`                                     | Overwrite an existing pin without confirmation                                              |
| `--target <node-version\|nvmrc\|dev-engines>` | Explicitly choose the write target (overrides the default selection)                        |

### Pre-download Behavior

By default, `vp env pin` downloads the Node.js version immediately after pinning. Use `--no-install` to skip:

```bash
$ vp env pin 20.18.0 --no-install
✓ Pinned Node.js version to 20.18.0
  Created .node-version in /Users/user/projects/my-app
  Note: Version will be downloaded on first use.
```

### Overwrite Confirmation

When a `.node-version` file already exists:

```bash
$ vp env pin 22.13.0
.node-version already exists with version 20.18.0
Overwrite with 22.13.0? (y/n): y
✓ Pinned Node.js version to 22.13.0
  Updated .node-version in /Users/user/projects/my-app
```

Use `--force` to skip confirmation:

```bash
$ vp env pin 22.13.0 --force
✓ Pinned Node.js version to 22.13.0
  Updated .node-version in /Users/user/projects/my-app
```

When the target is already pinned to the same version, the command no-ops (with or without `--force`):

```bash
$ vp env pin 22.13.0
Already pinned to 22.13.0
```

### Error Handling

```bash
# Invalid version format
$ vp env pin invalid
Error: Invalid Node.js version: invalid
  Use exact version (20.18.0), partial version (20), or semver range (^20.0.0)

# Version doesn't exist
$ vp env pin 99.0.0
Error: Node.js version 99.0.0 does not exist
  Run 'vp env list-remote' to see available versions

# Network error during alias resolution
$ vp env pin lts
Error: Failed to resolve 'lts': Network error
  Check your network connection and try again
```

## Global Package Management

vite-plus provides cross-Node-version global package management via `vp install -g`, `vp remove -g`, and `vp update -g`. Unlike `npm install -g` which installs into a Node-version-specific directory, vite-plus manages global packages independently so they persist across Node.js version changes.

Note: `npm install -g` passes through to the real npm (Node-version-specific). Use `vp install -g` for vite-plus managed global packages.

### How It Works

Global package commands resolve Node.js and npm in the order listed in the [global packages guide](../docs/guide/package-management/global-packages.md).
The [global package installer](../crates/vp_global_cli/src/commands/global/install.rs)
then checks each requested package independently. Reusing an installation avoids
resolving and unpacking its dependencies and running its lifecycle scripts again.

### Installation Flow

1. Check npm's global settings before comparing versions. If `before`, `min-release-age`, or `engine-strict` applies, always run `npm install -g`. Even an exact version can fail these checks. Leave `registryInstall` unset for these installs, and for an install whose scripts npm blocked.
2. Compare an exact version such as `typescript@5.7.3` directly with the installed version. For a bare name, tag, or range, look up the target version first. A newer release can satisfy the same range.
3. Reuse the active installation only when the registry, package, resolved version, Node.js version, and script settings match. Check the installed `package.json`, optional platform packages, binary entry points, owner records in `<DATA>/bins/`, and shims in `<BIN>`.
4. On reuse, record the new version specification for `vp update -g` even if only the tag or range changed. Keep the installation ID and timestamp.
5. Otherwise, run `npm install -g` with a fresh prefix such as `<DATA>/packages/typescript/<install-id>/`. Activate the new copy through the package metadata, update the shims, then clean up the previous copy.

The lookup uses the same npm as the installation and queries the target of any
npm alias. For a range, npm prefers a compatible, non-deprecated `latest` within
the range, then the highest compatible, non-deprecated release. An explicit tag
selects its tagged release. If the lookup fails, takes longer than five seconds,
or has no clear match, pass the original request to `npm install`.
The lookup runs outside the binary lock. Before reusing a package, Vite+
acquires that lock and verifies the same installation ID is still active.

npm can report success when a native binding is missing from the offline cache.
For direct optional dependencies with a matching platform suffix, such as
`@oxlint/binding-darwin-arm64` on Apple silicon, Vite+ checks for the installed
dependency's `package.json`. Missing packages for other platforms do not prevent
reuse. This check does not cover every file or transitive dependency.

Local paths and tarballs always go through installation because their contents can
change without a version bump. Both commands accept `--force` to bypass reuse
and resolve transitive dependencies again. The existing
[binary conflict rules](#binary-conflict-handling) still apply.

### Package Configuration File

For registry packages, `registryInstall.ignoreScripts` records whether the install
used `--ignore-scripts`. The `configHash` covers the package's registry and npm
script settings without storing registry URLs or credentials.
When `registryInstall` is absent, as in older installations
and packages from other sources, Vite+ cannot verify a match and reinstalls the package.

`<DATA>/packages/typescript.json`:

```json
{
  "name": "typescript",
  "version": "5.7.0",
  "installId": "ca03050d-c093-458c-9627-944bb57a0011",
  "registryInstall": {
    "ignoreScripts": false,
    "configHash": "60487d452e1b0e4274f880515cc3541146ad175939545a9a6abb844228f54e33"
  },
  "platform": {
    "node": "20.18.0",
    "npm": "10.8.0"
  },
  "bins": ["tsc", "tsserver"],
  "jsBins": ["tsc", "tsserver"],
  "manager": "npm",
  "installedAt": "2024-01-15T10:30:00Z"
}
```

### Binary Execution

When running `tsc`:

1. Shim reads `<DATA>/packages/typescript.json`
2. Loads the pinned platform (Node 20.18.0)
3. Constructs PATH with that Node version's bin directory
4. Sets NODE_PATH to include shared packages
5. Runs the `tsc` entry point from the active TypeScript installation

### Installation with Specific Node.js Version

```bash
# Install a global package
vp install -g typescript

# Install with a specific Node.js version
vp install -g --node 22 typescript
vp install -g --node 20.18.0 typescript
vp install -g --node lts typescript

# Install multiple packages
vp install -g typescript eslint prettier
```

The `--node` flag allows you to specify which Node.js version to use for installation. Without it, the order in [How It Works](#how-it-works) applies.

### Upgrade and Uninstall

```bash
# Upgrade replaces the existing package
vp update -g typescript
vp install -g typescript@latest

# Update all global packages
vp update -g

# Uninstall removes package and shims
vp remove -g typescript
```

`vp update -g` resolves each package against the version specification recorded at install time (`versionSpec` in the package metadata, `latest` when absent) and installs the resolved version exactly. A routine update (no `--latest`, no explicit specification) installs the resolved release when it is not deprecated and its `engines.node` accepts the Node.js version the update uses. Otherwise, the update picks the newest qualifying release above the installed version and up to the resolved one. If no candidate qualifies, it keeps the installed version and prints a warning with the reason. Because a routine update follows the recorded tag or range, it installs an older release when a publisher moves the tag back. `--latest` and an explicit specification such as `typescript@6` install the release that the request resolves to, with a warning when it is deprecated or its `engines.node` excludes that Node.js version.

When a package comes from a folder, a tarball, Git, or a URL, its metadata records that source as `sourceSpec`. `vp update -g` and `vp outdated -g` skip such a package, because the registry package with the same name can be unrelated. An explicit source, such as `vp update -g ./my-tool`, reinstalls it. Metadata written by an older Vite+ has no `sourceSpec`: there, a link from `node_modules` to a folder outside the installation still identifies a folder install, but a tarball, Git, or URL install looks like a registry install and updates from the registry.

### Binary Conflict Handling

When two packages provide the same binary name (e.g., both `eslint` and `eslint-v9` provide an `eslint` binary), vite-plus uses a **Volta-style hard fail** approach:

#### Conflict Detection

Each binary has a per-binary config file that tracks which package owns it:

```
<DATA>/
  packages/
    typescript.json      # Package metadata
    eslint.json
  bins/                  # Per-binary config files
    tsc.json             # { "package": "typescript", ... }
    tsserver.json
    eslint.json          # { "package": "eslint", ... }
```

**Binary config format** (`<DATA>/bins/tsc.json`):

```json
{
  "name": "tsc",
  "package": "typescript",
  "version": "5.7.0",
  "nodeVersion": "20.18.0"
}
```

#### Default Behavior: Hard Fail

When installing a package that provides a binary already owned by another package, the installation **fails with a clear error**:

```bash
$ vp install -g eslint-v9
Installing eslint-v9 globally...

error: Executable 'eslint' is already installed by eslint

Please remove eslint before installing eslint-v9, or use --force to auto-replace
```

This approach:

- Prevents silent binary masking
- Makes conflicts explicit and visible
- Requires intentional user action to resolve

#### Force Mode: Auto-Uninstall

The `--force` flag automatically uninstalls the conflicting package before installing the new one:

```bash
$ vp install -g --force eslint-v9
Installing eslint-v9 globally...
Uninstalling eslint (conflicts with eslint-v9)...
Uninstalled eslint
Installed eslint-v9 v9.0.0
Binaries: eslint
```

**Important**: `--force` completely removes the conflicting package (not just the binary). This ensures a clean state without orphaned files.

#### Two-Phase Uninstall

Uninstall uses a resilient two-phase approach (inspired by Volta):

1. **Phase 1**: Try to use `PackageMetadata` to get binary names
2. **Phase 2**: If metadata is missing, scan `bins/` directory for orphaned binary configs

This allows recovery even if package metadata is corrupted or manually deleted.

```bash
# Normal uninstall
$ vp remove -g typescript
Uninstalling typescript...
Uninstalled typescript

# Recovery mode (if typescript.json is missing)
$ vp remove -g typescript
Uninstalling typescript...
note: Package metadata not found, scanning for orphaned binaries...
Uninstalled typescript
```

#### Deterministic Binary Resolution

Binary execution uses per-binary config for deterministic lookup:

1. Check `<DATA>/bins/{binary}.json` for owner package
2. Load package metadata to get Node.js version and binary path
3. If not found, the binary is not installed (no fallback scanning)

This eliminates the non-deterministic behavior of filesystem iteration order.

### npm Global Install Guidance

When the npm shim detects `npm install -g <packages>`, it runs real npm normally but uses `spawn+wait` (instead of `exec`) so it can run post-install checks. After npm completes successfully, it checks whether the installed binaries are reachable from `$PATH` and prints a hint if they aren't.

#### Why This Is Needed

For example, `npm install -g codex` can put the executable in
`<DATA>/js_runtime/node/20.18.0/bin/` while the shell only sees the shim
directories. After npm exits successfully, the shim checks the global npm
prefix against the original `PATH`. If the executable is unreachable, the shim
can offer to link it into `<BIN>`.

**Conflict with `vp install -g` shims**: If a binary already exists in `<BIN>/` AND has a BinConfig file (`<DATA>/bins/{name}.json`), it is managed by `vp install -g`. The shim warns the user instead of silently skipping:

```
'codex' is already managed by `vp install -g`. Run `vp uninstall -g` first to replace it.
```

**Interactive mode** (stdin is a TTY):

```
'codex' is not available on your PATH.
Create a link in <BIN>/ to make it available? [Y/n]
```

If the user confirms (Y or Enter):

- Creates a symlink: `<BIN>/codex` → `<DATA>/js_runtime/node/20.18.0/bin/codex`
- Prints: `Linked 'codex' to <BIN>/codex`

**Non-interactive mode** (piped/CI):

- Creates the symlink directly (no prompt)
- Prints: `Linked 'codex' to <BIN>/codex`
- Prints the same tip

#### Call Flow: Normal `npm install react` — unaffected

```
User runs: npm install react
         │
         ▼
┌───────────────────────────────────────────────────┐
│  dispatch("npm", ["install", "react"])              │
│                                                     │
│  ... version resolution, PATH setup ...             │
│                                                     │
│  parse_npm_global_install(args)                      │
│    → no "-g" or "--global" flag                      │
│    → returns None                                    │
│                                                     │
│  (falls through to normal exec_tool)                 │
│    → exec_tool(npm_path, args)                       │
│       └─ replaces process with real npm (Unix exec)  │
└───────────────────────────────────────────────────┘
```

#### `npm uninstall -g` Link Cleanup

When `npm uninstall -g` is detected, the shim uses `spawn_tool()` (like install) to retain control after npm finishes. Before running npm, it collects bin names from the package's `package.json` (which will be removed by npm). After a successful uninstall, it removes the corresponding symlinks from `<BIN>/`.

**Link tracking via BinConfig**: When `npm install -g` creates links in `<BIN>/`, a `BinConfig` with `source: "npm"` is written to `<DATA>/bins/{name}.json`. This distinguishes npm-created links from `vp install -g` managed shims (`source: "vp"`) and user-owned binaries (no BinConfig).

**Safe uninstall cleanup**: `npm uninstall -g` only removes links that have a BinConfig with `source: "npm"` AND whose `package` field matches the package being uninstalled. This prevents removing links that were overwritten by a later install of a different package exposing the same bin name. User-owned binaries and `vp install -g` managed shims are never touched.

**`--prefix` support**: When `--prefix <dir>` is passed to `npm install -g` or `npm uninstall -g`, the shim uses that prefix for package.json lookups and bin dir resolution instead of running `npm config get prefix`. Both absolute and relative paths are supported — relative paths (e.g., `./custom`, `../foo`) are resolved against the current working directory.

**Windows local path support**: `resolve_package_name()` treats drive-letter paths (`C:\...`) as local paths.

#### Design Decision: spawn vs exec

On Unix, `exec_tool()` uses `exec()` which replaces the current process — no code runs after. For `npm install -g` and `npm uninstall -g` specifically, we use `spawn_tool()` (spawn + wait) to retain control after npm finishes, enabling the post-install hint and post-uninstall link cleanup. All other npm commands continue to use `exec_tool()` for zero overhead.

## Exec Command

The `vp env exec` command executes a command with a specific Node.js version. It operates in two modes:

1. **Explicit version mode**: When `--node` is provided, runs with the specified version
2. **Shim mode**: When `--node` is not provided and the command is a shim tool (node/npm/npx or global package), uses the same version resolution as Unix symlinks

This is useful for:

- Testing code against different Node versions
- Running one-off commands without changing project configuration
- CI/CD scripts that need explicit version control
- Legacy Windows `.cmd` wrappers (deprecated in favor of trampoline `.exe` shims)

### Usage

```bash
# Shim mode: version resolved automatically (same as Unix symlinks)
vp env exec node --version        # Core tool - resolves from .node-version/package.json
vp env exec npm install           # Core tool
vp env exec npx vitest            # Core tool
vp env exec tsc --version         # Global package - uses Node.js from install time

# Explicit version mode: run with specific Node version
vp env exec --node 20.18.0 node app.js

# Run with specific Node and npm versions
vp env exec --node 22.13.0 --npm 10.8.0 npm install

# Version can be semver range (resolved at runtime)
vp env exec --node "^20.0.0" node -v

# Run npm scripts
vp env exec --node 18.20.0 npm test

# Pass arguments to the command
vp env exec --node 20 -- node --inspect app.js

# Error: non-shim command without --node
vp env exec python --version      # Fails: --node required for non-shim tools
```

### Flags

| Flag               | Description                                                                   |
| ------------------ | ----------------------------------------------------------------------------- |
| `--node <version>` | Node.js version to use (optional for shim tools, required for other commands) |
| `--npm <version>`  | npm version to use (not yet implemented, uses bundled npm)                    |

### Shim Mode Behavior

When `--node` is **not provided** and the first command is a shim tool:

- **Core tools (node, npm, npx)**: Version resolved from `.node-version`, `package.json#engines.node`, or default
- **Matching package-manager tools (npm/npx, pnpm/pnpx, yarn/yarnpkg, bun/bunx)**: If `packageManager` explicitly declares the same tool family, the shim downloads/runs that package-manager version while keeping the project-resolved Node.js runtime on PATH. Mismatched tools are not translated.
- **Global packages (tsc, eslint, etc.)**: Uses the Node.js version that was used during `vp install -g`

Both use the **exact same code path** as Unix symlinks (`shim::dispatch()`), ensuring identical behavior across platforms. On Windows, trampoline `.exe` shims set `VP_SHIM_TOOL` to enter shim dispatch mode.

`VP_PATH_INJECTED_TOOLS` is preserved through shim dispatch. Marked tools use PATH passthrough only when a real executable remains available, excluding Vite+ symlinks and trampolines from any installation. If a child replaces PATH and removes that executable, normal tool resolution resumes. Bundled npm and npx can be recovered beside the selected Node executable, following Node symlinks to their installation.

A direct `vp env exec` starts a fresh tool selection, honoring the target directory and environment overrides. Shim wrappers instead inherit the parent's selections. Choosing a system-first package manager preserves an already selected Node runtime and the existing PATH order.

### Explicit Version Mode Behavior

When `--node` **is provided**:

1. **Version Resolution**: Specified versions are resolved to exact versions
2. **Auto-Install**: If the version isn't installed, it's downloaded automatically
3. **PATH Construction**: Constructs PATH with specified version's bin directory
   - A system-first npm keeps precedence over the npm bundled with that version, also when the project selects another package manager. A directory with only the specified `node` then goes first on PATH, and the bin directory of that version goes last.
   - `--npm` and `--package-manager npm@<version>` win over a system-first npm.
4. **Tool Tracking**: Records the supplied tools in `VP_PATH_INJECTED_TOOLS`, together with the new PATH

### Examples

```bash
# Shim mode: same behavior as Unix symlinks
vp env exec node -v               # Uses version from project config
vp env exec npm install           # Uses same version
vp env exec tsc --version         # Global package

# Test against multiple Node versions in CI
for version in 18 20 22; do
  vp env exec --node $version npm test
done

# Run with exact version
vp env exec --node 20.18.0 node -e "console.log(process.version)"
# Output: v20.18.0

# Debug with specific Node version
vp env exec --node 22 -- node --inspect-brk app.js
```

### Use in Scripts

```bash
#!/bin/bash
# test-matrix.sh

VERSIONS="18.20.0 20.18.0 22.13.0"

for v in $VERSIONS; do
  echo "Testing with Node $v..."
  vp env exec --node "$v" npm test || exit 1
done

echo "All tests passed!"
```

## List Command (Local)

The `vp env list` (alias `ls`) command lists managed Node.js and package-manager versions. It lists each version once, even when several registries supplied it. A listed version may be unavailable offline after a registry change.

The inventory includes complete `.cache-v1` installs and [confirmed `.verified-v1` installs](./package-manager-detection.md#when-vite-verifies-a-pin). It excludes the pnpm copy used only by setup. The example below assumes the project selects a separately installed `pnpm@10.18.0`.

### Usage

```bash
$ vp env list node
Node.js
  * v18.20.0
  * v20.18.0 default
  * v22.13.0 current
```

- Current version line is highlighted in blue
- `current` and `default` markers are shown in dimmed text

### Flags

| Flag     | Description    |
| -------- | -------------- |
| `--json` | Output as JSON |

### JSON Output

```bash
$ vp env list --json
{
  "node": [
    {"version": "18.20.0", "current": false, "default": false},
    {"version": "20.18.0", "current": false, "default": true},
    {"version": "22.13.0", "current": true, "default": false}
  ],
  "package_managers": {
    "bun": [],
    "npm": [],
    "pnpm": [{"version": "10.18.0", "current": true, "default": false}],
    "yarn": []
  }
}
```

### Empty State

```bash
$ vp env list node
Node.js
  No versions installed.
```

## List-Remote Command

The `vp env list-remote` (alias `ls-remote`) command lists Node.js and package-manager releases from the selected registries. The `installed` flag uses the same inventory as `vp env list`.

### Usage

```bash
# List recent versions (default: last 10 major versions, ascending order)
$ vp env list-remote

# List only Node.js releases
$ vp env list-remote node

# List only LTS versions
$ vp env list-remote --lts

# Filter by major version
$ vp env list-remote 20

# Show all versions
$ vp env list-remote --all

# Sort newest first
$ vp env list-remote --sort desc
```

### Flags

| Flag                 | Description                         |
| -------------------- | ----------------------------------- |
| `--lts`              | Show only LTS versions              |
| `--all`              | Show all versions (not just recent) |
| `--json`             | Output as JSON                      |
| `--sort <asc\|desc>` | Sorting order (default: asc)        |

### JSON Output

```bash
$ vp env list-remote pnpm 10.18.0 --json
{
  "package_managers": {
    "pnpm": [
      {"version": "10.18.0", "latest": false, "installed": true, "current": true, "default": false}
    ]
  }
}
```

## Clean Command

The `vp env clean` command reclaims space used by managed runtime and package-manager downloads.

### Behavior

- Preserves the Node.js version currently resolved for the working directory.
- Preserves the configured global default Node.js version, when one is set. The default `system` names no version, so the command preserves the version that the JavaScript of the global CLI runs on.
- Preserves the Node.js versions that packages from `vp install -g` run on, and the versions that contain packages from `npm install -g`.
- Does not look for the latest LTS when the default `system` selects a system Node.js.
- Removes other managed Node.js versions and abandoned downloads.
- Keeps the configured default for each package manager and the versions selected by `vp` and its shims. These versions can differ. If Vite+ cannot resolve them, it skips that package manager.
- Removes all copies of unused package-manager versions across registries and integrity pins. Each removed version counts once.

### Example

```bash
$ vp env clean
✓ Removed 2 Node.js runtimes
✓ Removed 4 package manager installs
```

## Current Command (JSON)

`vp env current --json` reports the selected tools and their executable paths. In this example, the project specifies an npm version without an integrity hash. The `r-<key>` directory identifies the registry that supplied npm.

With a project integrity hash, new installs use `p-<key>` instead. The key includes both the hash and the registry selection. Vite+ ignores project and workspace `.npmrc` files when it [selects registries for managed package managers](./package-manager-detection.md#registry-selection).

```json
{
  "node": {
    "version": "20.18.0",
    "source": ".node-version",
    "source_path": "/Users/user/projects/my-app/.node-version",
    "project_root": "/Users/user/projects/my-app",
    "bin_path": "<DATA>/js_runtime/node/20.18.0/bin/node",
    "installed": true,
    "mode": "managed"
  },
  "package_manager": {
    "name": "npm",
    "version": "11.14.0",
    "source": "packageManager",
    "source_path": "/Users/user/projects/my-app/package.json",
    "project_root": "/Users/user/projects/my-app",
    "bin_paths": {
      "npm": "<DATA>/package_manager/npm/.cache-v1/11.14.0/r-<key>/npm/bin/npm",
      "npx": "<DATA>/package_manager/npm/.cache-v1/11.14.0/r-<key>/npm/bin/npx"
    },
    "installed": true,
    "mode": "managed"
  }
}
```

## Environment Variables

| Variable                 | Description                                                                                     | Default |
| ------------------------ | ----------------------------------------------------------------------------------------------- | ------- |
| `VP_HOME`                | Absolute path selecting the single-root layout                                                  | unset   |
| `VP_NODE_VERSION`        | Session override for Node.js version (set by `vp env use`)                                      | unset   |
| `VP_LOG`                 | Log level: debug, info, warn, error                                                             | `warn`  |
| `VP_DEBUG_SHIM`          | Enable extra shim diagnostics                                                                   | unset   |
| `VP_BYPASS`              | PATH-style list of bin dirs to skip when finding system tools; set `=1` to bypass shim entirely | unset   |
| `VP_BYPASS_HANDOFF`      | **Internal**: Records the last system tool that a shim ran                                      | unset   |
| `VP_SYSTEM_TOOL_QUERY`   | **Internal**: Marks the run that asks a tool on PATH for its version or its executable          | unset   |
| `VP_PATH_INJECTED_TOOLS` | **Internal**: Records tools with real binary directories injected into PATH                     | unset   |
| `VP_ENV_USE_EVAL_ENABLE` | **Internal**: Set by shell wrappers to signal that `vp env use` output will be eval'd           | unset   |

## Unix-Specific Considerations

A managed Node.js shim at `<BIN>/node` is a symlink to the CLI. Unix preserves
the invoking name in `argv[0]`, so the same binary can dispatch a call to
`node` or `npm`. The [Unix setup code](../crates/vp_global_cli/src/commands/env/setup/unix.rs)
uses the resolved paths for the installation.

## Windows-Specific Considerations

Windows uses [trampoline executables](./trampoline-exe-for-shims.md). For
example, `<BIN>/npm.exe` identifies the tool from its filename, sets
`VP_SHIM_TOOL=npm`, and launches `vp.exe`. The trampoline uses its sidecar
to locate the active CLI even when `<BIN>` and `<DATA>` are separate.

## Testing Strategy

### Unit Tests

- Tool name extraction from argv[0]
- Cache invalidation based on mtime
- PATH manipulation
- Shim mode loading

### Integration Tests

- Shim dispatch with version resolution
- Concurrent installation handling
- Doctor diagnostic output

### Snap Tests

Add snap tests in `packages/global/snap-tests/`:

```
env-setup/
├── package.json
├── steps.json      # [{"command": "vp env setup"}]
└── snap.txt

env-doctor/
├── package.json
├── .node-version   # "20.18.0"
├── steps.json      # [{"command": "vp env doctor"}]
└── snap.txt
```

### CI Matrix

- ubuntu-latest: Full integration tests
- macos-latest: Full integration tests
- windows-latest: Full integration tests with trampoline `.exe` shim validation

## Security Considerations

1. **Path Validation**: Check managed binaries against the resolved installation directories
2. **No Path Traversal**: Sanitize version strings before path construction
3. **Atomic Installs**: Use temp directory + rename pattern (already implemented)
4. **Log Sanitization**: Don't log sensitive environment variables

## Implementation Plan

### Phase 1: Core Infrastructure (P0)

1. Add `vp env` command structure to CLI
2. Implement argv[0] detection in main.rs
3. Implement shim dispatch logic for `node`
4. Implement `vp env setup` (Unix symlinks, Windows trampoline `.exe` shims)
5. Implement `vp env doctor` basic diagnostics
6. Add resolution cache (persists across upgrades with version field)
7. Implement `vp env default [version]` to set/show global default Node.js version
8. Implement `vp env on` and `vp env off` for shim mode control
9. Implement `vp env pin [version]` for per-directory version pinning
10. Implement `vp env unpin` as alias for `pin --unpin`
11. Implement `vp env list` (local) and `vp env list-remote` (remote) to show versions
12. Implement `vp env clean` to remove unused managed runtime and package-manager caches
13. Implement injected-tool tracking (`VP_PATH_INJECTED_TOOLS`)
14. Implement `vp env exec --node <version>` command

### Phase 2: Full Tool Support (P1)

1. Add shims for `npm`, `npx`
2. Implement `vp env which`
3. Implement `vp env current --json`
4. Enhanced doctor with conflict detection
5. Implement `vp install -g` / `vp remove -g` / `vp update -g` for managed global packages
6. Implement package metadata storage
7. Implement per-package binary shims
8. Implement `vp list -g` / `vp pm list -g` to list installed global packages
9. Implement `vp env install <VERSION>` to install Node.js versions
10. Implement `vp env uninstall <VERSION>` to uninstall Node.js versions
11. Implement per-binary config files (`bins/`) for conflict detection
12. Implement binary conflict detection (hard fail by default)
13. Implement `--force` flag for auto-uninstall on conflict
14. Implement two-phase uninstall with orphan recovery

### Phase 3: Polish (P2)

1. Implement `vp env --print` for session-only env
2. Add VP_BYPASS escape hatch
3. Improve error messages
4. Add IDE-specific setup guidance
5. Documentation

### Phase 4: Future Enhancements (P3)

1. NODE_PATH setup for shared package resolution

## Backward Compatibility

This is a new feature with no impact on existing functionality. The `vp` binary continues to work normally when invoked directly.

## Future Enhancements

1. **Multiple Runtime Support**: Extend shim architecture for other runtimes (Bun, Deno)
2. **SQLite Cache**: Replace JSON cache with SQLite for better performance at scale
3. **Shell Integration**: Provide shell hooks for prompt version display

## Design Decisions Summary

The following decisions have been made:

1. **Directory layout**: Use [`VpDirs`](./directory-layout.md) for both split and single-root installations.

2. **Windows Shim Strategy**: Trampoline `.exe` files that set `VP_SHIM_TOOL` and spawn `vp.exe` - Avoids "Terminate batch job?" prompt, works in all shells. See [RFC: Trampoline EXE for Shims](./trampoline-exe-for-shims.md).

3. **Cache Persistence**: Persist across upgrades - Better performance, with cache format versioning for compatibility.

## Conclusion

The `vp env` command provides:

- ✅ System-wide Node version management via shims
- ✅ IDE-safe operation (works with GUI-launched apps)
- ✅ Zero daily friction (automatic version switching)
- ✅ Cross-platform support (Windows, macOS, Linux)
- ✅ Comprehensive diagnostics (`doctor`)
- ✅ Flexible shim mode control (`on`/`off` for managed vs system-first)
- ✅ Easy version pinning per project (`pin`/`unpin`)
- ✅ Version discovery with `list` command
- ✅ Leverages existing version resolution and installation infrastructure
