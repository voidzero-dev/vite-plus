//! JavaScript execution via managed Node.js runtime.
//!
//! This module handles downloading and caching Node.js via `vp_js_runtime`,
//! and executing JavaScript scripts using the managed runtime.

use std::process::ExitStatus;

use tokio::process::Command;
use vp_js_runtime::{
    JsRuntime, JsRuntimeType, NodeProvider, download_runtime, download_runtime_for_project,
};
use vp_shared::{PrependOptions, ToolPathEnv, env_vars};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::{
    commands::{
        self,
        env::config::{self, ShimMode},
    },
    error::Error,
    shim,
};

/// JavaScript executor using managed Node.js runtime.
///
/// Handles two runtime resolution strategies:
/// - CLI runtime: For package manager commands and bundled JS scripts (Categories A & B)
/// - Project runtime: For delegating to local vite-plus CLI (Category C)
pub struct JsExecutor {
    /// Cached runtime for CLI commands (Categories A & B)
    cli_runtime: Option<JsRuntime>,
    /// Cached runtime for project delegation (Category C)
    project_runtime: Option<JsRuntime>,
    /// Source of `project_runtime` (`default` or `lts`) when no session or project selected it
    fallback_source: Option<String>,
    /// Directory containing JS scripts (from `VP_GLOBAL_CLI_JS_SCRIPTS_DIR`)
    scripts_dir: Option<AbsolutePathBuf>,
    /// Subcommand as the user wrote it, forwarded to the CLI this one runs
    raw_subcommand: Option<String>,
    /// Original directory, present only when the global CLI has fixed the target.
    invocation_dir: Option<AbsolutePathBuf>,
    /// Whether a project-local CLI miss should emit a warning before global fallback
    warn_on_missing_local_cli: bool,
}

impl JsExecutor {
    /// Create a new JS executor.
    ///
    /// # Arguments
    /// * `scripts_dir` - Optional path to the JS scripts directory.
    ///   If not provided, will be auto-detected from the binary location.
    #[must_use]
    pub const fn new(scripts_dir: Option<AbsolutePathBuf>) -> Self {
        Self {
            cli_runtime: None,
            project_runtime: None,
            fallback_source: None,
            scripts_dir,
            raw_subcommand: None,
            invocation_dir: None,
            warn_on_missing_local_cli: true,
        }
    }

    /// Forward the subcommand as the user wrote it to the CLI this one runs.
    ///
    /// A command runs under its canonical name, so the spelling the user used is
    /// otherwise lost on the way down.
    pub fn with_raw_subcommand(mut self, raw_subcommand: Option<&str>) -> Self {
        self.raw_subcommand = raw_subcommand.map(ToOwned::to_owned);
        self
    }

    /// Preserve the shell directory when `-C` or app selection fixed the target.
    pub fn with_invocation_dir(mut self, invocation_dir: Option<AbsolutePathBuf>) -> Self {
        self.invocation_dir = invocation_dir;
        self
    }

    pub(crate) fn without_missing_local_cli_warning(mut self) -> Self {
        self.warn_on_missing_local_cli = false;
        self
    }

    /// Get the JS scripts directory.
    ///
    /// Resolution order:
    /// 1. Explicitly provided `scripts_dir`
    /// 2. `VP_GLOBAL_CLI_JS_SCRIPTS_DIR` environment variable
    /// 3. Per-user dependencies for a bare Homebrew installation
    /// 4. Bundled dependencies relative to the binary
    pub fn get_scripts_dir(&self) -> Result<AbsolutePathBuf, Error> {
        // 1. Use explicitly provided scripts_dir
        if let Some(dir) = &self.scripts_dir {
            return Ok(dir.clone());
        }

        // 2. Check environment variable
        if let Ok(dir) = std::env::var(env_vars::VP_GLOBAL_CLI_JS_SCRIPTS_DIR) {
            return AbsolutePathBuf::new(dir.into()).ok_or(Error::JsScriptsDirNotFound);
        }

        if let Some(package) = crate::homebrew::user_package_dir()? {
            return Ok(package.join("node_modules/vite-plus/dist"));
        }

        // 4. Auto-detect from binary location
        // JS scripts are at ../node_modules/vite-plus/dist relative to the binary directory
        // e.g., <DATA>/<version>/bin/vp -> <DATA>/<version>/node_modules/vite-plus/dist/
        let exe_path = std::env::current_exe().map_err(|_| Error::JsScriptsDirNotFound)?;
        // Resolve symlinks to get the real binary path (Unix only)
        // Skip on Windows to avoid path resolution issues
        #[cfg(unix)]
        let exe_path = std::fs::canonicalize(&exe_path).map_err(|_| Error::JsScriptsDirNotFound)?;
        let bin_dir = exe_path.parent().ok_or(Error::JsScriptsDirNotFound)?;
        let version_dir = bin_dir.parent().ok_or(Error::JsScriptsDirNotFound)?;
        let scripts_dir = version_dir.join("node_modules").join("vite-plus").join("dist");

        AbsolutePathBuf::new(scripts_dir).ok_or(Error::JsScriptsDirNotFound)
    }

