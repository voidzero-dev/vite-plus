//! Centralized environment variable name constants.
//!
//! Every vite-plus-specific environment variable is defined here as a `&str`
//! constant. Using these constants instead of string literals ensures:
//!
//! - **Single source of truth** — each name defined once.
//! - **Compile-time typo detection** — a misspelled constant name won't compile.
//! - **Easy discoverability** — grep this file to see all env vars.
//!
//! Standard system variables (`PATH`, `HOME`, `CI`, etc.) are intentionally
//! excluded — they're well-known and benefit less from constant definitions.
//! The `XDG_*_HOME` base-directory variables are the exception: they
//! participate in `VpDirs` path resolution, so they get constants too.
//!
//! # Adding a new variable
//!
//! `vp run` hides `VP_*` variables from cached tasks unless they are listed in
//! `vp_untracked_env_vars()` in `packages/cli/binding/src/cli/mod.rs`. When
//! you add a variable here, decide whether it belongs in that list:
//!
//! - **Add it** if a `vp`/`vpx` process spawned inside a task needs the same
//!   value to behave consistently, such as runtime or layout configuration
//!   (`VP_HOME`, `VP_NODE_VERSION`). Listed variables are passed through
//!   without affecting the cache key.
//! - **Leave it out** if it carries secrets, controls the task runner itself
//!   (`VP_REMOTE_CACHE*`, `VP_RUN*`), or is a one-shot handoff marker meant only
//!   for the next process (`VP_RAW_SUBCOMMAND`, `VP_DUMP_DIRS`).
//! - **Leave it out and request it** if it changes the result of a task, such as
//!   `VP_USE_PROJECT_VITE`. A `vp` process in the task reads it with `getEnv` from
//!   `@voidzero-dev/vite-task-client`, and the runner adds it to the cache key.

// ── Config: read once at startup via EnvConfig ──────────────────────────

/// Override pinning every category root under one directory.
///
/// This is the highest-priority layout rule. When set, `bin` uses
/// `<root>/bin`, and `cache` uses `<root>/cache`. Data, config, and state use
/// `<root>`. Old environment scripts and custom-location installs export this
/// variable. Fresh installs do not set it. Prefer `VP_*_DIR` or `XDG_*`.
pub const VP_HOME: &str = "VP_HOME";

/// Override directory for executables and shims.
///
/// Applies only when `VP_DATA_DIR` and `VP_CACHE_DIR` are also absolute. A
/// single-root install from `VP_HOME` or the existing-install check ignores
/// the complete group.
pub const VP_BIN_DIR: &str = "VP_BIN_DIR";

/// Override directory for CLI versions, Node.js runtimes, and package managers.
/// These files use most of the disk space. Applies only as part of the complete
/// `VP_BIN_DIR`, `VP_DATA_DIR`, and `VP_CACHE_DIR` group.
pub const VP_DATA_DIR: &str = "VP_DATA_DIR";

/// Override directory for the disposable cache. Applies only as part of the
/// complete `VP_BIN_DIR`, `VP_DATA_DIR`, and `VP_CACHE_DIR` group.
pub const VP_CACHE_DIR: &str = "VP_CACHE_DIR";

// ── XDG base directories: read by VpDirs resolution ────────────────────

/// XDG base directory for user configuration.
pub const XDG_CONFIG_HOME: &str = "XDG_CONFIG_HOME";

/// XDG base directory for user data.
pub const XDG_DATA_HOME: &str = "XDG_DATA_HOME";

/// XDG base directory for user state.
pub const XDG_STATE_HOME: &str = "XDG_STATE_HOME";

/// XDG base directory for disposable caches.
pub const XDG_CACHE_HOME: &str = "XDG_CACHE_HOME";

