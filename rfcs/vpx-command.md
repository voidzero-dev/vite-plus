# RFC: `vpx` Command

## Summary

Add `vpx` command that runs a command from a local, globally installed, or remote npm package (like `npx`), with a multi-step resolution chain before falling back to remote download.

The existing `vp dlx` command remains unchanged — it always downloads from the registry without checking local packages (like `pnpm dlx`).

## Motivation

Currently, `vp dlx` always downloads packages from the remote registry, even when the desired binary already exists in `node_modules/.bin`. There is no way to run a locally installed package binary with automatic remote fallback.

Every major package manager provides this capability:

```bash
# npm - checks local, falls back to remote
npx eslint .

# pnpm - local only (no remote fallback)
pnpm exec eslint .

# bun - checks local, falls back to remote
bunx eslint .
```

### Current Pain Points

```bash
# Developer has eslint installed locally, but vp dlx always downloads it again
vp dlx eslint .                     # Downloads from registry (slow, wasteful)

# To run local binary, developer must use full path
./node_modules/.bin/eslint .        # Verbose, not portable

# Or use the underlying package manager
pnpm exec eslint .                  # Defeats the purpose of vp
```

### Proposed Solution

```bash
# Uses local eslint if installed, otherwise downloads
vpx eslint .

# Always downloads from registry (unchanged)
vp dlx eslint .
```

## Command Syntax

```bash
vpx <pkg>[@<version>] [args...]
vpx --package=<pkg>[@<version>] <cmd> [args...]
vpx -c '<cmd> [args...]'
```

All flags must come before positional arguments (like `npx`).

**Options:**

- `--package, -p <name>`: Specifies which package(s) to download. Can be specified multiple times.
- `--shell-mode, -c`: Executes the command within a shell environment (`/bin/sh` on UNIX, `cmd.exe` on Windows).
- `--silent, -s`: Suppresses all output except the executed command's output.
- `--yes, -y`: Downloads a package that is not installed without asking.

### Usage Examples

```bash
# Run locally installed binary (or ask to download it)
vpx eslint .

# Run specific version (always remote — version doesn't match local)
vpx typescript@5.5.4 tsc --version

# Separate package and command (when binary name differs from package name)
vpx --package @pnpm/meta-updater meta-updater --help

# Multiple packages
vpx --package yo --package generator-webapp yo webapp

# Shell mode (pipe commands)
vpx -p cowsay -p lolcatjs -c 'echo "hi vp" | cowsay | lolcatjs'

# Silent mode
vpx -s create-vue my-app
```

## Lookup Order

When `vpx` is invoked:

1. **Walk up from cwd** looking for `node_modules/.bin/<cmd>`
   - Check `./node_modules/.bin/<cmd>`
   - Check `../node_modules/.bin/<cmd>`
   - Continue until reaching the filesystem root
2. **Check vp global packages** (installed via `vp install -g`)
   - Uses `BinConfig` for O(1) lookup of which package provides the binary
   - Executes with the Node.js version used at install time
3. **Check system PATH** (excluding vite-plus bin directory)
   - Filters out `<BIN>/` to avoid finding vite-plus shims
   - Finds commands like `git`, `cargo`, etc. without downloading
4. **Check the project and its installed packages** (walk up from cwd)
   - First a command that a `package.json` on the way up declares in `bin`, if its file exists
   - Then `node_modules/<cmd>/package.json`, or the only package in `node_modules` that is an alias of `<cmd>` (`"typescript-next": "npm:typescript@7"`)
   - The command of a package can have another name: `typescript` has `tsc`
   - Like `npm exec`, runs the binary if there is no choice: the package has one, several names for the same file, or one with the name of the package without its scope
   - Runs the file that the package declares, not `node_modules/.bin/<binary>`: two packages can have a command with the same name, and `.bin` has only one of them
   - Otherwise fails and lists the binaries, unless `--yes` is used
