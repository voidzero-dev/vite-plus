//! CLI types and logic for vite-plus using the new Session API from vite-task.
//!
//! This module contains all the CLI-related code.
//! It handles argument parsing, command dispatching, and orchestration of the task execution.

mod dev_note;
mod execution;
mod handler;
mod help;
mod lifecycle_env;
mod resolver;
mod types;

use std::{borrow::Cow, env, ffi::OsStr, sync::Arc};

use clap::{CommandFactory, Parser, Subcommand};
use cow_utils::CowUtils;
pub(crate) use execution::resolve_and_capture_output;
// Re-exports for lib.rs and check/mod.rs
pub use resolver::SubcommandResolver;
pub use types::{
    BoxedResolverFn, CliOptions, InProcessCommand, Outcome, ResolveCommandResult,
    SynthesizableSubcommand, ToolchainArgs, ViteConfigResolverFn,
};
pub(crate) use types::{CapturedCommandOutput, EnvMap};
use vp_app_target::AppTarget;
use vp_cli_help::script_note;
use vp_error::Error;
pub use vp_shared::init_tracing;
use vp_shared::{PrependOptions, env_vars, prepend_tools_to_path_env};
use vt::{ExitStatus, Session, SessionConfig};
use vt_casefold::EnvName;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use self::{
    execution::{FilterStream, resolve_and_execute, resolve_and_execute_with_filter},
    handler::{VitePlusCommandHandler, VitePlusConfigLoader},
    help::{
        handle_cli_parse_error, normalize_help_args, print_help, should_print_help,
        should_suppress_subcommand_stdout,
    },
    types::CLIArgs,
};

/// Resolve the public command name before loading user configuration.
#[napi_derive::napi]
pub fn canonical_cli_command(name: String) -> Option<String> {
    match name.as_str() {
        // bin.ts dispatches these directly, before the native parser runs.
        "create" | "migrate" | "sync-versions" | "config" | "hooks" | "staged" => Some(name),
        // Clap generates a fast check for canonical names, including flattened
        // commands. Only aliases and unknown names need the full metadata.
        _ if CLIArgs::has_subcommand(&name) => Some(name),
        _ if name.starts_with('-') => None,
        _ => CLIArgs::command().find_subcommand(&name).map(|cmd| cmd.get_name().to_owned()),
    }
}