/// All environment variables that the `VpDirs` resolution chain reads. Tests
/// clear them to isolate resolution from the developer shell. The Vite+
/// environment script usually exports `VP_HOME` in that shell.
pub const LAYOUT_OVERRIDE_VARS: &[&str] = &[
    VP_HOME,
    VP_BIN_DIR,
    VP_DATA_DIR,
    VP_CACHE_DIR,
    XDG_DATA_HOME,
    XDG_CACHE_HOME,
    XDG_CONFIG_HOME,
    XDG_STATE_HOME,
];

/// Log filter string for `tracing_subscriber` (e.g. `"debug"`, `"vt=trace"`).
pub const VP_LOG: &str = "VP_LOG";

/// NPM registry URL (lowercase form, highest priority).
pub const NPM_CONFIG_REGISTRY: &str = "npm_config_registry";

/// NPM registry URL (uppercase fallback).
pub const NPM_CONFIG_REGISTRY_UPPER: &str = "NPM_CONFIG_REGISTRY";

/// Default registry for package managers that Vite+ resolves and installs.
pub const VP_PM_REGISTRY: &str = "VP_PM_REGISTRY";

/// Node.js distribution mirror URL for downloads.
pub const VP_NODE_DIST_MIRROR: &str = "VP_NODE_DIST_MIRROR";

/// Skip PGP signature verification of `SHASUMS256.txt` when non-empty (escape hatch).
/// The SHA-256 checksum is still verified.
pub const VP_NODE_SKIP_SIGNATURE_VERIFY: &str = "VP_NODE_SKIP_SIGNATURE_VERIFY";

/// Override Node.js version (takes highest priority in version resolution).
pub const VP_NODE_VERSION: &str = "VP_NODE_VERSION";

/// Opt-in Node.js selector for first-start installation.
/// Defaults to the pinned Node.js release when unset.
pub const VP_SETUP_NODE_VERSION: &str = "VP_SETUP_NODE_VERSION";
/// File used to return the exact project Node.js version to a CI installer.
pub const VP_SETUP_NODE_VERSION_FILE: &str = "VP_SETUP_NODE_VERSION_FILE";

/// Resolve global CLI dependencies without the installation lockfile when set to `1`.
pub const VP_SETUP_SKIP_INSTALL_LOCKFILE: &str = "VP_SETUP_SKIP_INSTALL_LOCKFILE";

/// Load the Vite config through Vite instead of reading it statically when set to `1`.
pub const VP_SKIP_STATIC_CONFIG: &str = "VP_SKIP_STATIC_CONFIG";

/// Let `vp dev`, `vp build`, and `vp preview` run upstream Vite when set to `1`.
///
/// Ecosystem CI overrides every `vite` dependency with upstream Vite. The
/// resolver in `packages/cli/src/resolve-vite.ts` accepts the replacement only
/// if the project resolves the same `vite` package as the CLI, or none. A cached
/// result from upstream Vite is not valid without the variable, so
/// `packages/cli/src/bin.ts` requests it from `vp run` in a cached task.
pub const VP_USE_PROJECT_VITE: &str = "VP_USE_PROJECT_VITE";

/// Runtime settings passed from vp check to its formatter and linter.
pub const VP_CONFIG_SNAPSHOT_FILE: &str = "VP_CONFIG_SNAPSHOT_FILE";

/// Override package manager and version for vp commands (for example, `pnpm@10.18.0`).
/// Direct package-manager shims use their own version overrides instead.
pub const VP_PACKAGE_MANAGER: &str = "VP_PACKAGE_MANAGER";

/// Override the npm and npx shim version.
pub const VP_NPM_VERSION: &str = "VP_NPM_VERSION";

/// Override the pnpm, pnpx, pn, and pnx shim version.
pub const VP_PNPM_VERSION: &str = "VP_PNPM_VERSION";

/// Override the yarn and yarnpkg shim version.
pub const VP_YARN_VERSION: &str = "VP_YARN_VERSION";

/// Override the bun and bunx shim version.
pub const VP_BUN_VERSION: &str = "VP_BUN_VERSION";

