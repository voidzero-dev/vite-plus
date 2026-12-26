//! Doctor command implementation for environment diagnostics.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::{Path, PathBuf},
    process::ExitStatus,
    sync::atomic::{AtomicBool, Ordering},
};

use console::style;
use vp_js_runtime::{JsRuntime, JsRuntimeType::Node, NodeProvider};
use vp_pm_cli::{
    PackageManagerType::Npm, npm_config_env_name, package_manager_bin_path,
    resolve_package_manager_install_dir,
};
use vp_shared::{env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

use super::{
    config::{self, ShimMode, get_bin_dir, get_node_modules_dir, load_config, resolve_version},
    list::list_installed_versions,
    package_manager,
    package_metadata::PackageMetadata,
    setup::shim_filename,
    spec::EnvScope,
};
use crate::{
    commands::{
        global::LEGACY_PACKAGE_MANAGER_PACKAGES,
        shell::{
            ALL_SHELL_PROFILES, IDE_SHELL_PROFILES, ShellProfile, abbreviate_home_path,
            resolve_profile_path,
        },
    },
    error::Error,
    shim,
};

/// Result of checking profile files for env sourcing.
enum EnvSourcingStatus {
    /// Found in an IDE-relevant profile (e.g., .zshenv, .profile).
    IdeFound,
    /// Found only in an interactive shell profile (e.g., .bashrc, .zshrc).
    ShellOnly,
    /// Not found in any profile.
    NotFound,
}

/// Known version managers that might conflict
const KNOWN_VERSION_MANAGERS: &[(&str, &str)] = &[
    ("nvm", "NVM_DIR"),
    ("fnm", "FNM_DIR"),
    ("volta", "VOLTA_HOME"),
    ("asdf", "ASDF_DIR"),
    ("mise", "MISE_DIR"),
    ("n", "N_PREFIX"),
];

/// Column width for left-side keys in aligned output
const KEY_WIDTH: usize = 18;

// Warnings come from many checks that otherwise return nothing, so they are recorded as they print.
static HAS_WARNINGS: AtomicBool = AtomicBool::new(false);

/// Print a section header (bold, with blank line before).
fn print_section(name: &str) {
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout_line(format_args!("{}", style(&name).bold()));
}

/// Print an aligned key-value line with a status indicator.
///
/// `status` should be a styled string like `style("✓").green().to_string()`.
/// Use `" "` for informational lines with no status.
fn print_check(status: &str, key: &str, value: &str) {
    if status.trim().is_empty() {
        vp_shared::output::print_stdout_line(format_args!("    {key:<KEY_WIDTH$}{value}"));
    } else if key.trim().is_empty() {
        vp_shared::output::print_stdout_line(format_args!("  {status} {value}"));
    } else {
        vp_shared::output::print_stdout_line(format_args!("  {status} {key:<KEY_WIDTH$}{value}"));
    }
}

/// Print an aligned key-value line with a warning indicator, and record it for the summary.
fn print_warning(key: &str, value: &str) {
    HAS_WARNINGS.store(true, Ordering::Relaxed);
    print_check(&style(output::WARN_SIGN).yellow().to_string(), key, value);
}

fn print_package_manager_mode(key: &str, mode: ShimMode) {
    let mode = match mode {
        ShimMode::Managed => "managed mode",
        ShimMode::SystemFirst => "system-first mode",
    };
    print_check(&style(output::CHECK).green().to_string(), key, mode);
}

/// Print a continuation/hint line (dimmed).
fn print_hint(text: &str) {
    vp_shared::output::print_stdout_line(format_args!(
        "  {}",
        style(format!("note: {text}")).dim()
    ));
}

/// Abbreviate home directory to `~` for display.
fn abbreviate_home(path: &str) -> String {
    let home = std::env::var_os("HOME").and_then(|home| AbsolutePathBuf::new(home.into()));
    match (AbsolutePath::new(path), home) {
        (Some(path), Some(home)) => abbreviate_home_path(path, &home).to_string(),
        _ => path.to_string(),
    }
}

/// Execute the doctor command.
pub async fn execute(cwd: AbsolutePathBuf, scope: Option<String>) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    let mut has_errors = false;

    // Section: Installation
    vp_shared::output::print_stdout_line(format_args!("{}", style("Installation").bold()));
    if let Some(homebrew) = crate::homebrew::current() {
        print_check(" ", "CLI source", homebrew.source_label());
        print_check(" ", "CLI formula", &homebrew.formula);
        print_check(" ", "CLI binary", &abbreviate_home(&homebrew.binary.to_string()));
        if let Some(package) = crate::homebrew::user_package_dir()? {
            let display = abbreviate_home(&package.to_string());
            let problem =
                match crate::self_setup::package_complete(&homebrew.binary, &package).await {
                    Ok(true) => None,
                    Ok(false) => Some("incomplete"),
                    Err(_) => Some("could not verify"),
                };
            if let Some(problem) = problem {
                has_errors = true;
                print_check(
                    &style(output::CROSS).red().to_string(),
                    "CLI dependencies",
                    &format!("{display} {}", style(format!("({problem})")).red()),
                );
                print_hint("Run 'vp --help' to retry CLI dependency setup.");
            } else {
                print_check(
                    &style(output::CHECK).green().to_string(),
                    "CLI dependencies",
                    &display,
                );
            }
        }
    }
    has_errors |= !check_dirs().await;
    has_errors |= !check_shims(scope).await;

    // Section: Configuration
    print_section("Configuration");
    let shim_mode = check_shim_mode(scope).await;
    let config_readable = shim_mode.is_some();
    has_errors |= !config_readable;
    let (environment_config, system_node_path) = shim_mode.unwrap_or_default();

    // Check env sourcing: IDE-relevant profiles first, then all shell profiles
    let env_status = cfg!(not(windows)).then(check_env_sourcing);

    if scope.includes_node() {
        check_session_override();
    }
    if scope.includes_package_managers() {
        check_package_manager_session_override().await;
    }

    // Section: PATH
    print_section("PATH");
    has_errors |= !check_path(scope).await;

    // Section: Version Resolution
    let resolution = if scope.includes_node() {
        print_section("Node.js Resolution");
        let (ok, resolution) =
            check_current_resolution(&cwd, &environment_config, system_node_path, config_readable)
                .await;
        has_errors |= !ok;
        resolution
    } else {
        None
    };
    if scope.includes_package_managers() {
        print_section("Package Manager Resolution");
        has_errors |= !check_package_manager_resolution(&cwd, scope, &environment_config).await;
    }

    // Section: devEngines (conditional, see rfcs/dev-engines.md)
    check_dev_engines(&cwd, resolution.as_ref(), scope).await;

    // Section: Conflicts (conditional)
    // The default `system` can select the Node.js of another version manager.
    if !config::has_managed_system_default(&environment_config) {
        check_conflicts();
    }

    // Section: Global Packages (conditional)
    if scope.package_manager().is_none_or(|kind| kind == Npm) {
        check_npm_copies().await;
    }

    // Section: IDE Setup (conditional - when env not found in IDE-relevant profiles)
    match &env_status {
        Some(EnvSourcingStatus::IdeFound) | None => {} // All good, no guidance needed
        Some(EnvSourcingStatus::ShellOnly | EnvSourcingStatus::NotFound) => {
            // Show IDE setup guidance when env is not in IDE-relevant profiles
            print_ide_setup_guidance(&vp_shared::EnvConfig::get().dirs.config);
        }
    }

    // Summary
    vp_shared::output::print_stdout_line(format_args!(""));
    if has_errors {
        vp_shared::output::print_stdout_line(format_args!(
            "{}",
            style("\u{2717} Some issues found.").red().bold()
        ));
        Ok(super::exit_status(1))
    } else if HAS_WARNINGS.load(Ordering::Relaxed) {
        // Warnings describe setups that still work, so they keep the zero exit code.
        vp_shared::output::print_stdout_line(format_args!(
            "{}",
            style("\u{26A0} Some warnings found.").yellow().bold()
        ));
        Ok(ExitStatus::default())
    } else {
        vp_shared::output::print_stdout_line(format_args!(
            "{}",
            style("\u{2713} All checks passed").green().bold()
        ));
        Ok(ExitStatus::default())
    }
}

/// Report the five resolved category roots.
///
/// `vp env setup` creates `bin` and `config`, so they must exist. Vite+ creates
/// `data`, `cache`, and `state` when it first needs them. Report a missing lazy
/// directory as "not created yet", not as an error.
async fn check_dirs() -> bool {
    let dirs = &vp_shared::EnvConfig::get().dirs;
    let rows: [(&str, &AbsolutePathBuf, bool); 5] = [
        ("Bin dir", &dirs.bin, true),
        ("Data dir", &dirs.data, false),
        ("Cache dir", &dirs.cache, false),
        ("Config dir", &dirs.config, true),
        ("State dir", &dirs.state, false),
    ];

    let mut ok = true;
    for (label, dir, required) in rows {
        let display = abbreviate_home(&dir.as_path().display().to_string());
        if tokio::fs::try_exists(dir).await.unwrap_or(false) {
            print_check(&style(output::CHECK).green().to_string(), label, &display);
        } else if required {
            print_check(
                &style(output::CROSS).red().to_string(),
                label,
                &format!("{display} {}", style("(does not exist)").red()),
            );
            print_hint("Run 'vp env setup' to create the directory.");
            ok = false;
        } else {
            print_check(
                &style(output::CHECK).green().to_string(),
                label,
                &format!("{display} {}", style("(not created yet)").black().bright()),
            );
        }
    }
    ok
}

/// Check shim files in the bin directory. A missing bin directory is
/// already reported by [`check_dirs`].
fn selected_shim_tools(scope: EnvScope) -> Vec<&'static str> {
    match scope {
        EnvScope::All => crate::shim::DEFAULT_SHIM_TOOLS.to_vec(),
        EnvScope::Node => vec!["node"],
        EnvScope::PackageManagers | EnvScope::PackageManager(_) => crate::shim::DEFAULT_SHIM_TOOLS
            .iter()
            .copied()
            .filter(|tool| {
                vp_pm_cli::PackageManagerType::from_tool(tool).is_some_and(|kind| {
                    scope.package_manager().is_none_or(|selected| selected == kind)
                })
            })
            .collect(),
    }
}

async fn check_shims(scope: EnvScope) -> bool {
    let config = vp_shared::EnvConfig::get();
    let bin_dir = &config.dirs.bin;

    if !tokio::fs::try_exists(bin_dir).await.unwrap_or(false) {
        return false;
    }

    let settings = match load_config().await {
        Ok(settings) => settings,
        Err(_) => return false,
    };
    let mut missing = Vec::new();

    let tools = selected_shim_tools(scope);
    for tool in &tools {
        let shim_path = super::setup::shim_dir(&settings, tool).join(shim_filename(tool));
        if !tokio::fs::try_exists(&shim_path).await.unwrap_or(false) {
            missing.push(*tool);
        }
    }

    if missing.is_empty() {
        print_check(&style(output::CHECK).green().to_string(), "Shims", &tools.join(", "));
        true
    } else {
        print_check(
            &style(output::CROSS).red().to_string(),
            "Missing shims",
            &style(&missing.join(", ")).red().to_string(),
        );
        print_hint("Run 'vp env setup' to create missing shims.");
        false
    }
}