/// Execute a synthesizable subcommand directly (not through vite-task Session).
/// No caching, no task graph, no dependency resolution.
async fn execute_direct_subcommand(
    mut subcommand: SynthesizableSubcommand,
    raw_args: &[String],
    raw_subcommand: Option<&str>,
    cwd: AbsolutePathBuf,
    options: Option<CliOptions>,
    explicit_chdir: bool,
) -> Result<Outcome, Error> {
    // Vite receives a leading `--` unchanged. Restore it before target
    // selection, so the selection sees the same arguments as the global CLI.
    if let SynthesizableSubcommand::Dev { args } | SynthesizableSubcommand::Build { args } =
        &mut subcommand
    {
        vp_shared::restore_leading_arg_separator(raw_args, args);
    }

    // A bare dev command gets a single note after selecting its package.
    // Other built-ins keep their script note in the invocation directory.
    let bare_command = subcommand.bare_app_command();
    let bare_dev = bare_command == Some("dev");
    if !bare_dev {
        script_note::print(raw_subcommand, &cwd);
    }

    // A bare app command at a workspace root resolves its target first
    // (defaultPackage, package listing); the command then runs as if invoked
    // in the resolved directory (rfcs/cwd-flag.md). An explicit `-C`,
    // including a directory that the global CLI already selected, skips this.
    let target = match bare_command.filter(|_| !explicit_chdir) {
        Some(command) => vp_app_target::resolve_app_target(command, &cwd)?,
        None => AppTarget::CurrentDir(None),
    };
    let (cwd, workspace_root_hint, retargeted) = match target {
        AppTarget::Exit(code) => return Ok(Outcome::Exit(ExitStatus(code))),
        AppTarget::Dir(dir) => (dir, None, true),
        AppTarget::CurrentDir(workspace_root) => (cwd, workspace_root, false),
    };
    let cwd = &cwd;
    // Older global CLIs pass an empty spelling after handling the note.
    let note = if bare_dev && raw_subcommand == Some("dev") {
        let invocation_dir = options.as_ref().and_then(|opts| opts.invocation_dir.as_deref());
        dev_note::resolve(cwd, invocation_dir)
    } else {
        None
    };

    // The resolver hands back the workspace root it already found whenever the
    // command runs in the unchanged cwd (never after a -C/elicitation
    // retarget), so it matches a fresh lookup here and saves the second walk.
    let workspace_root = match workspace_root_hint {
        Some(root) => root,
        None => vt_workspace::find_workspace_root(cwd)?.0,
    };
    let workspace_path: Arc<AbsolutePath> = workspace_root.path.into();

    let in_process_dev = options.as_ref().is_some_and(|options| options.in_process_dev);
    let resolver = if let Some(options) = options {
        SubcommandResolver::new(Arc::clone(&workspace_path)).with_cli_options(options)
    } else {
        SubcommandResolver::new(Arc::clone(&workspace_path))
    };

    let envs: Arc<EnvMap> = Arc::new({
        let mut envs: EnvMap = std::env::vars_os()
            .map(|(k, v)| (EnvName::new(Arc::from(k.as_os_str())), Arc::from(v.as_os_str())))
            .collect();
        // When elicitation retargeted the command, the tool runs with the
        // target as its working directory: keep the POSIX PWD consistent,
        // like a real `cd`. Untargeted runs keep the caller's PWD verbatim
        // (it may legitimately differ from cwd through shell symlinks).
        if cfg!(unix) && retargeted {
            envs.insert(
                EnvName::new(Arc::from(OsStr::new("PWD"))),
                Arc::from(cwd.as_path().as_os_str()),
            );
        }
        envs
    });
    let envs = envs_with_explicit_package_manager_path(cwd, envs).await?;

    let status = match subcommand {
        SynthesizableSubcommand::Check {
            continue_on_error,
            fix,
            fix_dangerously,
            quiet,
            deny_warnings,
            no_fmt,
            no_lint,
            no_error_on_unmatched_pattern,
            paths,
        } => {
            return crate::check::execute_check(
                &resolver,
                continue_on_error,
                fix,
                fix_dangerously,
                quiet,
                deny_warnings,
                no_fmt,
                no_lint,
                no_error_on_unmatched_pattern,
                paths,
                &envs,
                cwd,
            )
            .await
            .map(Outcome::Exit);
        }
        other => {
            if should_suppress_subcommand_stdout(&other) {
                resolve_and_execute_with_filter(
                    &resolver,
                    other,
                    &envs,
                    cwd,
                    FilterStream::Stdout,
                    |_| Cow::Borrowed(""),
                )
                .await?
            } else if matches!(&other, SynthesizableSubcommand::Fmt { .. }) {
                resolve_and_execute_with_filter(
                    &resolver,
                    other,
                    &envs,
                    cwd,
                    FilterStream::Stderr,
                    |s| s.cow_replace("oxfmt --init", "vp fmt --init"),
                )
                .await?
            } else {
                return resolve_and_execute(&resolver, other, &envs, cwd, in_process_dev, note)
                    .await;
            }
        }
    };

    Ok(Outcome::Exit(status))
}

fn try_prepend_to_env_path(
    envs: &Arc<EnvMap>,
    bin_prefix: &AbsolutePath,
) -> Result<Arc<EnvMap>, Error> {
    let current_path =
        vt::get_path_env(envs).map_or_else(Default::default, |path| path.to_os_string());
    let paths = if current_path.is_empty() {
        Vec::new()
    } else {
        env::split_paths(&current_path).collect::<Vec<_>>()
    };

    if paths.first().is_some_and(|path| path == bin_prefix.as_path()) {
        return Ok(Arc::clone(envs));
    }

    let new_path = env::join_paths(
        std::iter::once(bin_prefix.as_path().to_path_buf()).chain(paths.into_iter()),
    )
    .map_err(|error| Error::Anyhow(anyhow::Error::new(error)))?;

    let mut envs = EnvMap::clone(envs);
    // An existing PATH keeps its spelling (Windows commonly uses `Path`).
    envs.insert(EnvName::new(Arc::from(OsStr::new("PATH"))), Arc::from(new_path.as_os_str()));
    Ok(Arc::new(envs))
}

