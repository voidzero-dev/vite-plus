//! Environment management commands.
//!
//! This module provides the `vp env` command for managing Node.js environments
//! through shim-based version management.

pub mod bin_config;
mod clean;
pub mod config;
mod current;
mod default;
mod doctor;
mod exec;
mod lifecycle;
mod list;
mod list_remote;
mod off;
mod on;
pub(crate) mod package_manager;
pub mod package_metadata;
mod pin;
pub(crate) mod setup;
mod spec;
mod unpin;
mod r#use;
mod which;

use std::{io, process::ExitStatus};

#[cfg(windows)]
pub(crate) use setup::{cleanup_legacy_windows_shim, get_trampoline_path, remove_or_rename_to_old};
pub(crate) use spec::EnvScope;
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::{
    cli::{EnvArgs, EnvSubcommands, exit_status},
    commands::shell::{Shell, detect_shell},
    error::Error,
};

/// Run `path --version` and return the version without a `v` prefix.
pub(crate) async fn read_tool_version(path: &AbsolutePath) -> Option<String> {
    let mut command = tokio::process::Command::new(path.as_path());
    parse_version(&vp_pm_cli::query_version(&mut command).await.ok()?)
}

/// Probe the executable in the directory where it will run. External version
/// managers can select a different Node.js for each working directory.
pub(crate) async fn system_node(cwd: &AbsolutePath) -> Option<(AbsolutePathBuf, String)> {
    let node = crate::shim::dispatch::find_tool_outside_vite_plus("node")?;
    let version = node_version(&node, cwd).await?;
    Some((node, version))
}

/// Download a managed Node.js version, printing a line only when it is not installed yet.
async fn ensure_node_installed(version: &str) -> Result<(), vp_js_runtime::Error> {
    let binary = vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, version)
        .get_binary_path();
    if !binary.as_path().exists() {
        vp_shared::output::raw_stderr(&format!("Installing Node.js v{version}..."));
        vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, version).await?;
    }
    Ok(())
}

/// Run `node --version` in `cwd` and return the version without a `v` prefix.
pub(crate) async fn node_version(node: &AbsolutePath, cwd: &AbsolutePath) -> Option<String> {
    let mut command = tokio::process::Command::new(node.as_path());
    parse_version(&vp_pm_cli::query_version(command.current_dir(cwd)).await.ok()?)
}

pub(super) fn parse_version(output: &std::process::Output) -> Option<String> {
    let version = std::str::from_utf8(&output.stdout).ok()?.trim();
    let version = version.strip_prefix('v').unwrap_or(version);
    (output.status.success() && !version.is_empty()).then(|| version.to_owned())
}

fn management_component(scope: EnvScope) -> String {
    match scope {
        EnvScope::All => "Node.js and package-manager management".into(),
        EnvScope::Node => "Node.js management".into(),
        EnvScope::PackageManagers => "Package-manager management".into(),
        EnvScope::PackageManager(package_manager) => format!("{package_manager} management"),
    }
}

fn print_env_header() {
    vp_shared::header::print_header();
}

#[deny(clippy::print_stdout)]
fn print_env_clean_tip() {
    vp_shared::output::print_and_flush(&mut io::stdout().lock(), "\n");
    vp_shared::output::note(
        "Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.",
    );
}

fn should_print_env_header(subcommand: &EnvSubcommands) -> bool {
    match subcommand {
        EnvSubcommands::Current { json, .. } => !json,
        EnvSubcommands::List { json, .. } => !json,
        EnvSubcommands::ListRemote { json, .. } => !json,
        // Keep these machine-consumable / passthrough commands header-free.
        EnvSubcommands::Use { .. } | EnvSubcommands::Exec { .. } => false,
        _ => true,
    }
}

