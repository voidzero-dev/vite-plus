# RFC: Windows Trampoline `.exe` for Shims

## Status

Implemented

## Summary

Replace Windows `.cmd` wrapper scripts with lightweight trampoline `.exe` binaries for all shim tools (`vp`, `node`, `npm`, `npx`, `vpx`, `vpr`, and globally installed package binaries). This eliminates the `Terminate batch job (Y/N)?` prompt that appears when users press Ctrl+C, providing the same clean signal behavior as direct `.exe` invocation.

## Motivation

### The Problem

On Windows, the vite-plus CLI previously exposed tools through `.cmd` batch file wrappers:

```
~/.vite-plus/bin/
├── vp.cmd          → calls current\bin\vp.exe
├── node.cmd        → calls vp.exe env exec node
├── npm.cmd         → calls vp.exe env exec npm
├── npx.cmd         → calls vp.exe env exec npx
└── ...
```

When a user presses Ctrl+C while a command is running through a `.cmd` wrapper, `cmd.exe` intercepts the signal and displays:

```
Terminate batch job (Y/N)?
```

This is a fundamental limitation of batch file execution on Windows. The prompt:

- Interrupts the normal Ctrl+C workflow that users expect
- May appear multiple times (once per `.cmd` in the chain)
- Differs from Unix behavior where Ctrl+C cleanly terminates the process
- Cannot be suppressed from within the batch file

### Confirmed Behavior