fn prepend_to_env_path(envs: &Arc<EnvMap>, bin_prefix: &AbsolutePath) -> Arc<EnvMap> {
    match try_prepend_to_env_path(envs, bin_prefix) {
        Ok(updated_envs) => updated_envs,
        Err(error) => {
            tracing::debug!(
                ?error,
                "failed to prepend managed package manager bin to direct command PATH"
            );
            Arc::clone(envs)
        }
    }
}

async fn envs_with_explicit_package_manager_path(
    cwd: &AbsolutePath,
    envs: Arc<EnvMap>,
) -> Result<Arc<EnvMap>, Error> {
    let Some(resolution) = (match vp_pm_cli::resolve_package_manager_from_package_json(cwd) {
        Ok(resolution) => resolution,
        Err(error) => {
            tracing::debug!(
                ?error,
                "failed to resolve explicit packageManager for direct command PATH setup"
            );
            return Ok(envs);
        }
    }) else {
        return Ok(envs);
    };

    let manager = match vp_pm_cli::managed_for_local_cli(
        cwd,
        resolution.package_manager_type,
        &resolution.version,
        resolution.hash.as_deref(),
    )
    .await
    {
        Ok(Some(manager)) => manager,
        // A system package manager is already on PATH.
        Ok(None) => return Ok(envs),
        // A missing package manager has other causes, such as no network or an
        // unknown version. The command still runs from PATH, so those causes
        // stay a debug log. An integrity failure is different. If vp hides it,
        // the user sees only "command not found" further down.
        Err(error) if error.is_integrity_failure() => return Err(error),
        Err(error) => {
            tracing::debug!(
                ?error,
                "failed to ensure managed package manager for direct command PATH setup"
            );
            return Ok(envs);
        }
    };

    Ok(prepend_to_env_path(&envs, &manager.get_bin_prefix()))
}

/// A system package manager is already on PATH. Moving its directory to the front would also
/// promote the other tools in it, such as a second `node`.
pub(crate) fn package_manager_prepend(pm: &vp_pm_cli::PackageManager) -> PrependOptions {
    PrependOptions { dedupe_anywhere: !pm.is_managed() }
}

/// Vite+ runtime and layout environment variables passed through to cached tasks
/// without fingerprinting.
///
/// Explicitly excludes runner-only and secret-bearing variables such as
/// `VP_REMOTE_CACHE*`, `VP_RUN*`, and one-shot handoff markers like
/// `VP_RAW_SUBCOMMAND` and `VP_DUMP_DIRS`.
///
/// Review this list whenever a variable is added to `vp_shared::env_vars`; see
/// the "Adding a new variable" section in that module's docs.
fn vp_untracked_env_vars() -> Vec<Str> {
    [
        env_vars::VP_HOME,
        env_vars::VP_BIN_DIR,
        env_vars::VP_DATA_DIR,
        env_vars::VP_CACHE_DIR,
        env_vars::VP_LOG,
        env_vars::VP_NODE_DIST_MIRROR,
        env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY,
        env_vars::VP_NODE_VERSION,
        env_vars::VP_SKIP_STATIC_CONFIG,
        env_vars::VP_PACKAGE_MANAGER,
        env_vars::VP_NPM_VERSION,
        env_vars::VP_PNPM_VERSION,
        env_vars::VP_YARN_VERSION,
        env_vars::VP_BUN_VERSION,
        env_vars::VP_NODE_MANAGER,
        env_vars::VP_PM_MANAGER,
        env_vars::VP_NPM_MANAGER,
        env_vars::VP_PNPM_MANAGER,
        env_vars::VP_YARN_MANAGER,
        env_vars::VP_BUN_MANAGER,
        env_vars::VP_ENV_FORBIDDEN,
        env_vars::VP_DEBUG_SHIM,
        env_vars::VP_SHELL,
        env_vars::VP_GLOBAL_CLI_JS_SCRIPTS_DIR,
        env_vars::VP_BYPASS,
        env_vars::VP_PATH_INJECTED_TOOLS,
        env_vars::VP_ACTIVE_NODE,
        env_vars::VP_EMIT_MILESTONES,
        env_vars::VP_CLI_BIN,
        env_vars::VP_CLI_LAUNCHER,
        env_vars::VP_GLOBAL_VERSION,
        env_vars::VP_USER_AGENT,
        env_vars::VP_DOWNLOAD_TIMEOUT,
        env_vars::VP_INSECURE_TLS,
        env_vars::VP_TRAMPOLINE_PATH,
        "VP_VERSION",
        "VP_NO_UPDATE_CHECK",
    ]
    .into_iter()
    .map(Str::from)
    .collect()
}