    /// Get the path to the current Rust binary (vp).
    ///
    /// This is passed to JS scripts via `VP_CLI_BIN` environment variable
    /// so they can invoke vp commands when needed.
    fn get_bin_path() -> Result<AbsolutePathBuf, Error> {
        #[cfg(unix)]
        if let Some(public) = crate::homebrew::current().and_then(|install| install.public_binary())
        {
            // A running JS command can invoke vp after Homebrew removes its original keg.
            return Ok(public);
        }
        let exe_path = std::env::current_exe().map_err(|_| Error::CliBinaryNotFound)?;
        AbsolutePathBuf::new(exe_path).ok_or(Error::CliBinaryNotFound)
    }

    /// Create a JS runtime command with common environment variables set.
    ///
    /// Sets up:
    /// - `VP_CLI_BIN`: So JS scripts can invoke vp commands
    /// - `PATH`: From [`prepare_child_path`], so child processes can find the JS runtime
    fn create_js_command(runtime_binary: &AbsolutePath, path_env: ToolPathEnv) -> Command {
        let mut cmd = Command::new(runtime_binary.as_path());
        if let Ok(bin_path) = Self::get_bin_path() {
            tracing::debug!("Set VP_CLI_BIN to {:?}", bin_path);
            cmd.env(env_vars::VP_CLI_BIN, bin_path.as_path());
        }

        cmd.envs(path_env.into_envs());
        cmd
    }

    /// Get the CLI's package.json directory (parent of `scripts_dir`).
    ///
    /// This is used for resolving the CLI's default Node.js version
    /// from `devEngines.runtime` in the CLI's package.json.
    fn get_cli_package_dir(&self) -> Result<AbsolutePathBuf, Error> {
        let scripts_dir = self.get_scripts_dir()?;
        // scripts_dir is typically packages/cli/dist, so parent is packages/cli
        scripts_dir
            .parent()
            .map(vt_path::AbsolutePath::to_absolute_path_buf)
            .ok_or(Error::JsScriptsDirNotFound)
    }

    /// The Node.js range that the CLI's package.json supports.
    async fn cli_node_range(&self) -> Option<Str> {
        let cli_dir = self.get_cli_package_dir().ok()?;
        let selected = config::resolve_project_version_source(&cli_dir, false).await.ok()??;
        // Install resolves aliases such as latest and lts/* from the release index.
        (!NodeProvider::is_version_alias(&selected.version)).then_some(selected.version)
    }

    /// Identify the CLI's installed runtime without fetching Node.js or its index.
    pub(crate) async fn cached_cli_runtime(&self) -> Option<JsRuntime> {
        let range = self.cli_node_range().await?;
        let version = NodeProvider::new().find_cached_version_offline(&range).await?;
        Some(JsRuntime::managed(JsRuntimeType::Node, &version))
    }

    /// The installed Node.js version that the CLI can run on without a network.
    pub(crate) async fn offline_cli_node_version(&self) -> Option<Str> {
        let range = self.cli_node_range().await?;
        NodeProvider::new().find_offline_install(&range).await
    }

    /// Ensure the CLI runtime is downloaded and cached.
    ///
    /// Uses the CLI's package.json `devEngines.runtime` configuration
    /// to determine which Node.js version to use.
    ///
    /// When system-first mode is active (`vp env off`), prefers the
    /// system-installed Node.js found in PATH.
    pub async fn ensure_cli_runtime(&mut self) -> Result<&JsRuntime, Error> {
        if self.cli_runtime.is_none() {
            if let Some(system_runtime) = find_system_node_runtime().await {
                return Ok(self.cli_runtime.insert(system_runtime));
            }

            let cli_dir = self.get_cli_package_dir()?;
            tracing::debug!("Resolving CLI runtime from {:?}", cli_dir);
            let runtime = download_runtime_for_project(&cli_dir).await?;
            self.cli_runtime = Some(runtime);
        }
        Ok(self.cli_runtime.as_ref().unwrap())
    }

    /// Ensure the project runtime is downloaded and cached.
    ///
    /// Resolution order:
    /// 1. Session override (env var from `vp env use`)
    /// 2. Session override (file from `vp env use`)
    /// 3. Project sources (.node-version, devEngines.runtime, engines.node, .nvmrc) —
    ///    delegates to `download_runtime_for_project()` for cache-aware resolution
    /// 4. User default from config.json, which can be the system Node.js
    /// 5. Latest LTS
    pub async fn ensure_project_runtime(
        &mut self,
        project_path: &AbsolutePath,
    ) -> Result<&JsRuntime, Error> {
        if self.project_runtime.is_none()
            && let Ok(config) = config::load_config().await
            && let Some(node) = config::select_system_node(&config, project_path).await?
        {
            tracing::info!("Using the system Node.js at {node:?}");
            self.project_runtime = Some(JsRuntime::from_system(JsRuntimeType::Node, node));
        }
        self.ensure_managed_project_runtime(project_path).await
    }

    /// Like [`Self::ensure_project_runtime`], but does not look for a system Node.js.
    pub(crate) async fn ensure_managed_project_runtime(
        &mut self,
        project_path: &AbsolutePath,
    ) -> Result<&JsRuntime, Error> {
        if self.project_runtime.is_none() {
            tracing::debug!("Resolving project runtime from {:?}", project_path);

            // 1–2. Session overrides: env var (from `vp env use`), then file
            if let Some(session) = config::resolve_session_version().await? {
                let runtime = download_runtime(JsRuntimeType::Node, &session.version).await?;
                return Ok(self.project_runtime.insert(runtime));
            }

            // 3. Check if project has any *valid* version source.
            //    download_runtime_for_project falls to LTS when every source
            //    is missing or invalid, and would skip the user's configured
            //    default, so check before routing to it.
            let pin_directory = config::pin_directory(project_path).await;
            let has_valid_project_source = has_valid_version_source(pin_directory).await?;

            let runtime = if has_valid_project_source {
                // At least one valid project source exists — delegate to
                // download_runtime_for_project for cache-aware range resolution
                // and intra-project fallback chain
                download_runtime_for_project(pin_directory).await?
            } else {
                // No valid project source, fall back to user default from config, then LTS
                let resolution = config::resolve_version(project_path).await?;
                self.fallback_source = Some(resolution.source);
                download_runtime(JsRuntimeType::Node, &resolution.version).await?
            };
            self.project_runtime = Some(runtime);
        }
        Ok(self.project_runtime.as_ref().unwrap())
    }