/// Check and display shim mode. Returns the mode and any found system node path,
/// or `None` when the config cannot be read.
async fn check_shim_mode(scope: EnvScope) -> Option<(config::Config, Option<AbsolutePathBuf>)> {
    let config = match load_config().await {
        Ok(c) => c,
        Err(_) => {
            print_check(&style(output::CROSS).red().to_string(), "Config", &unreadable_config());
            return None;
        }
    };

    let mut system_node_path = None;

    if scope.includes_node() {
        match config.node_shim_mode {
            ShimMode::Managed => {
                print_check(&style(output::CHECK).green().to_string(), "Node.js", "managed mode");
            }
            ShimMode::SystemFirst => {
                print_check(
                    &style(output::CHECK).green().to_string(),
                    "Node.js",
                    &style("system-first mode").blue().bright().to_string(),
                );

                // Check if system Node.js is available
                if let Some(system_node) = shim::find_system_tool("node") {
                    print_check(
                        " ",
                        "System Node.js",
                        &system_node.as_path().display().to_string(),
                    );
                    system_node_path = Some(system_node);
                } else {
                    print_warning(
                        "System Node.js",
                        &style("not found (will fall back to managed)").yellow().to_string(),
                    );
                }
            }
        }
    }
    if scope.includes_package_managers() {
        if let Some(package_manager) = scope.package_manager() {
            print_package_manager_mode(
                "Package manager",
                config.package_manager_shim_mode_for(package_manager),
            );
        } else {
            let modes = vp_pm_cli::PackageManagerType::ALL.map(|package_manager| {
                (package_manager, config.package_manager_shim_mode_for(package_manager))
            });
            let shared_mode = modes[0].1;
            if modes.iter().all(|(_, mode)| *mode == shared_mode) {
                print_package_manager_mode("Package manager", shared_mode);
            } else {
                for (package_manager, mode) in modes {
                    print_package_manager_mode(package_manager::title(package_manager), mode);
                }
            }
        }
    }

    Some((config, system_node_path))
}

fn unreadable_config() -> String {
    let path = config::get_config_path()
        .map(|path| abbreviate_home(&path.as_path().display().to_string()))
        .unwrap_or_default();
    style(format!("{path} (could not read)")).red().to_string()
}

async fn check_package_manager_session_override() {
    for kind in vp_pm_cli::PackageManagerType::ALL {
        let environment = package_manager::environment_version(kind);
        let session = config::read_session_package_manager(kind).await;
        if let Some(value) = environment.or(session) {
            print_check(" ", "PM session", &format!("{kind}@{value}"));
        }
    }
}

async fn check_package_manager_resolution(
    cwd: &AbsolutePathBuf,
    scope: EnvScope,
    config: &config::Config,
) -> bool {
    let selected_type = if let Some(kind) = scope.package_manager() {
        Some(kind)
    } else {
        match package_manager::resolve_declared_spec(cwd) {
            Ok(selected) => selected.map(|resolution| resolution.package_manager_type),
            Err(Error::Install(vp_error::Error::UnsupportedDeclaration(declaration))) => {
                print_check(" ", "Source", declaration.field);
                print_warning(
                    "Declared",
                    &format!("{} (not managed by Vite+)", declaration.declared),
                );
                return true;
            }
            Err(error) => {
                print_check(
                    &style(output::CROSS).red().to_string(),
                    "Package manager",
                    &error.to_string(),
                );
                return false;
            }
        }
    };
    let Some(selected_type) = selected_type else {
        print_check(" ", "Package manager", "not selected");
        return true;
    };

    if config.package_manager_shim_mode_for(selected_type) == ShimMode::SystemFirst
        && let Some(system_binary) = shim::find_system_tool(&selected_type.to_string())
    {
        let Some(version) = try_get_tool_version(&system_binary).await else {
            print_check(" ", "Source", "system PATH");
            print_check(
                &style(output::CROSS).red().to_string(),
                "PM binary",
                &style(format!("{} (could not execute)", system_binary.as_path().display()))
                    .red()
                    .to_string(),
            );
            return false;
        };
        print_check(" ", "Source", "system PATH");
        print_check(
            " ",
            "Version",
            &style(format!("{selected_type}@{version}")).green().bright().to_string(),
        );
        print_check(
            &style(output::CHECK).green().to_string(),
            "PM binary",
            &system_binary.as_path().display().to_string(),
        );
        return true;
    }

    let resolution = match scope.package_manager() {
        Some(kind) => package_manager::resolve_shim_for(cwd, kind).await,
        None => package_manager::resolve_current(cwd).await,
    };
    match resolution {
        Ok(Some(resolution)) => {
            print_check(" ", "Source", &resolution.source);
            print_check(
                " ",
                "Version",
                &style(format!("{}@{}", resolution.package_manager_type, resolution.version))
                    .green()
                    .bright()
                    .to_string(),
            );
            // Check only the install the shim selects for this workspace.
            let installed = resolve_package_manager_install_dir(
                resolution.package_manager_type,
                &resolution.version,
                resolution.hash.as_deref(),
            )
            .is_ok_and(|directory| {
                resolution
                    .package_manager_type
                    .bin_names()
                    .iter()
                    .all(|name| package_manager_bin_path(&directory, name).as_path().exists())
            });
            if installed {
                print_check(&style(output::CHECK).green().to_string(), "PM binaries", "installed");
            } else {
                print_warning("PM binaries", "not installed");
            }
            true
        }
        Ok(_) => {
            print_check(" ", "Package manager", "not selected");
            true
        }
        Err(error) => {
            print_check(
                &style(output::CROSS).red().to_string(),
                "Package manager",
                &error.to_string(),
            );
            false
        }
    }
}

/// Check profile files for env sourcing and classify where it was found.
///
/// Tries IDE-relevant profiles first, then falls back to all shell profiles.
/// Returns `EnvSourcingStatus` indicating where (if anywhere) the sourcing was found.
fn check_env_sourcing() -> EnvSourcingStatus {
    let config = vp_shared::EnvConfig::get();
    let env_dir = config.dirs.config.as_path();

    // First: check IDE-relevant profiles (login/environment files visible to GUI apps)
    if let Some(file) = check_profile_files(env_dir, IDE_SHELL_PROFILES) {
        print_check(
            &style(output::CHECK).green().to_string(),
            "IDE integration",
            &format!("env sourced in {file}"),
        );
        return EnvSourcingStatus::IdeFound;
    }

    // Second: check all shell profiles (interactive terminal sessions)
    if let Some(file) = check_profile_files(env_dir, ALL_SHELL_PROFILES) {
        print_warning(
            "IDE integration",
            &format!(
                "{} {}",
                style(format!("env sourced in {file}")).yellow(),
                style("(may not be visible to GUI apps)").dim(),
            ),
        );
        return EnvSourcingStatus::ShellOnly;
    }

    EnvSourcingStatus::NotFound
}

/// Check for active session override via VP_NODE_VERSION or session file.
fn check_session_override() {
    if let Ok(version) = std::env::var(config::VERSION_ENV_VAR) {
        let version = version.trim();
        if !version.is_empty() {
            print_warning(
                "Session override",
                &style(format!("{}={version}", env_vars::VP_NODE_VERSION)).yellow().to_string(),
            );
            print_hint("Overrides all file-based resolution.");
            print_hint("Run 'vp env use --unset' to remove.");
        }
    }

    // Also check session version file
    if let Some(version) = config::read_session_version_sync() {
        print_warning(
            "Session override (file)",
            &style(format!("{}={version}", config::SESSION_VERSION_FILE)).yellow().to_string(),
        );
        print_hint("Written by 'vp env use'. Run 'vp env use --unset' to remove.");
    }
}

/// Check PATH configuration.
async fn check_path(scope: EnvScope) -> bool {
    let bin_dir = match get_bin_dir() {
        Ok(d) => d,
        Err(_) => return false,
    };

    // The public vp can be on PATH even when the user's shim directory is not.
    let vp_path = find_in_path("vp");
    if let Some(path) = &vp_path {
        print_check(
            &style(output::CHECK).green().to_string(),
            "vp",
            &abbreviate_home(&path.display().to_string()),
        );
    } else {
        print_check(
            &style(output::CROSS).red().to_string(),
            "vp",
            &style("not in PATH").red().to_string(),
        );
        print_hint("Run 'vp env setup' to create the vp shim.");
    }

    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let paths: Vec<_> = std::env::split_paths(&path_var).collect();

    // Check if bin directory is in PATH
    let bin_path = bin_dir.as_path();
    let bin_in_path = paths.iter().any(|p| p == bin_path);

    let bin_display = abbreviate_home(&bin_dir.as_path().display().to_string());

    if bin_in_path {
        print_check(&style(output::CHECK).green().to_string(), "Shim dir", &bin_display);
    } else {
        print_check(
            &style(output::CROSS).red().to_string(),
            "Shim dir",
            &style("not in PATH").red().to_string(),
        );
        print_hint(&format!("Expected: {bin_display}"));
    }

    let fallback = vp_shared::EnvConfig::get().dirs.fallback_bin();
    let fallback_in_path = paths.iter().any(|path| path == fallback.as_path());
    if !fallback_in_path {
        print_check(&style(output::CROSS).red().to_string(), "Fallback dir", "not in PATH");
        print_hint(&format!(
            "Expected: {}",
            abbreviate_home(&fallback.as_path().display().to_string())
        ));
    }
    if !bin_in_path || !fallback_in_path {
        vp_shared::output::print_stdout_line(format_args!(""));
        print_path_fix(&vp_shared::EnvConfig::get().dirs.config);
        return false;
    }
    let settings = match load_config().await {
        Ok(settings) => settings,
        Err(_) => return false,
    };

    // Show which tool would be executed for each shim
    let mut ok = vp_path.is_some();
    for tool in selected_shim_tools(scope) {
        if let Some(tool_path) = find_in_path(tool) {
            let expected_dir = super::setup::shim_dir(&settings, tool);
            let expected = expected_dir.join(shim_filename(tool));
            let display = abbreviate_home(&tool_path.display().to_string());
            if tool_path == expected.as_path() {
                print_check(
                    &style(output::CHECK).green().to_string(),
                    tool,
                    &format!("{display} {}", style("(vp shim)").dim()),
                );
            } else if expected_dir == fallback {
                print_check(
                    &style(output::CHECK).green().to_string(),
                    tool,
                    &format!("{display} (system)"),
                );
            } else {
                print_warning(
                    tool,
                    &format!("{} {}", style(&display).yellow(), style("(not vp shim)").dim()),
                );
            }
        } else {
            print_check(
                &style(output::CROSS).red().to_string(),
                tool,
                &style("not found").red().to_string(),
            );
            ok = false;
        }
    }

    ok
}

/// Find an executable in PATH.
fn find_in_path(name: &str) -> Option<std::path::PathBuf> {
    let cwd = current_dir().ok()?;
    vp_command::resolve_bin(name, None, &cwd).ok().map(|p| p.into_path_buf())
}

/// Print PATH fix instructions for shell setup.
fn print_path_fix(env_dir: &vt_path::AbsolutePath) {
    #[cfg(not(windows))]
    {
        // Show the environment-file paths relative to $HOME when possible.
        let env_path = env_dir.as_path().display().to_string();
        let env_path = if let Ok(home_dir) = std::env::var("HOME") {
            if let Some(suffix) = env_path.strip_prefix(&home_dir) {
                format!("$HOME{suffix}")
            } else {
                env_path
            }
        } else {
            env_path
        };

        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Add to your shell profile (~/.zshrc, ~/.bashrc, etc.):").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!("  . \"{env_path}/env\""));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("For fish shell, add to ~/.config/fish/config.fish:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!("  source \"{env_path}/env.fish\""));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("For Nushell, add to ~/.config/nushell/config.nu:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!("  source '{env_path}/env.nu'"));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Then restart your terminal.").dim()
        ));
    }

    #[cfg(windows)]
    {
        let _ = env_dir;
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Add the missing directories to your user PATH via:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!(
            "  System Properties -> Environment Variables -> Path"
        ));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Then restart your terminal.").dim()
        ));
    }
}