fn should_print_env_clean_tip(subcommand: &EnvSubcommands) -> bool {
    // VP_ENV_FORBIDDEN=1 rejects `vp env clean`.
    if vp_shared::EnvConfig::get().env_forbidden {
        return false;
    }
    match subcommand {
        EnvSubcommands::List { json, .. } => !json,
        EnvSubcommands::ListRemote { json, .. } => !json,
        _ => false,
    }
}

/// Fail when `VP_ENV_FORBIDDEN=1` rejects `command`, which only applies to
/// managed Node.js or package managers.
///
/// A command calls this after its branches that only display or clear a
/// setting, so those forms still run.
///
/// # Errors
///
/// Returns [`Error::ManagedCommandForbidden`] when `VP_ENV_FORBIDDEN=1`.
fn ensure_managed_command_allowed(command: &str) -> Result<(), Error> {
    if vp_shared::EnvConfig::get().env_forbidden {
        return Err(Error::ManagedCommandForbidden { command: command.into() });
    }
    Ok(())
}

/// Execute the env command based on the provided arguments.
pub async fn execute(cwd: AbsolutePathBuf, args: EnvArgs) -> Result<ExitStatus, Error> {
    // Handle subcommands first
    if let Some(subcommand) = args.command {
        if should_print_env_header(&subcommand) {
            print_env_header();
        }
        let should_print_tip = should_print_env_clean_tip(&subcommand);

        let result = match subcommand {
            crate::cli::EnvSubcommands::Current { scope, json } => {
                current::execute(cwd, scope, json).await
            }
            crate::cli::EnvSubcommands::Print { scope } => print_env(cwd, scope).await,
            crate::cli::EnvSubcommands::Default { values, unset, no_install } => {
                default::execute(cwd, values, unset, no_install).await
            }
            crate::cli::EnvSubcommands::On { scope } => on::execute(scope).await,
            crate::cli::EnvSubcommands::Off { scope } => off::execute(scope).await,
            crate::cli::EnvSubcommands::Setup { refresh, env_only } => {
                setup::execute(refresh, env_only).await
            }
            crate::cli::EnvSubcommands::Doctor { scope } => doctor::execute(cwd, scope).await,
            crate::cli::EnvSubcommands::Which { tool } => which::execute(cwd, &tool).await,
            crate::cli::EnvSubcommands::Pin { specs, unpin, no_install, force, target } => {
                pin::execute(cwd, specs, unpin, no_install, force, target).await
            }
            crate::cli::EnvSubcommands::Unpin { scope, target } => {
                unpin::execute(cwd, scope, target).await
            }
            crate::cli::EnvSubcommands::List { scope, json } => {
                list::execute(cwd, scope, json).await
            }
            crate::cli::EnvSubcommands::ListRemote { scope, pattern, lts, all, json, sort } => {
                list_remote::execute(cwd, scope, pattern, lts, all, json, sort).await
            }
            crate::cli::EnvSubcommands::Exec { node, npm, package_manager, command } => {
                exec::execute(
                    &cwd,
                    node.as_deref(),
                    npm.as_deref(),
                    package_manager.as_deref(),
                    &command,
                )
                .await
            }
            crate::cli::EnvSubcommands::Uninstall { specs } => lifecycle::uninstall(specs).await,
            crate::cli::EnvSubcommands::Clean { scope } => clean::execute(cwd, scope).await,
            crate::cli::EnvSubcommands::Use {
                requests,
                unset,
                no_install,
                silent_if_unchanged,
            } => r#use::execute(cwd, requests, unset, no_install, silent_if_unchanged).await,
            crate::cli::EnvSubcommands::Install { requests } => {
                lifecycle::install(cwd, requests).await
            }
        };

        if matches!(&result, Ok(status) if status.success()) && should_print_tip {
            print_env_clean_tip();
        }

        return result;
    }

    // No subcommand provided - show unified help to match `vp env --help`.
    if !crate::help::print_unified_clap_help_for_path(&["env"]) {
        // Fallback to clap's built-in help printer if unified rendering fails.
        use clap::CommandFactory;
        vp_shared::header::print_header();
        crate::cli::Args::command()
            .find_subcommand("env")
            .unwrap()
            .clone()
            .disable_help_subcommand(true)
            .print_help()
            .ok();
    }
    Ok(ExitStatus::default())
}

