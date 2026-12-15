# RFC: Implode (Self-Uninstall) Command

## Status

Implemented

## Background

An installation can span several directories and shell profiles. `vp implode`
uses [`VpDirs`](./directory-layout.md#category-mapping) to find the installation
and checks which files Vite+ owns before removing them. Shell profiles can
source scripts in `<CONFIG>`, and the Windows user `PATH` can include both
`<BIN>` and `<DATA>/fallback-bin`.

## Goals

1. Provide a single command to completely remove Vite+ from the system
2. Clean up shell profiles (remove sourcing lines and associated comments)
3. Remove verified Vite+ files while preserving unrelated files in shared directories
4. Handle Windows-specific cleanup (User PATH, locked binary)
5. Require explicit confirmation to prevent accidental uninstalls

## Non-Goals

1. Selective removal (e.g., keeping downloaded Node.js versions)
2. Backup before removal
3. Removing project-level `vite-plus` npm dependencies

## User Stories

The following examples illustrate a single-root installation with
`VP_HOME=/home/user/.vite-plus`. A split installation can list several
directories and separate shim locations.

### Story 1: Interactive Uninstall

```bash
$ vp implode
warn: This will completely remove vite-plus from your system!

  Directory: /home/user/.vite-plus
  Shell profiles to clean:
    - ~/.zshenv
    - ~/.bashrc

Type uninstall to confirm:
uninstall
✓ Cleaned ~/.zshenv
✓ Cleaned ~/.bashrc
✓ Removed /home/user/.vite-plus

✓ vite-plus has been removed from your system.
note: Restart your terminal to apply shell changes.
```

### Story 2: Non-Interactive Uninstall (CI)

```bash
$ vp implode --yes
✓ Cleaned ~/.zshenv
✓ Cleaned ~/.bashrc
✓ Removed /home/user/.vite-plus

✓ vite-plus has been removed from your system.
note: Restart your terminal to apply shell changes.
```

### Story 3: Not Installed

```bash
$ vp implode --yes
info: vite-plus is not installed (directory does not exist)
```

### Story 4: Non-TTY Without --yes

```bash
$ echo "" | vp implode
Cannot prompt for confirmation: stdin is not a TTY. Use --yes to skip confirmation.
```

## Technical Design

### Command Interface

```
vp implode [OPTIONS]

Options:
  -y, --yes   Skip confirmation prompt
  -h, --help  Print help
```

### Command Name: `implode`

**Decision**: Use `implode` following mise's convention for a self-destruct command.

**Alternatives considered**:

- `self uninstall` / `self remove` — used by rustup (`rustup self uninstall`); requires subcommand group
- `uninstall` — ambiguous with package uninstall operations

**Rationale**:

- Single word, memorable, unambiguous
- Follows mise precedent (`mise implode`)
- Cannot be confused with package management operations

### Implementation Flow

#### Step 1: Resolve and validate removal targets

The [command](../crates/vp_global_cli/src/commands/implode.rs) considers
`<DATA>`, `<CACHE>`, `<CONFIG>`, and `<STATE>`. Some roots can coincide or
contain one another. If none exist, the command exits successfully.

Before changing profiles, `PATH`, or files, the command rejects filesystem
roots, the user home, and its ancestors. It checks ownership and builds a
removal plan even with `--yes`. It refuses to proceed if it cannot identify
any managed directories or shims.

#### Step 2: Scan Shell Profiles

Vite+ matches the source lines for the resolved `<CONFIG>` scripts in each
supported shell profile. It keeps the affected contents for cleanup.

#### Step 3: Confirmation

Unless `--yes` is passed:

- If stdin is not a TTY, return an error asking for `--yes`
- List directories, shims and affected shell profiles, including any roots to preserve
- Require the user to type `uninstall` to confirm (similar to `rustup self uninstall`)

#### Step 4: Shell Profile Cleanup

For each affected file, remove:

1. The sourcing line for the shell’s script in `<CONFIG>`
2. The comment line above it (`# Vite+ bin (https://viteplus.dev)`)
3. The blank line before the comment (added by the install script)

Shell profile cleanup is non-fatal — if a file can't be written, a warning is printed and the process continues.

#### Step 5: Windows PATH Cleanup

On Windows, remove the resolved `<BIN>` and `<DATA>/fallback-bin` entries from
the user `PATH` unless `VP_SELF_SETUP_NO_MODIFY_PATH=1`.

#### Step 6: Remove verified files

Remove verified shims from both shim locations and delete the directories
and `current` link identified in the plan. A separately resolved `<BIN>` can
contain unrelated executables, so the command preserves that directory.
Windows can defer deletion of locked files until the running CLI exits.

See [bin ownership](./directory-layout.md#bin-ownership-invariant) for the
distinction between shared and application-owned paths.

### File Structure

```
crates/vp_global_cli/
├── src/
│   ├── commands/
│   │   ├── implode.rs        # Full implementation
│   │   ├── mod.rs            # Add implode module
│   │   └── ...
│   └── cli.rs                # Add Implode command variant
```

### Error Handling

| Error                             | Behavior                             |
| --------------------------------- | ------------------------------------ |
| No installation directories exist | Report absence and exit 0            |
| Protected deletion target         | Refuse removal before making changes |
| Can't determine user home         | Return error                         |
| Shell profile write failure       | Warn and continue                    |
| Windows PATH cleanup failure      | Warn and continue                    |
| Directory removal failure         | Return error                         |
| Non-TTY without --yes             | Return error with suggestion         |

## Testing Strategy

### Unit Tests

- `test_remove_vite_plus_lines_posix` — strips comment + sourcing from mock `.zshrc`
- `test_remove_vite_plus_lines_fish` — strips fish `source` syntax
- `test_remove_vite_plus_lines_no_match` — no modification when no Vite+ lines present
- `test_remove_vite_plus_lines_absolute_path` — handles `/home/user/.vite-plus/env` variant
- `test_remove_vite_plus_lines_preserves_surrounding` — other content untouched
- `test_clean_shell_profile_integration` — tempdir-based integration test
- `test_execute_not_installed` — points `VP_HOME` at non-existent path, verifies success

### CI Tests

Implode tests run in `.github/workflows/ci.yml` alongside the upgrade tests, across all platforms (bash on all, powershell and cmd on Windows):

1. Run `vp implode --yes`
2. Verify removal of the managed paths in the isolated test installation
3. Reinstall via `pnpm bootstrap-cli:ci`
4. Verify reinstallation works (`vp --version`)

### Manual Testing

Use the [isolated CLI installation procedure](../CONTRIBUTING.md#isolated-cli-installation).
Inside the same subshell, cancel one interactive uninstall, then run
`vp implode --yes`. Verify that the managed files were removed and any
unrelated files in a shared bin directory remain. Use isolated shell profiles
for profile cleanup tests.

## References

- [RFC: Upgrade Command](./upgrade-command.md)
- [RFC: Global CLI (Rust Binary)](./global-cli-rust-binary.md)
- [Install Script](../packages/cli/install.sh)
- [Install Script (Windows)](../packages/cli/install.ps1)