    /// Download a specific Node.js version.
    ///
    /// This is used when we need a specific version regardless of
    /// package.json configuration.
    #[allow(dead_code)] // Will be used in future phases
    pub async fn download_node(&self, version: &str) -> Result<JsRuntime, Error> {
        Ok(download_runtime(JsRuntimeType::Node, version).await?)
    }

    /// Delegate to local or global vite-plus CLI.
    ///
    /// Uses `oxc_resolver` to find the project's local vite-plus installation.
    /// If found, runs the local `dist/bin.js` directly. Otherwise, falls back
    /// to the global installation's `dist/bin.js`.
    ///
    /// Uses the project's runtime resolved via `config::resolve_version()`.
    /// For side-effect-free commands like `--version`, use [`delegate_with_cli_runtime`] instead.
    ///
    /// # Arguments
    /// * `project_path` - Path to the project directory
    /// * `args` - Arguments to pass to the local CLI
    pub async fn delegate_to_local_cli(
        &mut self,
        project_path: &AbsolutePath,
        args: &[String],
    ) -> Result<ExitStatus, Error> {
        // Use project's runtime based on its devEngines.runtime configuration
        let runtime = self.ensure_project_runtime(project_path).await?;
        let node_binary = runtime.get_binary_path();
        let path_env = prepare_child_path(runtime, project_path).await?;
        self.run_js_entry(project_path, &node_binary, path_env, args).await
    }

    /// Delegate `migrate`, escalating to the global CLI when the project's local
    /// `vite-plus` is older than this global `vp`. A stale local CLI predates the
    /// upgrade logic and would otherwise run (and leave the project unmigrated),
    /// so the newer global CLI must perform the upgrade; it re-pins `vite-plus`,
    /// so the next invocation resolves the upgraded local CLI. When local == global
    /// (or local is newer, or none is installed) keep local-first semantics
    /// (`delegate_to_local_cli` already falls back to the global bin when no local
    /// vite-plus is resolvable).
    pub async fn delegate_migrate(
        &mut self,
        project_path: &AbsolutePath,
        args: &[String],
    ) -> Result<ExitStatus, Error> {
        // CARGO_PKG_VERSION is stamped to the published version at build time
        // (the release version, or `0.0.0-commit.<sha>` for a pkg.pr.new build),
        // so a preview global build compares as a preview and wins. No need to
        // read the installed package.json.
        let global = env!("CARGO_PKG_VERSION");
        let escalate = resolve_local_vite_plus_version(project_path)
            .is_some_and(|local| local_vite_plus_is_older(&local, global));
        if escalate {
            tracing::debug!(
                "Local vite-plus is older than global vp {global}; running migrate from the global CLI"
            );
            self.delegate_to_global_cli(project_path, args).await
        } else {
            self.delegate_to_local_cli(project_path, args).await
        }
    }

    /// Delegate to the global vite-plus CLI entrypoint directly.
    ///
    /// Unlike [`delegate_to_local_cli`], this bypasses project-local resolution and always runs
    /// the global installation's `dist/bin.js`.
    pub async fn delegate_to_global_cli(
        &mut self,
        project_path: &AbsolutePath,
        args: &[String],
    ) -> Result<ExitStatus, Error> {
        let runtime = self.ensure_cli_runtime().await?;
        let node_binary = runtime.get_binary_path();
        let path_env = prepare_child_path(runtime, project_path).await?;
        let scripts_dir = self.get_scripts_dir()?;
        let entry_point = scripts_dir.join("bin.js");

        let mut cmd = Self::create_js_command(&node_binary, path_env);
        cmd.arg(entry_point.as_path()).args(args).current_dir(project_path.as_path());
        self.forward_invocation_dir(&mut cmd, args);
        vp_command::sync_child_pwd(&mut cmd, project_path);

        Ok(vp_command::execute_with_terminal_guard(cmd).await?)
    }

    /// Delegate to local or global vite-plus CLI using the CLI's own runtime.
    ///
    /// Like [`delegate_to_local_cli`], but uses the CLI's bundled runtime
    /// (from its own `devEngines.runtime` in `package.json`) instead of the
    /// project's runtime. This avoids side effects like writing `.node-version`
    /// when no version source exists in the project directory.
    ///
    /// Use this for read-only / side-effect-free commands like `--version`.
    #[allow(dead_code)] // kept for future read-only delegations
    pub async fn delegate_with_cli_runtime(
        &mut self,
        project_path: &AbsolutePath,
        args: &[String],
    ) -> Result<ExitStatus, Error> {
        let runtime = self.ensure_cli_runtime().await?;
        let node_binary = runtime.get_binary_path();
        let path_env = prepare_child_path(runtime, project_path).await?;
        self.run_js_entry(project_path, &node_binary, path_env, args).await
    }