/// Print shell snippet for setting environment (`vp env print`)
async fn print_env(cwd: AbsolutePathBuf, scope: Option<String>) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    let modes = config::load_config().await?;
    let mut bin_dirs = Vec::new();
    let mut managed_node = None;
    if scope.includes_node() {
        let (bin_dir, runtime) = resolve_node_bin_dir(&cwd, &modes).await?;
        bin_dirs.push(bin_dir.as_path().display().to_string());
        managed_node = runtime;
    }
    if scope.includes_package_managers() {
        let selected =
            package_manager::resolve_current_spec_in(&cwd, scope)?.filter(|resolution| {
                scope
                    .package_manager()
                    .is_none_or(|expected| expected == resolution.package_manager_type)
            });
        let selected_type = selected
            .as_ref()
            .map(|resolution| resolution.package_manager_type)
            .or_else(|| scope.package_manager());
        let system_tool = selected_type.and_then(|package_manager| {
            if modes.package_manager_shim_mode_for(package_manager) == config::ShimMode::SystemFirst
            {
                crate::shim::dispatch::find_system_tool(&package_manager.to_string())
            } else {
                None
            }
        });
        if let Some(tool) = &system_tool
            && let Some(bin_dir) = tool.parent()
        {
            bin_dirs.insert(0, bin_dir.as_path().display().to_string());
            // This directory can also contain `node`, so the selected Node.js goes before it.
            if let Some(runtime) = &managed_node {
                let path = std::env::join_paths(&bin_dirs)
                    .map_err(|error| Error::Other(error.to_string().into()))?;
                let mut env = vp_shared::ToolPathEnv::new(path, "");
                let npm = (selected_type == Some(vp_pm_cli::PackageManagerType::Npm))
                    .then_some(tool.as_absolute_path());
                crate::shim::dispatch::keep_selected_node_first(&mut env, runtime, npm, &cwd)?;
                bin_dirs = std::env::split_paths(env.path())
                    .map(|dir| dir.display().to_string())
                    .collect();
            }
        } else {
            let resolution = match scope.package_manager() {
                Some(vp_pm_cli::PackageManagerType::Npm) => {
                    package_manager::resolve_shim_for(&cwd, vp_pm_cli::PackageManagerType::Npm)
                        .await?
                }
                Some(package_manager) => Some(
                    package_manager::resolve_current_or_fallback_for(&cwd, package_manager).await?,
                ),
                None => package_manager::resolve_selection(&cwd, selected, None).await?,
            };
            if let Some(resolution) = resolution {
                let (install_dir, _, _) = vp_pm_cli::download_package_manager_for_cwd(
                    &cwd,
                    resolution.package_manager_type,
                    &resolution.version,
                    resolution.hash.as_deref(),
                )
                .await?;
                bin_dirs.insert(0, install_dir.join("bin").as_path().display().to_string());
            } else if selected_type == Some(vp_pm_cli::PackageManagerType::Npm)
                && !scope.includes_node()
            {
                // Unpinned npm shares Node's bin directory, including in the pm-only scope.
                // With the default `system`, the npm shim finds the npm of that Node.js.
                bin_dirs.push(
                    resolve_node_bin_dir(&cwd, &modes).await?.0.as_path().display().to_string(),
                );
            }
        }
    }
    if bin_dirs.is_empty() {
        return Err(Error::Other("no selected environment component could be resolved".into()));
    }
    let snippet = format_path_snippet(detect_shell(), &bin_dirs);

    // Print shell snippet
    vp_shared::output::print_stdout_line(format_args!(
        "# Add to your shell to use this environment for this session:"
    ));
    vp_shared::output::print_stdout_line(format_args!("{snippet}"));

    Ok(ExitStatus::default())
}