As demonstrated in [issue #835](https://github.com/voidzero-dev/vite-plus/issues/835):

1. Running `vp dev` (through `vp.cmd`) shows `Terminate batch job (Y/N)?` on Ctrl+C
2. Running `<DATA>/current/bin/vp.exe dev` directly does **NOT** show the prompt
3. Running `npm.cmd run dev` shows the prompt; running `npm.ps1 run dev` does not
4. The prompt can appear multiple times when `.cmd` wrappers chain (e.g., `vp.cmd` → `npm.cmd`)

### Why `.ps1` Scripts Are Not Sufficient

PowerShell `.ps1` scripts avoid the Ctrl+C issue but have critical limitations:

- `where.exe` and `which` do not discover `.ps1` files as executables
- Only work in PowerShell, not in `cmd.exe`, Git Bash, or other shells
- Cannot serve as universal shims

## Architecture

This RFC uses the `<BIN>`, `<DATA>`, and `<CACHE>` roots from the
[directory layout RFC](./directory-layout.md).

### Unix (Symlink-Based — Unchanged)

On Unix, shims are symlinks to the `vp` binary. The binary detects the tool name from `argv[0]`:

```
<BIN>/
├── vp       → <DATA>/current/bin/vp     (symlink)
├── node     → <DATA>/current/bin/vp     (symlink)
├── npm      → <DATA>/current/bin/vp     (symlink)
├── npx      → <DATA>/current/bin/vp     (symlink)
├── vpx      → <DATA>/current/bin/vp     (symlink)
└── vpr      → <DATA>/current/bin/vp     (symlink)
```

### Windows (Trampoline `.exe` Files)

```
<BIN>/
├── vp.exe       # Trampoline executable
├── vp.shim      # Directory-layout sidecar for vp.exe
├── node.exe     # Trampoline executable
├── node.shim    # Directory-layout sidecar for node.exe
├── npm.exe      # Trampoline executable
├── npm.shim     # Directory-layout sidecar for npm.exe
└── ...

<DATA>/current/bin/
├── vp.exe       # Main CLI binary
└── vp-shim.exe  # Trampoline template
```

Each trampoline is a copy of `vp-shim.exe`. Each copy has a sidecar with the
same file stem. For example, `node.exe` reads `node.shim`. The tool name is not
stored in the sidecar.

A split-layout sidecar has this format:

```text
vite-plus-shim-v1
layout=split
data=C:\Users\alice\AppData\Local\vite-plus\data
cache=C:\Users\alice\AppData\Local\vite-plus\cache
```

A `VP_HOME=C:\Tools\vite-plus` install uses the single-root layout:

```text
vite-plus-shim-v1
layout=single-root
data=C:\Tools\vite-plus
cache=C:\Tools\vite-plus\cache
```

The exact `vite-plus-shim-v1` header is required. The trampoline and ownership
checks reject unversioned sidecars. The sidecar is the source of truth for the
layout and also records that Vite+ owns the adjacent executable.

**Note**: npm-installed packages (via `npm install -g`) still use `.cmd` wrappers because they lack `PackageMetadata` and need to point directly at npm's generated scripts.

## Implementation

### Crate Structure

```
crates/vp_trampoline/
├── Cargo.toml           # Package settings
└── src/
    ├── main.rs          # Runtime selection and portable implementation
    ├── win.rs           # Raw Win32 implementation
    ├── win/startup.rs   # MSVC entry point, allocator, and panic handler
    └── cmdline.rs       # Portable parsers and tests
```

The crate is a workspace member. Vite+ copies the binary once per shim tool, so
the root `Cargo.toml` builds it with `opt-level = "z"`. The workspace release
profile already sets `lto = "fat"`, `codegen-units = 1`, `strip = "symbols"`,
and `panic = "abort"`. On Windows, build the shim with stable Rust from the
workspace root.

```bash
cargo build --release -p vp_trampoline
```

### Trampoline Binary

The trampoline has no Cargo dependencies. It declares the Win32 functions
it needs from KERNEL32 with `extern "system"`. Diagnostics use `WriteFile`
and a small decimal formatter.

On Windows, `win::run` performs these steps.

1. `GetModuleFileNameW` returns the shim path and tool name. The code replaces
   the `.exe` extension with `.shim` to find the sidecar.
2. `CreateFileW` and `ReadFile` load the UTF-8 sidecar. `GetFullPathNameW`
   makes long paths absolute. The code then adds the `\\?\` drive prefix or
   the `\\?\UNC\` network prefix. The parser requires the versioned header.
   It accepts the `single-root` and `split` layouts.
3. `SetEnvironmentVariableW` sets the directory layout. A single-root pointer
   sets `VP_HOME`. A split pointer removes `VP_HOME`. It sets `VP_DATA_DIR`,
   `VP_BIN_DIR`, and `VP_CACHE_DIR`. Tool shims also set `VP_SHIM_TOOL`. They
   preserve `VP_PATH_INJECTED_TOOLS` for tool-specific PATH reuse.
4. The child command line starts with `"<DATA>\current\bin\vp.exe"`. The code
   appends the raw `GetCommandLineW` text after the program argument. It uses
   the MSVC `argv[0]` rule. Quotation marks start or stop quoted mode.
   Backslashes do not escape characters. This preserves the exact UTF-16
   argument text from the caller.
5. `SetConsoleCtrlHandler` installs a handler that ignores Ctrl+C and
   Ctrl+Break. The child process handles these events.
6. `CreateProcessW` starts the child with inherited handles and startup
   information. The payload and sidecar paths use the same extended-length
   normalization. If the parent redirects standard I/O, the code makes the
   standard handles inheritable. It does this before `CreateProcessW`, as
   uv-trampoline and distlib do.
7. `WaitForSingleObject` waits for the child. `GetExitCodeProcess` reads its
   exit code. `ExitProcess` returns that code without changes.

For a critical launch failure, the trampoline reports the failed operation and
the applicable path. It includes the Windows error code when Windows supplies
one. If `vp.exe` is missing, it tells the user to reinstall Vite+ or run
`vp env setup`.

The non-Windows implementation uses `std::process::Command`. Portable tests use
the same sidecar parser. Unix shims are symlinks and do not use this binary.
The parser rejects missing, malformed, and unversioned sidecars. It does not
infer a layout from directory paths.

### Windows release runtime

With `std`, the [default panic hook](https://doc.rust-lang.org/std/panic/fn.set_hook.html)
still supports formatting and backtraces when `panic = "abort"`. Each shim
copy would include that code. The Windows MSVC release build uses
`#![no_std]` and `#![no_main]` with the precompiled `core` and `alloc` crates.
It needs no nightly features or `build-std`.

[`win/startup.rs`](../crates/vp_trampoline/src/win/startup.rs) supplies three
parts of the runtime.

- `mainCRTStartup` initializes the [MSVC security cookie](https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/security-init-cookie)
  and calls the shim directly. The shim still links `vcruntime` and `ucrt`
  for compiler-generated calls such as `memcpy`, `memcmp`, and `wcslen`.
- The global allocator uses `HeapAlloc` and `HeapFree` on the Windows process
  heap. This lets the shim keep its growable `Vec<u8>` and `Vec<u16>` buffers.
- On a panic or allocation failure, the shim writes a fixed message without
  allocating memory and exits with code 1. Normal launch errors keep their
  detailed diagnostics.

This runtime requires aborting panics and the dynamic MSVC runtime.
Tests, default debug builds, and static CRT builds keep `std`.

### Environment Variables

The sidecar controls the directory environment inherited by `vp.exe`:

| Variable                 | When                    | Trampoline action                                      |
| ------------------------ | ----------------------- | ------------------------------------------------------ |
| `VP_HOME`                | Single-root layout      | Sets all Vite+ directories from the sidecar data root  |
| `VP_HOME`                | Split layout            | Removes the value so it cannot override separate roots |
| `VP_DATA_DIR`            | Split layout            | Sets the payload and state root                        |
| `VP_BIN_DIR`             | Split layout            | Sets the directory that contains the shim              |
| `VP_CACHE_DIR`           | Split layout            | Sets the cache root                                    |
| `VP_SHIM_TOOL`           | Tool shims, except `vp` | Selects the named tool for shim dispatch               |
| `VP_PATH_INJECTED_TOOLS` | Tool shims              | Preserves the tools already injected into PATH         |

### Ctrl+C Handling

The trampoline installs a console control handler that returns `TRUE` (1):

1. When Ctrl+C is pressed, Windows sends `CTRL_C_EVENT` to **all processes** in the console group
2. The trampoline's handler returns 1 (TRUE) → trampoline stays alive
3. The child process (`vp.exe` → Node.js) receives the **same** event
4. The child decides how to handle it (typically exits gracefully)
5. The trampoline detects the child's exit and propagates its exit code

**No "Terminate batch job?" prompt** because there is no batch file involved.

### Integration with Shim Detection

`detect_shim_tool()` in `shim/mod.rs` checks `VP_SHIM_TOOL` before it checks
`argv[0]`:

```
Trampoline (node.exe + node.shim)
  → loads the recorded directory layout
  → sets VP_SHIM_TOOL=node and the directory variables
  → preserves VP_PATH_INJECTED_TOOLS
  → spawns <DATA>/current/bin/vp.exe with the original argument tail
    → detect_shim_tool() reads env var → "node"
    → dispatch("node", args)
    → resolves Node.js version, executes real node
```

### Running Exe Overwrite

When `vp env setup --refresh` is invoked through the trampoline
(`<BIN>/vp.exe`), the trampoline is still running. Windows prevents
overwriting a running `.exe`. The solution:

1. Rename existing `vp.exe` to `vp.exe.<unix_timestamp>.old`
2. Copy new trampoline to `vp.exe`
3. Best-effort cleanup of all `*.old` files in the bin directory

### Upgrade Refresh

During `vp upgrade`, after the `current` link is swapped to the new version, `vp env setup --refresh` is invoked to regenerate all trampoline `.exe` files. This ensures that when the trampoline binary (`vp-shim.exe`) changes between versions, all shims pick up the new version:

1. **Core shims** (`vp.exe`, `node.exe`, `npm.exe`, `npx.exe`, `vpx.exe`, `vpr.exe`) are refreshed by the standard `--refresh` logic.
2. **Package shims** (e.g., `tsc.exe`, `eslint.exe`, installed via `vp install -g`) are discovered by scanning `<DATA>/bins/` for `BinConfig` entries with `source: Vp`, and each `.exe` is replaced with the new trampoline.

Package shims installed via npm interception (`source: Npm`) use `.cmd` wrappers, not trampoline `.exe` files, and are not affected by this refresh.

Additionally, re-installing a global package (`vp install -g <pkg>`) always re-copies the current trampoline, ensuring the shim stays up to date even without a full upgrade.

### Distribution

The trampoline binary (`vp-shim.exe`) is distributed alongside `vp.exe`:

```
<DATA>/current/bin/
├── vp.exe          # Main CLI binary
└── vp-shim.exe     # Trampoline template (copied as shims)
```

Included in:

- Platform npm packages (`@voidzero-dev/vite-plus-cli-win32-x64-msvc`)
- Release artifacts (`.github/workflows/release.yml`)
- `install.ps1` and `install.sh` (both local dev and download paths)
- `extract_platform_package()` in the upgrade path

### Pre-Trampoline Release Fallback

When installing a pre-trampoline version (no `vp-shim.exe` in the package):

- `install.ps1` falls back to creating `.cmd` + shell script wrappers
- Stale trampoline `.exe` shims from a newer install are removed (`.exe` takes precedence over `.cmd` on Windows PATH)

## Comparison with other Windows launchers

Vite+ needs to build on stable Rust and handle variable-length paths,
sidecars, and UTF-16 command lines. We adopted Posy's use of the Windows
process heap and Bun's practice of checking the executable size in CI.

| Launcher                      | Approach                                                                                                                                                   | Trade-off for Vite+                                                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [Hermetic Launcher][hermetic] | Its runfiles stub uses `no_std`, `no_main`, and `alloc` on [stable Rust][hermetic-build] with a [fixed arena][hermetic-allocator].                         | The process heap lets Vite+ grow and free buffers without setting an arena size.                                                              |
| [Posy][posy]                  | Its `no_std` trampoline uses the process heap and a custom panic handler. Its [build instructions][posy-build] use nightly.                                | Vite+ can use the same heap APIs with the precompiled `core` and `alloc` crates from stable Rust.                                             |
| [uv][uv]                      | Its script launcher runs Python with an embedded script. It [rebuilds `std`][uv-build] on nightly with [immediate abort][uv-profile].                      | Both launchers use a custom entry point, let the child handle Ctrl+C, and forward its exit code. Vite+ uses a custom panic handler on stable. |
| [Bun][bun]                    | Its Windows shim avoids heap allocation and rebuilds `core` and compiler builtins on nightly. Its [CI][bun-ci] checks imports and caps the shim at 16 KiB. | Vite+ keeps `Vec` so the existing parsers and path handling can use growable buffers.                                                         |
| [Scoop Shim][scoop]           | A sibling `.shim` file specifies the target. Its [Rust build][scoop-profile] also optimizes for size.                                                      | A sidecar lets every tool share one template. Vite+ stores the directory layout so the shim can follow `current` after an upgrade.            |
| [pnpm][pnpm]                  | Its native CLI creates a hard link or a copy of its own executable alongside a sidecar.                                                                    | Hard links can reduce total disk use on one volume. Each file still has the same length, and upgrades must refresh the links.                 |

The [uv console launchers][uv-binaries] measure 43.5 KiB on x64 and 44 KiB
on ARM64. [Bun's CI][bun-ci] reports about 8 KiB. [Scoop][scoop] reports
138 KB on x64 and 134 KB on ARM64 for Rust. These launchers differ in
features and toolchains. The [Vite+ measurements](#size-measurements)
isolate the effects of runtime and startup choices.

[hermetic]: https://github.com/hermeticbuild/hermetic-launcher/blob/binaries-20261215/runfiles-stub/src/main.rs
[hermetic-build]: https://github.com/hermeticbuild/hermetic-launcher/blob/binaries-20261215/MODULE.bazel
[hermetic-allocator]: https://github.com/hermeticbuild/hermetic-launcher/blob/binaries-20261215/runfiles-stub/src/allocator.rs
[posy]: https://github.com/njsmith/posy/blob/dda22e6f90f5fefa339b869dd2bbe107f5b48448/src/trampolines/windows-trampolines/posy-trampoline/src/runtime.rs
[posy-build]: https://github.com/njsmith/posy/blob/dda22e6f90f5fefa339b869dd2bbe107f5b48448/src/trampolines/windows-trampolines/posy-trampoline/README.md#L70-L95
[uv]: https://github.com/astral-sh/uv/blob/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/crates/uv-trampoline/README.md
[uv-build]: https://github.com/astral-sh/uv/blob/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/crates/uv-trampoline/.cargo/config.toml
[uv-profile]: https://github.com/astral-sh/uv/blob/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/crates/uv-trampoline/Cargo.toml
[uv-binaries]: https://github.com/astral-sh/uv/tree/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/crates/uv-trampoline-builder/trampolines
[bun]: https://github.com/oven-sh/bun/blob/c5362f7e84a001401b7ea9a993a094796add624b/scripts/build/rust.ts#L657-L744
[bun-ci]: https://github.com/oven-sh/bun/blob/c5362f7e84a001401b7ea9a993a094796add624b/scripts/build/binary-expectations.ts#L418-L445
[scoop]: https://github.com/ScoopInstaller/Shim/blob/eb3dbfa234af6d6771958327237a7405cc76883a/README.md
[scoop-profile]: https://github.com/ScoopInstaller/Shim/blob/eb3dbfa234af6d6771958327237a7405cc76883a/rust/Cargo.toml
[pnpm]: https://github.com/pnpm/pnpm/blob/2e89d8e18d36461a6f660321b2eabe14a56f8a46/pnpm/crates/cli/src/shim_dispatch/native_shim.rs#L1-L8

## Alternatives Considered

### 1. NTFS Hardlinks (Rejected)

A hard link to the versioned `vp.exe` keeps pointing to the old file after
`vp upgrade` switches `current`. Linking only the trampoline template would
still require a copy fallback when `<BIN>` and `<DATA>` are on different volumes.

### 2. Windows Symbolic Links (Rejected)

Requires administrator privileges or Developer Mode. Not reliable for all users.

### 3. PowerShell `.ps1` Scripts (Rejected)

`where.exe` and `which` do not find `.ps1` files. Only works in PowerShell.

### 4. Copy `vp.exe` as Each Shim (Rejected)

Each copy would require several megabytes. The trampoline uses 14 KiB per copy.

### 5. `windows` Crate for FFI (Rejected)

The shim already declares the Win32 functions it needs, including
`SetConsoleCtrlHandler`. Keeping those declarations avoids adding a Cargo
dependency.

## Size Measurements

[#3896](https://github.com/voidzero-dev/vite-plus/pull/3896) removed the
separate nightly build that recompiled the standard library. We compared
five builds of the [resulting Win32 launcher](https://github.com/voidzero-dev/vite-plus/tree/078d574f88ad3b6e4cabeedbdc714979e30cfbba/crates/vp_trampoline)
with the same sidecar parser and launch diagnostics. We cross-compiled them
for the Windows MSVC targets with stable Rust 1.100.1, LLD, and the
[workspace release settings](../Cargo.toml). Each size is the length of one
uncompressed `vp-shim.exe` before packaging.

| Rust runtime           | Startup and C runtime (CRT)                      |          x64 |        ARM64 |
| ---------------------- | ------------------------------------------------ | -----------: | -----------: |
| `std`                  | Rust `main`, dynamic CRT (baseline)              |    112,640 B |    108,544 B |
| `std`                  | Custom entry point, dynamic CRT                  |    101,376 B |     97,792 B |
| `std`                  | Rust `main`, static CRT (`+crt-static`)          |    207,872 B |    194,560 B |
| `no_std` + `alloc`     | Microsoft CRT startup calls `extern "C" fn main` |     19,968 B |     19,456 B |
| **`no_std` + `alloc`** | **Custom `mainCRTStartup`, dynamic CRT**         | **14,336 B** | **14,336 B** |

Most of the reduction comes from removing `std`. On x64, changing the entry
point alone saves 11 KiB. Switching to `no_std` while keeping Microsoft CRT
startup saves 90.5 KiB. The custom entry point then saves another 5.5 KiB on
x64 and 5 KiB on ARM64. Both targets also produced 14 KiB with Rust 1.92.0.

The custom entry point leaves Vite+ responsible for initializing the MSVC
security cookie. If a future dependency needs [full CRT initialization](https://learn.microsoft.com/en-us/cpp/build/reference/entry-entry-point-symbol?view=msvc-170),
the C entry point above lets us restore Microsoft startup while keeping
`no_std`. That build leaves only 512 bytes of headroom on x64.

CI [checks the size of `vp-shim.exe`](../.github/scripts/check-trampoline-size.sh)
and fails if it exceeds **20 KiB (20,480 bytes)**. The 6 KiB margin allows
for compiler and linker differences. For example, a [native Windows x64
build](https://github.com/voidzero-dev/vite-plus/actions/runs/49730636821/job/153195657957)
produced 14,848 bytes (14.5 KiB).

Earlier x64 implementations measured 221,696 bytes with
`std::process::Command` and 105,984 bytes with raw Win32 calls and a fixed
directory layout. Those versions had different launch behavior.

### Remaining options

- Try to [assign the child to a job object as uv does](https://github.com/astral-sh/uv/blob/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/crates/uv-trampoline/src/bounce.rs#L395-L445).
  With `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, Windows stops the child when
  the last handle to the job closes.
- Commit reproducible trampoline binaries. uv builds with `/Brepro` and
  [compares the binaries byte for byte in CI](https://github.com/astral-sh/uv/blob/6e3fabd5a85bd9b977fcc6a13ca1ccd61e37ffcc/.github/workflows/test-windows-trampolines.yml#L55-L60).
  This makes changes to the shipped binaries visible in code review.

## References

- [Issue #835](https://github.com/voidzero-dev/vite-plus/issues/835): Original feature request with video reproduction
- [RFC: env-command](./env-command.md): Shim architecture documentation
- [RFC: upgrade-command](./upgrade-command.md): Upgrade/rollback flow