/// Node.js management preference (`yes` or `no`).
pub const VP_NODE_MANAGER: &str = "VP_NODE_MANAGER";

/// Package-manager management preference shared by every family.
/// Family-specific variables take precedence over it.
pub const VP_PM_MANAGER: &str = "VP_PM_MANAGER";

/// npm management preference; takes precedence over `VP_PM_MANAGER`.
pub const VP_NPM_MANAGER: &str = "VP_NPM_MANAGER";

/// pnpm management preference; takes precedence over `VP_PM_MANAGER`.
pub const VP_PNPM_MANAGER: &str = "VP_PNPM_MANAGER";

/// Yarn management preference; takes precedence over `VP_PM_MANAGER`.
pub const VP_YARN_MANAGER: &str = "VP_YARN_MANAGER";

/// Bun management preference; takes precedence over `VP_PM_MANAGER`.
pub const VP_BUN_MANAGER: &str = "VP_BUN_MANAGER";

/// `1` (exactly) stops Vite+ from managing Node.js and every package manager:
/// at run time it neither downloads nor uses a managed installation,
/// regardless of `config.json` and the `VP_*_MANAGER` variables.
pub const VP_ENV_FORBIDDEN: &str = "VP_ENV_FORBIDDEN";

/// Enable debug output for shim dispatch.
pub const VP_DEBUG_SHIM: &str = "VP_DEBUG_SHIM";

/// Enable eval mode for `vp env use`.
pub const VP_ENV_USE_EVAL_ENABLE: &str = "VP_ENV_USE_EVAL_ENABLE";

/// Explicitly specify the current shell.
pub const VP_SHELL: &str = "VP_SHELL";

/// Nushell version that `vp env setup` uses to select the `env.nu` syntax,
/// instead of running `nu`. Tests set it to make the output independent of
/// the installed Nushell.
pub const VP_NU_VERSION: &str = "VP_NU_VERSION";

/// Filter for update task types.
pub const VP_UPDATE_TASK_TYPES: &str = "VP_UPDATE_TASK_TYPES";

/// Override directory for global CLI JS scripts.
pub const VP_GLOBAL_CLI_JS_SCRIPTS_DIR: &str = "VP_GLOBAL_CLI_JS_SCRIPTS_DIR";

// ── Runtime: set/removed during shim dispatch for child processes ────────

/// Bypass the vite-plus shim and use the system tool directly.
///
/// Value is a `PATH`-style list of directories to bypass.
pub const VP_BYPASS: &str = "VP_BYPASS";

/// The system tool that the last shim ran under `VP_BYPASS` or for
/// `vp env default system`, as JSON.
///
/// The next shim reads it to detect a version manager that ran the shim again.
/// It describes one chain of processes, so `vp run` must not pass it to cached
/// tasks.
pub const VP_BYPASS_HANDOFF: &str = "VP_BYPASS_HANDOFF";

/// Set when Vite+ asks a tool on `PATH` for its version, to find out whether it is
/// a version manager that runs the shim again, or asks a `node` for the path of its
/// executable. The shim then prints a fixed answer.
///
/// The value is a JSON object with the name of the asked tool, the arguments of the
/// question, and the directories that the shim skips for every other command of that
/// tool. Only the processes of the question have the variable, so `vp run` must not
/// pass it to cached tasks.
pub const VP_SYSTEM_TOOL_QUERY: &str = "VP_SYSTEM_TOOL_QUERY";

/// Comma-separated tools whose real binary directories have been injected into PATH.
pub const VP_PATH_INJECTED_TOOLS: &str = "VP_PATH_INJECTED_TOOLS";

/// Explicit tsconfig for the `vpx <script>` loader hooks, set from `vpx --tsconfig`.
pub const VP_SCRIPT_TSCONFIG: &str = "VP_SCRIPT_TSCONFIG";

/// Set by shim dispatch to record the active Node.js version.
pub const VP_ACTIVE_NODE: &str = "VP_ACTIVE_NODE";