/// Search the given profile files for a line that sources the vite-plus env file.
///
/// Returns `Some(display_path)` for the first profile that sources
/// `<env_dir>/<profile.env_file>` in any spelling, `None` otherwise.
fn check_profile_files(
    env_dir: &std::path::Path,
    profile_files: &[ShellProfile],
) -> Option<String> {
    let config = vp_shared::EnvConfig::get();
    let user_home = &config.user_home;

    for profile in profile_files {
        let full_path = resolve_profile_path(profile, user_home);
        if let Ok(content) = std::fs::read_to_string(&full_path)
            && profile.sources_env(&content, env_dir, user_home.as_path())
        {
            return Some(abbreviate_home(&full_path.as_path().display().to_string()));
        }
    }

    None
}

/// Print IDE setup guidance for GUI applications.
fn print_ide_setup_guidance(env_dir: &vt_path::AbsolutePath) {
    // Show the environment-file paths relative to $HOME when possible.
    let env_path = env_dir.as_path().display().to_string();
    let env_path = if let Ok(home_dir) = std::env::var("HOME") {
        if let Some(suffix) = env_path.strip_prefix(&home_dir) {
            format!("$HOME{suffix}")
        } else {
            env_path
        }
    } else {
        env_path
    };

    print_section("IDE Setup");
    print_warning(
        "",
        &style("GUI applications may not see shell PATH changes.").yellow().to_string(),
    );
    vp_shared::output::print_stdout_line(format_args!(""));

    #[cfg(target_os = "macos")]
    {
        vp_shared::output::print_stdout_line(format_args!("  {}", style("macOS:").dim()));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Add to ~/.zshenv or ~/.profile:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!("  . \"{env_path}/env\""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Then restart your IDE to apply changes.").dim()
        ));
    }

    #[cfg(target_os = "linux")]
    {
        vp_shared::output::print_stdout_line(format_args!("  {}", style("Linux:").dim()));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Add to ~/.profile:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!("  . \"{env_path}/env\""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Then log out and log back in for changes to take effect.").dim()
        ));
    }

    // Fallback for other Unix platforms
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Add to your shell profile:").dim()
        ));
        vp_shared::output::print_stdout_line(format_args!("  . \"{env_path}/env\""));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}",
            style("Then restart your IDE to apply changes.").dim()
        ));
    }
}

/// Render the "Source" line for the resolved Node.js version.
///
/// package.json holds both `engines.node` and `devEngines.runtime`, so the path
/// alone is ambiguous; name which field the version came from (matching
/// `vp env pin`'s output). Other sources (`.node-version`, session, default) are
/// already unambiguous from the path or label, so the bare path/label is shown.
fn format_version_source(source: &str, source_path: Option<&vt_path::AbsolutePath>) -> String {
    let names_pkg_field = matches!(source, "devEngines.runtime" | "engines.node");
    match source_path {
        Some(path) if names_pkg_field => format!("{} ({source})", path.as_path().display()),
        Some(path) => path.as_path().display().to_string(),
        None => source.to_string(),
    }
}

/// Check current directory version resolution. Returns whether the check passed
/// and the managed resolution, if any.
async fn check_current_resolution(
    cwd: &AbsolutePathBuf,
    config: &config::Config,
    system_node_path: Option<AbsolutePathBuf>,
    config_readable: bool,
) -> (bool, Option<config::VersionResolution>) {
    print_check(" ", "Directory", &cwd.as_path().display().to_string());

    // In system-first mode, show system Node.js info instead of managed resolution
    if config.node_shim_mode == ShimMode::SystemFirst {
        if let Some(system_node) = system_node_path {
            return (print_system_node(&system_node).await, None);
        }
        print_warning("System Node.js", &style("not found in PATH").yellow().to_string());
        print_hint("Install Node.js or run 'vp env on' to use managed Node.js.");
        return (true, None);
    }
    match config::select_default_system_node(config, cwd).await {
        Ok(Some(system_node)) => return (print_system_node(&system_node).await, None),
        Ok(None) => {}
        Err(error) => {
            print_check(
                &style(output::CROSS).red().to_string(),
                "Resolution",
                &style(format!("failed: {error}")).red().to_string(),
            );
            return (false, None);
        }
    }

    match resolve_version(cwd).await {
        Ok(resolution) => {
            let source_display =
                format_version_source(&resolution.source, resolution.source_path.as_deref());
            print_check(" ", "Source", &source_display);
            print_check(" ", "Version", &style(&resolution.version).green().bright().to_string());

            // Check if Node.js is installed
            let binary_path = vp_js_runtime::JsRuntime::managed(
                vp_js_runtime::JsRuntimeType::Node,
                &resolution.version,
            )
            .get_binary_path();

            if tokio::fs::try_exists(&binary_path).await.unwrap_or(false) {
                print_check(&style(output::CHECK).green().to_string(), "Node binary", "installed");
            } else {
                print_warning("Node binary", &style("not installed").yellow().to_string());
                print_hint("Version will be downloaded on first use.");
            }
            (true, Some(resolution))
        }
        Err(e) => {
            // Without a `VP_NODE_VERSION` override or a project version, resolution reads the global config.
            let reads_config = !config_readable
                && vp_shared::EnvConfig::get()
                    .node_version
                    .as_deref()
                    .is_none_or(|version| version.trim().is_empty())
                && matches!(config::resolve_project_version_source(cwd, false).await, Ok(None));
            let message = if reads_config {
                unreadable_config()
            } else {
                style(format!("failed: {e}")).red().to_string()
            };
            print_check(&style(output::CROSS).red().to_string(), "Resolution", &message);
            (false, None)
        }
    }
}

/// Print the system Node.js that runs in the current directory. Returns whether it runs.
async fn print_system_node(system_node: &AbsolutePath) -> bool {
    print_check(" ", "Source", "system PATH");
    let Some(version) = try_get_tool_version(system_node).await else {
        print_check(
            &style(output::CROSS).red().to_string(),
            "Node binary",
            &style(format!("{} (could not execute)", system_node.as_path().display()))
                .red()
                .to_string(),
        );
        return false;
    };
    print_check(" ", "Version", &style(&version).green().bright().to_string());
    print_check(
        &style(output::CHECK).green().to_string(),
        "Node binary",
        &system_node.as_path().display().to_string(),
    );
    true
}

