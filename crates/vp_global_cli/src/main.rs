//! Vite+ Global CLI
//!
//! A standalone Rust binary for the vite+ global CLI that can run without
//! pre-installed Node.js. Uses managed Node.js from `vp_js_runtime` for
//! package manager commands and JS script execution.

#![allow(
    clippy::allow_attributes,
    clippy::disallowed_macros,
    clippy::disallowed_methods,
    clippy::disallowed_types,
    clippy::print_stderr
)]

mod cli;
mod command_picker;
mod commands;
mod completion;
mod error;
mod help;
mod homebrew;
mod install_dirs;
mod js_executor;
mod self_setup;
mod shim;
mod upgrade_check;

use std::{
    env,
    io::Write,
    process::{ExitCode, ExitStatus},
};

use clap_complete::env::CompleteEnv;
use console::style;
use vp_cli_help::error::{
    extract_invalid_subcommand_details, extract_unknown_argument, format_command_args,
    has_pass_as_value_suggestion, move_flags_after_command, print_invalid_subcommand_error,
    print_subcommand_suggestion, print_unknown_argument_error,
};
use vp_shared::{exit_code_from_status, output};

pub use crate::cli::try_parse_args_from;
use crate::cli::{
    RenderOptions, command_for_completion, command_for_completion_without_tasks, raw_subcommand,
    run_command, try_parse_args_from_with_options,
};

/// Parse a leading `-C <dir>` / `-C=<dir>` / `-C<dir>` at the start of the
/// user arguments (argv without the binary name), mirroring clap's
/// short-option grammar (and bin.ts on the local path). Returns the
/// directory and how many tokens it consumed.
pub(crate) fn parse_leading_chdir(user_args: &[String]) -> Option<(String, usize)> {
    let first = user_args.first()?;
    if first == "-C" {
        return user_args.get(1).map(|dir| (dir.clone(), 2));
    }
    if let Some(rest) = first.strip_prefix("-C") {
        let dir = rest.strip_prefix('=').unwrap_or(rest);
        if !dir.is_empty() {
            return Some((dir.to_string(), 1));
        }
    }
    None
}

/// Apply `-C <dir>`: resolve against `cwd`, validate, and change the process
/// cwd. Returns the resolved cwd, or the user-facing error message (not
/// printed here: the completion peek must stay silent, and clap-path callers
/// wrap it in their error type).
///
/// This changes only the process cwd, never `PWD`. Mutating the environment is
/// unsound once the Tokio runtime has spawned threads, and it is unnecessary:
/// delegated children that read `process.env.PWD` get it set explicitly from
/// the resolved cwd at spawn time (see `js_executor` and the NAPI dispatch).
pub(crate) fn apply_chdir(
    cwd: &vt_path::AbsolutePath,
    dir: &str,
) -> Result<vt_path::AbsolutePathBuf, String> {
    let target = cwd.join(dir).clean();
    if !target.as_path().is_dir() {
        return Err(format!("directory not found: {dir}"));
    }
    if let Err(e) = std::env::set_current_dir(target.as_path()) {
        return Err(format!("Failed to change directory to {dir}: {e}"));
    }
    Ok(target)
}