/// Execute a vite-task command (run, cache) through Session.
async fn execute_vite_task_command(
    command: vt::Command,
    cwd: AbsolutePathBuf,
    options: Option<CliOptions>,
) -> Result<ExitStatus, Error> {
    let (workspace_root, _) = vt_workspace::find_workspace_root(&cwd)?;
    let workspace_path: Arc<AbsolutePath> = workspace_root.path.into();

    let node_version = options.as_ref().and_then(|o| o.node_version.clone());

    let resolve_vite_config_fn = options
        .as_ref()
        .map(|o| Arc::clone(&o.resolve_universal_vite_config))
        .ok_or_else(|| {
            Error::Anyhow(anyhow::anyhow!(
                "resolve_universal_vite_config is required but not available"
            ))
        })?;

    let resolver = if let Some(options) = options {
        SubcommandResolver::new(Arc::clone(&workspace_path)).with_cli_options(options)
    } else {
        SubcommandResolver::new(Arc::clone(&workspace_path))
    };

    let mut command_handler = VitePlusCommandHandler::new(resolver);
    let mut config_loader = VitePlusConfigLoader::new(resolve_vite_config_fn);

    // Update PATH to include package manager bin directory BEFORE session init
    match vp_pm_cli::PackageManager::builder(&cwd).for_local_cli().build().await {
        Ok(pm) => {
            let bin_prefix = pm.get_bin_prefix();
            prepend_tools_to_path_env(&bin_prefix, &pm.bin_names(), package_manager_prepend(&pm))?;

            // Stamp the package-manager lifecycle env (`npm_execpath`,
            // `npm_config_user_agent`) like pnpm/npm/yarn would, so child
            // runners inside scripts can detect the package manager (#2317).
            // Session::init snapshots the process env, so this must also happen
            // before it.
            lifecycle_env::stamp_package_manager_lifecycle_env(&pm, node_version.as_deref());
        }
        Err(error) if error.is_integrity_failure() => return Err(error),
        Err(error) => {
            tracing::debug!(?error, "failed to resolve package manager for task PATH setup");
        }
    }

    let session = Session::init(SessionConfig {
        command_handler: &mut command_handler,
        user_config_loader: &mut config_loader,
        program_name: Str::from("vp"),
        extra_untracked_env: vp_untracked_env_vars(),
        remote_cache_tls: Arc::new(remote_cache_tls),
    })?;

    // Main execution (consumes session). vite-task prints any errors itself
    // and returns only an exit status.
    let status = session.main(command).await;

    Ok(status)
}

/// Remote cache requests trust the same certificates as vp's other requests.
/// vt asks only when it creates its first remote cache client.
fn remote_cache_tls() -> vt::remote_cache::TlsConfig {
    // A CA variable or proxy that breaks vp's client usually breaks vt's client
    // too, and vt reports only that the build failed. vp's error names the
    // cause. vt calls this function once, so the warning prints once.
    if let Err(err) = vp_shared::shared_http_client() {
        vp_shared::output::warn(&format!("remote cache: {err}"));
    }
    let tls = vp_shared::shared_tls_settings();
    let roots = match tls.roots {
        vp_shared::TlsRoots::System { extra } => vt::remote_cache::TlsRoots::System { extra },
        vp_shared::TlsRoots::Only(roots) => vt::remote_cache::TlsRoots::Only(roots),
    };
    vt::remote_cache::TlsConfig {
        roots,
        danger_accept_invalid_certs: tls.danger_accept_invalid_certs,
    }
}