    /// Prepare a JS command with the entry point resolved.
    fn prepare_js_entry(
        &self,
        project_path: &AbsolutePath,
        node_binary: &AbsolutePath,
        path_env: ToolPathEnv,
        args: &[String],
    ) -> Result<Command, Error> {
        // Try to resolve vite-plus from the project directory using oxc_resolver
        let entry_point = match vp_shared::resolve_local_vite_plus(project_path) {
            Some(path) => path,
            None => {
                if self.warn_on_missing_local_cli {
                    commands::warn_missing_local_cli_if_project(project_path);
                }
                // Fall back to the global installation's bin.js
                let scripts_dir = self.get_scripts_dir()?;
                scripts_dir.join("bin.js")
            }
        };

        // Args can carry tokens or one-time passwords, so log only their count.
        tracing::debug!(
            entry_point = %entry_point.as_path().display(),
            arg_count = args.len(),
            "Delegating to CLI via JS entry point",
        );

        let mut cmd = Self::create_js_command(node_binary, path_env);
        cmd.arg(entry_point.as_path()).args(args).current_dir(project_path.as_path());
        if let Some(raw_subcommand) = &self.raw_subcommand {
            cmd.env(vp_shared::env_vars::VP_RAW_SUBCOMMAND, raw_subcommand);
        }
        self.forward_invocation_dir(&mut cmd, args);
        // `vp create` names the global default when that default selected Node.js.
        if args.first().is_some_and(|command| command == "create") {
            match &self.fallback_source {
                Some(source) => cmd.env(env_vars::VP_RESOLVE_SOURCE, source),
                // An inherited value can describe another Node.js version.
                None => cmd.env_remove(env_vars::VP_RESOLVE_SOURCE),
            };
        }
        vp_command::sync_child_pwd(&mut cmd, project_path);
        Ok(cmd)
    }

    /// Tell the JS CLI that the target directory is fixed. Commands that print a
    /// copyable suggestion also get the shell directory.
    fn forward_invocation_dir(&self, cmd: &mut Command, args: &[String]) {
        let Some(origin) = &self.invocation_dir else {
            return;
        };
        cmd.env(env_vars::VP_EXPLICIT_CHDIR, "1");
        let prints_suggestion = args.split_first().is_some_and(|(command, rest)| {
            command == "migrate" || (command == "dev" && vp_app_target::is_bare_app_command(rest))
        });
        if prints_suggestion {
            cmd.env(env_vars::VP_DEV_INVOCATION_DIR, origin.as_path());
        }
    }

    /// Run a JS entry point with the given runtime, resolving local vite-plus first.
    async fn run_js_entry(
        &self,
        project_path: &AbsolutePath,
        node_binary: &AbsolutePath,
        path_env: ToolPathEnv,
        args: &[String],
    ) -> Result<ExitStatus, Error> {
        let cmd = self.prepare_js_entry(project_path, node_binary, path_env, args)?;
        #[cfg(unix)]
        {
            let pid = std::process::id();
            if replaces_launcher(project_path, args, pid) {
                return Err(vp_command::exec_in_place(cmd).into());
            }
            if pid == 1 {
                return Ok(vp_command::execute_forwarding_sigterm(cmd).await?);
            }
        }
        Ok(vp_command::execute_with_terminal_guard(cmd).await?)
    }

    /// Select the same scripts directory for execution and read-only completion.
    /// A local CLI without metadata must not use another toolchain's metadata.
    pub(crate) fn resolve_project_scripts_dir(
        &self,
        project_path: &AbsolutePath,
    ) -> Result<AbsolutePathBuf, Error> {
        if let Some(entry) = vp_shared::resolve_local_vite_plus(project_path) {
            return entry
                .parent()
                .map(AbsolutePath::to_absolute_path_buf)
                .ok_or(Error::JsScriptsDirNotFound);
        }
        self.get_scripts_dir()
    }
}

/// Whether the JS entry point replaces this process instead of running as its child.
///
/// A process manager stops a server or a watcher through the process ID that it
/// started, so that process must be the tool. Windows has no equivalent.
///
/// As PID 1, such as in `docker run -it <image> vp dev`, this process stays the
/// parent. Ctrl+C ends Vite through the default action of SIGINT, and the kernel
/// discards that signal for PID 1.
#[cfg(unix)]
fn replaces_launcher(project_path: &AbsolutePath, args: &[String], pid: u32) -> bool {
    pid != 1
        && args
            .split_first()
            .is_some_and(|(command, rest)| runs_until_stopped(project_path, command, rest))
}

/// Whether `vp <command> <args>` is a server or a watcher, which runs until it is stopped.
///
/// The local CLI runs all these commands in its own process. A watcher that the arguments
/// do not ask for is not recognized, and it runs as a child. The config can start one, and
/// so can `vp test related` and `vp test bench` in a terminal.
#[cfg(unix)]
pub(crate) fn runs_until_stopped(
    project_path: &AbsolutePath,
    command: &str,
    args: &[String],
) -> bool {
    match command {
        "dev" | "preview" => true,
        "build" => has_watch_flag(args, |value| value != "false"),
        // The flag takes a path here, so `--watch=false` watches the path `false`.
        "pack" => has_watch_flag(args, |_| true),
        "test" => {
            // Vitest runs once with `--run`, also after `watch`.
            !args.iter().take_while(|arg| *arg != "--").any(|arg| arg == "--run")
                && (has_watch_flag(args, |value| value != "false")
                    || matches!(test_subcommand(project_path, args), Some("watch" | "dev")))
        }
        _ => false,
    }
}