/// Normalize CLI arguments:
/// - `vp list ...` / `vp ls ...` → `vp pm list ...`
/// - `vp rebuild ...` → `vp pm rebuild ...`
/// - `vp help [command] [args...]` → `vp [command] [args...]` with `--help`
/// - `vp node [args...]` → `vp env exec node [args...]`
fn normalize_args(args: Vec<String>) -> Vec<String> {
    let mut normalized = args;
    loop {
        let next = match normalized.get(1).map(String::as_str) {
            // `vp list ...` → `vp pm list ...`
            // `vp ls ...` → `vp pm list ...`
            Some("list" | "ls") => {
                let mut next = Vec::with_capacity(normalized.len() + 1);
                next.push(normalized[0].clone());
                next.push("pm".to_string());
                next.push("list".to_string());
                next.extend(normalized[2..].iter().cloned());
                next
            }
            // `vp rebuild ...` → `vp pm rebuild ...`
            Some("rebuild") => {
                let mut next = Vec::with_capacity(normalized.len() + 1);
                next.push(normalized[0].clone());
                next.push("pm".to_string());
                next.push("rebuild".to_string());
                next.extend(normalized[2..].iter().cloned());
                next
            }
            // `vp help` alone -> show main help
            Some("help") if normalized.len() == 2 => {
                vec![normalized[0].clone(), "--help".to_string()]
            }
            Some("help") if normalized.len() > 2 => {
                let mut next = Vec::with_capacity(normalized.len());
                next.push(normalized[0].clone());
                next.extend(normalized[2..].iter().cloned());
                if matches!(next[1].as_str(), "dev" | "build")
                    && let Some(index) = next[2..].iter().position(|arg| arg == "--")
                {
                    // Bare help renders before project discovery.
                    next.truncate(index + 2);
                }
                next.push("--help".to_string());
                next
            }
            // `vp pm --help <command>` → `vp pm <command> --help`
            // `vp env --help <command>` → `vp env <command> --help`
            Some("pm" | "env")
                if normalized.get(2).is_some_and(|arg| matches!(arg.as_str(), "-h" | "--help"))
                    && normalized.get(3).is_some_and(|arg| !arg.starts_with('-')) =>
            {
                let mut next = Vec::with_capacity(normalized.len());
                next.push(normalized[0].clone());
                next.push(normalized[1].clone());
                next.push(normalized[3].clone());
                next.push(normalized[2].clone());
                next.extend(normalized[4..].iter().cloned());
                next
            }
            // `vp node [args...]` → `vp env exec node [args...]`
            Some("node") => {
                let mut next = Vec::with_capacity(normalized.len() + 2);
                next.push(normalized[0].clone());
                next.push("env".to_string());
                next.push("exec".to_string());
                next.push("node".to_string());
                next.extend(normalized[2..].iter().cloned());
                next
            }
            // No transformation needed
            _ => return normalized,
        };

        normalized = next;
    }
}

fn nested_suggestion_command(
    raw_args: &[String],
    invalid_subcommand: &str,
    suggestion: &str,
) -> String {
    let Some(index) = raw_args.iter().position(|arg| arg == invalid_subcommand) else {
        return suggestion.to_owned();
    };

    let mut corrected = raw_args[..index].to_vec();
    corrected.push(suggestion.to_owned());
    corrected.join(" ")
}

fn is_affirmative_response(input: &str) -> bool {
    matches!(input.trim().to_ascii_lowercase().as_str(), "y" | "yes" | "ok" | "true" | "1")
}

/// Moves vite-task's package-selection flags after `run` when `vp run` accepts them there.
fn move_package_flags_after_run(
    raw_args: &[String],
    cwd: &vt_path::AbsolutePath,
) -> Option<Vec<String>> {
    use vt_workspace::package_filter::PackageQueryArgs;

    let run_flags = <PackageQueryArgs as clap::Args>::augment_args(clap::Command::new("run"));
    let cwd = std::sync::Arc::<vt_path::AbsolutePath>::from(cwd);
    move_flags_after_command(raw_args, "run", &run_flags, |matches| {
        // `vp run` checks combinations such as `-r` with `--filter` here, not in clap.
        <PackageQueryArgs as clap::FromArgMatches>::from_arg_matches(matches)
            .is_ok_and(|query| query.into_package_query(None, &cwd).is_ok())
    })
}

fn should_prompt_for_correction() -> bool {
    !vp_shared::is_ci_environment()
        && vp_shared::is_stdin_terminal()
        && vp_shared::is_stderr_terminal()
}

fn prompt_to_run_suggested_command(suggestion: &str) -> bool {
    if !should_prompt_for_correction() {
        return false;
    }

    eprintln!();
    let highlighted_suggestion =
        style(format!("`vp {suggestion}`")).for_stderr().blue().bright().to_string();
    eprint!("Do you want to run {highlighted_suggestion}? (y/N): ");
    if std::io::stderr().flush().is_err() {
        return false;
    }
    if env::var(vp_shared::env_vars::VP_EMIT_MILESTONES).as_deref() == Ok("1") {
        vt_pty_terminal_test_client::mark_milestone("text:suggested-command:ready");
    }

    let Some(input) = read_confirmation_input() else {
        return false;
    };

    is_affirmative_response(input.trim())
}

fn read_confirmation_input() -> Option<String> {
    let mut input = String::new();
    std::io::stdin().read_line(&mut input).ok()?;
    Some(input)
}

