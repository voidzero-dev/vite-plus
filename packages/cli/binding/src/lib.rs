//! NAPI binding layer for vite-plus CLI
//!
//! This module provides the bridge between JavaScript tool resolvers and the Rust core.
//! It uses NAPI-RS to create native Node.js bindings that allow JavaScript functions
//! to be called from Rust code.

#![allow(
    clippy::allow_attributes,
    clippy::disallowed_macros,
    clippy::disallowed_methods,
    clippy::disallowed_types,
    clippy::print_stderr,
    clippy::print_stdout
)]

#[cfg(feature = "rolldown")]
pub extern crate rolldown_binding;

// Script loader hooks for `vpx <script>`, exported under the `oxcNode` namespace. Like the
// modules below, only JavaScript calls them, so the test target sees them as dead code.
#[cfg(feature = "oxc-node")]
#[allow(dead_code)]
mod oxc_node;

mod check;
mod cli;
mod exec;
mod terminal_title;
// These modules export NAPI functions only called from JavaScript at runtime.
// allow(dead_code) suppresses warnings in the test target which doesn't link NAPI.
#[allow(dead_code)]
mod js_command_args;
#[allow(dead_code)]
mod migration;
#[allow(dead_code)]
mod package_manager;
#[allow(dead_code)]
mod utils;

use std::{collections::HashMap, error::Error as StdError, ffi::OsStr, fmt::Write as _, sync::Arc};

use napi::{anyhow, bindgen_prelude::*, threadsafe_function::ThreadsafeFunction};
use napi_derive::napi;
use vp_shared::env_vars;
use vt_casefold::EnvName;
use vt_path::current_dir;

use crate::cli::{
    BoxedResolverFn, CliOptions as ViteTaskCliOptions, ResolveCommandResult, ViteConfigResolverFn,
};

/// Module initialization - sets up tracing and panic hook
#[napi_derive::module_init]
#[allow(clippy::disallowed_macros)]
pub fn init() {
    vp_shared::ensure_blocking_stdio();
    vp_shared::ensure_windows_pathext();
    vp_shared::set_user_agent_version(env!("CARGO_PKG_VERSION"));
    crate::cli::init_tracing();

    // Install a Vite+ panic hook so panics are correctly attributed to Vite+.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        eprintln!("Vite+ panicked. This is a bug in Vite+, not your code.");
        default_hook(info);
        eprintln!(
            "\nPlease report this issue at: https://github.com/voidzero-dev/vite-plus/issues/new?template=bug_report.yml"
        );
    }));
}

/// Re-enable blocking stdio after Node.js has initialized its lazy standard streams.
#[napi]
pub fn ensure_blocking_stdio() {
    vp_shared::ensure_blocking_stdio();
}

/// Return a JSON object containing the requested fields, or null for runtime resolution.
#[napi]
pub fn read_literal_config(config_file: String, fields: Vec<String>) -> Option<String> {
    let path = vt_path::AbsolutePathBuf::new(config_file.into())?;
    if fields.is_empty() {
        return path.as_path().is_file().then(|| "{}".to_owned());
    }
    let fields: Vec<_> = fields.iter().map(String::as_str).collect();
    let config = vp_static_config::read_static_config(&path);
    Some(serde_json::Value::Object(config.select(&fields)?).to_string())
}

/// Configuration options passed from JavaScript to Rust.
#[napi(object, object_to_js = false)]
pub struct CliOptions {
    /// The current JavaScript runtime (`process.execPath`).
    pub node_exec_path: String,
    pub lint: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub fmt: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub vite: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub test: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub pack: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub doc: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    pub cwd: Option<String>,
    /// Whether `-C` or the global CLI's app target selection fixed the working directory.
    pub explicit_chdir: Option<bool>,
    /// Original shell directory for dev suggestions.
    pub invocation_dir: Option<String>,
    /// Return a `vp dev`, `vp preview`, `vp build`, `vp test`, or `vp pack`
    /// command in `RunResult.inProcessCommand` instead of starting it, so that
    /// the launcher runs the tool in its own process.
    pub in_process: Option<bool>,
    /// CLI arguments (should be process.argv.slice(2) from JavaScript)
    pub args: Option<Vec<String>>,
    /// Host Node.js version (`process.version`), used for the package-manager
    /// lifecycle env user agent.
    pub node_version: Option<String>,
    /// Generated toolchain manifest shipped with this vite-plus package.
    pub toolchain_manifest_path: String,
    /// Root directory of this vite-plus package.
    pub vite_plus_package_path: String,
    /// Read dynamic check settings without running Vite plugin hooks.
    pub resolve_check_config: Arc<ThreadsafeFunction<JsCheckConfigContext, Promise<String>>>,
    /// Evaluate the config that several tool runs of `vp check` read, and share it with them.
    pub share_nearest_config: Arc<ThreadsafeFunction<JsNearestConfigContext, Promise<()>>>,
    /// Resolve dynamic task settings through Vite.
    pub resolve_universal_vite_config: Arc<ThreadsafeFunction<String, Promise<String>>>,
}