fn execute_toolchain_command(
    args: ToolchainArgs,
    options: Option<&CliOptions>,
) -> Result<ExitStatus, Error> {
    if args.global {
        vp_shared::output::error("The `--global` option requires the global `vp` CLI");
        return Ok(ExitStatus(1));
    }

    let options = options.ok_or_else(|| {
        Error::Anyhow(anyhow::anyhow!("this CLI does not include toolchain metadata"))
    })?;
    let manifest_path = toolchain_manifest_path(options).ok_or_else(|| {
        Error::Anyhow(anyhow::anyhow!("the toolchain manifest path must be absolute"))
    })?;
    let manifest = vp_toolchain::load_manifest(&manifest_path).map_err(anyhow::Error::new)?;
    let version = vp_toolchain::root_version(&manifest).ok_or_else(|| {
        Error::Anyhow(anyhow::anyhow!("toolchain manifest does not contain vite-plus"))
    })?;
    let source = vp_toolchain::Source {
        scope: vp_toolchain::Scope::Local,
        path: options.vite_plus_package_path.clone().into(),
        vite_plus_version: version.into(),
    };
    let report = match vp_toolchain::build_report(&manifest, &args.tools, source) {
        Ok(report) => report,
        Err(vp_toolchain::ToolchainError::UnknownFilter(filter)) => {
            let message = format!("`{filter}` is not in the Vite+ toolchain");
            if args.json {
                vp_shared::output::raw_stderr(&format!("error: {message}"));
            } else {
                vp_shared::output::error(&message);
                vp_shared::output::raw_stderr(&format!(
                    "hint: run `vp why {filter}` to show project dependencies"
                ));
            }
            return Ok(ExitStatus(1));
        }
        Err(error) => return Err(anyhow::Error::new(error).into()),
    };

    let rendered = if args.json {
        vp_toolchain::render_json(&report).map_err(anyhow::Error::new)?
    } else {
        vp_toolchain::render(&report)
    };
    vp_shared::output::raw_inline(&rendered);
    Ok(ExitStatus::SUCCESS)
}

fn toolchain_manifest_path(options: &CliOptions) -> Option<AbsolutePathBuf> {
    AbsolutePathBuf::new(options.toolchain_manifest_path.clone().into())
}

fn print_toolchain_why_hint(options: Option<&CliOptions>, packages: &[String]) {
    let Some(manifest) = options
        .and_then(toolchain_manifest_path)
        .and_then(|path| vp_toolchain::load_manifest(&path).ok())
    else {
        return;
    };
    let Some(hint) = vp_toolchain::why_hint(&manifest, packages) else {
        return;
    };
    vp_shared::output::raw_stderr("");
    vp_shared::output::raw_stderr(&hint);
}

/// Main entry point for vite-plus CLI.
///
/// # Arguments
/// * `cwd` - Current working directory
/// * `options` - Optional CLI options with resolver functions
/// * `args` - Optional CLI arguments. If None, uses env::args(). This allows NAPI bindings
///            to pass process.argv.slice(2) to avoid including node binary and script path.
// Args can carry tokens or one-time passwords, so the span omits them.
#[tracing::instrument(skip(options, args))]
pub async fn main(
    cwd: AbsolutePathBuf,
    options: Option<CliOptions>,
    args: Option<Vec<String>>,
    explicit_chdir: bool,
) -> Result<Outcome, Error> {
    let raw_args: Vec<String> = args.unwrap_or_else(|| env::args().skip(1).collect());
    // The global CLI resolves aliases to their canonical names before
    // delegating, so prefer the original spelling it forwards. A direct local
    // invocation can use its first, still-unnormalized argument.
    let raw_subcommand =
        env::var(env_vars::VP_RAW_SUBCOMMAND).ok().or_else(|| raw_args.first().cloned());
    let args_vec = normalize_help_args(raw_args);
    if should_print_help(&args_vec) {
        print_help();
        return Ok(Outcome::Exit(ExitStatus::SUCCESS));
    }

    let args_with_program = std::iter::once("vp".to_string()).chain(args_vec.iter().cloned());
    let cli_args = match CLIArgs::try_parse_from(args_with_program) {
        Ok(args) => args,
        Err(err) => {
            // `bin.ts` already applied `-C` to `cwd` and removed it from `args_vec`.
            let chdir = explicit_chdir.then(|| cwd.as_path().to_string_lossy());
            return handle_cli_parse_error(err, &args_vec, &cwd, chdir.as_deref())
                .map(Outcome::Exit);
        }
    };

    match cli_args {
        CLIArgs::Synthesizable(mut subcmd) => {
            if let SynthesizableSubcommand::Preview { args } = &mut subcmd {
                vp_shared::restore_preview_separator(&args_vec, args, raw_subcommand.as_deref());
            }
            // Only built-ins can be mistaken for a package script.
            execute_direct_subcommand(
                subcmd,
                &args_vec,
                raw_subcommand.as_deref(),
                cwd,
                options,
                explicit_chdir,
            )
            .await
        }
        CLIArgs::ViteTask(command) => {
            execute_vite_task_command(command, cwd, options).await.map(Outcome::Exit)
        }
        CLIArgs::PackageManager(pm) => {
            execute_pm_command(pm, &cwd, options.as_ref()).await.map(Outcome::Exit)
        }
        CLIArgs::Exec(exec_args) => crate::exec::execute(exec_args, &cwd).await.map(Outcome::Exit),
        CLIArgs::Toolchain(args) => {
            execute_toolchain_command(args, options.as_ref()).map(Outcome::Exit)
        }
    }
}