fn replace_top_level_typoed_subcommand(
    raw_args: &[String],
    invalid_subcommand: &str,
    suggestion: &str,
) -> Option<Vec<String>> {
    let index = raw_args.iter().position(|arg| !arg.starts_with('-'))?;
    if raw_args.get(index)? != invalid_subcommand {
        return None;
    }

    let mut corrected = raw_args.to_vec();
    corrected[index] = suggestion.to_owned();
    Some(corrected)
}

fn command_exit_code(result: Result<ExitStatus, error::Error>) -> ExitCode {
    match result {
        Ok(status) => {
            #[allow(clippy::cast_sign_loss, clippy::cast_possible_truncation)]
            let code = exit_code_from_status(status) as u8;
            ExitCode::from(code)
        }
        Err(error) => {
            if error.is_user_message() {
                output::raw_stderr(&format!("{error}"));
            } else {
                output::error(&format!("{error}"));
            }
            ExitCode::FAILURE
        }
    }
}

fn clap_error_to_exit_code(e: &clap::Error) -> ExitCode {
    #[allow(clippy::cast_sign_loss)]
    ExitCode::from(e.exit_code() as u8)
}

async fn run_corrected_args(
    cwd: vt_path::AbsolutePathBuf,
    raw_args: &[String],
    invocation_dir: Option<vt_path::AbsolutePathBuf>,
) -> ExitCode {
    let render_options = RenderOptions { show_header: false };
    let args_with_program: Vec<String> =
        std::iter::once("vp".to_string()).chain(raw_args.iter().cloned()).collect();
    // The subcommand as written, taken before `normalize_args` can rewrite it.
    let raw_subcommand = raw_subcommand(&args_with_program).map(str::to_owned);
    let normalized_args = normalize_args(args_with_program);
    let parsed = match try_parse_args_from_with_options(normalized_args, render_options) {
        Ok(args) => args.with_preview_separator(raw_args, raw_subcommand.as_deref()),
        Err(e) => {
            e.print().ok();
            return clap_error_to_exit_code(&e);
        }
    };

    let result =
        run_command(cwd, parsed, render_options, raw_subcommand.as_deref(), invocation_dir).await;
    command_exit_code(result)
}

fn dump_dirs_from_env_config() -> bool {
    if env::var_os(vp_shared::env_vars::VP_DUMP_DIRS).as_deref() != Some(std::ffi::OsStr::new("1"))
    {
        return false;
    }
    use vp_shared::env_vars::dump_dirs;
    let dirs = &vp_shared::EnvConfig::get().dirs;
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::LAYOUT,
        dirs.layout().as_str()
    ));
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::DATA,
        dirs.data.as_path().display()
    ));
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::BIN,
        dirs.bin.as_path().display()
    ));
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::CACHE,
        dirs.cache.as_path().display()
    ));
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::CONFIG,
        dirs.config.as_path().display()
    ));
    vp_shared::output::print_stdout_line(format_args!(
        "{}\t{}",
        dump_dirs::STATE,
        dirs.state.as_path().display()
    ));
    true
}

