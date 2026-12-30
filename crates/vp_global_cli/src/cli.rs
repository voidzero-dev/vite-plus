//! CLI argument parsing and command routing.
//!
//! This module defines the CLI structure using clap and routes commands
//! to their appropriate handlers.

use std::{collections::HashSet, ffi::OsStr, process::ExitStatus};

use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use clap_complete::{ArgValueCandidates, ArgValueCompleter};
use console::style;
use dialoguer::{Confirm, theme::ColorfulTheme};
use vp_cli_help::error::format_command_args;
use vp_pm_cli::{ManagedGlobalCommand, PackageManagerCommand};
use vp_shared::output;
use vt_path::AbsolutePathBuf;

use crate::{
    commands::{
        self,
        env::{config::resolve_global_version, package_metadata::PackageMetadata},
        global::{self, install::InstallTarget},
    },
    error::Error,
    help,
};

const DEFAULT_GLOBAL_INSTALL_CONCURRENCY: usize = 5;
const DEFAULT_GLOBAL_VIEW_CONCURRENCY: usize = 3 * DEFAULT_GLOBAL_INSTALL_CONCURRENCY;

#[derive(Clone, Copy, Debug)]
pub struct RenderOptions {
    pub show_header: bool,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self { show_header: true }
    }
}

/// Vite+ Global CLI
#[derive(Parser, Debug)]
#[clap(
    name = "vp",
    bin_name = "vp",
    author,
    about = "Vite+ - A next-generation build tool",
    long_about = None
)]
#[command(disable_help_subcommand = true, disable_version_flag = true)]
pub struct Args {
    /// Print version
    #[arg(short = 'V', long = "version")]
    pub version: bool,

    /// Run as if vp was started in <DIR> instead of the current working directory
    #[arg(short = 'C', value_name = "DIR")]
    pub chdir: Option<String>,

    #[clap(subcommand)]
    pub command: Option<Commands>,
}

impl Args {
    pub fn with_preview_separator(mut self, raw: &[String], raw_subcommand: Option<&str>) -> Self {
        if let Some(Commands::Preview { args }) = &mut self.command {
            vp_shared::restore_preview_separator(raw, args, raw_subcommand);
        }
        self
    }
}

/// Available commands
#[derive(Subcommand, Debug)]
pub enum Commands {
    // =========================================================================
    // Category A: Package Manager Commands
    // (clap-flattened from `vp_pm_cli::PackageManagerCommand` so the
    // global CLI and the local CLI binding share an identical surface.)
    // =========================================================================
    #[command(flatten)]
    PackageManager(PackageManagerCommand),