async fn resolve_node_bin_dir(
    cwd: &vt_path::AbsolutePath,
    config: &config::Config,
) -> Result<(AbsolutePathBuf, Option<vp_js_runtime::JsRuntime>), Error> {
    if config.node_shim_mode == config::ShimMode::SystemFirst
        && let Some(path) = crate::shim::dispatch::find_system_tool("node")
        && let Some(bin_dir) = path.parent()
    {
        return Ok((bin_dir.to_absolute_path_buf(), None));
    }
    if let Some(node) = config::select_default_system_node(config, cwd).await? {
        let bin_dir = crate::shim::system_node::node_directory(&node).unwrap_or_else(|error| {
            let directory = node.parent().unwrap_or(&node);
            let path = directory.as_path().display();
            vp_shared::output::warn(&format!(
                "Failed to create a link to node: {error}. All tools in {path} come before the Vite+ shims."
            ));
            directory.to_absolute_path_buf()
        });
        return Ok((bin_dir, None));
    }

    let resolution = config::resolve_version(cwd).await?;
    let runtime =
        vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, &resolution.version)
            .await?;
    Ok((runtime.get_bin_prefix(), Some(runtime)))
}

fn format_path_snippet(shell: Shell, bin_dirs: &[String]) -> String {
    match shell {
        Shell::Posix => format!(
            "export PATH=\"{}:$PATH\"",
            bin_dirs
                .iter()
                .map(|path| setup::escape_posix_double_quoted_string(path))
                .collect::<Vec<_>>()
                .join(":")
        ),
        Shell::Fish => format!(
            "set -gx PATH {} $PATH",
            bin_dirs
                .iter()
                .map(|path| format!("\"{}\"", setup::escape_fish_double_quoted_string(path)))
                .collect::<Vec<_>>()
                .join(" ")
        ),
        Shell::PowerShell => format!(
            "$env:PATH = '{};' + $env:PATH",
            bin_dirs
                .iter()
                .map(|path| setup::escape_powershell_single_quoted_string(path))
                .collect::<Vec<_>>()
                .join(";")
        ),
        Shell::Cmd => format!(
            "set \"PATH={};%PATH%\"",
            bin_dirs.iter().map(|path| path.replace('%', "%%")).collect::<Vec<_>>().join(";")
        ),
        Shell::NuShell => format!(
            "$env.PATH = ($env.PATH | prepend [{}])",
            bin_dirs
                .iter()
                .map(|path| format!("\"{}\"", setup::escape_nu_double_quoted_string(path)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fish_path_snippet_quotes_each_directory() {
        let snippet = format_path_snippet(
            Shell::Fish,
            &["/Users/Example User/node/bin".into(), "/tmp/pm/bin".into()],
        );

        assert_eq!(snippet, "set -gx PATH \"/Users/Example User/node/bin\" \"/tmp/pm/bin\" $PATH");
    }

    #[test]
    fn path_snippets_escape_shell_metacharacters() {
        assert_eq!(
            format_path_snippet(Shell::Posix, &[r#"/tmp/$USER `tick` \ dir"#.into()]),
            r#"export PATH="/tmp/\$USER \`tick\` \\ dir:$PATH""#
        );
        assert_eq!(
            format_path_snippet(Shell::PowerShell, &[r#"C:\A&B's"#.into()]),
            r#"$env:PATH = 'C:\A&B''s;' + $env:PATH"#
        );
        assert_eq!(
            format_path_snippet(Shell::Cmd, &[r#"C:\%literal%\A&B"#.into()]),
            r#"set "PATH=C:\%%literal%%\A&B;%PATH%""#
        );
        assert_eq!(
            format_path_snippet(Shell::NuShell, &[r#"C:\A "B""#.into()]),
            r#"$env.PATH = ($env.PATH | prepend ["C:\\A \"B\""])"#
        );
    }
}