/// Execute a package-manager command directly through `vp_pm_cli`,
/// bypassing the vite-task scheduler — PM operations don't need caching.
async fn execute_pm_command(
    command: vp_pm_cli::PackageManagerCommand,
    cwd: &AbsolutePath,
    options: Option<&CliOptions>,
) -> Result<ExitStatus, Error> {
    // Commands projected into the vite-plus-managed package store only work
    // in the global CLI. The local CLI has no such store, so refuse rather
    // than silently doing the wrong thing (mutating the project, dropping
    // `--node`, ignoring `--dry-run`, …).
    if command.is_managed_global() {
        return Err(Error::Anyhow(anyhow::anyhow!(
            "Global package operations (`-g`/`--global`) are only supported by the globally-installed `vp` CLI. See {} to install it, then run the same command via the global `vp` binary.",
            vp_shared::documentation_url("/guide/")
        )));
    }
    let result = match vp_pm_cli::dispatch_for_local_cli(cwd, command).await {
        Ok(result) => result,
        // Render `UserMessage` cleanly (no `error:` prefix) and exit non-zero —
        // matches the global CLI's `is_user_message()` branch in main.rs so the
        // friendly version-gate / usage errors look the same on both surfaces.
        Err(vp_pm_cli::Error::UserMessage(msg)) => {
            vp_shared::output::raw_stderr(&msg);
            return Ok(ExitStatus(1));
        }
        Err(e) => return Err(Error::Anyhow(anyhow::Error::new(e))),
    };
    if result.status.success()
        && let Some(packages) = result.why_hint_packages.as_deref()
    {
        print_toolchain_why_hint(options, packages);
    }
    Ok(types::exit_status_from(result.status))
}

#[cfg(test)]
mod tests {
    use std::{
        ffi::OsStr,
        fs,
        path::PathBuf,
        sync::Arc,
        time::{SystemTime, UNIX_EPOCH},
    };

    use vt::config::UserRunConfig;
    use vt_casefold::EnvName;
    use vt_path::AbsolutePathBuf;

    use super::{
        EnvMap, Error, canonical_cli_command, envs_with_explicit_package_manager_path,
        prepend_to_env_path,
    };

    #[test]
    fn identifies_js_commands_and_native_aliases_without_leaking_task_names() {
        for (input, expected) in [
            ("create", "create"),
            ("migrate", "migrate"),
            ("format", "fmt"),
            ("i", "install"),
            ("run", "run"),
        ] {
            assert_eq!(canonical_cli_command(input.into()).as_deref(), Some(expected));
        }
        assert_eq!(canonical_cli_command("private-task".into()), None);
    }

    fn envs_with_path(path: &std::ffi::OsStr) -> Arc<EnvMap> {
        Arc::new(EnvMap::from_iter([(
            EnvName::new(Arc::from(OsStr::new("PATH"))),
            Arc::from(path),
        )]))
    }

    #[test]
    fn prepends_package_manager_bin_to_env_path() {
        let cwd = std::env::current_dir().expect("current_dir should exist");
        let old_bin = cwd.join("old-bin");
        let pm_bin = AbsolutePathBuf::new(cwd.join("pm-bin")).expect("pm bin should be absolute");
        let original_path = std::env::join_paths([old_bin.as_path()]).expect("valid PATH");
        let envs = envs_with_path(original_path.as_os_str());

        let updated = prepend_to_env_path(&envs, &pm_bin);
        let path_value = vt::get_path_env(&updated).expect("PATH should exist");
        let paths = std::env::split_paths(path_value).collect::<Vec<_>>();

        assert_eq!(paths.first().map(std::path::PathBuf::as_path), Some(pm_bin.as_path()));
        assert_eq!(paths.get(1).map(std::path::PathBuf::as_path), Some(old_bin.as_path()));
    }