async fn is_homebrew_recovery_command(args: &[String]) -> bool {
    use cli::EnvSubcommands::{Doctor, Off, On};

    // A shim's arguments belong to the wrapped tool, even when they look like vp commands.
    let executable = args.first().and_then(|arg| std::path::Path::new(arg).file_name());
    if !executable.is_some_and(|name| name == "vp" || name == "vp.exe") {
        return false;
    }
    let args = match try_parse_args_from(args.iter().cloned()) {
        Ok(args) => args,
        Err(err) if err.kind() == clap::error::ErrorKind::ArgumentConflict => {
            use clap::error::{ContextKind, ContextValue};

            // Report the upgrade conflict without triggering first-use setup.
            let (Some(ContextValue::String(first)), Some(ContextValue::String(second))) =
                (err.get(ContextKind::InvalidArg), err.get(ContextKind::PriorArg))
            else {
                return false;
            };
            return matches!(
                (first.as_str(), second.as_str()),
                ("--check", "--rollback") | ("--rollback", "--check")
            );
        }
        Err(_) => return false,
    };
    if args.version {
        // A fresh Homebrew install relies on `vp --version` to run first-start setup.
        return args.command.is_none() && commands::version::prefers_system_node().await;
    }
    match args.command {
        Some(cli::Commands::Implode { .. } | cli::Commands::Upgrade { .. }) => true,
        Some(cli::Commands::Env(env)) => {
            matches!(env.command, Some(Doctor { .. } | On { .. } | Off { .. }))
        }
        _ => false,
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();

    // Inspect shim mode without clearing its environment markers: Homebrew
    // setup still needs them before the normal shim dispatch.
    let argv0 = args.first().map(|s| s.as_str()).unwrap_or("vp");
    let shim_tool = shim::peek_shim_tool(argv0);

    // Identify Vite+ to child tools independently of `npm_config_user_agent`,
    // which package managers replace with their own value.
    //
    // `vpr` and `vpx` are Vite+ entry points too. Ordinary tool shims (such as
    // `npm`/`npx`/`node`) only inherit an existing marker from their parent.
    //
    // SAFETY: `set_var` must run while the process is still single-threaded.
    // This runs before the async runtime (and its worker threads) are created.
    let agent = match shim_tool.as_deref() {
        Some("vpr") => Some(concat!("vp/", env!("CARGO_PKG_VERSION"), " command/run")),
        Some("vpx") => Some(concat!("vp/", env!("CARGO_PKG_VERSION"), " command/vpx")),
        // The command can still change in the picker or after a typo correction.
        // The dispatcher adds the canonical command to the child environment.
        None if env::var_os(vp_shared::env_vars::VP_SHIM_WRAPPER).is_none() => {
            Some(concat!("vp/", env!("CARGO_PKG_VERSION")))
        }
        _ => None,
    };
    if let Some(agent) = agent {
        unsafe {
            std::env::set_var(vp_shared::env_vars::VP_USER_AGENT, agent);
        }
    }

    tokio::runtime::Runtime::new().expect("failed to build tokio runtime").block_on(run())
}

async fn run() -> ExitCode {
    // Probe before tracing, directory resolution, or argument dispatch can emit output.
    if let Some(check) = env::var_os(vp_shared::env_vars::VP_SELF_SETUP_SUPPORT_CHECK) {
        for line in vp_setup::support::support_response(&check) {
            vp_shared::output::print_stdout_line(format_args!("{line}"));
        }
        return ExitCode::SUCCESS;
    }

    #[cfg(windows)]
    if let Some(code) = commands::implode::maybe_run_deferred_delete_helper(std::env::args_os()) {
        return ExitCode::from(code);
    }

    vp_shared::ensure_blocking_stdio();
    vp_shared::ensure_windows_pathext();
    vp_shared::set_user_agent_version(env!("CARGO_PKG_VERSION"));

    // Initialize tracing
    vp_shared::init_tracing();

    // Internal directory queries are also used by the local installer before deployment.
    if dump_dirs_from_env_config() {
        return ExitCode::SUCCESS;
    }

    let completion_enabled =
        env::var_os("VP_COMPLETE").is_some_and(|shell| !shell.is_empty() && shell != "0");
    if completion_enabled && let Some(code) = self_setup::complete_from_existing_install().await {
        return code;
    }

    let mut args: Vec<String> = std::env::args().collect();

    // Replace bash completion script to fix completion for items containing ':'
    if env::var_os("VP_COMPLETE").is_some_and(|shell| shell == "bash") && args.len() == 1 {
        vp_shared::output::print_stdout(format_args!(
            "{}",
            include_str!("../completion-register.bash")
        ));
        return ExitCode::SUCCESS;
    }

    // Handle shell completion
    // A completion request returns before the normal `-C` handling below runs, so apply
    // the target directory here too: cwd-sensitive completers (run tasks)
    // should suggest from <dir>, where the completed command will run.
    let completion_words = completion::request_words(
        &args,
        env::var("_CLAP_COMPLETE_INDEX").ok().and_then(|index| index.parse().ok()),
    );
    let mut completion_directory_valid = true;
    if completion_enabled
        && let Some(words) = &completion_words
        && let Some((dir, _)) = parse_leading_chdir(&words[1..])
        && let Ok(current) = vt_path::current_dir()
    {
        // Best-effort and silent: mid-typing values are often not (yet) dirs.
        completion_directory_valid = apply_chdir(&current, &dir).is_ok();
    }
    if completion_enabled && let Some(words) = &completion_words {
        // An enabled request always ends below, so normal commands never see this rewrite.
        completion::qualify_chdir_value(&mut args, words, &command_for_completion());
    }
    let completion_cwd = vt_path::current_dir().ok();
    if CompleteEnv::with_factory(|| {
        if !completion_directory_valid {
            return command_for_completion_without_tasks();
        }
        let root = command_for_completion();
        let Some(words) = &completion_words else {
            return root;
        };
        if completion::command_words(words).and_then(|words| words.first()).map(String::as_str)
            != Some("test")
        {
            return root;
        }
        let Ok(cwd) = vt_path::current_dir() else {
            return root;
        };
        let Ok(scripts) = js_executor::JsExecutor::new(None).resolve_project_scripts_dir(&cwd)
        else {
            return root;
        };
        completion::with_test_completion(root, words, cwd.as_path(), scripts.as_path())
    })
    .var("VP_COMPLETE")
    .try_complete(&args, completion_cwd.as_ref().map(|cwd| cwd.as_path()))
    .unwrap_or_else(|error| error.exit())
    {
        return ExitCode::SUCCESS;
    }

    // Completion requests must not trigger first-start installation or execute JavaScript.
    // Homebrew owns the executable independently of the user's npm payload. Diagnostics and
    // configured tool shims must remain available after interrupted CLI dependency setup.
    let homebrew = homebrew::owns_current_exe();
    let implicit_setup = [
        vp_shared::env_vars::VP_SELF_SETUP_SHELL,
        vp_shared::env_vars::VP_SELF_SETUP_REPLACE_EXISTING,
        "VP_COMPLETE",
    ]
    .iter()
    .all(|name| env::var_os(name).is_none());
    let recovery = homebrew
        && implicit_setup
        && [vp_shared::env_vars::VP_SHIM_TOOL, "VITE_PLUS_SHIM_TOOL"]
            .iter()
            .all(|name| env::var_os(name).is_none())
        && is_homebrew_recovery_command(&args).await;
    let configured_shim = homebrew
        && implicit_setup
        && commands::env::config::get_config_path().is_ok_and(|path| path.as_path().is_file())
        && args.first().and_then(|argv0| shim::peek_shim_tool(argv0)).is_some_and(|tool| {
            // These aliases can execute the JavaScript CLI package. Other shims resolve their
            // own runtime, package manager, or global package without that package.
            !matches!(tool.as_str(), "vpr" | "vpx")
        });
    if recovery || configured_shim {
        if let Err(error) = vp_shared::validate_vp_dir_env() {
            output::error(&error.to_string());
            return ExitCode::FAILURE;
        }
    } else {
        match self_setup::maybe_run().await {
            Ok(Some(code)) => return code,
            Ok(None) => {}
            Err(error) => {
                output::error(&error.to_string());
                return ExitCode::FAILURE;
            }
        }
    }

    // Check for shim mode (invoked as node, npm, or npx)
    let argv0 = args.first().map(|s| s.as_str()).unwrap_or("vp");
    tracing::debug!("argv0: {argv0}");

    if let Some(tool) = shim::detect_shim_tool(argv0) {
        // Shim mode - dispatch to the appropriate tool. stdout belongs to the
        // wrapped tool; route vp's own output to stderr.
        output::route_user_output_to_stderr();
        let exit_code = shim::dispatch(&tool, &args[1..], vp_shared::ToolPathEnv::from_env()).await;
        return ExitCode::from(exit_code as u8);
    }

    // Normal CLI mode - get current working directory
    let mut cwd = match vt_path::current_dir() {
        Ok(path) => path,
        Err(e) => {
            output::error(&format!("Failed to get current directory: {e}"));
            return ExitCode::FAILURE;
        }
    };

    // Consume a leading `-C <dir>` here, before anything inspects args or cwd,
    // so alias normalization, the command picker, and in-process helpers all
    // behave exactly as if vp had been started in <dir>. Setting the process
    // cwd (before any command logic runs) keeps `vt_path::current_dir()`
    // callers deep inside command implementations equivalent to the cd form.
    let mut invocation_dir = None;
    if let Some((dir, consumed)) = parse_leading_chdir(&args[1..]) {
        let target = match apply_chdir(&cwd, &dir) {
            Ok(target) => target,
            Err(message) => {
                output::raw_stderr(&message);
                return ExitCode::FAILURE;
            }
        };
        invocation_dir = Some(cwd);
        cwd = target;
        args.drain(1..=consumed);
    }

    if args.len() == 1 {
        match command_picker::pick_top_level_command_if_interactive(&cwd) {
            Ok(command_picker::TopLevelCommandPick::Selected(selection)) => {
                args.push(selection.command.to_string());
                if selection.append_help {
                    args.push("--help".to_string());
                }
            }
            Ok(command_picker::TopLevelCommandPick::Cancelled) => {
                return ExitCode::SUCCESS;
            }
            Ok(command_picker::TopLevelCommandPick::Skipped) => {}
            Err(err) => {
                tracing::debug!("Failed to run top-level command picker: {err}");
            }
        }
    }

    // Capture user args (excluding argv0) before normalization.
    let raw_args = args[1..].to_vec();
    // The subcommand as written, taken before `normalize_args` can rewrite it.
    let raw_subcommand = raw_subcommand(&args).map(str::to_owned);
    let explicit_help = raw_subcommand.as_deref() == Some("help");

    // Normalize arguments (list/ls aliases, help rewriting)
    let normalized_args = normalize_args(args);
    let normalized_raw_args = normalized_args.get(1..).map_or_else(Vec::new, |args| args.to_vec());

    // Print unified subcommand help for clap-managed commands before clap handles help output.
    if help::maybe_print_unified_clap_subcommand_help(&normalized_args, explicit_help) {
        return ExitCode::SUCCESS;
    }

    // Parse CLI arguments (using custom help formatting)
    let parse_result = try_parse_args_from(normalized_args)
        .map(|args| args.with_preview_separator(&raw_args, raw_subcommand.as_deref()));

    let should_run_upgrade_check =
        parse_result.as_ref().is_ok_and(upgrade_check::should_run_for_command);
    let spawned_upgrade_check =
        should_run_upgrade_check && upgrade_check::spawn_background_check_if_needed();

    let exit_code = match parse_result {
        Err(e) => {
            use clap::error::ErrorKind;

            // --help and --version are clap "errors" but should exit successfully.
            if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
                e.print().ok();
                ExitCode::SUCCESS
            } else if matches!(e.kind(), ErrorKind::InvalidSubcommand) {
                if let Some(details) = extract_invalid_subcommand_details(&e) {
                    let corrected_top_level_args =
                        details.suggestion.as_ref().and_then(|suggestion| {
                            replace_top_level_typoed_subcommand(
                                &raw_args,
                                &details.invalid_subcommand,
                                suggestion,
                            )
                        });

                    vp_shared::header::print_header();
                    print_invalid_subcommand_error(&details.invalid_subcommand);

                    if let Some(corrected_raw_args) = corrected_top_level_args {
                        let suggestion = details.suggestion.as_ref().expect("suggestion exists");
                        if prompt_to_run_suggested_command(suggestion) {
                            run_corrected_args(cwd, &corrected_raw_args, invocation_dir).await
                        } else {
                            clap_error_to_exit_code(&e)
                        }
                    } else {
                        if let Some(suggestion) = &details.suggestion {
                            let suggestion = nested_suggestion_command(
                                &normalized_raw_args,
                                &details.invalid_subcommand,
                                suggestion,
                            );
                            print_subcommand_suggestion(&suggestion);
                        }
                        clap_error_to_exit_code(&e)
                    }
                } else {
                    e.print().ok();
                    clap_error_to_exit_code(&e)
                }
            } else if matches!(e.kind(), ErrorKind::UnknownArgument) {
                if let Some(invalid_argument) = extract_unknown_argument(&e) {
                    vp_shared::header::print_header();
                    print_unknown_argument_error(
                        &invalid_argument,
                        has_pass_as_value_suggestion(&e),
                    );
                    // `-C` already changed `cwd` and left `raw_args`, so show it again.
                    let chdir = invocation_dir.is_some().then(|| cwd.as_path().to_string_lossy());
                    let correction = move_package_flags_after_run(&raw_args, &cwd).and_then(
                        |corrected_raw_args| {
                            let suggestion =
                                format_command_args(chdir.as_deref(), &corrected_raw_args)?;
                            Some((corrected_raw_args, suggestion))
                        },
                    );
                    match correction {
                        // Without a prompt, print the command, like the local CLI, so that
                        // a CI log shows how to fix the script.
                        Some((_, suggestion)) if !should_prompt_for_correction() => {
                            print_subcommand_suggestion(&suggestion);
                            clap_error_to_exit_code(&e)
                        }
                        Some((corrected_raw_args, suggestion))
                            if prompt_to_run_suggested_command(&suggestion) =>
                        {
                            run_corrected_args(cwd, &corrected_raw_args, invocation_dir).await
                        }
                        _ => clap_error_to_exit_code(&e),
                    }
                } else {
                    e.print().ok();
                    clap_error_to_exit_code(&e)
                }
            } else {
                e.print().ok();
                clap_error_to_exit_code(&e)
            }
        }
        Ok(args) => {
            let result = run_command(
                cwd,
                args,
                RenderOptions::default(),
                raw_subcommand.as_deref(),
                invocation_dir,
            )
            .await;
            command_exit_code(result)
        }
    };

    // A command never consumes a notice produced by the helper it just spawned.
    if should_run_upgrade_check && !spawned_upgrade_check {
        upgrade_check::display_cached_upgrade_notice();
    }

    exit_code
}