/// Whether the last watch flag turns on watch mode. `enables` decides for `--watch=<value>`.
#[cfg(unix)]
fn has_watch_flag(args: &[String], enables: impl Fn(&str) -> bool) -> bool {
    args.iter()
        .map(String::as_str)
        .take_while(|arg| *arg != "--")
        .filter_map(|arg| match arg {
            "-w" | "--watch" => Some(true),
            "--no-watch" => Some(false),
            _ => arg.strip_prefix("--watch=").map(&enables),
        })
        .last()
        .unwrap_or(false)
}

/// The word that Vitest reads as its subcommand in `vp test <args>`, or a file filter.
#[cfg(unix)]
fn test_subcommand<'a>(project_path: &AbsolutePath, args: &'a [String]) -> Option<&'a str> {
    let first = args.first()?;
    if !first.starts_with('-') {
        return Some(first);
    }
    // Only the option metadata can tell `--globals dev` from `--mode dev`. Do not read it
    // for arguments that cannot hold the subcommand.
    if !args.iter().any(|arg| matches!(arg.as_str(), "watch" | "dev")) {
        return None;
    }
    let scripts_dir = JsExecutor::new(None).resolve_project_scripts_dir(project_path).ok()?;
    crate::completion::first_test_word(args, project_path.as_path(), scripts_dir.as_path())
}

/// Resolve the version of the project-local `vite-plus`, if one is installed.
fn resolve_local_vite_plus_version(project_path: &AbsolutePath) -> Option<String> {
    let package_dir = vp_shared::resolve_local_vite_plus_package_dir(project_path)?;
    read_package_json_version(package_dir.join("package.json"))
}

/// Read the top-level `version` string from a package.json. Returns `None` when
/// the file is missing, unreadable, or has no string `version`.
fn read_package_json_version(pkg_json: impl AsRef<std::path::Path>) -> Option<String> {
    let content = std::fs::read_to_string(pkg_json).ok()?;
    let value: serde_json::Value = serde_json::from_str(&content).ok()?;
    value.get("version")?.as_str().map(str::to_string)
}

/// True when a version is a pkg.pr.new / registry-bridge preview build.
///
/// Preview builds are published as `0.0.0-commit.<sha>` (and, more generally,
/// any `0.0.0-<prerelease>`). A real release is never `0.0.0`, so this reliably
/// flags a build under test.
fn is_preview_version(version: &str) -> bool {
    version.starts_with("0.0.0-")
}

/// True when the local `vite-plus` should be treated as older than `global`, so
/// migrate escalates to the global CLI.
///
/// A preview build (`0.0.0-commit.<sha>`) is an unreleased build under test and
/// can't be semver-ranked against a release or another preview. When either side
/// is a preview, the global is the build the user is currently running, so
/// escalate to it unless local and global are the exact same build (already on
/// it: a no-op, so stay local). This lets `vp migrate` move a project off a
/// leftover preview onto the latest preview or the shipped release.
///
/// When neither side is a preview, semver-compare and return false if a version
/// fails to parse (be conservative: never escalate on a version we can't
/// understand).
fn local_vite_plus_is_older(local: &str, global: &str) -> bool {
    if is_preview_version(local) || is_preview_version(global) {
        return local != global;
    }
    match (js_semver::Version::parse(local), js_semver::Version::parse(global)) {
        (Ok(local_v), Ok(global_v)) => local_v < global_v,
        _ => false,
    }
}

/// Check whether a project directory has at least one valid version source.
///
/// Runs the selection quietly (`warn_invalid = false`) to avoid duplicate
/// warnings when `download_runtime_for_project` or `config::resolve_version`
/// later run it with warnings on.
///
/// Returns `false` when all sources are missing or invalid, so the caller
/// can fall through to the user's configured default instead of LTS.
/// Returns an error when an invalid `devEngines.runtime` version selects the
/// version and its effective `onFail` is `error` or `download`.
async fn has_valid_version_source(project_path: &AbsolutePath) -> Result<bool, Error> {
    Ok(config::resolve_project_version_source(project_path, false).await?.is_some())
}

/// Try to find system Node.js when in system-first mode (`vp env off`).
///
/// Returns `Some(JsRuntime)` when both conditions are met:
/// 1. Config has `node_shim_mode == SystemFirst`
/// 2. The first `node` binary on PATH is not a Vite+ shim
///
/// Returns `None` if mode is `Managed` or no system Node.js is found,
/// allowing the caller to fall through to managed runtime resolution.
async fn find_system_node_runtime() -> Option<JsRuntime> {
    let config = config::load_config().await.ok()?;
    if config.node_shim_mode != ShimMode::SystemFirst {
        return None;
    }
    let system_node = shim::find_system_tool("node")?;
    tracing::info!("System-first mode: using system Node.js at {:?}", system_node);
    Some(JsRuntime::from_system(JsRuntimeType::Node, system_node))
}