    // =========================================================================
    // Category B: JS Script Commands
    // These commands are implemented in JavaScript and executed via managed Node.js
    // =========================================================================
    /// Create a new project from a template (delegates to JS)
    #[command(disable_help_flag = true)]
    Create {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Migrate an existing project to Vite+ (delegates to JS)
    #[command(disable_help_flag = true)]
    Migrate {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Produce a dependency-alignment plan for external automation
    #[command(name = "sync-versions", hide = true, disable_help_flag = true)]
    SyncVersions {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// In-repo configuration (hooks, agent integration)
    #[command(disable_help_flag = true)]
    Config {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Manage the Vite+ Git hook dispatcher
    #[command(disable_help_flag = true)]
    Hooks {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Run vite-staged on Git staged files
    #[command(disable_help_flag = true, name = "staged")]
    Staged {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Validate and inspect project environment variables using .env.schema
    #[command(disable_help_flag = true)]
    Dotenv {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    // =========================================================================
    // Category C: Local CLI Delegation (forwarded to the local vite-plus CLI)
    // =========================================================================
    /// Run the development server
    #[command(disable_help_flag = true)]
    Dev {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Build application
    #[command(disable_help_flag = true)]
    Build {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Run tests
    #[command(disable_help_flag = true)]
    Test {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Lint code
    #[command(disable_help_flag = true)]
    Lint {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Format code
    #[command(disable_help_flag = true, visible_alias = "format")]
    Fmt {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Run format, lint, and type checks
    #[command(disable_help_flag = true)]
    Check {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Build library
    #[command(disable_help_flag = true)]
    Pack {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Run tasks
    #[command(disable_help_flag = true)]
    Run {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, add = ArgValueCompleter::new(crate::completion::tasks::complete))]
        args: Vec<String>,
    },

    /// Execute a command from local node_modules/.bin
    #[command(disable_help_flag = true)]
    Exec {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Preview production build
    #[command(disable_help_flag = true)]
    Preview {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Manage the task cache
    #[command(disable_help_flag = true)]
    Cache {
        /// Additional arguments
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Show active Vite+ tools, versions, and relationships
    Toolchain {
        /// Tool or package names to show
        #[arg(value_name = "TOOLS")]
        tools: Vec<String>,

        /// Print the graph as JSON
        #[arg(long)]
        json: bool,

        /// Use the global Vite+ toolchain
        #[arg(short = 'g', long)]
        global: bool,
    },

    /// Manage Node.js and package-manager environments
    Env(EnvArgs),

    // =========================================================================
    // Self-Management
    // =========================================================================
    /// Update vp itself to the latest version
    #[command(name = "upgrade")]
    Upgrade {
        /// Target version (e.g., "0.2.0"). Defaults to latest.
        version: Option<String>,

        /// npm dist-tag to install
        #[arg(long, default_value = "latest")]
        tag: String,

        /// Check for updates without installing
        #[arg(long)]
        check: bool,

        /// Revert to the previously active version
        #[arg(long, conflicts_with = "check")]
        rollback: bool,

        /// Force reinstall even if already on the target version
        #[arg(long)]
        force: bool,

        /// Suppress output
        #[arg(long)]
        silent: bool,

        /// Custom npm registry URL
        #[arg(long)]
        registry: Option<String>,

        /// Refresh the cached update status without producing output
        #[arg(long, hide = true)]
        background_check: bool,
    },

    /// Remove vp and all related data
    Implode {
        /// Skip confirmation prompt
        #[arg(long, short = 'y')]
        yes: bool,
    },
}

impl Commands {
    /// Whether the command was invoked with flags that request quiet or
    /// machine-readable output (--silent, -s, --json, --parseable, --format json/list).
    pub fn is_quiet_or_machine_readable(&self) -> bool {
        match self {
            Self::PackageManager(pm) => pm.is_quiet_or_machine_readable(),
            Self::Toolchain { json, .. } => *json,
            Self::SyncVersions { .. } => true,
            Self::Upgrade { silent, .. } => *silent,
            Self::Env(args) => {
                args.command.as_ref().is_some_and(|sub| sub.is_quiet_or_machine_readable())
            }
            _ => self
                .tool_args()
                .is_some_and(|(command, args)| vp_shared::requests_quiet_output(command, args)),
        }
    }

    /// Whether the command is a server or a watcher, which replaces this process.
    #[cfg(unix)]
    pub(crate) fn runs_until_stopped(&self) -> bool {
        self.tool_args().is_some_and(|(command, args)| {
            vt_path::current_dir()
                .is_ok_and(|cwd| crate::js_executor::runs_until_stopped(&cwd, command, args))
        })
    }

    /// The command and its raw arguments, if another process parses them.
    fn tool_args(&self) -> Option<(&'static str, &[String])> {
        match self {
            Self::Dev { args } => Some(("dev", args)),
            Self::Build { args } => Some(("build", args)),
            Self::Preview { args } => Some(("preview", args)),
            Self::Test { args } => Some(("test", args)),
            Self::Lint { args } => Some(("lint", args)),
            Self::Fmt { args } => Some(("fmt", args)),
            Self::Check { args } => Some(("check", args)),
            Self::Pack { args } => Some(("pack", args)),
            Self::Run { args } => Some(("run", args)),
            Self::Staged { args } => Some(("staged", args)),
            _ => None,
        }
    }
}

/// Arguments for the `env` command
#[derive(clap::Args, Debug)]
pub struct EnvArgs {
    /// Subcommand (e.g., 'default', 'setup', 'doctor', 'which')
    #[command(subcommand)]
    pub command: Option<EnvSubcommands>,
}

/// Subcommands for the `env` command
#[derive(clap::Subcommand, Debug)]
pub enum EnvSubcommands {
    /// Show current environment information
    Current {
        /// Limit output to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,

        /// Output in JSON format
        #[arg(long)]
        json: bool,
    },

    /// Print shell snippet to set environment for current session
    #[command(after_long_help = "\
Environment:
  VP_SHELL  Choose the shell syntax for the PATH snippet (e.g. fish)")]
    Print {
        /// Limit output to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,
    },

    /// Set or show global Node.js and per-package-manager defaults
    #[command(after_long_help = "\
Examples:
  vp env default          # Show both current defaults
  vp env default 22.19.0  # Set the Node.js default
  vp env default system   # Use the system Node.js without a project version
  vp env default pnpm@12  # Set pnpm's default version")]
    Default {
        /// Versions, such as 22 or pnpm@10, or a scope, such as pm
        values: Vec<String>,

        /// Clear defaults instead of setting them
        #[arg(long)]
        unset: bool,

        /// Set the defaults without downloading them first
        #[arg(long)]
        no_install: bool,
    },

    /// Enable managed mode for Node.js, package managers, or one package manager
    On {
        /// Change only node, pm, npm, pnpm, yarn, or bun mode
        scope: Option<String>,
    },

    /// Enable system-first mode for Node.js, package managers, or one package manager
    Off {
        /// Change only node, pm, npm, pnpm, yarn, or bun mode
        scope: Option<String>,
    },

    /// Create or update managed and system-first tool shims
    Setup {
        /// Force refresh shims even if they exist
        #[arg(long)]
        refresh: bool,
        /// Only create env files (skip shims and instructions)
        #[arg(long)]
        env_only: bool,
    },

    /// Run diagnostics and show environment status
    Doctor {
        /// Limit diagnostics to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,
    },

    /// Show path to the tool that would be executed
    Which {
        /// Tool name resolved through the environment shims
        tool: String,
    },

    /// Pin Node.js locally and package-manager versions at the workspace root
    #[command(after_long_help = "\
Examples:
  vp env pin lts                       # Pin Node.js to latest LTS
  vp env pin pnpm@10                   # Pin the package manager
  vp env pin 22 pnpm@10                # Pin both components
  vp env pin --unpin                   # Remove both effective pins
  vp env pin \"^20.0.0\" --force         # Overwrite existing pin
  vp env pin 24 --target node-version  # Force the .node-version file

Notes:
  Node.js pins use the current directory. Package-manager pins use the
  workspace root package.json or the current project's package.json
  outside a workspace. Pinning both components can update two files.
  --target selects a pin source, not a project directory.

  For Node.js, vp updates an existing .node-version or an effective .nvmrc
  in the current directory. Otherwise, it writes to devEngines.runtime in
  package.json or creates .node-version if there is no package.json.")]
    Pin {
        /// Versions to pin. Bare versions select Node.js; package managers use name@version.
        specs: Vec<String>,

        /// Remove Node.js pins locally and package-manager pins at the workspace root
        #[arg(long)]
        unpin: bool,

        /// Skip pre-downloading the pinned version
        #[arg(long)]
        no_install: bool,

        /// Overwrite an existing pin without confirmation
        #[arg(long)]
        force: bool,

        /// Explicitly choose the write target (overrides the default selection)
        #[arg(long, value_enum)]
        target: Option<PinTarget>,
    },

    /// Remove Node.js pins locally and package-manager pins at the workspace root
    #[command(after_long_help = "\
Notes:
  Alias for pin --unpin. Node.js pins use the current directory.
  Package-manager pins use the workspace root package.json or the current
  project's package.json outside a workspace. Removing both pins can
  update two files. --target selects a pin source, not a project directory.")]
    Unpin {
        /// Limit removal to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,

        /// Explicitly choose which pin source to remove
        #[arg(long, value_enum)]
        target: Option<PinTarget>,
    },

    /// List locally installed Node.js and package-manager versions
    #[command(visible_alias = "ls")]
    List {
        /// Limit output to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// List available Node.js and package-manager versions from registries
    #[command(
        name = "list-remote",
        visible_alias = "ls-remote",
        after_long_help = "\
Environment:
  VP_NODE_DIST_MIRROR  Set the Node.js distribution mirror
  VP_PM_REGISTRY       Set the registry for package manager version lookups

Examples:
  vp env list-remote          # List Node.js and package manager versions
  vp env list-remote 22       # Match a prefix across all components
  vp env list-remote node 22  # List Node.js versions starting with 22
  vp env list-remote pm       # List package manager versions only
  vp env list-remote pnpm 10  # List pnpm versions starting with 10
  vp env list-remote --lts    # List only Node.js LTS versions"
    )]
    ListRemote {
        /// Limit output to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,

        /// Filter by version prefix, such as 22 or 22.11, with or without a scope
        pattern: Option<String>,

        /// Show only Node.js LTS versions
        #[arg(long)]
        lts: bool,

        /// Show all major versions instead of the latest 10
        #[arg(long)]
        all: bool,

        /// Output as JSON
        #[arg(long)]
        json: bool,

        /// Sort versions from oldest to newest (asc) or newest to oldest (desc)
        #[arg(
            long,
            value_enum,
            default_value_t = SortingMethod::Asc,
            add = ArgValueCandidates::new(sort_completions)
        )]
        sort: SortingMethod,
    },

    /// Execute a command in a resolved or explicit environment
    #[command(
        visible_alias = "run",
        after_long_help = "\
Examples:
  vp env exec --node lts node -v                     # Override Node.js
  vp env exec --package-manager pnpm@12 pnpm install # Override the package manager
  vp env exec node -v                                # Resolve the full environment"
    )]
    Exec {
        /// Node.js version to use (e.g., "20.18.0", "lts", "^20.0.0").
        /// If omitted and command is node/npm/npx or a global package binary,
        /// version is resolved automatically (same as shim behavior).
        #[arg(long)]
        node: Option<String>,

        /// npm version to use (alias for --package-manager npm@<version>)
        #[arg(long)]
        npm: Option<String>,

        /// Package manager and version to use (for example, pnpm@10)
        #[arg(long)]
        package_manager: Option<String>,

        /// Command and arguments to run
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        command: Vec<String>,
    },

    /// Uninstall explicit Node.js or package-manager versions
    #[command(visible_alias = "uni")]
    Uninstall {
        /// Node.js version or selector, or an exact version such as pnpm@10.18.0
        #[arg(required = true)]
        specs: Vec<String>,
    },

    /// Remove unused managed runtimes and package manager caches
    Clean {
        /// Limit cleanup to node, pm, npm, pnpm, yarn, or bun
        scope: Option<String>,
    },

    /// Install a resolved or explicit environment
    #[command(
        visible_alias = "i",
        after_help = "\
Environment:
  VP_NODE_DIST_MIRROR  Set the Node.js distribution mirror
  VP_PM_REGISTRY       Set the registry for package manager downloads
  VP_DOWNLOAD_TIMEOUT  Set the timeout per download in seconds (default 600)

Examples:
  vp env install          # Install the project environment
  vp env install 22       # Install the latest Node.js 22
  vp env install pnpm@10  # Install a matching pnpm 10.x release"
    )]
    Install {
        /// Versions, such as 22 or pnpm@10, or a scope, such as pm
        requests: Vec<String>,
    },

    /// Activate Node.js and package-manager versions for this shell session
    #[command(after_long_help = "\
Examples:
  vp env use 22.19.0  # Override Node.js for this session
  vp env use pnpm@12  # Override the package manager
  vp env use --unset  # Clear both session overrides")]
    Use {
        /// Versions, such as 22 or pnpm@10, or a scope, such as pm
        requests: Vec<String>,

        /// Remove session override (revert to file-based resolution)
        #[arg(long)]
        unset: bool,

        /// Skip auto-installation if version not present
        #[arg(long)]
        no_install: bool,

        /// Suppress output if version is already active
        #[arg(long)]
        silent_if_unchanged: bool,
    },
}

impl EnvSubcommands {
    fn is_quiet_or_machine_readable(&self) -> bool {
        match self {
            Self::Current { json, .. }
            | Self::List { json, .. }
            | Self::ListRemote { json, .. } => *json,
            _ => false,
        }
    }
}

/// Write target for `vp env pin` / `vp env unpin` (see rfcs/dev-engines.md)
#[derive(clap::ValueEnum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PinTarget {
    /// .node-version
    NodeVersion,
    /// .nvmrc
    Nvmrc,
    /// package.json#devEngines (runtime or packageManager)
    DevEngines,
    /// package.json#packageManager
    PackageManager,
}

/// Version sorting order for list-remote command
#[derive(clap::ValueEnum, Clone, Debug, Default)]
pub enum SortingMethod {
    #[default]
    Asc,
    Desc,
}

fn sort_completions() -> Vec<clap_complete::CompletionCandidate> {
    vec![
        clap_complete::CompletionCandidate::new("asc")
            .help(Some("Sort versions in ascending order (earliest to latest)".into())),
        clap_complete::CompletionCandidate::new("desc")
            .help(Some("Sort versions in descending order (latest to earliest)".into())),
    ]
}

fn has_flag_before_terminator(args: &[String], flag: &str) -> bool {
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == flag || arg.starts_with(&format!("{flag}=")) {
            return true;
        }
    }
    false
}

fn should_force_global_delegate(command: &str, args: &[String]) -> bool {
    match command {
        "lint" => has_flag_before_terminator(args, "--init"),
        "fmt" => {
            has_flag_before_terminator(args, "--init")
                || has_flag_before_terminator(args, "--migrate")
        }
        _ => false,
    }
}

/// Whether the Vite+ banner should be suppressed for a lint/fmt invocation.
///
/// IDE extensions invoke `vp lint --lsp`, `vp fmt --lsp`, and
/// `vp fmt --stdin-filepath` and parse the subprocess's stdout as the LSP
/// protocol / formatted source; the cosmetic banner would corrupt that stream.
fn should_suppress_header_for_subcommand(command: &str, args: &[String]) -> bool {
    match command {
        "lint" => has_flag_before_terminator(args, "--lsp"),
        "fmt" => {
            has_flag_before_terminator(args, "--lsp")
                || has_flag_before_terminator(args, "--stdin-filepath")
        }
        _ => false,
    }
}

/// Handle a parsed package-manager command.
///
/// Commands projected by [`PackageManagerCommand::managed_global_command`] are
/// routed through the vite-plus-managed Node.js install store
/// (`commands::global`). Everything else is forwarded to
/// `vp_pm_cli::dispatch`, which executes the underlying package manager
/// (pnpm/npm/yarn/bun).
async fn run_package_manager_command(
    cwd: AbsolutePathBuf,
    command: PackageManagerCommand,
) -> Result<ExitStatus, Error> {
    match command.managed_global_command() {
        Some(ManagedGlobalCommand::Install {
            packages,
            node,
            force,
            ignore_scripts,
            concurrency,
        }) => {
            return managed_install(packages, node, force, ignore_scripts, concurrency).await;
        }
        Some(ManagedGlobalCommand::Remove { packages, dry_run }) => {
            return managed_uninstall(packages, dry_run).await;
        }
        Some(ManagedGlobalCommand::Update {
            packages,
            latest,
            concurrency,
            reinstall_node_mismatch,
            ignore_node_mismatch,
        }) => {
            if reinstall_node_mismatch && ignore_node_mismatch {
                output::error(
                    "--reinstall-node-mismatch and --ignore-node-mismatch cannot be used together",
                );
                return Ok(exit_status(1));
            }
            return managed_update(
                packages,
                latest,
                concurrency,
                reinstall_node_mismatch,
                ignore_node_mismatch,
            )
            .await;
        }
        Some(ManagedGlobalCommand::Outdated { packages, long, format, concurrency }) => {
            return global::outdated::execute(
                packages,
                long,
                format,
                concurrency.unwrap_or(DEFAULT_GLOBAL_VIEW_CONCURRENCY),
            )
            .await;
        }
        // `pm list -g` lists vite-plus-managed globals, not the underlying PM's.
        Some(ManagedGlobalCommand::List { json, pattern }) => {
            return global::packages::execute(json, pattern).await;
        }
        None => {}
    }

    // The flags of the command decide which pnpm version runs it, so the PATH
    // setup and the dispatch select the package manager for the same command.
    let pnpm_command_line = command.pnpm_command_line(&cwd);
    let result = vp_pm_cli::with_pnpm_command_line(
        pnpm_command_line,
        dispatch_package_manager_command(&cwd, command),
    )
    .await?;
    if result.status.success()
        && let Some(packages) = result.why_hint_packages.as_deref()
    {
        print_toolchain_why_hint(&cwd, packages);
    }
    Ok(result.status)
}

/// Prepare PATH, then run `command` with the selected package manager.
async fn dispatch_package_manager_command(
    cwd: &vt_path::AbsolutePath,
    command: PackageManagerCommand,
) -> Result<vp_pm_cli::DispatchResult, Error> {
    let system_first = commands::prepend_js_runtime_to_path_env(cwd).await?;
    let result = if let Some(system_first) = system_first
        && let Some(manager) = system_first.resolve(cwd).await
    {
        vp_pm_cli::dispatch_with_resolved_package_manager(cwd, command, manager).await?
    } else {
        let selected = commands::env::package_manager::resolve_current(cwd).await?;
        match selected {
            Some(selected) => {
                vp_pm_cli::dispatch_with_package_manager(cwd, command, &selected).await?
            }
            None => vp_pm_cli::dispatch_with_metadata(cwd, command).await?,
        }
    };
    Ok(result)
}

fn print_toolchain_why_hint(cwd: &vt_path::AbsolutePath, packages: &[String]) {
    let Some(manifest) = active_toolchain_manifest(cwd) else {
        return;
    };
    let Some(hint) = vp_toolchain::why_hint(&manifest, packages) else {
        return;
    };
    output::raw_stderr("");
    output::raw_stderr(&hint);
}

fn active_toolchain_manifest(cwd: &vt_path::AbsolutePath) -> Option<vp_toolchain::Manifest> {
    let manifest_path = if let Some(bin_js) = vp_shared::resolve_local_vite_plus(cwd) {
        bin_js.parent()?.join("toolchain.json")
    } else {
        crate::js_executor::JsExecutor::new(None).get_scripts_dir().ok()?.join("toolchain.json")
    };
    vp_toolchain::load_manifest(&manifest_path).ok()
}

/// Report an error if `packages` contain `vite-plus`. Its commands are the global CLI
/// itself, so a managed copy would never run.
fn rejects_global_cli(packages: &[String], action: &str) -> bool {
    let rejected = packages.iter().any(|package| {
        global::parse_package_spec(package).is_ok_and(|(name, _)| name == "vite-plus")
    });
    if rejected {
        output::error(&format!(
            "Cannot {action} vite-plus globally with `vp {action} -g`.\n\
             Use `vp upgrade` to update the global CLI."
        ));
    }
    rejected
}

async fn managed_install(
    packages: &[String],
    node: Option<&str>,
    force: bool,
    ignore_scripts: bool,
    concurrency: Option<usize>,
) -> Result<ExitStatus, Error> {
    if rejects_global_cli(packages, "install") {
        return Ok(exit_status(1));
    }
    let targets = packages.iter().cloned().map(InstallTarget::from).collect::<Vec<_>>();
    if let Err((package_name, error)) = global::install::install(
        &targets,
        global::install::InstallOptions {
            node_version: node,
            force,
            ignore_scripts,
            concurrency: concurrency.unwrap_or(DEFAULT_GLOBAL_INSTALL_CONCURRENCY),
            update: false,
        },
    )
    .await
    {
        output::error(&format!(
            "Failed to install {}: {error}",
            package_name.as_deref().unwrap_or("global packages")
        ));
        return Ok(exit_status(1));
    }

    Ok(ExitStatus::default())
}

async fn managed_uninstall(packages: &[String], dry_run: bool) -> Result<ExitStatus, Error> {
    for package in packages {
        if let Err(e) = global::install::uninstall(package, dry_run).await {
            vp_shared::output::raw_stderr(&format!("Failed to uninstall {package}: {e}"));
            return Ok(exit_status(1));
        }
    }
    Ok(ExitStatus::default())
}

fn is_same_node_version(installed_version: &str, current_version: &str) -> bool {
    installed_version.trim().trim_start_matches('v')
        == current_version.trim().trim_start_matches('v')
}

fn display_node_version(version: &str) -> String {
    let version = version.trim();
    if version.starts_with('v') { version.to_string() } else { format!("v{version}") }
}

struct NodeMismatchPackage {
    name: String,
    spec: String,
    /// Installed registry version, which a reinstall keeps.
    version: String,
    installed_node: String,
}

async fn managed_update(
    packages: &[String],
    latest: bool,
    concurrency: Option<usize>,
    reinstall_node_mismatch: bool,
    ignore_node_mismatch: bool,
) -> Result<ExitStatus, Error> {
    if rejects_global_cli(packages, "update") {
        return Ok(exit_status(1));
    }
    let concurrency = concurrency.unwrap_or(DEFAULT_GLOBAL_INSTALL_CONCURRENCY);
    let mut to_update: Vec<InstallTarget> = Vec::new();
    let mut node_mismatches: Vec<NodeMismatchPackage> = Vec::new();
    // Named packages with install scripts that npm blocked. A package that also
    // has another Node.js version goes to `node_mismatches` instead.
    let mut blocked: Vec<InstallTarget> = Vec::new();
    // Recorded version-spec changes this update implies: `--latest` clears
    // specs, an explicit `pkg@spec` argument replaces the stored one.
    // Reinstalls record the new spec on their own, but packages already at
    // the target version are not reinstalled and must be rewritten here.
    // Entries are `(package name, new spec, registry query spec)`; the query
    // spec ties each rewrite to its lookup so failed resolutions never
    // persist a policy the update could not act on.
    let mut spec_rewrites: Vec<(String, Option<String>, String)> = Vec::new();
    let mut kept_any = false;
    let current_node_version;

    let packages = if packages.is_empty() {
        let all = PackageMetadata::list_all().await?;
        if all.is_empty() {
            vp_shared::output::raw("No global packages installed.");
            return Ok(ExitStatus::default());
        }
        current_node_version = resolve_global_version().await?;

        for metadata in &all {
            if metadata.non_registry_spec().is_some() {
                continue;
            }
            if latest && metadata.version_spec != metadata.latest_version_spec() {
                spec_rewrites.push((
                    metadata.name.clone(),
                    metadata.latest_version_spec(),
                    metadata.latest_spec(),
                ));
            }
            if !is_same_node_version(&metadata.platform.node, &current_node_version) {
                node_mismatches.push(NodeMismatchPackage {
                    name: metadata.name.clone(),
                    spec: if latest { metadata.latest_spec() } else { metadata.update_spec() },
                    version: metadata.version.clone(),
                    installed_node: metadata.platform.node.clone(),
                });
            }
        }

        None
    } else {
        let mut managed_specs = Vec::new();
        current_node_version = resolve_global_version().await?;

        for package in packages {
            // Always update from an explicit folder, tarball, Git repository, or URL
            if global::non_registry_spec(package).is_some() {
                to_update.push(package.clone().into());
                continue;
            }

            // It is not a local package, so `parse_package_spec` there won't return `Err()`
            let (package_name, version_spec) = global::parse_package_spec(package).unwrap();
            if let Some(metadata) = PackageMetadata::load(&package_name).await? {
                if version_spec.is_none()
                    && let Some(source) = metadata.non_registry_spec()
                {
                    let args = ["vp", "update", "-g", &source].map(str::to_owned);
                    // A command with a redacted credential would fail.
                    let command = format_command_args(None, &args).filter(|c| !c.contains("***"));
                    let hint = command.map_or_else(
                        || format!("Its source is {source}."),
                        |command| format!("Run `{command}` to update it."),
                    );
                    output::warn(&format!(
                        "Kept {package_name} {}: it was not installed from the registry. {hint}",
                        metadata.version
                    ));
                    kept_any = true;
                    continue;
                }
                if version_spec.is_some() {
                    // An explicit spec replaces the recorded one even when
                    // the installed version already satisfies it.
                    let new_spec = global::update_version_spec(package);
                    if new_spec != metadata.version_spec {
                        spec_rewrites.push((package_name.clone(), new_spec, package.clone()));
                    }
                } else if latest && metadata.version_spec != metadata.latest_version_spec() {
                    // `--latest` applies to bare names only; explicit specs win.
                    spec_rewrites.push((
                        package_name.clone(),
                        metadata.latest_version_spec(),
                        metadata.latest_spec(),
                    ));
                }
                let is_same_node =
                    is_same_node_version(&metadata.platform.node, &current_node_version);
                if metadata.blocked_scripts || !is_same_node {
                    // Match the spec `get_outdated_packages` resolves for this
                    // package, so the dedup against outdated results holds.
                    let spec = if version_spec.is_some() {
                        package.clone()
                    } else if latest {
                        metadata.latest_spec()
                    } else {
                        metadata.update_spec()
                    };
                    if is_same_node {
                        let version = Some(metadata.version);
                        blocked.push(InstallTarget { spec, version, deprecated: None });
                    } else {
                        node_mismatches.push(NodeMismatchPackage {
                            name: package_name,
                            spec,
                            version: metadata.version,
                            installed_node: metadata.platform.node,
                        });
                    }
                }
                managed_specs.push(package.clone());
            } else {
                to_update.push(package.clone().into());
            }
        }

        Some(managed_specs)
    };

    let report = match packages {
        // No argument needs a lookup: an empty list would make the lookup cover every package.
        Some(specs) if specs.is_empty() => {
            global::outdated::OutdatedReport { outdated: Vec::new(), failures: Vec::new() }
        }
        packages => {
            global::outdated::get_outdated_packages(
                &packages.unwrap_or_default(),
                concurrency * 3,
                latest,
                global::outdated::LookupMode::WantedOnly,
            )
            .await?
        }
    };
    for (_, message) in &report.failures {
        output::warn(&format!("{message}; skipping"));
    }
    // Skipped lookups make the update incomplete; keep going but exit
    // nonzero so scripts can tell.
    let mut incomplete = !report.failures.is_empty();
    // Updates install the version they select, so npm cannot resolve the
    // spec a second time to another version (issue #3876).
    let mut held_back = Vec::new();
    for package in report.outdated {
        // A newer `latest` alone (e.g. a version-pinned package) is not
        // updatable; only a newer wanted version is.
        if package.wanted == package.current && !package.replaces_source {
            continue;
        }
        // A routine update installs the newest release that supports the
        // Node.js version and is not deprecated.
        if package.follows_recorded_spec
            && !package.wanted_release.fits_routine_update(&current_node_version)
        {
            held_back.push(package);
        } else {
            to_update.push(InstallTarget {
                spec: package.spec,
                version: Some(package.wanted_release.version),
                deprecated: package.wanted_release.deprecated,
            });
        }
    }

    let releases = global::update_releases(&held_back, concurrency * 3).await?;
    for (package, releases) in held_back.into_iter().zip(releases) {
        let releases = match releases {
            Ok(releases) => releases,
            Err(error) => {
                output::warn(&format!("{error}; skipping"));
                incomplete = true;
                continue;
            }
        };
        let reason = package
            .wanted_release
            .skip_reason(&package.name, &current_node_version)
            .unwrap_or_default();
        match global::newest_fitting_release(&releases, &current_node_version) {
            Some(release) => {
                output::info(&format!("Selected {} {}: {reason}", package.name, release.version));
                to_update.push(InstallTarget {
                    spec: package.spec,
                    version: Some(release.version.clone()),
                    deprecated: None,
                });
            }
            // No newer release fits, so the installed one stays.
            None => {
                output::warn(&format!(
                    "Kept {} {}: {reason}",
                    package.name, package.current_version
                ));
                kept_any = true;
            }
        }
    }

    let outdated_specs =
        to_update.iter().map(|target| target.spec.as_str()).collect::<HashSet<_>>();
    node_mismatches.retain(|package| !outdated_specs.contains(package.spec.as_str()));
    let failed_specs =
        report.failures.iter().map(|(spec, _)| spec.as_str()).collect::<HashSet<_>>();

    blocked.retain(|target| {
        !outdated_specs.contains(target.spec.as_str())
            && !failed_specs.contains(target.spec.as_str())
    });

    if should_reinstall_node_mismatches(
        &node_mismatches,
        &current_node_version,
        reinstall_node_mismatch,
        ignore_node_mismatch,
    ) {
        // A package that is not outdated reinstalls the version already
        // installed. Without a registry answer, npm resolves the spec.
        to_update.extend(node_mismatches.into_iter().map(|package| {
            let version = (!failed_specs.contains(package.spec.as_str())
                && js_semver::Version::parse(&package.version).is_ok())
            .then_some(package.version);
            InstallTarget { spec: package.spec, version, deprecated: None }
        }));
    }
    // If two arguments name the same package, the last target wins. An update must win over a retry.
    to_update.splice(0..0, blocked);

    // Installs save the new spec only after they succeed.
    let to_update_set = to_update.iter().map(|target| target.spec.as_str()).collect::<HashSet<_>>();
    for (package_name, new_spec, query_spec) in &spec_rewrites {
        if failed_specs.contains(query_spec.as_str()) || to_update_set.contains(query_spec.as_str())
        {
            continue;
        }
        if let Some(mut metadata) = PackageMetadata::load(package_name).await?
            && metadata.version_spec != *new_spec
        {
            metadata.version_spec = new_spec.clone();
            metadata.save().await?;
        }
    }

    if to_update.is_empty() {
        if !kept_any {
            vp_shared::output::raw("All global packages are up to date.");
        }
        return Ok(if incomplete { exit_status(1) } else { ExitStatus::default() });
    }

    // Call reinstall logic
    if let Err((package_name, error)) = global::install::install(
        &to_update,
        global::install::InstallOptions {
            node_version: Some(&current_node_version),
            force: false,
            ignore_scripts: false,
            concurrency,
            update: true,
        },
    )
    .await
    {
        output::error(&format!(
            "Failed to update {}: {error}",
            package_name.as_deref().unwrap_or("global packages")
        ));
        return Ok(exit_status(1));
    }
    Ok(if incomplete { exit_status(1) } else { ExitStatus::default() })
}

fn should_reinstall_node_mismatches(
    packages: &[NodeMismatchPackage],
    current_node_version: &str,
    reinstall_node_mismatch: bool,
    ignore_node_mismatch: bool,
) -> bool {
    if packages.is_empty() || ignore_node_mismatch {
        return false;
    }

    if reinstall_node_mismatch {
        return true;
    }

    if !vp_shared::is_stdin_terminal() || std::env::var_os("CI").is_some() {
        let package_names =
            packages.iter().map(|package| package.name.as_str()).collect::<Vec<_>>().join(", ");
        output::warn(&format!(
            "Skipping reinstall for global packages installed with a different Node.js version: {package_names}. Use --reinstall-node-mismatch to reinstall them."
        ));
        return false;
    }

    prompt_reinstall_node_mismatches(packages, current_node_version)
}

fn prompt_reinstall_node_mismatches(
    packages: &[NodeMismatchPackage],
    current_node_version: &str,
) -> bool {
    output::info("Some global packages were installed with a different Node.js version.");
    output::raw("");
    output::raw(&format!(
        "Node.js for global packages: {}",
        style(&display_node_version(current_node_version)).bold()
    ));
    output::raw("");
    output::raw("Affected packages:");
    for package in packages {
        output::raw(&format!(
            "- {} (installed with {})",
            style(&package.name).bold(),
            style(&display_node_version(&package.installed_node)).bold()
        ));
    }
    output::raw("");
    Confirm::with_theme(&ColorfulTheme::default())
        .with_prompt("Reinstall them with this Node.js version?")
        .default(false)
        .interact()
        .unwrap_or(false)
}

/// The subcommand as the user wrote it, taken from `argv` before any rewriting.
///
/// Parsing resolves a subcommand to one clap variant, which does not record the
/// spelling used, so it is read straight from the command line instead.
#[must_use]
pub fn raw_subcommand(argv: &[String]) -> Option<&str> {
    argv.iter().skip(1).map(String::as_str).find(|arg| !arg.starts_with('-'))
}

/// Run the CLI command.
pub async fn run_command(
    mut cwd: AbsolutePathBuf,
    args: Args,
    render_options: RenderOptions,
    raw_subcommand: Option<&str>,
    mut invocation_dir: Option<AbsolutePathBuf>,
) -> Result<ExitStatus, Error> {
    // Apply the global `-C <dir>` flag before anything reads cwd. main
    // normally consumes a leading `-C` pre-parse; this covers orderings that
    // reach clap (e.g. a second `-C`), with identical semantics: the shared
    // helper changes the process cwd, and delegated children receive PWD from
    // the resolved cwd at spawn time.
    if let Some(dir) = &args.chdir {
        let target =
            crate::apply_chdir(&cwd, dir).map_err(|message| Error::UserMessage(message.into()))?;
        invocation_dir.get_or_insert(cwd);
        cwd = target;
    }

    // Version reporting runs in Rust even before Homebrew installs the JS package.
    if args.version {
        return commands::version::execute(cwd).await;
    }

    // If no command provided, show help and exit
    let Some(command) = args.command else {
        // Use custom help formatting to match the JS CLI output
        if render_options.show_header {
            command_with_help().print_help().ok();
        } else {
            command_with_help_with_options(render_options).print_help().ok();
        }
        vp_shared::output::print_stdout_line(format_args!(""));
        // Return a successful exit status since help was requested implicitly
        return Ok(std::process::ExitStatus::default());
    };

    match command {
        // Category A: Package Manager Commands
        // Print the runtime header for `vp install` (when not silent).
        // Then intercept any `--global` paths that need vite-plus-managed
        // global install, falling through to `vp_pm_cli::dispatch` for
        // every project-scoped PM operation.
        Commands::PackageManager(pm_command) => {
            if let Some(silent) = pm_command.install_silent() {
                print_runtime_header(render_options.show_header && !silent);
            }
            run_package_manager_command(cwd, pm_command).await
        }

        // Category B: JS Script Commands
        Commands::Create { args } => commands::create::execute(cwd, &args, raw_subcommand).await,

        Commands::Migrate { args } => commands::migrate::execute(cwd, &args, invocation_dir).await,

        Commands::SyncVersions { args } => {
            commands::sync_versions::execute(cwd, &args, raw_subcommand).await
        }

        Commands::Config { args } => commands::config::execute(cwd, &args, raw_subcommand).await,

        Commands::Hooks { args } => commands::hooks::execute(cwd, &args, raw_subcommand).await,

        Commands::Staged { args } => commands::staged::execute(cwd, &args, raw_subcommand).await,

        Commands::Dotenv { args } => commands::dotenv::execute(cwd, &args, raw_subcommand).await,

        // Category C: Local CLI Delegation (forwarded to the local vite-plus CLI)
        Commands::Dev { args } => {
            maybe_print_runtime_header("dev", &args, render_options.show_header);
            commands::delegate::execute_app(cwd, "dev", &args, raw_subcommand, invocation_dir).await
        }

        Commands::Build { args } => {
            maybe_print_runtime_header("build", &args, render_options.show_header);
            commands::delegate::execute_app(cwd, "build", &args, raw_subcommand, invocation_dir)
                .await
        }

        Commands::Test { args } => {
            maybe_print_runtime_header("test", &args, render_options.show_header);
            commands::delegate::execute(cwd, "test", &args, raw_subcommand).await
        }

        Commands::Lint { args } => {
            maybe_print_runtime_header("lint", &args, render_options.show_header);
            if should_force_global_delegate("lint", &args) {
                commands::delegate::execute_global(cwd, "lint", &args, raw_subcommand).await
            } else {
                commands::delegate::execute(cwd, "lint", &args, raw_subcommand).await
            }
        }

        Commands::Fmt { args } => {
            maybe_print_runtime_header("fmt", &args, render_options.show_header);
            if should_force_global_delegate("fmt", &args) {
                commands::delegate::execute_global(cwd, "fmt", &args, raw_subcommand).await
            } else {
                commands::delegate::execute(cwd, "fmt", &args, raw_subcommand).await
            }
        }

        Commands::Check { args } => {
            maybe_print_runtime_header("check", &args, render_options.show_header);
            commands::delegate::execute(cwd, "check", &args, raw_subcommand).await
        }

        Commands::Pack { args } => {
            maybe_print_runtime_header("pack", &args, render_options.show_header);
            commands::delegate::execute_app(cwd, "pack", &args, raw_subcommand, invocation_dir)
                .await
        }

        Commands::Run { args } => {
            maybe_print_runtime_header("run", &args, render_options.show_header);
            commands::delegate::execute(cwd, "run", &args, raw_subcommand).await
        }

        Commands::Exec { args } => {
            maybe_print_runtime_header("exec", &args, render_options.show_header);
            commands::delegate::execute(cwd, "exec", &args, raw_subcommand).await
        }

        Commands::Preview { args } => {
            maybe_print_runtime_header("preview", &args, render_options.show_header);
            commands::delegate::execute_app(cwd, "preview", &args, raw_subcommand, invocation_dir)
                .await
        }

        Commands::Cache { args } => {
            maybe_print_runtime_header("cache", &args, render_options.show_header);
            commands::delegate::execute(cwd, "cache", &args, raw_subcommand).await
        }

        Commands::Toolchain { tools, json, global } => {
            commands::toolchain::execute(cwd, tools, json, global, raw_subcommand).await
        }

        Commands::Env(args) => commands::env::execute(cwd, args).await,

        // Self-Management
        Commands::Upgrade {
            version,
            tag,
            check,
            rollback,
            force,
            silent,
            registry,
            background_check,
        } => {
            commands::upgrade::execute(commands::upgrade::UpgradeOptions {
                version,
                tag,
                check,
                rollback,
                force,
                silent,
                registry,
                background_check,
            })
            .await
        }
        Commands::Implode { yes } => commands::implode::execute(yes),
    }
}

/// Create an exit status with the given code.
pub(crate) fn exit_status(code: i32) -> ExitStatus {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        ExitStatus::from_raw(code << 8)
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::ExitStatusExt;
        ExitStatus::from_raw(code as u32)
    }
}

fn print_runtime_header(show_header: bool) {
    if !show_header {
        return;
    }
    vp_shared::header::print_header();
}

fn maybe_print_runtime_header(command: &str, args: &[String], show_header: bool) {
    // Delegated help renders its own header from the project-local CLI. Normal commands do not,
    // so the global launcher prints it before resolving or downloading the managed runtime.
    let delegates_help = match command {
        "run" | "exec" | "cache" => {
            matches!(args, [arg] if matches!(arg.as_str(), "-h" | "--help"))
        }
        _ => help::has_help_flag_before_terminator(args),
    };
    if delegates_help || should_suppress_header_for_subcommand(command, args) {
        return;
    }
    print_runtime_header(show_header);
}

fn sanitize_subcommand_aliases_for_completion(cmd: &mut clap::Command) {
    for subcmd in cmd.get_subcommands_mut() {
        if subcmd.get_visible_aliases().next().is_some() {
            let aliases: Vec<String> = subcmd.get_all_aliases().map(str::to_string).collect();
            // Clear aliases and re-add them as hidden.
            *subcmd = std::mem::take(subcmd).alias(None::<&str>).aliases(aliases);
        }
        sanitize_subcommand_aliases_for_completion(subcmd);
    }
}

/// Build a completion command with hidden aliases so clap_complete's ID-based
/// deduplication preserves canonical names.
pub fn command_for_completion() -> clap::Command {
    let mut cmd = Args::command();
    sanitize_subcommand_aliases_for_completion(&mut cmd);
    cmd
}

/// Build the completion command for a request whose `-C` directory does not
/// exist. The task completer would list the tasks of the invocation directory,
/// where the completed command never runs, so it offers none.
pub fn command_for_completion_without_tasks() -> clap::Command {
    command_for_completion().mut_subcommand("run", |run| {
        run.mut_arg("args", |args| args.add(ArgValueCompleter::new(no_task_completions)))
    })
}

fn no_task_completions(_current: &OsStr) -> Vec<clap_complete::CompletionCandidate> {
    Vec::new()
}

/// Build a clap Command with custom help formatting matching the JS CLI output.
pub fn command_with_help() -> clap::Command {
    command_with_help_with_options(RenderOptions::default())
}

/// Build a clap Command with custom help formatting and rendering options.
pub fn command_with_help_with_options(render_options: RenderOptions) -> clap::Command {
    apply_custom_help(Args::command(), render_options)
}

/// Apply custom help formatting to a clap Command to match the JS CLI output.
fn apply_custom_help(cmd: clap::Command, render_options: RenderOptions) -> clap::Command {
    let after_help = help::render_help_doc(&help::top_level_help_doc());
    let options_heading = help::render_heading("Options");
    let header = if render_options.show_header && vp_shared::header::should_print_header() {
        vp_shared::header::vite_plus_header()
    } else {
        String::new()
    };
    let help_template = format!("{header}{{after-help}}\n{options_heading}\n{{options}}\n");

    cmd.after_help(after_help).help_template(help_template)
}

/// Parse CLI arguments from a custom args iterator with custom help formatting.
/// Returns `Err` with the clap error if parsing fails (e.g., unknown command).
pub fn try_parse_args_from(
    args: impl IntoIterator<Item = String>,
) -> Result<Args, clap::error::Error> {
    try_parse_args_from_with_options(args, RenderOptions::default())
}

/// Parse CLI arguments from a custom args iterator with rendering options.
/// Returns `Err` with the clap error if parsing fails (e.g., unknown command).
pub fn try_parse_args_from_with_options(
    args: impl IntoIterator<Item = String>,
    render_options: RenderOptions,
) -> Result<Args, clap::error::Error> {
    let cmd = apply_custom_help(Args::command(), render_options);
    let argv: Vec<_> = args.into_iter().collect();
    let matches = cmd.try_get_matches_from(&argv)?;
    let mut parsed = Args::from_arg_matches(&matches)?;
    if let Some(Commands::Dev { args } | Commands::Build { args }) = &mut parsed.command {
        vp_shared::restore_leading_arg_separator(&argv, args);
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::{
        Commands, display_node_version, has_flag_before_terminator, is_same_node_version,
        raw_subcommand, should_force_global_delegate, should_suppress_header_for_subcommand,
        try_parse_args_from,
    };

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_string()).collect()
    }

    #[test]
    fn command_for_completion_preserves_canonical_subcommands() {
        let mut cmd = super::command_for_completion();
        for (parent, alias, name) in [
            (None, "i", "install"),
            (None, "up", "update"),
            (None, "rm", "remove"),
            (None, "un", "remove"),
            (None, "uninstall", "remove"),
            (Some("pm"), "ls", "list"),
        ] {
            let cmd = match parent {
                Some(name) => cmd.find_subcommand_mut(name).unwrap(),
                None => &mut cmd,
            };
            let candidates =
                clap_complete::engine::complete(cmd, vec!["vp".into(), "".into()], 1, None)
                    .unwrap();

            assert!(
                candidates.iter().any(|c| c.get_value() == name),
                "missing {name}: {candidates:?}"
            );
            assert!(
                !candidates.iter().any(|c| c.get_value() == alias),
                "alias {alias} should be hidden from candidates: {candidates:?}"
            );
            assert_eq!(cmd.find_subcommand(alias).unwrap().get_name(), name);
        }
    }

    #[test]
    fn list_remote_sort_completions_describe_both_directions() {
        let mut cmd = super::command_for_completion();
        let args = ["vp", "env", "list-remote", "--sort", ""].map(Into::into);
        let candidates = clap_complete::engine::complete(&mut cmd, args.into(), 4, None).unwrap();

        for (value, direction) in [("asc", "ascending"), ("desc", "descending")] {
            let candidate = candidates.iter().find(|c| c.get_value() == value).unwrap();
            assert!(candidate.get_help().is_some_and(|help| help.to_string().contains(direction)));
        }
    }

    #[test]
    fn raw_subcommand_is_the_token_as_written() {
        assert_eq!(raw_subcommand(&argv(&["vp", "fmt", "src/"])), Some("fmt"));
        assert_eq!(raw_subcommand(&argv(&["vp", "format", "src/"])), Some("format"));
    }

    #[test]
    fn raw_subcommand_skips_leading_flags() {
        assert_eq!(raw_subcommand(&argv(&["vp", "--silent", "install"])), Some("install"));
    }

    #[test]
    fn raw_subcommand_is_none_without_a_subcommand() {
        assert_eq!(raw_subcommand(&argv(&["vp"])), None);
        assert_eq!(raw_subcommand(&argv(&["vp", "--version"])), None);
    }

    #[test]
    fn upgrade_check_conflicts_with_rollback() {
        for [first, second] in [["--check", "--rollback"], ["--rollback", "--check"]] {
            let err = try_parse_args_from(argv(&["vp", "upgrade", first, second])).unwrap_err();
            assert_eq!(err.kind(), clap::error::ErrorKind::ArgumentConflict);
        }
    }

    #[test]
    fn parses_toolchain_global_flags() {
        for flag in ["--global", "-g"] {
            let parsed = try_parse_args_from(argv(&["vp", "toolchain", "vite", "--json", flag]))
                .expect("toolchain global flag should parse");
            let Some(Commands::Toolchain { tools, json, global }) = parsed.command else {
                panic!("expected toolchain command");
            };
            assert_eq!(tools, vec!["vite"]);
            assert!(json);
            assert!(global);
        }
    }

    #[test]
    fn parses_sync_versions_as_machine_readable_global_command() {
        let parsed = try_parse_args_from(argv(&["vp", "sync-versions", "--json"]))
            .expect("sync-versions should parse");
        let Some(Commands::SyncVersions { args }) = parsed.command else {
            panic!("expected sync-versions command");
        };
        assert_eq!(args, vec!["--json"]);
        assert!(Commands::SyncVersions { args }.is_quiet_or_machine_readable());
    }

    #[test]
    fn detects_global_update_node_version_mismatch() {
        assert!(is_same_node_version("21.0.0", "v21.0.0"));
        assert!(!is_same_node_version("21.0.0", "25.0.0"));
    }

    #[test]
    fn displays_node_versions_with_v_prefix() {
        assert_eq!(display_node_version("25.0.0"), "v25.0.0");
        assert_eq!(display_node_version("v25.0.0"), "v25.0.0");
    }

    #[test]
    fn detects_flag_before_option_terminator() {
        assert!(has_flag_before_terminator(
            &["--init".to_string(), "src/index.ts".to_string()],
            "--init"
        ));
    }

    #[test]
    fn ignores_flag_after_option_terminator() {
        assert!(!has_flag_before_terminator(
            &["src/index.ts".to_string(), "--".to_string(), "--init".to_string(),],
            "--init"
        ));
    }

    #[test]
    fn lint_init_forces_global_delegate() {
        assert!(should_force_global_delegate("lint", &["--init".to_string()]));
    }

    #[test]
    fn fmt_migrate_forces_global_delegate() {
        assert!(should_force_global_delegate("fmt", &["--migrate=prettier".to_string()]));
    }

    #[test]
    fn non_init_does_not_force_global_delegate() {
        assert!(!should_force_global_delegate("lint", &["src/index.ts".to_string()]));
        assert!(!should_force_global_delegate("fmt", &["--check".to_string()]));
    }

    #[test]
    fn lint_lsp_suppresses_header() {
        assert!(should_suppress_header_for_subcommand("lint", &["--lsp".to_string()]));
        assert!(should_suppress_header_for_subcommand(
            "lint",
            &["--fix".to_string(), "--lsp".to_string()]
        ));
    }

    #[test]
    fn lint_without_lsp_does_not_suppress_header() {
        assert!(!should_suppress_header_for_subcommand("lint", &[]));
        assert!(!should_suppress_header_for_subcommand("lint", &["src".to_string()]));
        assert!(!should_suppress_header_for_subcommand("lint", &["--fix".to_string()]));
    }

    #[test]
    fn lint_lsp_after_terminator_does_not_suppress_header() {
        assert!(!should_suppress_header_for_subcommand(
            "lint",
            &["--".to_string(), "--lsp".to_string()]
        ));
    }

    #[test]
    fn fmt_lsp_or_stdin_filepath_suppresses_header() {
        assert!(should_suppress_header_for_subcommand("fmt", &["--lsp".to_string()]));
        assert!(should_suppress_header_for_subcommand(
            "fmt",
            &["--stdin-filepath".to_string(), "foo.ts".to_string()]
        ));
        assert!(should_suppress_header_for_subcommand(
            "fmt",
            &["--stdin-filepath=foo.ts".to_string()]
        ));
    }

    #[test]
    fn fmt_without_lsp_or_stdin_does_not_suppress_header() {
        assert!(!should_suppress_header_for_subcommand("fmt", &[]));
        assert!(!should_suppress_header_for_subcommand("fmt", &["src".to_string()]));
        assert!(!should_suppress_header_for_subcommand("fmt", &["--check".to_string()]));
    }

    #[test]
    fn unknown_subcommand_does_not_suppress_header() {
        assert!(!should_suppress_header_for_subcommand("test", &["--lsp".to_string()]));
    }
}