/// Set by shim dispatch to record how the Node.js version was resolved. The global
/// CLI also sets it for `vp create`, which can then run a template on another version.
pub const VP_RESOLVE_SOURCE: &str = "VP_RESOLVE_SOURCE";

/// Set by shell wrapper scripts to indicate which tool is being shimmed.
pub const VP_SHIM_TOOL: &str = "VP_SHIM_TOOL";

/// Set (to `1`) only by the PTY snapshot runner to enable render-milestone
/// emission (invisible window-title updates the tests synchronize on).
///
/// The value is a cross-process contract: the runner and the JS prompts
/// package (`packages/prompts/src/milestone.ts`) spell the literal
/// independently.
pub const VP_EMIT_MILESTONES: &str = "VP_EMIT_MILESTONES";

/// Set by Windows shim wrappers that route through `vp env exec`.
///
/// When present, `env exec` can normalize wrapper-inserted argument separators
/// before forwarding to the actual tool.
pub const VP_SHIM_WRAPPER: &str = "VP_SHIM_WRAPPER";

/// Vite Task sets this on the tasks that it spawns (`vt::MARKER_ENV_NAME`).
pub const VP_RUN: &str = "VP_RUN";

/// The subcommand as the user wrote it, passed from the global CLI to the local
/// one.
///
/// A command runs under its canonical name (`vp format` runs `fmt`), which loses
/// the spelling. This carries the original alongside it. An empty value means
/// that the global CLI already printed the note about a script with the same
/// name.
pub const VP_RAW_SUBCOMMAND: &str = "VP_RAW_SUBCOMMAND";

/// Set (to `1`) when `-C` or the global CLI's app target selection fixed the
/// working directory before the global CLI delegates a command.
///
/// The local CLI uses this marker to skip its own app target selection after
/// the global CLI changes the child process directory and removes `-C` from
/// its arguments.
pub const VP_EXPLICIT_CHDIR: &str = "VP_EXPLICIT_CHDIR";

/// One-shot origin for copyable bare `vp dev` and `vp migrate` suggestions after
/// global delegation.
pub const VP_DEV_INVOCATION_DIR: &str = "VP_DEV_INVOCATION_DIR";

/// Path to the vp binary, passed to JS scripts so they can invoke CLI commands.
pub const VP_CLI_BIN: &str = "VP_CLI_BIN";

/// Path to the external `vp` binary that ran the installation it set up, as
/// `VP_CLI_BIN` names. A `vp run` task that finds this binary on `PATH` runs
/// the global CLI.
pub const VP_CLI_LAUNCHER: &str = "VP_CLI_LAUNCHER";

/// Global CLI version, passed from Rust binary to JS for --version display.
pub const VP_GLOBAL_VERSION: &str = "VP_GLOBAL_VERSION";

/// Identifies Vite+ to child processes even when a package manager replaces
/// `npm_config_user_agent`.
///
/// Each global or local `vp`, `vpr`, or `vpx` invocation sets `vp/<version>`.
/// Only `vp create` appends `command/create` for its templates and generators.
/// Ordinary tool shims preserve an inherited value without creating one.
pub const VP_USER_AGENT: &str = "VP_USER_AGENT";

/// The Vite mode of the `vp dev`, `vp build`, `vp preview`, or `vp test`
/// command that starts the process: the `--mode` value, or else the default
/// mode of the command (`development`, `production`, or `test`).
///
/// The local CLI sets it for each of these commands, and replaces an inherited
/// value. The `viteMode()` function of the vite-plus varlock plugin reads it,
/// so `.env.schema` can select its environment from the Vite mode.
pub const VP_VITE_MODE: &str = "VP_VITE_MODE";

// ── HTTP client configuration ───────────────────────────────────────────

