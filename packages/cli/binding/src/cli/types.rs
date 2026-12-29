use std::{ffi::OsStr, future::Future, path::PathBuf, pin::Pin, sync::Arc};

use clap::{Parser, Subcommand};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use vt::{Command, ExitStatus, config::user::UserCacheConfig, plan_request::SyntheticPlanRequest};
use vt_casefold::EnvName;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

/// Environment variables for a spawned command. Names compare by the platform's
/// rules (ASCII case-insensitive on Windows), the same as vite-task's session envs.
pub(crate) type EnvMap = FxHashMap<EnvName<Arc<OsStr>>, Arc<OsStr>>;

/// Resolved configuration from vite.config.ts
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct ResolvedUniversalViteConfig {
    #[serde(rename = "configFile")]
    pub(crate) config_file: Option<String>,
    pub(crate) lint: Option<serde_json::Value>,
    pub(crate) fmt: Option<serde_json::Value>,
    pub(crate) check: Option<serde_json::Value>,
    pub(crate) run: Option<serde_json::Value>,
}

/// Result type for resolved commands from JavaScript
#[derive(Debug, Clone)]
pub struct ResolveCommandResult {
    pub bin_path: Arc<OsStr>,
    pub envs: Vec<(String, String)>,
    pub skip_vitest_run_prefix: bool,
}