#[cfg(test)]
mod tests {
    use clap::error::ErrorKind;

    use super::{
        extract_unknown_argument, has_pass_as_value_suggestion, is_affirmative_response,
        is_homebrew_recovery_command, normalize_args, parse_leading_chdir,
        replace_top_level_typoed_subcommand, try_parse_args_from,
    };

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[tokio::test]
    async fn homebrew_recovery_commands_do_not_require_the_js_payload() {
        for args in [
            s(&["vp", "env", "doctor"]),
            s(&["vp", "-C", "project", "env", "doctor", "node"]),
            s(&["vp", "env", "off"]),
            s(&["vp", "env", "on", "pnpm"]),
            s(&["vp", "-Cproject", "implode", "--yes"]),
            s(&["vp", "-C=project", "upgrade", "--check"]),
            s(&["/brew/bin/vp", "upgrade", "--rollback"]),
            s(&["vp", "upgrade", "--check", "--rollback"]),
            s(&["vp", "-C", "project", "upgrade", "--rollback", "--check"]),
        ] {
            assert!(is_homebrew_recovery_command(&args).await, "{args:?}");
        }
        for args in [
            s(&["vp", "--help"]),
            s(&["vp", "env", "setup", "--refresh"]),
            s(&["vp", "fmt"]),
            s(&["vp", "--version", "upgrade"]),
            s(&["vp", "implode", "--unknown"]),
            s(&["vp", "upgrade", "--check", "--check"]),
            s(&["node", "upgrade", "--check", "--rollback"]),
            s(&["vp", "run", "upgrade", "--check"]),
            s(&["vpr", "upgrade", "--check"]),
            s(&["/brew/bin/vpx", "env", "doctor"]),
            s(&["node", "implode", "--yes"]),
        ] {
            assert!(!is_homebrew_recovery_command(&args).await, "{args:?}");
        }
    }