5. **Fall back to remote download** via `vp dlx` behavior (remote download via detected package manager), if the user allows it (see [Download Confirmation](#download-confirmation))

Before executing any found binary, `vpx` prepends all `node_modules/.bin` directories (from cwd upward) to PATH so that sub-processes also resolve local binaries first.

### Special Cases

- When a version is specified (e.g., `vpx eslint@9`), local/global/PATH lookup is skipped — always use remote
- A `file:` spec (e.g., `vpx file:./tool`) and a path to a package directory (e.g., `vpx ./tool` or `vpx .`) name their source, so they skip the lookup too
- When only a package name is specified without a version (e.g., `vpx eslint`), prefer local if available
- Shell mode (`-c`) skips local/global/PATH lookup and delegates directly to `vp dlx`
- `--package` flag skips local/global/PATH lookup and delegates directly to `vp dlx`

## Relationship Between Commands

| Command  | Local lookup | Global lookup | PATH lookup | Remote download | Use case                                          |
| -------- | ------------ | ------------- | ----------- | --------------- | ------------------------------------------------- |
| `vpx`    | Yes (1st)    | Yes (2nd)     | Yes (3rd)   | Yes (fallback)  | Run local, global, PATH, or remote package binary |
| `vp dlx` | No           | No            | No          | Always          | Always fetch latest from registry                 |

### When to use which

- **`vpx eslint .`** — "Run eslint, preferring my local version"
- **`vp dlx create-vue my-app`** — "Download and run create-vue from the registry"
- **`vpx create-vue my-app`** — Same as `vp dlx` after a confirmation, since `create-vue` is never installed locally

## Binary Implementation

### Launcher

The launcher lives in [`<BIN>`](./directory-layout.md#category-mapping).
Unix uses a symlink to `vp` and detects `vpx` through `argv[0]`.

### Detection

In `shim/mod.rs`, when `argv[0]` resolves to `vpx`:

```rust
let argv0_tool = extract_tool_name(argv0);
if argv0_tool == "vpx" {
    return Some("vpx".to_string());
}
```

In `shim/dispatch.rs`, `vpx` is handled early and delegates to `commands/vpx.rs`:

```rust
if tool == "vpx" {
    return crate::commands::vpx::execute_vpx(args, &cwd).await;
}
```

### Windows

On Windows, `vpx.exe` is a trampoline executable (consistent with existing `node.exe`, `npm.exe`, `npx.exe` shims). It detects its tool name from its own filename (`vpx`), sets `VP_SHIM_TOOL=vpx`, and spawns `vp.exe`. See [RFC: Trampoline EXE for Shims](./trampoline-exe-for-shims.md).

### Setup

`vp env setup` creates the `vpx` launcher alongside `vp` in `<BIN>`.

## Comparison with npx

| Behavior            | `npx`                                      | `vpx`                                       |
| ------------------- | ------------------------------------------ | ------------------------------------------- |
| Local lookup        | Walk up `node_modules/.bin`                | Walk up `node_modules/.bin`                 |
| Global lookup       | Checks npm global installs                 | Checks vp global packages (`vp install -g`) |
| PATH lookup         | Checks system PATH                         | Checks system PATH (excluding `<BIN>/`)     |
| Remote fallback     | Download to npm cache                      | Delegate to `vp dlx` (uses detected PM)     |
| Confirmation prompt | Prompts before installing unknown packages | Same, and a yes counts for one day          |
| `--package` flag    | Specifies additional packages              | Same                                        |
| Shell mode (`-c`)   | Runs in shell with packages in PATH        | Same                                        |
| Cache               | npm cache                                  | Package manager's cache (via `vp dlx`)      |

### Download Confirmation

`npx` prompts the user before downloading unknown packages, but it downloads them without a prompt in CI or without a terminal. A mistyped name can be the name of a malicious package, so `vpx` downloads a package that is not installed only if the user allows it. The `vpxDownload` setting in `<CONFIG>/config.json` controls this:

| Value           | In a terminal                            | In CI or without a terminal |
| --------------- | ---------------------------------------- | --------------------------- |
| `ask` (default) | Asks with `yes` (default), `no`, `never` | Fails                       |
| `allow`         | Downloads                                | Downloads                   |
| `deny`          | Fails                                    | Fails                       |

The answers follow [Nub](https://nubjs.com/docs/nubx):

- `yes` counts for this package from the same registry for one day. A name without a version tracks `latest`, which may be new code after that. `<CACHE>/vpx-download.json` keeps the answers, so a deleted cache only causes a new question.
- The key of an answer has the name and a digest of everything that can decide the registry: the package manager with its version, all its environment variables (such as `NPM_CONFIG_*` and `PNPM_CONFIG_*`), and the registry settings in its config files, also in the files that a variable or another file selects. The digest hides credentials. Another digest can still mean the same registry, and then `vpx` asks once more.
- Which file of a project applies depends on its workspaces and nested projects, and each package manager has its own rules for that. So if a project sets a registry, the digest also has the current directory and what these rules use, such as the `workspaces` of each `package.json` and each `pnpm-workspace.yaml` above it. The answer then counts only in this directory, until the workspace changes.
- If the registry depends on something else, `vpx` asks each time:
  - A config file uses an environment variable that `vpx` cannot resolve.
  - The global npmrc of a Node.js installation has a registry, and only that npm knows if it applies.
  - `yarnPath` can select another Yarn release. Yarn Classic downloads with `npx`, which reads other files than `yarn dlx`.
  - A pnpmfile or a config dependency can change the settings of pnpm.
- `never` saves `deny`.
- No answer allows every package. If `vpx` offered `always`, users would choose it to avoid the next question, and then a mistyped name would run again. Users who want this can write `allow` in the file.

`--yes` skips the question and the setting, like `npx --yes`, and counts as a `yes`. An installed binary still runs first. The error names `vpx -y <pkg>`. A saved `yes` does not count in CI or without a terminal, so the result there does not depend on earlier runs. A background job cannot read an answer from the terminal, so `vpx` fails there too, unless a saved `yes` counts.

A version, `--package`, `--shell-mode`, a path to a package directory (also `.`), and a `file:` spec name what to run, so they go to `vp dlx` without a question. The project-local `vpx` bin never downloads a package by name without `--yes`, so the setting does not apply to it. It looks for installed packages in the same way as step 4 of the global `vpx`, so `vpx -y <pkg>` in a script does not download another version of an installed package.

## Design Decisions

### 1. Why Walk Up Directories

**Decision**: Walk up from cwd to filesystem root looking for `node_modules/.bin`, like `npx`.

**Rationale**:

- In monorepos, a command may be installed at the workspace root, not the current package
- `npx` walks up directories — matching this behavior meets developer expectations
- `pnpm exec` only looks in `./node_modules/.bin` — too restrictive for monorepos

### 2. Why `vpx` is Separate from `vp dlx`

**Decision**: Keep `vpx` (local-first) and `vp dlx` (remote-only) as separate commands.

**Rationale**:

- Different mental models: "run what I have" vs "download and run"
- `vp dlx` already exists with well-defined remote-only behavior — changing it would break expectations
- Explicit is better than implicit — developers should choose their intent

### 3. Why `vpx` is a Symlink

**Decision**: `vpx` is a symlink to `vp`, not a separate binary.

**Rationale**:

- Zero additional binary size
- Same pattern used for `node`/`npm`/`npx` shims — proven approach
- `argv[0]` detection is already implemented in `shim/mod.rs`
- Single binary to update when upgrading

### 4. Why Not Add `vp exec` Subcommand

**Decision**: Only provide `vpx` as a standalone command, no `vp exec` subcommand for now.

**Rationale**:

- `vpx` covers the primary use case — quick execution of local/remote binaries
- Adding `vp exec` introduces complexity (argument parsing with `--` separator, potential confusion with `vp env exec`)
- `vp exec` can be added later as a follow-up if needed
- Keeps the initial implementation simple and focused

## Edge Cases

### Monorepo Sub-packages

When running `vpx eslint` from `packages/app/`:

```
monorepo/
├── node_modules/.bin/eslint    ← found here (workspace root)
├── packages/
│   └── app/
│       └── node_modules/.bin/  ← checked first (empty)
└── package.json
```

The walker continues up from cwd until it finds the binary or reaches the filesystem root.

### Native vs JS Binaries

Both native (compiled) and JS binaries in `node_modules/.bin` are supported. The lookup only checks for file existence and executability, not file type.

For globally installed packages, the metadata tracks whether a binary is JavaScript (`js_bins` field in `PackageMetadata`). JS binaries are executed via `node <path>`, while native binaries are executed directly.

### Platform Differences

- **Unix**: `node_modules/.bin/<cmd>` is typically a symlink to the package's bin script
- **Windows**: `node_modules/.bin/<cmd>.cmd` wrapper scripts — lookup checks for `.cmd` extension

### Version Mismatch

```bash
# Local eslint is v8, but user wants v9
vpx eslint@9 .
# → Version specified, so local/global/PATH lookup is skipped → delegates to vp dlx
```

When a version is explicitly specified in the package spec, the command skips all local resolution and always uses remote download.

## Implementation Architecture

### 1. Shim Detection

**File**: `crates/vp_global_cli/src/shim/mod.rs`

Add `vpx` recognition to `detect_shim_tool()`:

```rust
let argv0_tool = extract_tool_name(argv0);
if argv0_tool == "vp" {
    return None;
}
if argv0_tool == "vpx" {
    return Some("vpx".to_string());
}
```

### 2. Dispatch Handler

**File**: `crates/vp_global_cli/src/shim/dispatch.rs`

Handle `vpx` in the dispatch logic (delegates to `commands/vpx.rs`):

```rust
if tool == "vpx" {
    return crate::commands::vpx::execute_vpx(args, &cwd).await;
}
```

The dispatch module also exposes helper functions as `pub(crate)` for vpx to reuse:

- `find_package_for_binary()` — looks up which globally installed package provides a binary
- `locate_package_binary()` — locates the actual binary path inside a package
- `ensure_installed()` — ensures a Node.js version is installed and returns its executable path

### 3. Binary Resolution (`commands/vpx.rs`)

**File**: `crates/vp_global_cli/src/commands/vpx.rs`

Resolution order (when no version spec, no --package flag, and not shell mode):

```rust
// 1. Local node_modules/.bin — walk up from cwd
if let Some(local_bin) = find_local_binary(cwd, &cmd_name) { ... }

// 2. Global vp packages — uses dispatch::find_package_for_binary()
if let Some(global_bin) = find_global_binary(&cmd_name).await { ... }

// 3. System PATH — uses vp_command::resolve_bin() with filtered PATH
if let Some(path_bin) = find_on_path(&cmd_name) { ... }

// 4. Remote download — delegates to DlxCommand
```

Before executing a binary found through local, global, or system PATH lookup, `prepend_node_modules_bin_to_path()` walks up from cwd and adds existing `node_modules/.bin` directories to a child `ToolPathEnv`. It prepends missing directories and preserves the position of directories already on PATH. Inherited tool markers are retained; these local directories do not add tools to `VP_PATH_INJECTED_TOOLS`.

For a globally installed binary, vpx first injects the directory for the package's recorded Node.js version and records `node` in `VP_PATH_INJECTED_TOOLS`. Execution passes the prepared PATH and tool markers together to the child process.

### 4. Setup

**File**: `crates/vp_global_cli/src/commands/env/setup.rs`

Add `vpx` to the shim creation:

```rust
// After creating vp symlink, also create vpx
create_symlink(&bin_dir.join("vpx"), &bin_dir.join("vp")).await?;
```

### 5. Reuses Existing `DlxCommand`

The remote fallback path delegates entirely to the existing `DlxCommand`, which handles package manager detection, command resolution, and execution. No changes needed to `vp dlx` behavior.

## CLI Help Output

```bash
$ vpx --help
Execute a command from a local or remote npm package

Usage: vpx [OPTIONS] <pkg[@version]> [args...]

Arguments:
  <pkg[@version]>  Package binary to execute
  [args...]        Arguments to pass to the command

Options:
  -p, --package <NAME>  Package(s) to download
  -c, --shell-mode      Execute the command within a shell environment
  -s, --silent          Suppress all output except the command's output
  -y, --yes             Download a package that is not installed without asking
  -h, --help            Print help

Examples:
  vpx eslint .                                           # Run local eslint (or ask to download it)
  vpx create-vue@latest my-app                           # Download and run create-vue
  vpx typescript@5.5.4 tsc --version                     # Run specific version
  vpx -p cowsay -c 'echo "hi" | cowsay'                  # Shell mode with package
```

## Error Handling

### Missing Command

```bash
$ vpx
Error: vpx requires a command to run

Usage: vpx <pkg[@version]> [args...]

Examples:
  vpx eslint .
  vpx create-vue my-app
```

### Not Found Locally or Globally (Falls Back to Remote)

```bash
$ vpx some-tool --version
# Not found in node_modules/.bin, global packages, or PATH
`some-tool` is not installed. Download it from npm and run it? (Yes/no/never): yes
# Falls back to remote download via vp dlx
some-tool v1.2.3
```

Without a terminal, or with `"vpxDownload": "deny"`:

```bash
$ vpx some-tool --version
error: vpx: 'some-tool' is not installed
note: Add it to devDependencies, or run `vpx -y some-tool` to download and run it.
```

### No package.json

```bash
$ cd /tmp
$ vpx cowsay@latest hello
# No package.json — vpx delegates to vp dlx, which falls back to npx
 _______
< hello >
 -------
        \   ^__^
         \  (oo)\_______
            (__)\       )\/\
                ||----w |
                ||     ||
```

`vpx` works in directories without a `package.json` because `vp dlx` falls back to `npx` when no package manager can be detected.

### Remote Package Not Found

```bash
$ vpx non-existent-package-xyz
# Not found anywhere, and after the confirmation the remote download also fails
Running: pnpm dlx non-existent-package-xyz
 ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND  No package.json was found
Exit code: 1
```

## Security Considerations

1. **Local-first is safer**: `vpx` prefers local binaries, reducing the risk of running unexpected remote code for packages that are already project dependencies.

2. **Global packages are trusted**: Globally installed packages (via `vp install -g`) were explicitly installed by the user, so executing them is safe.

3. **PATH lookup excludes vite-plus shims**: The PATH search filters out `<BIN>/` to prevent `vpx` from finding itself or other managed shims.

4. **Confirmation for remote**: Before falling back to remote download, `vpx` asks the user, and it fails if nobody can answer. A mistyped name or a hallucinated one does not run code from the registry by accident.

5. **Version pinning**: Specifying an explicit version (e.g., `vpx eslint@9`) bypasses all local resolution and always downloads from the registry, ensuring the exact requested version is used.

## Backward Compatibility

This is a new feature with no breaking changes:

- `vp dlx` behavior is completely unchanged
- `vpx` binary is a new symlink created by `vp env setup`
- Existing `node`/`npm`/`npx` shims are unaffected
- No changes to configuration format

## Future Enhancements

### 1. `vp exec` Subcommand

Add `vp exec` as an alternative way to invoke `vpx` from within `vp`, using `--` separator for argument parsing (like `npm exec`).

### 2. Workspace-aware Lookup

```bash
vpx --workspace=app eslint .    # Look in app's node_modules first
```

### 3. Local-only / Remote-only Modes

```bash
vpx --prefer-local eslint .     # Only use local, never download
vpx --prefer-remote eslint .    # Always download, ignore local
```

`"vpxDownload": "deny"` covers the first mode for all runs, and `vp dlx` covers the second.

## Conclusion

This RFC proposes adding `vpx` to complete the package execution story in Vite+:

- `vp dlx` — always remote (like `pnpm dlx`)
- `vpx` — local-first with global and PATH fallback, then remote (like `npx`)

The design:

- Follows established `npx` conventions for familiar developer experience
- Reuses existing `vp dlx` infrastructure for the remote fallback path
- Uses the proven symlink + `argv[0]` detection pattern for delivery
- Maintains clear separation between local-first (`vpx`) and remote-only (`vp dlx`)
- Is purely additive with no breaking changes to existing behavior