/// The result of [`run`].
#[napi(object, object_from_js = false)]
pub struct RunResult {
    /// The exit code. It is 0 when `inProcessCommand` is set.
    pub exit_code: i32,
    /// The command for the launcher to run in its own process.
    pub in_process_command: Option<InProcessCommand>,
}

/// A `node <entry> ...` command that the launcher runs in its own process.
#[napi(object, object_from_js = false)]
pub struct InProcessCommand {
    /// The JavaScript entry point to import.
    pub entry: String,
    /// The arguments after the entry point.
    pub args: Vec<String>,
    /// The working directory.
    pub cwd: String,
    /// Environment variables that differ from the launcher's environment.
    pub env: HashMap<String, String>,
    /// Whether pipe writes queue instead of block. Only servers use this: a
    /// command that exits after it reports an error would lose queued output.
    pub queue_output: bool,
    /// Diagnostic to print before starting the tool.
    pub note: Option<String>,
}

impl From<cli::InProcessCommand> for InProcessCommand {
    fn from(command: cli::InProcessCommand) -> Self {
        Self {
            entry: command.entry.to_string(),
            args: command.args.iter().map(ToString::to_string).collect(),
            cwd: command.cwd.as_path().to_string_lossy().into_owned(),
            queue_output: command.queue_output,
            note: command.note.map(|note| note.to_string()),
            env: command
                .env
                .into_iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
        }
    }
}

/// Execution context after command dispatch selects the working directory.
#[napi(object, object_from_js = false)]
pub struct JsCommandContext {
    pub cwd: String,
    pub args: Vec<String>,
    /// Whether the command's environment sets `VP_USE_PROJECT_VITE=1`. A task
    /// can set it with a prefix, which is not in the environment of `vp run`.
    pub use_project_vite: bool,
}

#[napi(object, object_from_js = false)]
pub struct JsCheckConfigContext {
    pub cwd: String,
    pub no_fmt: bool,
}

/// The tool runs of `vp check` that start without `-c` and look up a config from `cwd`.
#[napi(object, object_from_js = false)]
pub struct JsNearestConfigContext {
    pub cwd: String,
    /// The config field that each run reads, `fmt` or `lint`, in the order of the runs.
    pub reads: Vec<String>,
    /// The environment that the tools get, without the variables that only one tool gets.
    pub envs: HashMap<String, String>,
}

/// Result returned by JavaScript resolver functions.
#[napi(object, object_to_js = false)]
pub struct JsCommandResolvedResult {
    pub bin_path: String,
    pub envs: HashMap<String, String>,
    pub skip_vitest_run_prefix: Option<bool>,
}

impl From<JsCommandResolvedResult> for ResolveCommandResult {
    fn from(value: JsCommandResolvedResult) -> Self {
        Self {
            bin_path: Arc::<OsStr>::from(OsStr::new(&value.bin_path).to_os_string()),
            envs: value.envs.into_iter().collect(),
            skip_vitest_run_prefix: value.skip_vitest_run_prefix.unwrap_or_default(),
        }
    }
}