/// Override the per-request timeout (in seconds) for large file downloads
/// (Node.js runtimes, package-manager tarballs).
///
/// Must be a positive integer number of seconds no larger than 86400
/// (24 hours); an invalid value warns and is ignored. Default: 600
/// (10 minutes). Duration formats like `10m` may be supported later.
pub const VP_DOWNLOAD_TIMEOUT: &str = "VP_DOWNLOAD_TIMEOUT";

/// Path to a PEM bundle of CA certificates to trust for HTTPS.
///
/// Industry-standard env var also set by tools like Socket Firewall Free.
///
/// The semantics depend on the platform. On macOS and Windows, vp adds the
/// bundle to the system trust store. On Linux and other non-Apple Unix
/// targets, the bundle replaces the system store, as in OpenSSL and curl: the
/// TLS verifier reads only `SSL_CERT_FILE` and [`SSL_CERT_DIR`] when either
/// is set. See `crate::http` for details.
pub const SSL_CERT_FILE: &str = "SSL_CERT_FILE";

/// Directories of CA certificates to trust for HTTPS, separated by `:`.
///
/// OpenSSL convention. Only Linux and other non-Apple Unix targets read it:
/// there, together with [`SSL_CERT_FILE`], it replaces the system trust store.
pub const SSL_CERT_DIR: &str = "SSL_CERT_DIR";

/// Path to a PEM bundle of extra CA certificates to trust for HTTPS.
///
/// Node.js convention; honored alongside `SSL_CERT_FILE` for setups that only
/// configure the Node-flavored variable. Always additive to the system trust
/// store.
pub const NODE_EXTRA_CA_CERTS: &str = "NODE_EXTRA_CA_CERTS";

/// Disable HTTPS certificate verification in vp's shared HTTP client.
///
/// Diagnostic escape hatch only. A truthy value (`1`, `true`, `yes`, `on`,
/// case-insensitive) disables verification and triggers a loud startup
/// warning. Do not use in production.
pub const VP_INSECURE_TLS: &str = "VP_INSECURE_TLS";

// ── Testing / Development ───────────────────────────────────────────────

/// When set to `1`, the global CLI prints the layout mode and the five category
/// roots from [`crate::EnvConfig`], then exits. It prints one value on each
/// line. Installers use this variable when they have a `vp` binary. Thus, they
/// do not implement directory resolution again.
pub const VP_DUMP_DIRS: &str = "VP_DUMP_DIRS";

/// Bootstrap capability probe; presence requests only the self-setup contract.
pub const VP_SELF_SETUP_SUPPORT_CHECK: &str = "VP_SELF_SETUP_SUPPORT_CHECK";

/// Skip persistent shell/PATH changes during first-start installation.
pub const VP_SELF_SETUP_NO_MODIFY_PATH: &str = "VP_SELF_SETUP_NO_MODIFY_PATH";

/// Bootstrap consent to replace existing Vite+ entrypoints during unattended setup.
pub const VP_SELF_SETUP_REPLACE_EXISTING: &str = "VP_SELF_SETUP_REPLACE_EXISTING";

/// Keys in [`VP_DUMP_DIRS`] output. Each value uses one `<key>\t<value>` line.
/// The `vp_global_cli` printer and `vp-setup` parser share these values.
/// `install.sh` and `install.ps1` use the same keys.
pub mod dump_dirs {
    pub const LAYOUT: &str = "layout";
    pub const DATA: &str = "data";
    pub const BIN: &str = "bin";
    pub const CACHE: &str = "cache";
    pub const CONFIG: &str = "config";
    pub const STATE: &str = "state";
}

/// Override the trampoline binary path for tests.
///
/// When set, `get_trampoline_path()` uses this path instead of resolving
/// relative to `current_exe()`. Only used in test environments.
pub const VP_TRAMPOLINE_PATH: &str = "VP_TRAMPOLINE_PATH";

/// Emit shell assignments after self-setup (sh or powershell).
pub const VP_SELF_SETUP_SHELL: &str = "VP_SELF_SETUP_SHELL";