async fn try_get_tool_version(tool_path: &vt_path::AbsolutePath) -> Option<String> {
    let output =
        tokio::process::Command::new(tool_path.as_path()).arg("--version").output().await.ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// One devEngines doctor finding.
struct DevEnginesFinding {
    /// true for a warning, false for an informational note
    warn: bool,
    key: &'static str,
    message: String,
    hint: Option<String>,
}

impl DevEnginesFinding {
    fn warn(key: &'static str, message: String) -> Self {
        Self { warn: true, key, message, hint: None }
    }

    fn warn_with_hint(key: &'static str, message: String, hint: String) -> Self {
        Self { warn: true, key, message, hint: Some(hint) }
    }

    fn note(key: &'static str, message: String) -> Self {
        Self { warn: false, key, message, hint: None }
    }
}

/// Find the nearest package.json walking up from `cwd`.
async fn find_nearest_package_json(cwd: &AbsolutePathBuf) -> Option<(AbsolutePathBuf, String)> {
    let mut current = cwd.clone();
    loop {
        let candidate = current.join("package.json");
        if let Ok(content) = tokio::fs::read_to_string(&candidate).await {
            return Some((current, content));
        }
        current = current.parent()?.to_absolute_path_buf();
    }
}

/// Find the nearest `devEngines.runtime` node declaration walking up from `cwd`
/// (the declaration may live in an ancestor manifest, e.g. a monorepo root).
async fn find_nearest_dev_engines_node_version(cwd: &AbsolutePathBuf) -> Option<vt_str::Str> {
    let mut current = cwd.clone();
    loop {
        if let Ok(content) = tokio::fs::read_to_string(current.join("package.json")).await
            && let Ok(pkg) = serde_json::from_str::<vp_shared::PackageJson>(&content)
            && let Some(declared) = pkg.dev_engines_runtime("node").and_then(|d| d.version.clone())
        {
            return Some(declared);
        }
        current = current.parent()?.to_absolute_path_buf();
    }
}

/// Check devEngines declarations for conflicts and spec issues (rfcs/dev-engines.md).
///
/// All checks are semver-aware: an exact version satisfying a declared range is
/// not a conflict. Findings are warnings or notes; they never fail the doctor run
/// and are never auto-fixed.
async fn check_dev_engines(
    cwd: &AbsolutePathBuf,
    resolution: Option<&config::VersionResolution>,
    scope: EnvScope,
) {
    let findings = collect_dev_engines_findings(cwd, resolution, scope).await;
    if findings.is_empty() {
        return;
    }

    print_section("devEngines");
    for finding in findings {
        if finding.warn {
            print_warning(finding.key, &style(&finding.message).yellow().to_string());
        } else {
            print_check(" ", finding.key, &finding.message);
        }
        if let Some(hint) = finding.hint {
            print_hint(&hint);
        }
    }
}

/// Read the workspace-root package.json (raw + typed) when it differs from the
/// nearest one; `None` means "use the nearest package.json". See the call site
/// for why package-manager checks need the workspace root.
async fn read_workspace_root_doc(
    cwd: &AbsolutePathBuf,
    nearest_pkg_path: &AbsolutePathBuf,
) -> Option<(serde_json::Value, vp_shared::PackageJson)> {
    let (workspace_root, _) = vt_workspace::find_workspace_root(cwd).ok()?;
    let root_pkg_path = workspace_root.path.join("package.json");
    if &root_pkg_path == nearest_pkg_path {
        return None;
    }
    let content = tokio::fs::read_to_string(&root_pkg_path).await.ok()?;
    Some((serde_json::from_str(&content).ok()?, serde_json::from_str(&content).ok()?))
}

async fn nvmrc_conflict_finding(
    resolution: Option<&config::VersionResolution>,
) -> Option<DevEnginesFinding> {
    let resolution = resolution?;
    if !matches!(
        resolution.source.as_str(),
        ".node-version" | "devEngines.runtime" | "engines.node"
    ) {
        return None;
    }

    let project_root = resolution.project_root.as_ref()?;
    let declared = vp_js_runtime::read_nvmrc_file(project_root).await?;
    let version = js_semver::Version::parse(&resolution.version).ok()?;
    let compatible = if NodeProvider::is_lts_alias(&declared) {
        // Check the same releases used for resolution. Exact pins stay offline.
        let lts = match resolution.project_index.as_deref() {
            Some(index) => NodeProvider::resolve_lts_alias_from_list(&declared, index).ok()?,
            None if resolution.is_range => {
                NodeProvider::new().resolve_lts_alias(&declared).await.ok()?
            }
            None => NodeProvider::new().resolve_cached_alias(&declared).await?,
        };
        // An LTS alias covers the release line, including older patches.
        version.major == js_semver::Version::parse(&lts).ok()?.major
            && version.pre_release.is_empty()
    } else {
        js_semver::Range::parse(&declared).ok()?.satisfies(&version)
    };
    if compatible {
        return None;
    }

    Some(DevEnginesFinding::warn(
        "Runtime",
        format!(
            ".nvmrc \"{declared}\" does not include resolved Node.js {version} from {source}",
            source = resolution.source
        ),
    ))
}

/// Collect the devEngines findings for the nearest package.json.
async fn collect_dev_engines_findings(
    cwd: &AbsolutePathBuf,
    resolution: Option<&config::VersionResolution>,
    scope: EnvScope,
) -> Vec<DevEnginesFinding> {
    let check_node = scope.includes_node();
    let check_package_managers = scope.includes_package_managers();
    let mut findings = Vec::new();
    if check_node && let Some(finding) = nvmrc_conflict_finding(resolution).await {
        findings.push(finding);
    }

    let Some((pkg_dir, content)) = find_nearest_package_json(cwd).await else {
        return findings;
    };
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(&content) else {
        return findings;
    };
    let Ok(pkg) = serde_json::from_str::<vp_shared::PackageJson>(&content) else {
        return findings;
    };

    // Package-manager checks examine the WORKSPACE ROOT package.json: that is the
    // file vp install reads for packageManager / devEngines.packageManager. In a
    // monorepo it can be a different (higher) file than the nearest package.json
    // used by the Node.js runtime checks above.
    let nearest_pkg_path = pkg_dir.join("package.json");
    let root_doc = if check_package_managers {
        read_workspace_root_doc(cwd, &nearest_pkg_path).await
    } else {
        None
    };
    let (pm_raw, pm_pkg): (&serde_json::Value, &vp_shared::PackageJson) = match &root_doc {
        Some((root_raw, root_pkg)) => (root_raw, root_pkg),
        None => (&raw, &pkg),
    };

    let runtime_field =
        check_node.then(|| pkg.dev_engines.as_ref().and_then(|de| de.runtime.as_ref())).flatten();
    let package_manager_field = check_package_managers
        .then(|| pm_pkg.dev_engines.as_ref().and_then(|de| de.package_manager.as_ref()))
        .flatten();

    // Keep checking an exact .node-version when a system Node.js or session override is active.
    let resolved_from_file =
        resolution.filter(|node| node.source == ".node-version").map(|node| node.version.as_str());
    if check_node
        && let Ok(Some(resolution)) = vp_js_runtime::resolve_node_version(cwd, true).await
        && resolution.source == vp_js_runtime::VersionSource::NodeVersionFile
        && let Ok(version) =
            js_semver::Version::parse(resolved_from_file.unwrap_or(&resolution.version))
        && let Some(declared) = find_nearest_dev_engines_node_version(cwd).await
        && let Ok(range) = js_semver::Range::parse(declared.as_str())
        && !range.satisfies(&version)
    {
        findings.push(DevEnginesFinding::warn(
            "Runtime",
            format!(".node-version ({version}) does not satisfy devEngines.runtime \"{declared}\""),
        ));
    }

    // Resolved Node.js version vs engines.node
    if check_node
        && let Some(resolution) = resolution
        && let Some(engines_node) = pkg.engines.as_ref().and_then(|e| e.node.as_ref())
        && let Ok(version) = js_semver::Version::parse(&resolution.version)
        && let Ok(range) = js_semver::Range::parse(engines_node.as_str())
        && !range.satisfies(&version)
    {
        findings.push(DevEnginesFinding::warn(
            "Runtime",
            format!(
                "resolved Node.js {} does not satisfy engines.node \"{engines_node}\"",
                resolution.version
            ),
        ));
    }

    // Invalid semver ranges in devEngines entries (the spec only allows semver
    // range syntax; aliases like lts/* are not valid there)
    for (field_name, field) in
        [("runtime", runtime_field), ("packageManager", package_manager_field)]
    {
        let Some(field) = field else { continue };
        for entry in field.entries() {
            if let Some(version) = &entry.version
                && js_semver::Range::parse(version.as_str()).is_err()
            {
                findings.push(DevEnginesFinding::warn(
                    "Spec",
                    format!(
                        "devEngines.{field_name} version \"{version}\" for \"{name}\" is not a \
                         valid semver range (see devEngines spec)",
                        name = entry.name
                    ),
                ));
            }
        }
    }

    // Runtimes Vite+ does not manage (informational)
    if let Some(field) = runtime_field {
        for entry in field.entries() {
            if entry.name != "node" {
                findings.push(DevEnginesFinding::note(
                    "Runtime",
                    format!(
                        "devEngines.runtime declares \"{}\", which is not managed by Vite+",
                        entry.name
                    ),
                ));
            }
        }
    }

    // packageManager field vs devEngines.packageManager consistency
    if let Some(pm_field) = pm_raw.get("packageManager").and_then(serde_json::Value::as_str)
        && let Some(field) = package_manager_field
        && !field.entries().is_empty()
    {
        let (pm_name, pm_rest) = pm_field.split_once('@').unwrap_or((pm_field, ""));
        let pm_version = pm_rest.split('+').next().unwrap_or(pm_rest);
        let future_error_hint = "This will become an error in a future release.".to_string();
        match field.find_by_name(pm_name) {
            None => {
                let names =
                    field.entries().iter().map(|e| e.name.as_str()).collect::<Vec<_>>().join(", ");
                findings.push(DevEnginesFinding::warn_with_hint(
                    "PackageManager",
                    format!(
                        "packageManager is \"{pm_name}@{pm_version}\" but \
                         devEngines.packageManager requires \"{names}\""
                    ),
                    future_error_hint,
                ));
            }
            Some(entry) => {
                if let Some(required) = &entry.version
                    && let Ok(range) = js_semver::Range::parse(required.as_str())
                    && let Ok(version) = js_semver::Version::parse(pm_version)
                    && !range.satisfies(&version)
                {
                    findings.push(DevEnginesFinding::warn_with_hint(
                        "PackageManager",
                        format!(
                            "packageManager {pm_name}@{pm_version} does not satisfy \
                             devEngines.packageManager \"{required}\""
                        ),
                        future_error_hint,
                    ));
                }
            }
        }
    }

    // Unsupported devEngines.packageManager names. When a supported entry exists
    // too, the unsupported one is skipped by design (an info note); otherwise it
    // is the only declaration and warrants a warning.
    if let Some(field) = package_manager_field {
        let is_supported = |name: &str| vp_pm_cli::PackageManagerType::from_name(name).is_some();
        let has_supported = field.entries().iter().any(|e| is_supported(&e.name));
        for entry in field.entries().iter().filter(|e| !is_supported(&e.name)) {
            let skipped = if has_supported { " and will be skipped" } else { "" };
            let message = format!(
                "devEngines.packageManager \"{}\" is not supported{skipped} \
                 (supported: pnpm, yarn, npm, bun)",
                entry.name
            );
            findings.push(if has_supported {
                DevEnginesFinding::note("PackageManager", message)
            } else {
                DevEnginesFinding::warn("PackageManager", message)
            });
        }
    }

    // Malformed entries that lenient parsing skipped (raw JSON inspection):
    // runtime entries come from the nearest package.json, packageManager entries
    // from the workspace root package.json
    if check_node
        && let Some(raw_dev_engines) = raw.get("devEngines").and_then(serde_json::Value::as_object)
        && let Some(value) = raw_dev_engines.get("runtime")
    {
        collect_malformed_entry_findings("runtime", value, &mut findings);
    }
    if check_package_managers
        && let Some(raw_dev_engines) =
            pm_raw.get("devEngines").and_then(serde_json::Value::as_object)
        && let Some(value) = raw_dev_engines.get("packageManager")
    {
        collect_malformed_entry_findings("packageManager", value, &mut findings);
    }

    findings
}

/// Collect findings for devEngines entries that lenient parsing skipped or that
/// carry unknown `onFail` values.
fn collect_malformed_entry_findings(
    field_name: &str,
    value: &serde_json::Value,
    findings: &mut Vec<DevEnginesFinding>,
) {
    let entries: Vec<&serde_json::Value> = match value {
        serde_json::Value::Array(items) => items.iter().collect(),
        other => vec![other],
    };

    for entry in entries {
        let Some(obj) = entry.as_object() else {
            findings.push(DevEnginesFinding::warn(
                "Spec",
                format!("devEngines.{field_name} entry is not an object and was ignored"),
            ));
            continue;
        };
        let name = obj.get("name").and_then(serde_json::Value::as_str).unwrap_or("").trim();
        if name.is_empty() {
            findings.push(DevEnginesFinding::warn(
                "Spec",
                format!("devEngines.{field_name} entry is missing \"name\" and was ignored"),
            ));
            continue;
        }
        if let Some(on_fail) = obj.get("onFail").and_then(serde_json::Value::as_str)
            && vp_shared::OnFail::parse(on_fail).is_none()
        {
            findings.push(DevEnginesFinding::warn(
                "Spec",
                format!(
                    "devEngines.{field_name} entry \"{name}\" has unknown onFail \"{on_fail}\" \
                     (expected: ignore, warn, error, download)"
                ),
            ));
        }
    }
}

/// Check for conflicts with other version managers.
fn check_conflicts() {
    let mut conflicts = Vec::new();

    for (name, env_var) in KNOWN_VERSION_MANAGERS {
        if std::env::var(env_var).is_ok() {
            conflicts.push(*name);
        }
    }

    // Also check for common shims in PATH
    if let Some(node_path) = find_in_path("node") {
        let path_str = node_path.to_string_lossy();
        if path_str.contains(".nvm") {
            if !conflicts.contains(&"nvm") {
                conflicts.push("nvm");
            }
        } else if path_str.contains(".fnm") {
            if !conflicts.contains(&"fnm") {
                conflicts.push("fnm");
            }
        } else if path_str.contains(".volta") {
            if !conflicts.contains(&"volta") {
                conflicts.push("volta");
            }
        }
    }

    if !conflicts.is_empty() {
        print_section("Conflicts");
        for manager in &conflicts {
            print_warning(
                manager,
                &style(format!(
                    "detected ({} is set)",
                    KNOWN_VERSION_MANAGERS
                        .iter()
                        .find(|(n, _)| n == manager)
                        .map(|(_, e)| *e)
                        .unwrap_or("in PATH")
                ))
                .yellow()
                .to_string(),
            );
        }
        print_hint("Consider removing other version managers from your PATH");
        print_hint("to avoid version conflicts.");
    }
}

async fn check_npm_copies() {
    let copies = newer_npm_copies().await;
    if copies.is_empty() {
        return;
    }
    print_section("Global Packages");
    for (name, (ver, newer, dir)) in copies {
        let folder = abbreviate_home(&dir.display().to_string());
        let msg = format!("Vite+ has {name} {ver}, but {folder} has {newer}");
        print_warning("", &style(msg).yellow().to_string());
    }
    print_hint(
        "To update Vite+'s copy, see https://viteplus.dev/guide/package-management/global-packages#tools-that-update-themselves",
    );
}

/// Returns the version that Vite+ has, and the version and folder of npm's newest copy.
async fn newer_npm_copies() -> BTreeMap<String, (js_semver::Version, js_semver::Version, PathBuf)> {
    let mut copies = BTreeMap::new();
    let mut seen = HashSet::new();
    for prefix in npm_prefixes() {
        let dir = prefix.join(if cfg!(windows) { "node_modules" } else { "lib/node_modules" });
        let bin = if cfg!(windows) { prefix } else { prefix.join("bin") };
        let Ok(real_dir) = dunce::canonicalize(&dir) else { continue };
        // `/bin` is often a link to `/usr/bin`.
        if !seen.insert((real_dir, dunce::canonicalize(&bin).ok())) {
            continue;
        }
        for name in linked_packages(&bin, GLOBAL_LINK) {
            let Some((ver, newer)) = newer_npm_copy(&name, &dir).await else { continue };
            if copies.get(&name).is_none_or(|(_, other, _)| newer > *other)
                && !is_project_copy(&dir, &name, &newer)
            {
                copies.insert(name, (ver, newer, dir.clone()));
            }
        }
    }
    copies
}

fn is_updated_from_registry(package: &PackageMetadata) -> bool {
    package.name != "npm"
        && !LEGACY_PACKAGE_MANAGER_PACKAGES.contains(&package.name.as_str())
        && package.alias_target().is_none()
        && package.non_registry_spec().is_none()
}

fn npm_prefixes() -> Vec<PathBuf> {
    let mut prefixes: Vec<_> = list_installed_versions(JsRuntime::managed_dir(Node).as_path())
        .into_iter()
        .map(|v| JsRuntime::managed(Node, &v).install_dir.into_path_buf())
        .collect();
    for d in std::env::var_os("PATH").iter().flat_map(std::env::split_paths) {
        #[cfg(not(windows))]
        // A link to a `bin` folder can have another name.
        for bin in [Some(d.clone()), dunce::canonicalize(d).ok()].into_iter().flatten() {
            if bin.file_name().is_none_or(|n| n != "bin") {
                continue;
            }
            // By default, npm's prefix is two folders above the real file of `node`.
            let real = dunce::canonicalize(bin.join("node")).ok();
            let default_prefix = real.as_deref().and_then(Path::parent).and_then(Path::parent);
            prefixes.extend(default_prefix.into_iter().chain(bin.parent()).map(Path::to_path_buf));
        }
        #[cfg(windows)]
        // Scoop makes `bin` the npm prefix of its Node.js.
        if d.file_name().is_some_and(|n| ["bin", "npm"].iter().any(|s| n.eq_ignore_ascii_case(s)))
            || d.join("node.exe").is_file()
        {
            prefixes.push(d);
        }
    }
    prefixes.extend(npm_config_env_name("prefix").and_then(std::env::var_os).map(PathBuf::from));
    let mut seen = HashSet::new();
    prefixes
        .into_iter()
        .filter_map(|prefix| std::path::absolute(prefix).ok())
        .filter(|prefix| seen.insert(prefix.clone()))
        .collect()
}

/// What stands before the package name in npm's link to a global command.
const GLOBAL_LINK: &str = if cfg!(windows) { r"\node_modules\" } else { "../lib/node_modules/" };
/// The same for a command in `node_modules/.bin`.
const LOCAL_LINK: &str = if cfg!(windows) { r"\..\" } else { "../" };

/// Returns the packages whose commands npm linked in `bin`.
fn linked_packages(bin: &Path, before_name: &str) -> BTreeSet<String> {
    #[cfg(windows)]
    let target = |entry: std::fs::DirEntry| {
        let command = entry.path();
        let shim = (command.extension()? == "cmd").then(|| std::fs::read_to_string(command))?;
        Some(shim.ok()?.split_once(before_name)?.1.replace('\\', "/"))
    };
    #[cfg(not(windows))]
    let target = |entry: std::fs::DirEntry| {
        // `/usr/bin` can have thousands of files.
        let is_link = entry.file_type().ok()?.is_symlink();
        let link = is_link.then(|| std::fs::read_link(entry.path()))?.ok()?;
        Some(link.to_str()?.strip_prefix(before_name)?.to_owned())
    };
    std::fs::read_dir(bin)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let file = target(entry)?;
            let (end, _) = file.match_indices('/').nth(usize::from(file.starts_with('@')))?;
            Some(file[..end].to_owned())
        })
        .collect()
}

/// Returns the version that Vite+ has and that of npm's copy, if npm's is newer.
async fn newer_npm_copy(
    name: &str,
    node_modules: &Path,
) -> Option<(js_semver::Version, js_semver::Version)> {
    // Reading a named pipe would wait for a writer.
    if !PackageMetadata::metadata_path(name).ok()?.as_path().is_file() {
        return None;
    }
    let package = PackageMetadata::load(name).await.ok()??;
    let newer = npm_package_version(&node_modules.join(name), name)?;
    if !newer.pre_release.is_empty() || !is_updated_from_registry(&package) {
        return None;
    }
    // A tool can change its version in the folder that Vite+ installed it to.
    let own = get_node_modules_dir(&package.installation_dir().ok()?, name);
    let current = npm_package_version(own.as_path(), name)
        .or_else(|| js_semver::Version::parse(&package.version).ok())?;
    (newer > current).then_some((current, newer))
}

/// Returns whether npm's copy belongs to a project, which can link its own commands in `bin`.
fn is_project_copy(node_modules: &Path, name: &str, version: &js_semver::Version) -> bool {
    // npm 7 and later lists only the packages that it installs without `-g` here.
    if let Some(lock) = read_json(&node_modules.join(".package-lock.json")) {
        return lock["packages"][format!("node_modules/{name}")]["version"] == version.to_string();
    }
    // npm 6 and other package managers link the commands of a project in `.bin`. pnpm can write
    // scripts there instead.
    linked_packages(&node_modules.join(".bin"), LOCAL_LINK).contains(name)
        || node_modules.join(".modules.yaml").is_file()
}

fn read_json(file: &Path) -> Option<serde_json::Value> {
    // Reading a named pipe would wait for a writer.
    file.is_file().then(|| std::fs::read_to_string(file).ok())??.parse().ok()
}

fn npm_package_version(folder: &Path, package: &str) -> Option<js_semver::Version> {
    let manifest = (!folder.is_symlink()).then(|| read_json(&folder.join("package.json")))??;
    (manifest.get("name")?.as_str()? == package)
        .then(|| js_semver::Version::parse(manifest.get("version")?.as_str()?).ok())?
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    #[cfg(not(windows))]
    use crate::commands::shell::{ShellProfileKind, ShellProfileRoot};

    #[test]
    fn test_selected_shim_tools_respect_scope() {
        assert_eq!(selected_shim_tools(EnvScope::Node), vec!["node"]);
        assert_eq!(
            selected_shim_tools(EnvScope::PackageManager(vp_pm_cli::PackageManagerType::Pnpm)),
            vec!["pnpm", "pnpx", "pn", "pnx"]
        );
        assert_eq!(
            selected_shim_tools(EnvScope::PackageManagers),
            vec!["npm", "npx", "pnpm", "pnpx", "pn", "pnx", "yarn", "yarnpkg", "bun", "bunx"]
        );
        assert_eq!(selected_shim_tools(EnvScope::All), crate::shim::DEFAULT_SHIM_TOOLS);
    }

    /// Test helper: write `files` into a temp project and collect devEngines findings.
    async fn dev_engines_findings_for(
        files: &[(&str, &str)],
        resolved: Option<(&str, &str)>,
    ) -> Vec<DevEnginesFinding> {
        dev_engines_findings_for_scope(files, resolved, EnvScope::All).await
    }

    async fn dev_engines_findings_for_scope(
        files: &[(&str, &str)],
        resolved: Option<(&str, &str)>,
        scope: EnvScope,
    ) -> Vec<DevEnginesFinding> {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for (name, content) in files {
            tokio::fs::write(temp_path.join(*name), content).await.unwrap();
        }
        let resolution = resolved.map(|(version, source)| config::VersionResolution {
            version: version.into(),
            project_version_spec: None,
            project_index: None,
            source: source.into(),
            source_path: None,
            project_root: Some(temp_path.clone()),
            is_range: false,
        });
        collect_dev_engines_findings(&temp_path, resolution.as_ref(), scope).await
    }

    #[tokio::test]
    async fn test_dev_engines_findings_respect_scope() {
        let package_json = r#"{
            "packageManager": "npm@10.5.0",
            "devEngines": {
                "runtime": {"name": "node", "version": "^24.0.0"},
                "packageManager": {"name": "pnpm", "version": "^11.0.0"}
            }
        }"#;
        let files = [(".node-version", "20.18.0\n"), ("package.json", package_json)];

        let node = dev_engines_findings_for_scope(&files, None, EnvScope::Node).await;
        assert_eq!(node.len(), 1, "findings: {:?}", messages(&node));
        assert_eq!(node[0].key, "Runtime");

        let package_managers =
            dev_engines_findings_for_scope(&files, None, EnvScope::PackageManagers).await;
        assert_eq!(package_managers.len(), 1, "findings: {:?}", messages(&package_managers));
        assert_eq!(package_managers[0].key, "PackageManager");
    }

    // npm-install-checks: "semver version is not in range" (via .node-version)
    #[tokio::test]
    async fn test_dev_engines_findings_node_version_conflict() {
        for (declared, resolved) in
            [("20.18.0", None), (">=20", Some(("20.18.0", ".node-version")))]
        {
            let findings = dev_engines_findings_for(
                &[
                    (".node-version", declared),
                    (
                        "package.json",
                        r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
                    ),
                ],
                resolved,
            )
            .await;

            assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
            assert!(findings[0].warn);
            assert_eq!(findings[0].key, "Runtime");
            assert!(
                findings[0].message.contains(".node-version (20.18.0) does not satisfy"),
                "got: {}",
                findings[0].message
            );
        }
    }

    // npm-install-checks: "semver version is in range" (semver-aware: an exact
    // version satisfying the declared range is not a conflict)
    #[tokio::test]
    async fn test_dev_engines_findings_node_version_satisfies_range() {
        let findings = dev_engines_findings_for(
            &[
                (".node-version", "24.1.0\n"),
                (
                    "package.json",
                    r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
                ),
            ],
            None,
        )
        .await;

        assert!(findings.is_empty(), "findings: {:?}", messages(&findings));
    }

    #[tokio::test]
    async fn test_dev_engines_findings_resolved_violates_engines_node() {
        let findings = dev_engines_findings_for(
            &[("package.json", r#"{"engines":{"node":">=22.0.0"}}"#)],
            Some(("20.18.0", "engines.node")),
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert!(
            findings[0].message.contains("resolved Node.js 20.18.0 does not satisfy engines.node"),
            "got: {}",
            findings[0].message
        );
    }

    #[tokio::test]
    async fn test_dev_engines_findings_nvmrc_conflicts_with_dev_engines() {
        let findings = dev_engines_findings_for(
            &[
                (".nvmrc", "20\n"),
                (
                    "package.json",
                    r#"{"devEngines":{"runtime":{"name":"node","version":"^22.0.0"}}}"#,
                ),
            ],
            Some(("22.5.0", "devEngines.runtime")),
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].message.contains(".nvmrc \"20\" does not include"));
    }

    #[tokio::test]
    async fn test_dev_engines_findings_nvmrc_conflicts_without_package_json() {
        let findings = dev_engines_findings_for(
            &[(".node-version", "22.5.0\n"), (".nvmrc", "20\n")],
            Some(("22.5.0", ".node-version")),
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].message.contains("from .node-version"));
    }

    #[tokio::test]
    async fn test_dev_engines_findings_nvmrc_satisfies_resolved_version() {
        let findings = dev_engines_findings_for(
            &[
                (".nvmrc", "22\n"),
                (
                    "package.json",
                    r#"{"devEngines":{"runtime":{"name":"node","version":"^22.0.0"}}}"#,
                ),
            ],
            Some(("22.5.0", "devEngines.runtime")),
        )
        .await;

        assert!(findings.is_empty(), "findings: {:?}", messages(&findings));
    }

    #[tokio::test]
    async fn test_dev_engines_findings_nvmrc_lts_aliases() {
        let home = TempDir::new().unwrap();
        config::with_mock_node_index([(env_vars::VP_HOME, home.path().as_os_str())], || async {
            NodeProvider::new().fetch_version_index().await.unwrap();
            for (alias, version) in [
                ("lts/jod", "24.11.0"),
                ("lts/*", "22.20.0"),
                ("lts/-1", "24.11.0"),
            ] {
                let findings = dev_engines_findings_for(
                    &[(".nvmrc", alias), ("package.json", r#"{"engines":{"node":">=22"}}"#)],
                    Some((version, "engines.node")),
                )
                .await;
                assert_eq!(findings.len(), 1, "{alias}: {:?}", messages(&findings));
                assert!(findings[0].warn);
                assert_eq!(
                    findings[0].message,
                    format!(".nvmrc \"{alias}\" does not include resolved Node.js {version} from engines.node")
                );
            }

            // Jod resolves to 22.21.0, but an older release on the same line is compatible.
            for alias in ["lts/jod", "lts/-1", "lts/unknown"] {
                let findings = dev_engines_findings_for(
                    &[(".node-version", "22.20.0"), (".nvmrc", alias)],
                    Some(("22.20.0", ".node-version")),
                )
                .await;
                assert!(findings.is_empty(), "{alias}: {:?}", messages(&findings));
            }
        })
        .await;
    }

    async fn with_node_project<Fut: Future<Output = ()>>(
        test: impl FnOnce(AbsolutePathBuf, httpmock::MockServer) -> Fut,
    ) {
        let home = TempDir::new().unwrap();
        let project = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        let server = httpmock::MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
            ],
            |_| test(cwd, server),
        )
        .await;
    }

    #[tokio::test]
    async fn doctor_reuses_the_project_index_for_nvmrc_aliases() {
        with_node_project(|cwd, server| async move {
            tokio::fs::write(cwd.join("package.json"), r#"{"engines":{"node":">=22"}}"#)
                .await
                .unwrap();
            let index = server.mock(|when, then| {
                when.path("/index.json");
                // Expire immediately so the disk cache cannot hide a second lookup.
                then.status(200).header("Cache-Control", "max-age=0").json_body(
                    serde_json::json!([
                        {"version": "v24.22.1", "lts": "Krypton"},
                        {"version": "v22.23.4", "lts": "Jod"}
                    ]),
                );
            });
            for (run, alias) in ["lts/jod", "lts/-1"].into_iter().enumerate() {
                tokio::fs::write(cwd.join(".nvmrc"), alias).await.unwrap();
                let resolution = config::resolve_version_from_files(&cwd).await.unwrap();
                assert_eq!(resolution.version, "24.22.1");
                let finding = nvmrc_conflict_finding(Some(&resolution)).await.unwrap();
                assert!(finding.warn);
                assert!(finding.message.contains(alias));
                index.assert_calls_async(run + 1).await;
            }

            let binary =
                vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, "24.22.1")
                    .get_binary_path();
            tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
            tokio::fs::write(binary, "node").await.unwrap();
            let resolution = config::resolve_version_from_files(&cwd).await.unwrap();
            assert!(resolution.project_index.is_none());
            index.assert_calls_async(2).await;
            assert!(nvmrc_conflict_finding(Some(&resolution)).await.unwrap().warn);
            index.assert_calls_async(3).await;
        })
        .await;
    }

    #[tokio::test]
    async fn doctor_checks_exact_pins_without_fetching_the_node_index() {
        for cache_control in [Some("max-age=3600"), Some("max-age=0"), None] {
            with_node_project(|cwd, server| async move {
                tokio::fs::write(cwd.join(".node-version"), "24.22.1").await.unwrap();
                tokio::fs::write(cwd.join(".nvmrc"), "lts/jod").await.unwrap();
                if let Some(value) = cache_control {
                    let seed = server.mock(|when, then| {
                        when.path("/index.json");
                        then.status(200)
                            .header("Cache-Control", value)
                            .body(r#"[{"version":"v22.23.4","lts":"Jod"}]"#);
                    });
                    NodeProvider::new().fetch_version_index().await.unwrap();
                    seed.delete_async().await;
                }
                let requests = server.mock(|when, then| {
                    when.any_request();
                    then.status(200).body("[]");
                });
                let resolution = config::resolve_version_from_files(&cwd).await.unwrap();
                let finding = nvmrc_conflict_finding(Some(&resolution)).await;
                requests.assert_calls_async(0).await;
                assert_eq!(finding.is_some(), cache_control.is_some(), "{cache_control:?}");
                if let Some(finding) = finding {
                    assert!(finding.warn);
                    assert!(finding.message.contains("lts/jod"));
                }
            })
            .await;
        }
    }

    // npm-install-checks: "invalid name"
    #[tokio::test]
    async fn test_dev_engines_findings_package_manager_name_mismatch() {
        let findings = dev_engines_findings_for(
            &[(
                "package.json",
                r#"{
                    "packageManager": "npm@10.5.0",
                    "devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}
                }"#,
            )],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert_eq!(findings[0].key, "PackageManager");
        assert!(
            findings[0].message.contains("but devEngines.packageManager requires \"pnpm\""),
            "got: {}",
            findings[0].message
        );
        assert!(
            findings[0].hint.as_deref().unwrap_or_default().contains("error in a future release")
        );
    }

    // npm-install-checks: "semver version is not in range"
    #[tokio::test]
    async fn test_dev_engines_findings_package_manager_version_not_satisfying() {
        let findings = dev_engines_findings_for(
            &[(
                "package.json",
                r#"{
                    "packageManager": "pnpm@10.9.0",
                    "devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}
                }"#,
            )],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert!(
            findings[0].message.contains("pnpm@10.9.0 does not satisfy"),
            "got: {}",
            findings[0].message
        );
        assert!(
            findings[0].hint.as_deref().unwrap_or_default().contains("error in a future release")
        );
    }

    // npm-install-checks: "non-semver version" (npm compares by string equality;
    // Vite+ flags the value as spec non-compliant instead)
    #[tokio::test]
    async fn test_dev_engines_findings_invalid_semver_range() {
        let findings = dev_engines_findings_for(
            &[("package.json", r#"{"devEngines":{"runtime":{"name":"node","version":"lts/*"}}}"#)],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert_eq!(findings[0].key, "Spec");
        assert!(
            findings[0].message.contains("\"lts/*\" for \"node\" is not a valid semver range"),
            "got: {}",
            findings[0].message
        );
    }

    // npm-install-checks: "unrecognized onFail"
    #[tokio::test]
    async fn test_dev_engines_findings_unknown_on_fail() {
        let findings = dev_engines_findings_for(
            &[(
                "package.json",
                r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0","onFail":"unrecognized"}}}"#,
            )],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert_eq!(findings[0].key, "Spec");
        assert!(
            findings[0].message.contains("unknown onFail \"unrecognized\""),
            "got: {}",
            findings[0].message
        );
    }

    // npm-install-checks: "missing name"
    #[tokio::test]
    async fn test_dev_engines_findings_missing_name() {
        let findings = dev_engines_findings_for(
            &[("package.json", r#"{"devEngines":{"packageManager":{"version":"^1.0.0"}}}"#)],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert_eq!(findings[0].key, "Spec");
        assert!(
            findings[0].message.contains("missing \"name\" and was ignored"),
            "got: {}",
            findings[0].message
        );
    }

    #[tokio::test]
    async fn test_dev_engines_findings_non_node_runtime_note() {
        let findings = dev_engines_findings_for(
            &[("package.json", r#"{"devEngines":{"runtime":{"name":"deno","version":"^2.0.0"}}}"#)],
            None,
        )
        .await;

        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        // informational note, not a warning
        assert!(!findings[0].warn);
        assert!(
            findings[0].message.contains("\"deno\", which is not managed by Vite+"),
            "got: {}",
            findings[0].message
        );
    }

    #[tokio::test]
    async fn test_dev_engines_findings_unsupported_package_manager_warn_vs_note() {
        // alone: a warning (nothing usable declared)
        let findings = dev_engines_findings_for(
            &[(
                "package.json",
                r#"{"devEngines":{"packageManager":{"name":"vlt","version":"^1.0.0"}}}"#,
            )],
            None,
        )
        .await;
        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert!(
            findings[0].message.contains("\"vlt\" is not supported"),
            "got: {}",
            findings[0].message
        );

        // alongside a supported entry: an informational note (it is skipped by design)
        let findings = dev_engines_findings_for(
            &[(
                "package.json",
                r#"{
                    "devEngines": {
                        "packageManager": [
                            {"name": "vlt", "version": "^1.0.0"},
                            {"name": "pnpm", "version": "^11.0.0"}
                        ]
                    }
                }"#,
            )],
            None,
        )
        .await;
        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(!findings[0].warn);
        assert!(
            findings[0].message.contains("\"vlt\" is not supported and will be skipped"),
            "got: {}",
            findings[0].message
        );
    }

    #[tokio::test]
    async fn test_dev_engines_findings_node_version_conflict_with_ancestor_manifest() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // The devEngines.runtime declaration lives in an ancestor manifest, not the
        // nearest package.json
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();
        let app_dir = temp_path.join("app");
        tokio::fs::create_dir_all(&app_dir).await.unwrap();
        tokio::fs::write(app_dir.join("package.json"), r#"{"name": "app"}"#).await.unwrap();
        tokio::fs::write(app_dir.join(".node-version"), "20.18.0\n").await.unwrap();

        let findings = collect_dev_engines_findings(&app_dir, None, EnvScope::All).await;
        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert!(
            findings[0].message.contains(".node-version (20.18.0) does not satisfy"),
            "got: {}",
            findings[0].message
        );
    }

    #[tokio::test]
    async fn test_dev_engines_findings_no_conflict_when_dev_engines_wins_resolution() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // A parent .node-version that resolution never reaches: the nearer
        // devEngines.runtime wins, so there is no effective conflict
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();
        let app_dir = temp_path.join("app");
        tokio::fs::create_dir_all(&app_dir).await.unwrap();
        tokio::fs::write(
            app_dir.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();

        let findings = collect_dev_engines_findings(&app_dir, None, EnvScope::All).await;
        assert!(findings.is_empty(), "findings: {:?}", messages(&findings));
    }

    #[tokio::test]
    async fn test_dev_engines_findings_package_manager_checks_use_workspace_root() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // monorepo root: the package.json vp install reads, with a PM conflict
        tokio::fs::write(temp_path.join("pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n")
            .await
            .unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{
  "name": "root",
  "packageManager": "npm@10.5.0",
  "devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}
}
"#,
        )
        .await
        .unwrap();

        // nested package without any package-manager fields
        let app_dir = temp_path.join("packages").join("app");
        tokio::fs::create_dir_all(&app_dir).await.unwrap();
        tokio::fs::write(app_dir.join("package.json"), r#"{"name": "app"}"#).await.unwrap();

        // running from the nested package still diagnoses the workspace root's
        // packageManager vs devEngines.packageManager conflict
        let findings = collect_dev_engines_findings(&app_dir, None, EnvScope::All).await;
        assert_eq!(findings.len(), 1, "findings: {:?}", messages(&findings));
        assert!(findings[0].warn);
        assert_eq!(findings[0].key, "PackageManager");
        assert!(
            findings[0].message.contains("but devEngines.packageManager requires \"pnpm\""),
            "got: {}",
            findings[0].message
        );
    }

    // npm-install-checks: "spec 1" (everything declared and satisfied: no findings)
    #[tokio::test]
    async fn test_dev_engines_findings_all_satisfied() {
        let findings = dev_engines_findings_for(
            &[
                (".node-version", "24.1.0\n"),
                (
                    "package.json",
                    r#"{
                        "engines": {"node": ">=20.0.0"},
                        "packageManager": "yarn@3.2.3",
                        "devEngines": {
                            "runtime": {"name": "node", "version": ">= 20.0.0", "onFail": "error"},
                            "packageManager": {"name": "yarn", "version": "3.2.3", "onFail": "download"}
                        }
                    }"#,
                ),
            ],
            Some(("24.1.0", ".node-version")),
        )
        .await;

        assert!(findings.is_empty(), "findings: {:?}", messages(&findings));
    }

    /// Test helper: extract finding messages for assertion failure output.
    fn messages(findings: &[DevEnginesFinding]) -> Vec<&str> {
        findings.iter().map(|f| f.message.as_str()).collect()
    }

    #[test]
    fn test_format_version_source_distinguishes_package_json_fields() {
        // a real (cross-platform) absolute path; assert against its own display
        // string so the test holds on Windows too
        let temp = TempDir::new().unwrap();
        let pkg = AbsolutePathBuf::new(temp.path().join("package.json")).unwrap();
        let pkg_str = pkg.as_path().display().to_string();
        // both fields live in package.json, so the field name must be shown
        assert_eq!(
            format_version_source("devEngines.runtime", Some(&pkg)),
            format!("{pkg_str} (devEngines.runtime)")
        );
        assert_eq!(
            format_version_source("engines.node", Some(&pkg)),
            format!("{pkg_str} (engines.node)")
        );

        // .node-version is already unambiguous from its path (no suffix appended)
        let nv = AbsolutePathBuf::new(temp.path().join(".node-version")).unwrap();
        assert_eq!(
            format_version_source(".node-version", Some(&nv)),
            nv.as_path().display().to_string()
        );

        // pathless sources fall back to the label
        assert_eq!(format_version_source("default", None), "default");
        assert_eq!(format_version_source("lts", None), "lts");
    }

    #[test]
    fn test_shim_filename_consistency() {
        // All tools should use the same extension pattern
        // On Windows: all .cmd, On Unix: all without extension
        let node = shim_filename("node");
        let npm = shim_filename("npm");
        let npx = shim_filename("npx");

        #[cfg(windows)]
        {
            // All shims should use .exe on Windows (trampoline executables)
            assert_eq!(node, "node.exe");
            assert_eq!(npm, "npm.exe");
            assert_eq!(npx, "npx.exe");
        }

        #[cfg(not(windows))]
        {
            assert_eq!(node, "node");
            assert_eq!(npm, "npm");
            assert_eq!(npx, "npx");
        }
    }

    /// Create a fake executable file in the given directory.
    #[cfg(unix)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(windows)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        let path = dir.join(format!("{name}.exe"));
        std::fs::write(&path, "fake").unwrap();
        path
    }

    #[test]
    fn test_find_system_node_skips_bypass_paths() {
        let temp = TempDir::new().unwrap();
        let dir_a = temp.path().join("bin_a");
        let dir_b = temp.path().join("bin_b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        create_fake_executable(&dir_a, "node");
        create_fake_executable(&dir_b, "node");

        let path = std::env::join_paths([dir_a.as_path(), dir_b.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, Some(dir_a.as_os_str()))],
            || {
                let result = shim::find_system_tool("node");
                assert!(result.is_some(), "Should find node in non-bypassed directory");
                assert!(
                    result.unwrap().as_path().starts_with(&dir_b),
                    "Should find node in dir_b, not dir_a"
                );
            },
        );
    }

    #[test]
    fn test_find_system_node_returns_none_when_all_paths_bypassed() {
        let temp = TempDir::new().unwrap();
        let dir_a = temp.path().join("bin_a");
        std::fs::create_dir_all(&dir_a).unwrap();
        create_fake_executable(&dir_a, "node");

        temp_env::with_vars(
            [("PATH", Some(dir_a.as_os_str())), (env_vars::VP_BYPASS, Some(dir_a.as_os_str()))],
            || {
                let result = shim::find_system_tool("node");
                assert!(result.is_none(), "Should return None when all paths are bypassed");
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_abbreviate_home() {
        temp_env::with_var("HOME", Some("/home/user"), || {
            assert_eq!(abbreviate_home("/home/user/.vite-plus"), "~/.vite-plus");
            // Non-home path should be unchanged
            assert_eq!(abbreviate_home("/usr/local/bin"), "/usr/local/bin");
            assert_eq!(abbreviate_home("/home/user-old/bin"), "/home/user-old/bin");
        });
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_zdotdir() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        let zdotdir = temp.path().join("zdotdir");
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&zdotdir).unwrap();

        std::fs::write(zdotdir.join(".zshenv"), ". \"$HOME/.vite-plus/env\"\n").unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", Some(zdotdir.as_os_str())),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::Zsh,
                        path: ".zshenv",
                        env_file: "env",
                        kind: ShellProfileKind::Main,
                    }],
                );
                assert!(result.is_some(), "Should find .zshenv in ZDOTDIR");
                assert!(result.unwrap().ends_with(".zshenv"));
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_xdg_fish() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        let xdg_config = temp.path().join("xdg_config");
        let fish_dir = xdg_config.join("fish/conf.d");
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&fish_dir).unwrap();

        std::fs::write(fish_dir.join("vite-plus.fish"), "source \"$HOME/.vite-plus/env.fish\"\n")
            .unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", Some(xdg_config.as_os_str())),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::Fish,
                        path: "fish/conf.d/vite-plus.fish",
                        env_file: "env.fish",
                        kind: ShellProfileKind::Snippet,
                    }],
                );
                assert!(result.is_some(), "Should find vite-plus.fish in XDG_CONFIG_HOME");
                assert!(result.unwrap().contains("vite-plus.fish"));
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_xdg_nushell() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        let xdg_data = temp.path().join("xdg_data");
        let fish_dir = xdg_data.join("nushell/vendor/autoload");
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&fish_dir).unwrap();

        std::fs::write(fish_dir.join("vite-plus.nu"), "source '~/.vite-plus/env.nu'\n").unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", Some(xdg_data.as_os_str())),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::NushellData,
                        path: "nushell/vendor/autoload/vite-plus.nu",
                        env_file: "env.nu",
                        kind: ShellProfileKind::Snippet,
                    }],
                );
                assert!(result.is_some(), "Should find vite-plus.nu in XDG_DATA_HOME");
                assert!(result.unwrap().contains("vite-plus.nu"));
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_matches_alternate_quotes_and_skips_comments() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        std::fs::create_dir_all(&fake_home).unwrap();
        let profile = fake_home.join(".profile");

        // (profile content, whether the env sourcing must be reported). The matcher tests in
        // `commands::shell` cover the other spellings.
        let cases = [
            // Quotes that close around `$HOME` still source the env file.
            ("[ -f \"$HOME\"/.vite-plus/env ] && . \"$HOME\"/.vite-plus/env\n", true),
            // A commented-out line does not configure the profile.
            ("# . \"$HOME/.vite-plus/env\"\n", false),
        ];

        for (content, expected) in cases {
            std::fs::write(&profile, content).unwrap();
            temp_env::with_vars(
                [
                    ("HOME", Some(fake_home.as_os_str())),
                    ("ZDOTDIR", None),
                    ("XDG_CONFIG_HOME", None),
                    ("XDG_DATA_HOME", None),
                ],
                || {
                    let result = check_profile_files(
                        &fake_home.join(".vite-plus"),
                        &[ShellProfile {
                            root: ShellProfileRoot::Home,
                            path: ".profile",
                            env_file: "env",
                            kind: ShellProfileKind::Main,
                        }],
                    );
                    assert_eq!(
                        result.is_some(),
                        expected,
                        "content {content:?} reported {:?}",
                        result
                    );
                },
            );
        }
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_posix_env_in_bashrc() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        std::fs::create_dir_all(&fake_home).unwrap();

        std::fs::write(fake_home.join(".bashrc"), "# some config\n. \"$HOME/.vite-plus/env\"\n")
            .unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[
                        ShellProfile {
                            root: ShellProfileRoot::Home,
                            path: ".bashrc",
                            env_file: "env",
                            kind: ShellProfileKind::Main,
                        },
                        ShellProfile {
                            root: ShellProfileRoot::Home,
                            path: ".profile",
                            env_file: "env",
                            kind: ShellProfileKind::Main,
                        },
                    ],
                );
                assert!(result.is_some(), "Should find env sourcing in .bashrc");
                assert_eq!(result.unwrap(), "~/.bashrc");
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_fish_env() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        let fish_dir = fake_home.join(".config/fish");
        std::fs::create_dir_all(&fish_dir).unwrap();

        std::fs::write(fish_dir.join("config.fish"), "source \"$HOME/.vite-plus/env.fish\"\n")
            .unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::Fish,
                        path: "fish/config.fish",
                        env_file: "env.fish",
                        kind: ShellProfileKind::Main,
                    }],
                );
                assert!(result.is_some(), "Should find env.fish sourcing in fish config");
                assert_eq!(result.unwrap(), "~/.config/fish/config.fish");
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_nushell_env() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        let nushell_autoload_path = if cfg!(target_os = "macos") {
            "Library/Application Support/nushell/vendor/autoload"
        } else {
            ".local/share/nushell/vendor/autoload"
        };
        let nushell_autoload_dir = fake_home.join(nushell_autoload_path);
        std::fs::create_dir_all(&nushell_autoload_dir).unwrap();

        std::fs::write(nushell_autoload_dir.join("vite-plus.nu"), "source '~/.vite-plus/env.nu'\n")
            .unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::NushellData,
                        path: "nushell/vendor/autoload/vite-plus.nu",
                        env_file: "env.nu",
                        kind: ShellProfileKind::Snippet,
                    }],
                );
                assert!(result.is_some(), "Should find env.nu sourcing in Nushell autoload");
                assert_eq!(result.unwrap(), format!("~/{nushell_autoload_path}/vite-plus.nu"));
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_returns_none_when_not_found() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        std::fs::create_dir_all(&fake_home).unwrap();

        // Create a .bashrc without vite-plus sourcing
        std::fs::write(fake_home.join(".bashrc"), "# no vite-plus here\nexport FOO=bar\n").unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[
                        ShellProfile {
                            root: ShellProfileRoot::Home,
                            path: ".bashrc",
                            env_file: "env",
                            kind: ShellProfileKind::Main,
                        },
                        ShellProfile {
                            root: ShellProfileRoot::Home,
                            path: ".profile",
                            env_file: "env",
                            kind: ShellProfileKind::Main,
                        },
                    ],
                );
                assert!(result.is_none(), "Should return None when env sourcing not found");
            },
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn test_check_profile_files_finds_absolute_path() {
        let temp = TempDir::new().unwrap();
        let fake_home = temp.path().join("home");
        std::fs::create_dir_all(&fake_home).unwrap();

        // Use absolute path form instead of $HOME
        let abs_path = format!(". \"{}/home/.vite-plus/env\"\n", temp.path().display());
        std::fs::write(fake_home.join(".zshenv"), &abs_path).unwrap();

        temp_env::with_vars(
            [
                ("HOME", Some(fake_home.as_os_str())),
                ("ZDOTDIR", None),
                ("XDG_CONFIG_HOME", None),
                ("XDG_DATA_HOME", None),
            ],
            || {
                let result = check_profile_files(
                    &fake_home.join(".vite-plus"),
                    &[ShellProfile {
                        root: ShellProfileRoot::Zsh,
                        path: ".zshenv",
                        env_file: "env",
                        kind: ShellProfileKind::Main,
                    }],
                );
                assert!(result.is_some(), "Should find absolute path form of env sourcing");
                assert_eq!(result.unwrap(), "~/.zshenv");
            },
        );
    }

    #[test]
    fn test_npm_prefixes_from_path_and_config() {
        let temp = TempDir::new().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let version = "vp_home/js_runtime/node/24.0.0";
        std::fs::create_dir_all(root.join(version)).unwrap();
        #[cfg(windows)]
        let (entries, expected) = {
            std::fs::create_dir(root.join("system")).unwrap();
            std::fs::write(root.join("system/node.exe"), b"").unwrap();
            let entries = ["project", "system", "scoop/bin", "roaming/npm"];
            (entries, vec!["system", "scoop/bin", "roaming/npm"])
        };
        #[cfg(not(windows))]
        let (entries, expected) = {
            use std::os::unix::fs::symlink;
            for dir in ["linked/runtime", "links/bin", "project/tools", "aliased/bin", "real/bin"] {
                std::fs::create_dir_all(root.join(dir)).unwrap();
            }
            std::fs::write(root.join("linked/runtime/node"), b"").unwrap();
            for link in ["links/bin/node", "project/tools/node"] {
                symlink(root.join("linked/runtime/node"), root.join(link)).unwrap();
            }
            symlink(root.join("aliased/bin"), root.join("current")).unwrap();
            symlink(root.join("real"), root.join("named")).unwrap();
            let entries = ["project/tools", "links/bin", "missing/bin", "current", "named/bin"];
            // The name from `PATH` comes before the real one.
            (entries, vec!["linked", "links", "missing", "aliased", "named", "real"])
        };
        let relative = if cfg!(windows) { "tools/npm" } else { "tools/bin" };
        let paths = entries.map(|entry| root.join(entry)).into_iter().chain([relative.into()]);
        let path = std::env::join_paths(paths).unwrap();
        let cwd = std::env::current_dir().unwrap();
        let relative = cwd.join(if cfg!(windows) { "tools/npm" } else { "tools" });
        let mut expected: Vec<_> =
            std::iter::once(version).chain(expected).map(|prefix| root.join(prefix)).collect();
        expected.extend([relative, cwd.join("configured")]);
        vp_shared::EnvConfig::with_vars(
            [
                ("HOME", Some(root.as_os_str())),
                ("USERPROFILE", Some(root.as_os_str())),
                (env_vars::VP_HOME, Some(root.join("vp_home").as_os_str())),
                ("PATH", Some(path.as_os_str())),
                ("npm_config_prefix", None),
                ("Npm_Config_Prefix", None),
                ("NPM_CONFIG_PREFIX", Some("configured".as_ref())),
            ],
            |_| assert_eq!(npm_prefixes(), expected),
        );
    }

    #[test]
    fn test_linked_packages() {
        let temp = TempDir::new().unwrap();
        let bin = temp.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        for (command, file) in [
            ("demo", "demo/cli.js"),
            ("demo-too", "demo/bin/too.js"),
            ("scoped", "@demo/tool/cli.js"),
        ] {
            link_command(&bin.join(command), GLOBAL_LINK, file);
        }
        std::fs::write(bin.join("script"), "node_modules/project/cli.js").unwrap();
        #[cfg(not(windows))]
        std::os::unix::fs::symlink("../node_modules/project/cli.js", bin.join("link")).unwrap();
        let expected = ["@demo/tool", "demo"].map(String::from);
        assert_eq!(linked_packages(&bin, GLOBAL_LINK), BTreeSet::from(expected));
        assert_eq!(linked_packages(&temp.path().join("missing"), GLOBAL_LINK), BTreeSet::new());
    }

    /// Links a command as npm does.
    fn link_command(command: &Path, before_name: &str, file: &str) {
        #[cfg(windows)]
        {
            let file = file.replace('/', "\\");
            let shim = format!("@ECHO off\r\n\"%_prog%\"  \"%dp0%{before_name}{file}\" %*\r\n");
            std::fs::write(command.with_extension("cmd"), shim).unwrap();
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(format!("{before_name}{file}"), command).unwrap();
    }

    #[test]
    fn test_npm_package_version_skips_links() {
        let temp = TempDir::new().unwrap();
        let version = |folder: &str, manifest: &str| {
            let dir = temp.path().join(folder);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), manifest).unwrap();
            npm_package_version(&dir, folder).map(|v| v.to_string())
        };
        let release = r#"{"name":"demo-tool","version":"1.0.1"}"#;
        assert_eq!(version("demo-tool", release).as_deref(), Some("1.0.1"));
        assert_eq!(version("other-name", release), None);
        #[cfg(not(windows))]
        {
            // `npm link` creates such a link.
            let linked = TempDir::new().unwrap();
            let link = linked.path().join("demo-tool");
            std::os::unix::fs::symlink(temp.path().join("demo-tool"), &link).unwrap();
            assert_eq!(npm_package_version(&link, "demo-tool"), None);

            let folder = temp.path().join("piped");
            std::fs::create_dir(&folder).unwrap();
            mkfifo(&folder.join("package.json"));
            assert_eq!(npm_package_version(&folder, "piped"), None);
        }
    }

    /// Reading a named pipe would wait for a writer.
    #[cfg(not(windows))]
    fn mkfifo(path: &Path) {
        let status = vp_shared::EnvConfig::with_path_tools(|| {
            std::process::Command::new("mkfifo").arg(path).status().unwrap()
        });
        assert!(status.success());
    }

    #[tokio::test]
    async fn test_newer_npm_copies() {
        const NAME: &str = "@demo/tool";
        let temp = TempDir::new().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let vp_home = root.join("vp_home");
        let write = |node_modules: &Path, version: &str| {
            let folder = node_modules.join(NAME);
            std::fs::create_dir_all(&folder).unwrap();
            let manifest = serde_json::json!({ "name": NAME, "version": version }).to_string();
            std::fs::write(folder.join("package.json"), manifest).unwrap();
        };
        let (bin, node_modules) =
            if cfg!(windows) { ("npm", "npm/node_modules") } else { ("bin", "lib/node_modules") };
        let npm = ["a", "b"].map(|prefix| root.join(prefix).join(node_modules));
        for (node_modules, prefix) in npm.iter().zip(["a", "b"]) {
            write(node_modules, "1.0.1");
            std::fs::create_dir_all(root.join(prefix).join(bin)).unwrap();
        }
        let path = std::env::join_paths(["a", "b"].map(|dir| root.join(dir).join(bin))).unwrap();
        #[cfg(not(windows))]
        {
            std::fs::create_dir_all(npm[0].join("piped")).unwrap();
            std::fs::create_dir_all(vp_home.join("packages")).unwrap();
            mkfifo(&vp_home.join("packages/piped.json"));
        }
        let vars = [
            (env_vars::VP_HOME, Some(vp_home.as_os_str())),
            ("PATH", Some(path.as_os_str())),
            ("npm_config_prefix", None),
            ("Npm_Config_Prefix", None),
            ("NPM_CONFIG_PREFIX", None),
        ];
        vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            assert_eq!(newer_npm_copies().await, BTreeMap::new());

            let mut package = PackageMetadata::new(
                NAME.into(),
                "1.0.0".into(),
                "24.0.0".into(),
                None,
                vec!["demo".into()],
                Default::default(),
                "npm".into(),
            );
            package.save().await.unwrap();
            // A project can have the same folders, but npm has not linked the command.
            assert_eq!(newer_npm_copies().await, BTreeMap::new());
            for prefix in ["a", "b"] {
                let bin = root.join(prefix).join(bin);
                link_command(&bin.join("demo"), GLOBAL_LINK, "@demo/tool/cli.js");
                link_command(&bin.join("piped"), GLOBAL_LINK, "piped/cli.js");
            }
            // A project can link its own command. The folder of the global packages can also have
            // packages that npm installed without `-g`.
            let is_project = async || newer_npm_copies().await[NAME].2 == npm[1];
            let local = npm[0].join(".bin");
            std::fs::create_dir(&local).unwrap();
            link_command(&local.join("other"), LOCAL_LINK, "other/cli.js");
            assert!(!is_project().await);
            link_command(&local.join("demo-cli"), LOCAL_LINK, "@demo/tool/cli.js");
            assert!(is_project().await);
            let lock = npm[0].join(".package-lock.json");
            for (package, version, expected) in
                [("other", "1.0.1", false), (NAME, "1.0.0", false), (NAME, "1.0.1", true)]
            {
                let key = format!("node_modules/{package}");
                let content = serde_json::json!({ "packages": { key: { "version": version } } });
                std::fs::write(&lock, content.to_string()).unwrap();
                assert_eq!(is_project().await, expected, "{package} {version}");
            }
            std::fs::remove_file(lock).unwrap();
            std::fs::remove_dir_all(local).unwrap();
            assert!(!is_project().await);
            let modules = npm[0].join(".modules.yaml");
            std::fs::write(&modules, "nodeLinker: hoisted").unwrap();
            assert!(is_project().await);
            std::fs::remove_file(modules).unwrap();

            // The record says 1.0.0, but the tool can change the version in Vite+'s folder.
            let own = package.installation_dir().unwrap().join("lib/node_modules");
            for (vite_plus, copies, expected) in [
                (None, ["1.0.1", "1.0.0"], Some(("1.0.0", 0))),
                (None, ["1.0.0", "1.0.0"], None),
                (Some("1.0.0"), ["1.0.1", "1.0.2"], Some(("1.0.0", 1))),
                (Some("1.0.0"), ["1.0.2", "1.0.1"], Some(("1.0.0", 0))),
                (Some("1.0.0"), ["2.0.0-beta.1", "1.0.0"], None),
                (Some("1.0.1"), ["1.0.1", "1.0.0"], None),
                (Some("1.0.1"), ["1.0.0", "1.0.2"], Some(("1.0.1", 1))),
                (Some("0.9.0"), ["1.0.0", "0.9.0"], Some(("0.9.0", 0))),
                (Some("2.0.0-beta.1"), ["1.0.1", "1.0.0"], None),
            ] {
                if let Some(version) = vite_plus {
                    write(own.as_path(), version);
                }
                std::iter::zip(&npm, copies).for_each(|(dir, version)| write(dir, version));
                let found = newer_npm_copies().await.remove(NAME);
                let found =
                    found.map(|(ver, newer, dir)| (ver.to_string(), newer.to_string(), dir));
                let expected =
                    expected.map(|(ver, i)| (ver.into(), copies[i].into(), npm[i].clone()));
                assert_eq!(found, expected, "{vite_plus:?} {copies:?}");
            }

            write(&npm[0], "3.0.0");
            assert_eq!(newer_npm_copies().await.len(), 1);
            #[cfg(not(windows))]
            {
                // Two prefixes can share one of their folders.
                let [a, b] = ["a/bin", "b/bin"].map(|dir| root.join(dir));
                std::fs::remove_file(a.join("demo")).unwrap();
                std::fs::remove_dir_all(&npm[1]).unwrap();
                std::os::unix::fs::symlink(&npm[0], &npm[1]).unwrap();
                assert_eq!(newer_npm_copies().await[NAME].2, npm[1]);
                std::fs::remove_file(&npm[1]).unwrap();
                std::fs::rename(&npm[0], &npm[1]).unwrap();
                std::fs::create_dir(&npm[0]).unwrap();
                std::fs::remove_dir_all(&a).unwrap();
                std::os::unix::fs::symlink(b, a).unwrap();
                assert_eq!(newer_npm_copies().await[NAME].2, npm[1]);
            }
            package.source_spec = Some("file:/tmp/demo-tool.tgz".into());
            package.save().await.unwrap();
            assert_eq!(newer_npm_copies().await, BTreeMap::new());
        })
        .await;
    }

    #[test]
    fn test_doctor_checks_only_packages_updated_from_the_registry() {
        let package = |name: &str, version_spec: Option<&str>, source_spec: Option<&str>| {
            let mut package = PackageMetadata::new(
                name.into(),
                "1.0.0".into(),
                "24.0.0".into(),
                None,
                vec![],
                Default::default(),
                "npm".into(),
            );
            package.version_spec = version_spec.map(Into::into);
            package.source_spec = source_spec.map(Into::into);
            is_updated_from_registry(&package)
        };
        assert!(package("demo-tool", None, None));
        assert!(package("demo-tool", Some("1.0.0"), None));
        assert!(!package("demo-tool", Some("npm:other@^1"), None));
        assert!(!package("demo-tool", None, Some("file:/tmp/demo-tool.tgz")));
        assert!(!package("npm", None, None));
        assert!(!package("pnpm", None, None));
    }
}