/// Create a boxed resolver function from a ThreadsafeFunction
/// NOTE: Uses anyhow::Error to avoid NAPI type interference with vp_error::Error
fn create_resolver(
    tsf: Arc<ThreadsafeFunction<JsCommandContext, Promise<JsCommandResolvedResult>>>,
    error_message: &'static str,
) -> BoxedResolverFn {
    Box::new(move |cwd, args, envs| {
        let use_project_vite = envs
            .get(EnvName::from_ref(OsStr::new(env_vars::VP_USE_PROJECT_VITE)))
            .is_some_and(|value| value.as_ref() == OsStr::new("1"));
        let context = cwd
            .as_path()
            .to_str()
            .map(|cwd| JsCommandContext {
                cwd: cwd.to_string(),
                args: args.to_vec(),
                use_project_vite,
            })
            .ok_or_else(|| anyhow::anyhow!("command cwd is not valid UTF-8"));
        let tsf = tsf.clone();
        Box::pin(async move {
            let promise = tsf
                .call_async(Ok(context?))
                .await
                .map_err(|e| anyhow::anyhow!("{}: {}", error_message, e))?;

            let resolved =
                promise.await.map_err(|e| anyhow::anyhow!("{}: {}", error_message, e))?;

            Ok(resolved.into())
        })
    })
}

/// Create an Arc-wrapped vite config resolver function from a ThreadsafeFunction
fn create_vite_config_resolver<
    T: ToNapiValue + Send + 'static,
    R: FromNapiValue + Send + 'static,
>(
    tsf: Arc<ThreadsafeFunction<T, Promise<R>>>,
) -> ViteConfigResolverFn<T, R> {
    Arc::new(move |context| {
        let tsf = tsf.clone();
        Box::pin(async move {
            let promise: Promise<R> = tsf
                .call_async(Ok(context))
                .await
                .map_err(|e| anyhow::anyhow!("Failed to resolve vite config: {}", e))?;

            let resolved: R = promise
                .await
                .map_err(|e| anyhow::anyhow!("Failed to resolve vite config: {}", e))?;

            Ok(resolved)
        })
    })
}