    #[tokio::test]
    async fn homebrew_version_skips_setup_only_with_saved_system_first_node() {
        use vp_pm_cli::{Config, ShimMode, save_config};

        vp_shared::EnvConfig::scoped_async(|_| async {
            let version = s(&["vp", "--version"]);
            assert!(!is_homebrew_recovery_command(&version).await);

            let mut config = Config::default();
            config.set_all_package_manager_shim_modes(ShimMode::SystemFirst);
            save_config(&config).await.unwrap();
            assert!(!is_homebrew_recovery_command(&version).await);

            config.node_shim_mode = ShimMode::SystemFirst;
            save_config(&config).await.unwrap();
            assert!(is_homebrew_recovery_command(&version).await);
            assert!(is_homebrew_recovery_command(&s(&["vp", "-C", "project", "-V"])).await);
            for args in [
                s(&["vp", "--version", "upgrade"]),
                s(&["vp", "run", "test", "--version"]),
                s(&["vpx", "--version"]),
                s(&["node", "-V"]),
            ] {
                assert!(!is_homebrew_recovery_command(&args).await, "{args:?}");
            }
        })
        .await;
    }

    #[test]
    fn normalize_args_rewrites_vp_node_to_env_exec_node() {
        let input = s(&["vp", "node", "script.js", "foo", "--flag"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "env", "exec", "node", "script.js", "foo", "--flag"]));
    }

    #[test]
    fn parse_leading_chdir_accepts_all_clap_short_forms() {
        // `main` consumes these before alias normalization and the picker, so
        // `vp -C dir node --version` normalizes like `cd dir && vp node ...`.
        assert_eq!(parse_leading_chdir(&s(&["-C", "apps/web", "dev"])), some_dir(2));
        assert_eq!(parse_leading_chdir(&s(&["-Capps/web", "dev"])), some_dir(1));
        assert_eq!(parse_leading_chdir(&s(&["-C=apps/web", "dev"])), some_dir(1));
        // Missing or empty value falls through to clap's own error.
        assert_eq!(parse_leading_chdir(&s(&["-C"])), None);
        assert_eq!(parse_leading_chdir(&s(&["-C="])), None);
        assert_eq!(parse_leading_chdir(&s(&["dev"])), None);
    }

    fn some_dir(consumed: usize) -> Option<(String, usize)> {
        Some(("apps/web".to_string(), consumed))
    }

    #[test]
    fn normalize_args_rewrites_bare_vp_node() {
        let input = s(&["vp", "node"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "env", "exec", "node"]));
    }

    #[test]
    fn normalize_args_rewrites_bare_vp_rebuild() {
        let input = s(&["vp", "rebuild"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "pm", "rebuild"]));
    }

    #[test]
    fn normalize_args_rewrites_vp_rebuild_with_args() {
        let input = s(&["vp", "rebuild", "--", "--update-binary"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "pm", "rebuild", "--", "--update-binary"]));
    }

    #[test]
    fn normalize_args_rewrites_vp_help_rebuild() {
        let input = s(&["vp", "help", "rebuild"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "pm", "rebuild", "--help"]));
    }

    #[test]
    fn normalize_args_rewrites_vp_help_node() {
        let input = s(&["vp", "help", "node"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "env", "exec", "node", "--help"]));
    }

    #[test]
    fn normalize_args_keeps_help_after_nested_path() {
        let input = s(&["vp", "help", "pm", "apprev-build"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "pm", "apprev-build", "--help"]));
    }

    #[test]
    fn normalize_args_truncates_vite_help_at_separator() {
        for command in ["dev", "build"] {
            let input = s(&["vp", "help", command, "--mode", "staging", "--", "--app", "web"]);
            assert_eq!(normalize_args(input), s(&["vp", command, "--mode", "staging", "--help"]));
        }
    }

    #[test]
    fn normalize_args_moves_pm_help_before_child_after_child() {
        let input = s(&["vp", "pm", "--help", "apprev-build"]);
        let normalized = normalize_args(input);
        assert_eq!(normalized, s(&["vp", "pm", "apprev-build", "--help"]));
    }

    #[test]
    fn unknown_argument_detected_without_pass_as_value_hint() {
        let error = try_parse_args_from(["vp".to_string(), "--cache".to_string()])
            .expect_err("Expected parse error");
        assert_eq!(error.kind(), ErrorKind::UnknownArgument);
        assert_eq!(extract_unknown_argument(&error).as_deref(), Some("--cache"));
        assert!(!has_pass_as_value_suggestion(&error));
    }

    #[test]
    fn unknown_argument_detected_with_pass_as_value_hint() {
        let error = try_parse_args_from([
            "vp".to_string(),
            "remove".to_string(),
            "--stream".to_string(),
            "foo".to_string(),
        ])
        .expect_err("Expected parse error");
        assert_eq!(error.kind(), ErrorKind::UnknownArgument);
        assert_eq!(extract_unknown_argument(&error).as_deref(), Some("--stream"));
        assert!(has_pass_as_value_suggestion(&error));
    }

    #[test]
    fn affirmative_response_detection() {
        assert!(is_affirmative_response("y"));
        assert!(is_affirmative_response("yes"));
        assert!(is_affirmative_response("Y"));
        assert!(!is_affirmative_response("Sure"));
        assert!(!is_affirmative_response("n"));
        assert!(!is_affirmative_response(""));
    }

    #[test]
    fn replace_top_level_typoed_subcommand_preserves_trailing_args() {
        let raw_args = vec!["fnt".to_string(), "--write".to_string(), "src".to_string()];
        let corrected = replace_top_level_typoed_subcommand(&raw_args, "fnt", "fmt")
            .expect("Expected typoed command to be replaced");
        assert_eq!(corrected, vec!["fmt".to_string(), "--write".to_string(), "src".to_string()]);
    }

    #[test]
    fn replace_top_level_typoed_subcommand_skips_nested_subcommands() {
        let raw_args = vec!["env".to_string(), "typo".to_string()];
        let corrected = replace_top_level_typoed_subcommand(&raw_args, "typo", "on");
        assert!(corrected.is_none());
    }
}
