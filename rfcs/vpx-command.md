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

- `--package, -p <name>`: Specifies which package(s) to install if not found locally. Can be specified multiple times.
- `--shell-mode, -c`: Executes the command within a shell environment (`/bin/sh` on UNIX, `cmd.exe` on Windows).
- `--silent, -s`: Suppresses all output except the executed command's output.
- `--yes, -y`: Downloads a package that is not installed without asking.

### Usage Examples

```bash
# Run locally installed binary (or download if not found)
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
4. **Fall back to remote download** via `vp dlx` behavior (remote download via detected package manager). In a terminal, `vpx` asks first (see [Download Confirmation](#download-confirmation))

Before executing any found binary, `vpx` prepends all `node_modules/.bin` directories (from cwd upward) to PATH so that sub-processes also resolve local binaries first.

### Special Cases

- When a version is specified (e.g., `vpx eslint@9`), local/global/PATH lookup is skipped — always use remote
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
- **`vpx create-vue my-app`** — Same as `vp dlx` after the [question](#download-confirmation), since `create-vue` is never installed locally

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
| Confirmation prompt | Prompts before installing unknown packages | Same, and can save the answer               |
| `--package` flag    | Specifies additional packages              | Same                                        |
| Shell mode (`-c`)   | Runs in shell with packages in PATH        | Same                                        |
| Cache               | npm cache                                  | Package manager's cache (via `vp dlx`)      |

### Download Confirmation

A mistyped name can be the name of a malicious package. So `vpx` asks before it downloads a package that is not installed, if somebody can answer. The `vpxDownload` setting in `<CONFIG>/config.json` controls this:

| Value           | In a terminal                                                                  | In CI or without a terminal |
| --------------- | ------------------------------------------------------------------------------ | --------------------------- |
| `ask` (default) | Asks: `Yes` (default), `No`, `Always allow downloads`, `Never allow downloads` | Downloads                   |
| `allow`         | Downloads                                                                      | Downloads                   |
| `deny`          | Fails                                                                          | Fails                       |

- **Without a terminal, `vpx` downloads as before.** The question is for a person who types a name. Scripts, CI jobs, and agents run commands that somebody wrote down, such as `vpx pkg-pr-new publish`, and must not need `--yes`. `npx`, `pnpm dlx`, `yarn dlx`, and `bunx` also download there. A background job and a `dumb` terminal cannot show the list, so they count as no terminal.
- **`Yes` and `No` count for one run.** `npx` asks again only after its cache no longer has the package. `vpx` uses the cache of the detected package manager, which it cannot query, and its own record would have to follow the registry settings of each package manager. To stop the questions, choose `Always allow downloads`.
- **`Always` and `Never` count for all packages.** They save `allow` or `deny`.
- **`--yes` skips the question and the setting**, like `npx --yes`.

The question and the setting do not apply if the user names the source: a version, a URL, a Git repository, a path to a package directory, `--package`, or `--shell-mode`. `vpx` also does not ask for a package that is in a `node_modules` directory from the current directory up. The lookup misses such a package if its command has another name, as `tsc` of `typescript` has, but its name is not a mistake. An alias such as `"vite": "npm:@voidzero-dev/vite-plus-core@…"` holds a different package, so `vpx vite` asks.

`vp dlx` never asks, because its name says that it downloads. The project-local `vpx` bin, which runs in `package.json` scripts, never asks either: without `--yes`, it does not download a package by name at all.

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
  -p, --package <NAME>  Package(s) to install if not found locally
  -c, --shell-mode      Execute the command within a shell environment
  -s, --silent          Suppress all output except the command's output
  -y, --yes             Download a package that is not installed without asking
  -h, --help            Print help

Examples:
  vpx eslint .                                           # Run local eslint (or download)
  vpx create-vue my-app                                  # Download and run create-vue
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
? `some-tool` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
# Falls back to remote download via vp dlx
Running: pnpm dlx some-tool --version
some-tool v1.2.3
```

### No package.json

```bash
$ cd /tmp
$ vpx cowsay hello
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
# Not found anywhere, and after the question the remote download also fails
Running: pnpm dlx non-existent-package-xyz
 ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND  No package.json was found
Exit code: 1
```

## Security Considerations

1. **Local-first is safer**: `vpx` prefers local binaries, reducing the risk of running unexpected remote code for packages that are already project dependencies.

2. **Global packages are trusted**: Globally installed packages (via `vp install -g`) were explicitly installed by the user, so executing them is safe.

3. **PATH lookup excludes vite-plus shims**: The PATH search filters out `<BIN>/` to prevent `vpx` from finding itself or other managed shims.

4. **Confirmation for remote**: In a terminal, `vpx` asks before it falls back to remote download, so a mistyped name does not run code from the registry by accident. In CI or without a terminal, it downloads without a question. `"vpxDownload": "deny"` refuses there too.

5. **Version pinning**: Specifying an explicit version (e.g., `vpx eslint@9`) bypasses all local resolution and always downloads from the registry, ensuring the exact requested version is used.

## Backward Compatibility

This is a new feature with no breaking changes:

- `vp dlx` behavior is completely unchanged
- `vpx` binary is a new symlink created by `vp env setup`
- Existing `node`/`npm`/`npx` shims are unaffected
- The only new setting is `vpxDownload`, which is optional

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

`"vpxDownload": "deny"` covers the first mode for commands without a version or `--package`, and `vp dlx` covers the second.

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