fn format_error_message(error: &(dyn StdError + 'static)) -> String {
    let mut previous = error.to_string();
    let mut message = previous.clone();
    let mut source = error.source();

    while let Some(current) = source {
        let current_message = current.to_string();
        if current_message != previous {
            let _ = write!(message, "\n* {current_message}");
        }
        previous = current_message;
        source = current.source();
    }

    message
}

/// Main entry point for the CLI, called from JavaScript.
///
/// This is an async function that spawns a new thread for the non-Send async code
/// from vt, while allowing the NAPI async context to continue running
/// and process JavaScript callbacks (via ThreadsafeFunction).
#[napi]
pub async fn run(options: CliOptions) -> Result<RunResult> {
    // Use provided cwd or current directory
    let mut cwd = current_dir()?;
    if let Some(options_cwd) = options.cwd {
        cwd.push(options_cwd);
    }

    // Extract ThreadsafeFunctions (which are Send+Sync) to move to the worker thread
    let lint_tsf = options.lint;
    let fmt_tsf = options.fmt;
    let vite_tsf = options.vite;
    let test_tsf = options.test;
    let pack_tsf = options.pack;
    let doc_tsf = options.doc;
    let resolve_check_config_tsf = options.resolve_check_config;
    let share_nearest_config_tsf = options.share_nearest_config;
    let resolve_universal_vite_config_tsf = options.resolve_universal_vite_config;
    let args = options.args;
    let node_version = options.node_version;
    let explicit_chdir = options.explicit_chdir.unwrap_or(false);
    let in_process = options.in_process.unwrap_or(false);
    let invocation_dir = options.invocation_dir.map(Into::into);
    let toolchain_manifest_path = options.toolchain_manifest_path;
    let vite_plus_package_path = options.vite_plus_package_path;
    let node_exec_path = Arc::from(OsStr::new(&options.node_exec_path));

    // Create a channel to receive the result from the worker thread
    let (tx, rx) = tokio::sync::oneshot::channel();

    // Spawn a new thread for the non-Send async code
    // ThreadsafeFunction is designed to work across threads, so the resolver
    // callbacks will still be able to call back to JavaScript
    std::thread::spawn(move || {
        // Create the resolvers inside the thread (BoxedResolverFn is not Send)
        let cli_options = ViteTaskCliOptions {
            node_exec_path,
            lint: create_resolver(lint_tsf, "Failed to resolve lint command"),
            fmt: create_resolver(fmt_tsf, "Failed to resolve fmt command"),
            vite: create_resolver(vite_tsf, "Failed to resolve vite command"),
            test: create_resolver(test_tsf, "Failed to resolve test command"),
            pack: create_resolver(pack_tsf, "Failed to resolve pack command"),
            doc: create_resolver(doc_tsf, "Failed to resolve doc command"),
            toolchain_manifest_path,
            vite_plus_package_path,
            resolve_check_config: create_vite_config_resolver(resolve_check_config_tsf),
            share_nearest_config: create_vite_config_resolver(share_nearest_config_tsf),
            resolve_universal_vite_config: create_vite_config_resolver(
                resolve_universal_vite_config_tsf,
            ),
            node_version,
            in_process,
            invocation_dir,
        };

        // Create a new single-threaded runtime for non-Send futures
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("Failed to create runtime");

        // Run the CLI in a LocalSet to allow non-Send futures
        let local = tokio::task::LocalSet::new();
        let result = local.block_on(&rt, async {
            crate::cli::main(cwd, Some(cli_options), args, explicit_chdir).await
        });

        // Send the result back to the NAPI async context
        let _ = tx.send(result);
    });

    // Wait for the result from the worker thread
    let result = rx.await.map_err(|_| napi::Error::from_reason("Worker thread panicked"))?;

    tracing::debug!("Result: {result:?}");

    match result {
        Ok(cli::Outcome::Exit(status)) => {
            Ok(RunResult { exit_code: status.0.into(), in_process_command: None })
        }
        Ok(cli::Outcome::InProcess(command)) => {
            Ok(RunResult { exit_code: 0, in_process_command: Some(command.into()) })
        }
        Err(e) => {
            tracing::error!("Rust error: {:?}", e);
            Err(napi::Error::from_reason(format_error_message(&e)))
        }
    }
}

/// Resolved on-disk category roots from [`vp_shared::EnvConfig`].
#[napi(object)]
pub struct VpDirsJs {
    pub bin: String,
    pub data: String,
    pub cache: String,
    pub config: String,
    pub state: String,
}

/// Resolved on-disk category roots from [`vp_shared::EnvConfig`].
///
/// JavaScript must not read `VP_HOME` / `VP_*_DIR` / `XDG_*` itself;
/// this is the JS surface of the same `EnvConfig::get().dirs` Rust uses.
#[napi]
pub fn get_vp_dirs() -> VpDirsJs {
    let dirs = &vp_shared::EnvConfig::get().dirs;
    VpDirsJs {
        bin: dirs.bin.as_path().to_string_lossy().into_owned(),
        data: dirs.data.as_path().to_string_lossy().into_owned(),
        cache: dirs.cache.as_path().to_string_lossy().into_owned(),
        config: dirs.config.as_path().to_string_lossy().into_owned(),
        state: dirs.state.as_path().to_string_lossy().into_owned(),
    }
}

/// Render the Vite+ header using the Rust implementation.
#[napi]
pub fn vite_plus_header() -> String {
    vp_shared::header::vite_plus_header()
}

/// Whether the Vite+ banner should be emitted in the current environment.
///
/// Mirrors `vp_shared::header::should_print_header` so both CLIs apply
/// the same TTY + git-hook gating without duplicating the rules in JS.
#[napi]
pub fn should_print_vite_plus_header() -> bool {
    vp_shared::header::should_print_header()
}

/// Show the project of `directory` and `vp <args>` in the terminal title. Returns whether the
/// title changed.
#[napi]
#[must_use]
pub fn set_terminal_title(directory: String, args: Vec<String>) -> bool {
    vt_path::AbsolutePathBuf::new(directory.into())
        .is_some_and(|directory| terminal_title::set(&directory, &args))
}

/// Give the terminal the title back that it had before `setTerminalTitle` changed it.
#[napi]
pub fn restore_terminal_title() {
    vp_shared::terminal_title::restore();
}

/// Restore the terminal title when `signal` ("SIGINT" or "SIGTERM") ends the process, too. Call
/// this only while nothing listens for the signal, because this replaces the handler of Node.js.
#[napi]
pub fn restore_terminal_title_on_signal(signal: String) {
    vp_shared::terminal_title::restore_on_signal(&signal);
}

/// Whether a tip after `vp <command> <args>` can print. The rules for all optional
/// notes of both CLIs are in `vp_shared::OptionalNote`.
#[napi]
#[must_use]
pub fn should_print_tip(command: String, args: Vec<String>) -> bool {
    vp_shared::OptionalNote::Tip.should_print(vp_shared::requests_quiet_output(&command, &args))
}