    #[test]
    fn does_not_duplicate_package_manager_bin_when_already_first() {
        let cwd = std::env::current_dir().expect("current_dir should exist");
        let pm_bin = AbsolutePathBuf::new(cwd.join("pm-bin")).expect("pm bin should be absolute");
        let original_path = std::env::join_paths([pm_bin.as_path()]).expect("valid PATH");
        let envs = envs_with_path(original_path.as_os_str());

        let updated = prepend_to_env_path(&envs, &pm_bin);
        let path_value = vt::get_path_env(&updated).expect("PATH should exist");
        let paths = std::env::split_paths(path_value).collect::<Vec<_>>();

        assert_eq!(paths, vec![pm_bin.as_path().to_path_buf()]);
    }

    #[test]
    fn creates_path_when_env_map_has_no_path() {
        let cwd = std::env::current_dir().expect("current_dir should exist");
        let pm_bin = AbsolutePathBuf::new(cwd.join("pm-bin")).expect("pm bin should be absolute");
        let envs = Arc::new(EnvMap::default());

        let updated = prepend_to_env_path(&envs, &pm_bin);
        let path_value = vt::get_path_env(&updated).expect("PATH should be created");
        let paths = std::env::split_paths(path_value).collect::<Vec<_>>();

        assert_eq!(paths, vec![pm_bin.as_path().to_path_buf()]);
    }

    #[test]
    fn preserves_path_key_casing_on_windows() {
        let cwd = std::env::current_dir().expect("current_dir should exist");
        let old_bin = cwd.join("old-bin");
        let pm_bin = AbsolutePathBuf::new(cwd.join("pm-bin")).expect("pm bin should be absolute");
        let original_path = std::env::join_paths([old_bin.as_path()]).expect("valid PATH");
        let key = if cfg!(windows) { "Path" } else { "PATH" };
        let envs = Arc::new(EnvMap::from_iter([(
            EnvName::new(Arc::from(OsStr::new(key))),
            Arc::from(original_path.as_os_str()),
        )]));

        let updated = prepend_to_env_path(&envs, &pm_bin);
        let [(path_key, path_value)] = updated.iter().collect::<Vec<_>>()[..] else {
            panic!("the existing PATH entry should be updated in place: {updated:?}");
        };
        assert_eq!(path_key.inner().as_ref(), OsStr::new(key));
        let paths = std::env::split_paths(path_value).collect::<Vec<_>>();

        assert_eq!(paths.first().map(std::path::PathBuf::as_path), Some(pm_bin.as_path()));
        assert_eq!(paths.get(1).map(std::path::PathBuf::as_path), Some(old_bin.as_path()));
    }

    #[tokio::test]
    async fn ignores_invalid_explicit_package_manager() {
        let suffix =
            SystemTime::now().duration_since(UNIX_EPOCH).expect("time should be valid").as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("vite-plus-invalid-pm-{suffix}"));
        fs::create_dir_all(&temp_dir).expect("temp dir should be created");
        fs::write(
            temp_dir.join("package.json"),
            r#"{"name":"fixture","packageManager":"unknown@1.0.0"}"#,
        )
        .expect("package.json should be written");
        let cwd = AbsolutePathBuf::new(temp_dir.clone()).expect("temp dir should be absolute");
        let original_path = std::env::join_paths([temp_dir.join("old-bin")]).expect("valid PATH");
        let envs = envs_with_path(original_path.as_os_str());

        let updated = envs_with_explicit_package_manager_path(&cwd, Arc::clone(&envs))
            .await
            .expect("package manager preflight errors should not fail direct commands");