/// Prepare the PATH for the children of a JS command that runs on `runtime`.
///
/// Directories already on PATH keep their order. A system-first npm there also
/// wins over the npm bundled with a managed `runtime`, as in
/// `prepend_js_runtime_to_path_env`.
async fn prepare_child_path(
    runtime: &JsRuntime,
    project_path: &AbsolutePath,
) -> Result<ToolPathEnv, Error> {
    let mut env = ToolPathEnv::from_env();
    let system_npm = match config::load_config().await {
        Ok(config) if !runtime.is_system() => {
            shim::dispatch::find_system_first_npm(&config, env.path(), project_path)
        }
        // The default `system` selected this Node.js.
        Ok(config) if config.node_shim_mode == ShimMode::Managed => {
            shim::system_node::prepend(&mut env, &runtime.get_binary_path())?;
            return Ok(env);
        }
        // As in `find_system_node_runtime`, an unreadable config selects no system tool.
        _ => None,
    };
    let bin_dir = runtime.get_bin_prefix();
    // If the directory of a managed Node.js is on PATH behind another `node`, only its
    // `node` goes first. Its other tools must not replace the ones that PATH selects.
    let is_on_path = std::env::split_paths(env.path()).any(|dir| dir == bin_dir.as_path());
    if system_npm.is_some() || (is_on_path && !runtime.is_system()) {
        shim::dispatch::keep_selected_node_first(
            &mut env,
            runtime,
            system_npm.as_deref(),
            project_path,
        )?;
    } else {
        env.prepend(bin_dir, &["node"], PrependOptions { dedupe_anywhere: true })?;
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared VP_HOME for tests that download a real Node.js runtime: pinning
    /// isolates them from concurrent scopes, and one shared root keeps the
    /// download cache warm across tests and runs.
    fn shared_vp_home() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join("vp-node-runtime-tests-vp-home");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn only_a_server_or_a_watcher_outside_pid_1_replaces_the_launcher() {
        let (project, dist) = crate::completion::tests::fixture();
        std::fs::write(dist.join("bin.js"), "").unwrap();
        let project_path = AbsolutePath::new(project.path()).unwrap();
        for (args, expected) in [
            (&["dev"][..], true),
            (&["preview", "--port", "80"], true),
            (&["build", "--watch"], true),
            (&["build", "--outDir", "out", "-w"], true),
            (&["pack", "src/index.ts", "--watch=src"], true),
            (&["pack", "--watch=false"], true),
            (&["test", "watch"], true),
            (&["test", "dev", "--mode", "ci"], true),
            (&["test", "--coverage", "dev"], true),
            (&["test", "--watch"], true),
            (&["test", "run", "--watch"], true),
            (&[], false),
            (&["build"], false),
            (&["build", "watch"], false),
            (&["build", "--watch=false"], false),
            (&["build", "--watch", "--no-watch"], false),
            (&["pack", "--no-watch"], false),
            (&["test"], false),
            (&["test", "run", "watch"], false),
            (&["test", "src/dev.test.ts", "dev"], false),
            (&["test", "--project", "dev"], false),
            (&["test", "watch", "--run"], false),
            (&["test", "--", "watch"], false),
            (&["lint", "--watch"], false),
        ] {
            let args: Vec<String> = args.iter().copied().map(String::from).collect();
            let command = args.join(" ");
            assert_eq!(replaces_launcher(project_path, &args, 100), expected, "vp {command}");
            assert!(!replaces_launcher(project_path, &args, 1), "vp {command} as PID 1");
        }
    }

    #[test]
    fn test_local_vite_plus_is_older() {
        // Older local should escalate.
        assert!(local_vite_plus_is_older("0.1.24", "0.2.1"));
        // Equal versions keep local-first semantics.
        assert!(!local_vite_plus_is_older("0.2.1", "0.2.1"));
        // Newer local keeps local-first semantics.
        assert!(!local_vite_plus_is_older("0.3.0", "0.2.1"));
        // Unparsable versions are conservative: never escalate.
        assert!(!local_vite_plus_is_older("latest", "0.2.1"));
    }

    #[test]
    fn test_preview_version_routing() {
        // A preview on either side is a build the user explicitly chose and can't
        // be semver-ranked; the global is what they are running now, so escalate to
        // it unless the local is already that exact build.

        // Preview local, stable-release global: escalate. A leftover preview build
        // under test is upgraded to the shipped release once it lands and you run
        // migrate with the released global.
        assert!(local_vite_plus_is_older("0.0.0-commit.abc1234", "0.2.1"));
        // Stable-release local, preview global: escalate to the build under test,
        // even from a newer-looking release local.
        assert!(local_vite_plus_is_older("0.2.1", "0.0.0-commit.abc1234"));
        assert!(local_vite_plus_is_older("0.3.0", "0.0.0-commit.abc1234"));
        // Two different preview builds: escalate to the global (the latest test
        // build the user installed) instead of reporting "already using Vite+".
        assert!(local_vite_plus_is_older("0.0.0-commit.aaa", "0.0.0-commit.bbb"));
        // Same preview build on both sides: already on it, stay local (no-op).
        assert!(!local_vite_plus_is_older("0.0.0-commit.aaa", "0.0.0-commit.aaa"));
    }

    #[test]
    fn test_is_preview_version() {
        assert!(is_preview_version("0.0.0-commit.abc1234"));
        assert!(is_preview_version("0.0.0-pr.1891"));
        assert!(!is_preview_version("0.2.1"));
        assert!(!is_preview_version("0.0.1"));
        assert!(!is_preview_version("0.0.0"));
        assert!(!is_preview_version("latest"));
    }

    #[test]
    fn test_js_executor_with_scripts_dir() {
        let scripts_dir = if cfg!(windows) {
            AbsolutePathBuf::new("C:\\test\\scripts".into()).unwrap()
        } else {
            AbsolutePathBuf::new("/test/scripts".into()).unwrap()
        };

        let executor = JsExecutor::new(Some(scripts_dir.clone()));
        assert_eq!(executor.get_scripts_dir().unwrap(), scripts_dir);
    }

    #[test]
    fn test_create_js_command_uses_direct_binary() {
        use std::ffi::OsStr;

        let expected_program =
            if cfg!(windows) { "C:\\node\\node.exe" } else { "/usr/local/bin/node" };
        let runtime_binary = AbsolutePathBuf::new(expected_program.into()).unwrap();

        let cmd = JsExecutor::create_js_command(&runtime_binary, ToolPathEnv::from_env());

        // The command should use the node binary directly
        assert_eq!(cmd.as_std().get_program(), OsStr::new(expected_program));
    }

    #[test]
    fn test_prepare_test_command_does_not_probe_node() {
        use std::ffi::OsStr;

        let project = tempfile::TempDir::new().unwrap();
        let project_path = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        let scripts_dir = project_path.join("dist");
        std::fs::create_dir(scripts_dir.as_path()).unwrap();
        std::fs::write(
            project_path.join("package.json").as_path(),
            r#"{"engines":{"node":">=99.0.0"}}"#,
        )
        .unwrap();

        // A nonexistent binary makes any attempt to probe Node fail.
        let node_binary =
            project_path.join("runtime").join(if cfg!(windows) { "node.exe" } else { "node" });
        let entry_point = scripts_dir.join("bin.js");
        let executor = JsExecutor::new(Some(scripts_dir)).without_missing_local_cli_warning();
        let cmd = executor
            .prepare_js_entry(
                &project_path,
                &node_binary,
                ToolPathEnv::from_env(),
                &["test".into(), "run".into()],
            )
            .unwrap();

        assert_eq!(cmd.as_std().get_program(), node_binary.as_path().as_os_str());
        assert_eq!(
            cmd.as_std().get_args().collect::<Vec<_>>(),
            [entry_point.as_path().as_os_str(), OsStr::new("test"), OsStr::new("run")]
        );
        assert_eq!(cmd.as_std().get_current_dir(), Some(project_path.as_path()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn managed_node_moves_only_ahead_of_another_node() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::TempDir::new().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let node_home = root.join("js_runtime/node/22.23.4");
        let [tools, managed, managed_node, other] = [
            root.join("tools"),
            node_home.join("bin"),
            node_home.join("binary-only"),
            root.join("other"),
        ]
        .map(|dir| dir.as_path().to_path_buf());
        std::fs::create_dir_all(&tools).unwrap();
        for dir in [&managed, &other] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("node"), "").unwrap();
            let mode = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(dir.join("node"), mode).unwrap();
        }
        for (path, expected) in [
            (vec![&tools, &other], vec![&managed, &tools, &other]),
            (vec![&tools, &other, &managed], vec![&managed_node, &tools, &other, &managed]),
            (vec![&managed_node, &other, &managed], vec![&managed_node, &other, &managed]),
            (vec![&tools, &managed, &other], vec![&tools, &managed, &other]),
        ] {
            let path = std::env::join_paths(path).unwrap();
            let vars =
                [(env_vars::VP_HOME, root.as_path().as_os_str()), ("PATH", path.as_os_str())];
            vp_shared::EnvConfig::with_vars_async(vars, |_| async {
                let runtime = JsRuntime::managed(JsRuntimeType::Node, "22.23.4");
                let env = prepare_child_path(&runtime, &root).await.unwrap();
                assert_eq!(env.path(), std::env::join_paths(expected).unwrap());
            })
            .await;
        }
    }

    #[tokio::test]
    async fn test_delegate_to_local_cli_prints_node_version() {
        let vp_home = shared_vp_home();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(vp_home.as_os_str())), (env_vars::VP_ENV_FORBIDDEN, None)],
            |_| async {
                use std::io::Write;

                use tempfile::TempDir;

                // Create a temporary directory for the scripts (used as fallback global dir)
                let temp_dir = TempDir::new().unwrap();
                let scripts_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

                // Keep this delegation test independent of the moving latest-LTS alias.
                // The unofficial musl index can advertise a release before its archive exists.
                tokio::fs::write(temp_dir.path().join(".node-version"), "22.23.4\n").await.unwrap();

                // Create a bin.js that prints process.version
                let script_path = temp_dir.path().join("bin.js");
                let mut file = std::fs::File::create(&script_path).unwrap();
                writeln!(file, "require('node:assert/strict').equal(process.version, 'v22.23.4');")
                    .unwrap();
                writeln!(file, "console.log(process.version);").unwrap();

                // Create executor with the temp scripts directory as global fallback
                let mut executor = JsExecutor::new(Some(scripts_dir.clone()));

                // Delegate — no local vite-plus will be found, so it falls back to global bin.js
                let status = executor.delegate_to_local_cli(&scripts_dir, &[]).await.unwrap();

                assert!(status.success(), "Script should execute successfully");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn ensure_project_runtime_resolves_env_override() {
        use std::ffi::OsStr;

        use httpmock::prelude::*;

        let server = MockServer::start_async().await;
        server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200).body(
                    r#"[
                        {"version":"v24.11.0","lts":"Krypton"},
                        {"version":"v22.21.0","lts":"Jod"},
                        {"version":"v22.20.0","lts":"Jod"}
                    ]"#,
                );
            })
            .await;
        let mirror = server.base_url();

        for selector in ["22", " 22 ", "^22.0.0", "lts/jod", "v22.21.0", "22.21.0"] {
            let temp = tempfile::TempDir::new().unwrap();
            let project = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
            tokio::fs::write(project.join(".node-version"), "24.11.0\n").await.unwrap();
            vp_shared::EnvConfig::with_vars_async(
                [
                    (env_vars::VP_HOME, Some(temp.path().as_os_str())),
                    (env_vars::VP_NODE_VERSION, Some(OsStr::new(selector))),
                    (env_vars::VP_NODE_DIST_MIRROR, Some(OsStr::new(&mirror))),
                    (env_vars::VP_ENV_FORBIDDEN, None),
                ],
                |env| async move {
                    // Only the resolved release is cached, so raw selectors cannot succeed.
                    let install_dir = env.dirs.data.join("js_runtime/node/22.21.0");
                    let binary =
                        install_dir.join(if cfg!(windows) { "node.exe" } else { "bin/node" });
                    tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
                    tokio::fs::write(&binary, "").await.unwrap();

                    let mut executor = JsExecutor::new(None);
                    let runtime = executor.ensure_project_runtime(&project).await.unwrap();
                    assert_eq!(runtime.version(), "22.21.0", "selector: {selector}");
                    assert_eq!(runtime.get_binary_path(), binary);
                },
            )
            .await;
        }
    }

    /// `vp create` names the global default only when that default selected Node.js.
    #[tokio::test]
    async fn create_receives_the_node_fallback_source() {
        use std::ffi::OsStr;

        // The global default, the session version, `.node-version`, and the recorded source.
        for (default, session, project_version, source) in [
            (Some("22.21.0"), "", None, Some("default")),
            (Some("lts"), "", None, Some("default")),
            (None, "", None, Some("lts")),
            (Some("22.21.0"), "24.11.0", None, None),
            (Some("22.21.0"), "", Some("24.11.0"), None),
        ] {
            let temp = tempfile::TempDir::new().unwrap();
            let project = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
            let vars = [
                (env_vars::VP_HOME, temp.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, OsStr::new(session)),
                // An outer shim can export the source of another version.
                (env_vars::VP_RESOLVE_SOURCE, OsStr::new("default")),
            ];
            config::with_mock_node_index(vars, || async {
                for version in ["22.21.0", "24.11.0"] {
                    let binary = JsRuntime::managed(JsRuntimeType::Node, version).get_binary_path();
                    tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
                    tokio::fs::write(&binary, "").await.unwrap();
                }
                if let Some(version) = default {
                    let config = config::Config {
                        default_node_version: Some(version.into()),
                        ..Default::default()
                    };
                    config::save_config(&config).await.unwrap();
                }
                if let Some(version) = project_version {
                    tokio::fs::write(project.join(".node-version"), version).await.unwrap();
                }

                let mut executor =
                    JsExecutor::new(Some(project.clone())).without_missing_local_cli_warning();
                let runtime = executor.ensure_project_runtime(&project).await.unwrap();
                let node = runtime.get_binary_path();
                let recorded = |command: &str| {
                    let cmd = executor
                        .prepare_js_entry(
                            &project,
                            &node,
                            ToolPathEnv::from_env(),
                            &[command.into()],
                        )
                        .unwrap();
                    cmd.as_std()
                        .get_envs()
                        .find(|(name, _)| *name == env_vars::VP_RESOLVE_SOURCE)
                        .map(|(_, value)| value.map(OsStr::to_os_string))
                };
                assert_eq!(
                    recorded("create"),
                    Some(source.map(Into::into)),
                    "default {default:?}, session {session:?}, project {project_version:?}"
                );
                assert_eq!(recorded("dev"), None);
            })
            .await;
        }
    }

    /// Regression for reverting the Node.js version enforcement (#1360):
    /// a project pinning an *older* Node that the declared `engines.node` range
    /// no longer lists (Node 20 is below the supported floor) must still resolve,
    /// download, and run, instead of being blocked with an incompatibility error.
    #[tokio::test]
    async fn ensure_project_runtime_allows_older_unsupported_node() {
        use tempfile::TempDir;

        // Isolate the vp dirs so config defaults to managed mode (no `vp env off`)
        // and the runtime download cache stays inside the test sandbox; the
        // shared root keeps the downloaded runtime warm across tests and runs.
        let vp_home = shared_vp_home();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(vp_home.as_os_str())), (env_vars::VP_ENV_FORBIDDEN, None)],
            |_| async {
                // Node 20.20.2 remains below the declared floor and shares the
                // runtime already used by the explicit-version execution test.
                let project = TempDir::new().unwrap();
                tokio::fs::write(project.path().join(".node-version"), "20.20.2\n").await.unwrap();
                let project_path = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();

                let mut executor = JsExecutor::new(None);
                let runtime = executor
                    .ensure_project_runtime(&project_path)
                    .await
                    .expect("older Node 20.20.2 must be usable, not blocked");

                assert_eq!(runtime.version(), "20.20.2");

                // The downloaded runtime must actually run.
                let output = Command::new(runtime.get_binary_path().as_path())
                    .arg("--version")
                    .output()
                    .await
                    .expect("node --version should run");
                assert!(output.status.success(), "node --version failed: {output:?}");
                let stdout = String::from_utf8_lossy(&output.stdout);
                assert_eq!(stdout.trim(), "v20.20.2");
            },
        )
        .await;
    }
}