/// Built-in subcommands that resolve to a concrete tool (oxlint, vitest, vite, etc.)
#[derive(Debug, Clone, Subcommand)]
pub enum SynthesizableSubcommand {
    /// Lint code
    #[command(disable_help_flag = true)]
    Lint {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Format code
    #[command(disable_help_flag = true, visible_alias = "format")]
    Fmt {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Build for production
    #[command(disable_help_flag = true)]
    Build {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Run tests
    #[command(disable_help_flag = true)]
    Test {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Build library
    #[command(disable_help_flag = true)]
    Pack {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Run the development server
    #[command(disable_help_flag = true)]
    Dev {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Preview production build
    #[command(disable_help_flag = true)]
    Preview {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Build documentation
    #[command(disable_help_flag = true, hide = true)]
    Doc {
        #[clap(allow_hyphen_values = true, trailing_var_arg = true)]
        args: Vec<String>,
    },
    /// Run format, lint, and type checks
    Check {
        /// Run remaining checks even if an earlier check fails
        #[arg(long)]
        continue_on_error: bool,
        /// Auto-fix format and lint issues
        #[arg(long)]
        fix: bool,
        /// Auto-fix format and lint issues, including dangerous fixes and suggestions
        #[arg(long)]
        fix_dangerously: bool,
        /// Disable reporting on warnings, only errors are reported
        #[arg(long)]
        quiet: bool,
        /// Treat lint warnings as errors
        #[arg(long = "deny-warnings")]
        deny_warnings: bool,
        /// Skip format check
        #[arg(long = "no-fmt")]
        no_fmt: bool,
        /// Skip lint rules; type-check still runs when `lint.options.typeCheck` is true
        #[arg(long = "no-lint")]
        no_lint: bool,
        /// Do not exit with error when pattern is unmatched
        #[arg(long = "no-error-on-unmatched-pattern")]
        no_error_on_unmatched_pattern: bool,
        /// File paths to check (passed through to fmt and lint)
        #[arg(trailing_var_arg = true)]
        paths: Vec<String>,
    },
}

impl SynthesizableSubcommand {
    /// Whether the launcher can run this command in its own process: the
    /// command is one `node <entry> ...`, it needs no Node.js option, and `vp`
    /// has nothing left to do after it.
    pub(super) fn runs_in_launcher(&self) -> bool {
        match self {
            Self::Dev { .. }
            | Self::Preview { .. }
            | Self::Build { .. }
            | Self::Test { .. }
            | Self::Pack { .. } => true,
            // `vp lint` starts Node.js with an option. `vp lint --init` and
            // `vp fmt --init` filter the output and then update the Vite
            // config. `vp check` runs several tools.
            Self::Lint { .. } | Self::Fmt { .. } | Self::Check { .. } | Self::Doc { .. } => false,
        }
    }

    /// The app command that may select a target directory, when its arguments
    /// leave the selection to the CLI.
    pub(super) fn bare_app_command(&self) -> Option<&'static str> {
        let (command, args) = match self {
            Self::Dev { args } => ("dev", args),
            Self::Build { args } => ("build", args),
            Self::Preview { args } => ("preview", args),
            Self::Pack { args } => ("pack", args),
            _ => return None,
        };
        vp_app_target::is_bare_app_command(args).then_some(command)
    }
}

#[derive(Debug, clap::Args)]
pub struct ToolchainArgs {
    /// Tool or package names to show
    #[arg(value_name = "TOOLS")]
    pub tools: Vec<String>,

    /// Print the graph as JSON
    #[arg(long)]
    pub json: bool,

    /// Use the global Vite+ toolchain
    #[arg(short = 'g', long)]
    pub global: bool,
}

/// Top-level CLI argument parser for vite-plus.
#[derive(Debug, Parser)]
#[command(name = "vp", disable_help_subcommand = true)]
pub(super) enum CLIArgs {
    /// vite-task commands (run, cache)
    #[command(flatten)]
    ViteTask(Command),

    /// Built-in subcommands (lint, build, test, etc.)
    #[command(flatten)]
    Synthesizable(SynthesizableSubcommand),

    /// Package manager commands (install, add, remove, update, dedupe, …)
    #[command(flatten)]
    PackageManager(vp_pm_cli::PackageManagerCommand),

    /// Execute a command from local node_modules/.bin
    Exec(crate::exec::ExecArgs),

    /// Show active Vite+ tools, versions, and relationships
    Toolchain(ToolchainArgs),
}

/// Type alias for boxed async resolver function
/// NOTE: Uses anyhow::Error to avoid NAPI type inference issues
pub type BoxedResolverFn = Box<
    dyn Fn(
        &AbsolutePath,
        &[String],
        &EnvMap,
    ) -> Pin<Box<dyn Future<Output = anyhow::Result<ResolveCommandResult>> + 'static>>,
>;

/// Vite config resolver, by default returning a JSON string for the requested context.
/// Uses Arc for cloning and Send + Sync for use in UserConfigLoader
pub type ViteConfigResolverFn<T = String, R = String> = Arc<
    dyn Fn(T) -> Pin<Box<dyn Future<Output = anyhow::Result<R>> + Send + 'static>> + Send + Sync,
>;

/// CLI options containing JavaScript resolver functions (using boxed futures for simplicity)
pub struct CliOptions {
    pub node_exec_path: Arc<OsStr>,
    /// When set, the commands that [`SynthesizableSubcommand::runs_in_launcher`]
    /// selects return [`Outcome::InProcess`] and start no process, so the
    /// launcher can run the tool in its own process.
    pub in_process: bool,
    /// The shell directory used to make dev suggestions copyable.
    pub invocation_dir: Option<PathBuf>,
    pub lint: BoxedResolverFn,
    pub fmt: BoxedResolverFn,
    pub vite: BoxedResolverFn,
    pub test: BoxedResolverFn,
    pub pack: BoxedResolverFn,
    pub doc: BoxedResolverFn,
    pub toolchain_manifest_path: String,
    pub vite_plus_package_path: String,
    pub resolve_check_config: ViteConfigResolverFn<crate::JsCheckConfigContext>,
    pub share_nearest_config: ViteConfigResolverFn<crate::JsNearestConfigContext, ()>,
    pub resolve_universal_vite_config: ViteConfigResolverFn,
    /// Host Node.js version (`process.version`), used for the package-manager
    /// lifecycle env user agent.
    pub node_version: Option<String>,
}

/// A command that the launcher runs in its own process. The entry point is a
/// JavaScript file for the launcher's Node.js.
#[derive(Debug)]
pub struct InProcessCommand {
    pub entry: Str,
    /// The arguments after the entry point.
    pub args: Vec<Str>,
    pub cwd: AbsolutePathBuf,
    /// Environment variables that differ from the launcher's environment.
    pub env: Vec<(Str, Str)>,
    /// Let pipe writes queue, so that a slow reader cannot stall a server. A
    /// command that exits after it reports an error would lose queued output.
    pub queue_output: bool,
    pub note: Option<Str>,
}

/// What a command did: it ran and exited, or it is for the launcher to run.
#[derive(Debug)]
pub enum Outcome {
    Exit(ExitStatus),
    InProcess(InProcessCommand),
}

/// A resolved subcommand ready for execution.
pub(super) struct ResolvedSubcommand {
    pub(super) program: Arc<OsStr>,
    pub(super) args: Arc<[Str]>,
    pub(super) cache_config: UserCacheConfig,
    pub(super) envs: Arc<EnvMap>,
}

impl ResolvedSubcommand {
    pub(super) fn into_synthetic_plan_request(self) -> SyntheticPlanRequest {
        SyntheticPlanRequest {
            program: self.program,
            args: self.args,
            cache_config: self.cache_config,
            envs: self.envs,
        }
    }
}

pub(crate) struct CapturedCommandOutput {
    pub(crate) status: ExitStatus,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

/// Convert a child's exit status to the vite-task `ExitStatus`, preserving
/// the `128 + signal` mapping. A `From` impl is blocked by the orphan rule:
/// both types are foreign here.
pub(crate) fn exit_status_from(status: std::process::ExitStatus) -> ExitStatus {
    ExitStatus(vp_shared::exit_code_from_status(status) as u8)
}

#[cfg(test)]
mod tests {
    use super::SynthesizableSubcommand as Subcommand;

    #[test]
    fn only_app_commands_select_a_target() {
        for (subcommand, expected) in [
            (Subcommand::Dev { args: vec![] }, Some("dev")),
            (Subcommand::Build { args: vec!["--".into()] }, Some("build")),
            (Subcommand::Preview { args: vec![] }, Some("preview")),
            (Subcommand::Pack { args: vec![] }, Some("pack")),
            (Subcommand::Build { args: vec!["--watch".into()] }, None),
            (Subcommand::Lint { args: vec![] }, None),
            (Subcommand::Test { args: vec![] }, None),
        ] {
            assert_eq!(subcommand.bare_app_command(), expected);
        }
    }

    /// The script note in `vp_cli_help` cannot depend on Vite Task, so it
    /// keeps its own copy of the task marker name.
    #[test]
    fn script_note_uses_the_vite_task_marker() {
        assert_eq!(vp_shared::env_vars::VP_RUN, vt::MARKER_ENV_NAME);
    }
}