        assert_eq!(vt::get_path_env(&updated), vt::get_path_env(&envs));
        fs::remove_dir_all(temp_dir).expect("temp dir should be removed");
    }

    #[tokio::test]
    async fn stops_when_the_pinned_package_manager_fails_its_integrity_check() {
        use httpmock::prelude::*;

        let suffix =
            SystemTime::now().duration_since(UNIX_EPOCH).expect("time should be valid").as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("vite-plus-bad-hash-{suffix}"));
        let vp_home = temp_dir.join("vp-home");
        fs::create_dir_all(&vp_home).expect("VP_HOME should be created");
        // A global install in managed mode lets the local CLI use its package managers.
        fs::write(vp_home.join("config.json"), "{}").expect("config should be written");

        let expected_hash = format!("sha512.{}", "0".repeat(128));
        fs::write(
            temp_dir.join("package.json"),
            format!(r#"{{"name":"fixture","packageManager":"yarn@4.17.1+{expected_hash}"}}"#),
        )
        .expect("package.json should be written");

        // A Yarn 2+ pin covers the CLI binary, verified when it is downloaded. Serve
        // the `@yarnpkg/cli-dist` tarball from a local registry so the check runs
        // offline; its CLI bytes cannot match the all-zeros pin, so the download must
        // fail and the error must reach the caller instead of a missing command.
        let server = MockServer::start();
        let tarball = cli_dist_tgz(b"console.log('yarn');\n");
        server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/-/cli-dist-4.17.1.tgz");
            then.status(200).body(tarball);
        });
        let registry = server.base_url();

        let cwd = AbsolutePathBuf::new(temp_dir.clone()).expect("temp dir should be absolute");
        let original_path = std::env::join_paths([temp_dir.join("old-bin")]).expect("valid PATH");
        let envs = envs_with_path(original_path.as_os_str());

        vp_shared::EnvConfig::with_vars_async(
            [
                (vp_shared::env_vars::VP_HOME, vp_home.as_os_str()),
                ("NPM_CONFIG_REGISTRY", std::ffi::OsStr::new(&registry)),
            ],
            |_| async {
                let result = envs_with_explicit_package_manager_path(&cwd, envs).await;

                assert!(
                    matches!(result, Err(Error::PackageManagerHashMismatch(_))),
                    "an integrity failure must reach the user instead of a missing command: {result:?}"
                );
                fs::remove_dir_all(temp_dir).expect("temp dir should be removed");
            },
        )
        .await;
    }

    /// Build an `@yarnpkg/cli-dist` style gzip tarball holding `package/bin/yarn.js`.
    fn cli_dist_tgz(yarn_js: &[u8]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(yarn_js.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append_data(&mut header, "package/bin/yarn.js", std::io::Cursor::new(yarn_js))
            .unwrap();
        let tar_data = builder.into_inner().unwrap();
        let mut gz = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz, flate2::Compression::default());
            std::io::Write::write_all(&mut encoder, &tar_data).unwrap();
            encoder.finish().unwrap();
        }
        gz
    }

    #[tokio::test]
    async fn ignores_lockfile_without_explicit_package_manager() {
        let suffix =
            SystemTime::now().duration_since(UNIX_EPOCH).expect("time should be valid").as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("vite-plus-no-pm-{suffix}"));
        fs::create_dir_all(&temp_dir).expect("temp dir should be created");
        fs::write(temp_dir.join("package.json"), r#"{"name":"fixture"}"#)
            .expect("package.json should be written");
        fs::write(temp_dir.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
            .expect("lockfile should be written");
        let cwd = AbsolutePathBuf::new(temp_dir.clone()).expect("temp dir should be absolute");
        let original_path = std::env::join_paths([temp_dir.join("old-bin")]).expect("valid PATH");
        let envs = envs_with_path(original_path.as_os_str());

        let updated = envs_with_explicit_package_manager_path(&cwd, Arc::clone(&envs))
            .await
            .expect("missing packageManager should not error");

        assert_eq!(vt::get_path_env(&updated), vt::get_path_env(&envs));
        assert_eq!(
            fs::read_to_string(temp_dir.join("package.json")).expect("package.json should exist"),
            r#"{"name":"fixture"}"#
        );
        fs::remove_dir_all(temp_dir).expect("temp dir should be removed");
    }

    #[test]
    fn run_config_types_in_sync() {
        // Remove \r for cross-platform consistency
        let ts_type = UserRunConfig::TS_TYPE.replace('\r', "");
        let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR not set");
        let run_config_path = PathBuf::from(manifest_dir).join("../src/run-config.ts");

        if std::env::var("VP_UPDATE_TASK_TYPES").as_deref() == Ok("1") {
            std::fs::write(&run_config_path, &ts_type).expect("Failed to write run-config.ts");
        } else {
            let current = std::fs::read_to_string(&run_config_path)
                .expect("Failed to read run-config.ts")
                .replace('\r', "");
            pretty_assertions::assert_eq!(
                current,
                ts_type,
                "run-config.ts is out of sync. Run `VP_UPDATE_TASK_TYPES=1 cargo test -p vite-plus-cli run_config_types_in_sync` to update."
            );
        }
    }
}
