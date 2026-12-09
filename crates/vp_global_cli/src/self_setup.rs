//! First-start installation followed by command execution through the deployed binary.

mod external;
mod runtime;
mod shell;

use std::{path::Path, process::ExitCode};

use dialoguer::{Confirm, theme::ColorfulTheme};
use external::SetupStatus;
pub(crate) use external::package_complete;
use vp_pm_cli::PackageManagerType;
use vp_setup::{SELF_SETUP_MARKER, VP_BINARY_NAME, install, is_commit_preview_version};
use vp_shared::{EnvConfig, ManagerPreference, env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::{
    commands::env::{EnvScope, config, setup},
    error::Error,
};

/// Reuse a completed external installation without ever starting or repairing setup.
/// Missing, stale, unreadable or malformed receipts leave completion on its quiet fallback.
pub(crate) async fn complete_from_existing_install() -> Option<ExitCode> {
    let binary = std::env::current_exe().ok()?;
    #[cfg(target_os = "macos")]
    let binary = std::fs::canonicalize(binary).ok()?;
    let bin = binary.parent()?;
    if bin.join(SELF_SETUP_MARKER).try_exists().ok()? {
        return None;
    }
    let data = normalize_target(&EnvConfig::get().dirs.data).ok()?;
    if dunce::simplified(&binary).starts_with(dunce::simplified(data.as_path())) {
        return None;
    }
    let state = external::SetupState::new(&binary, local_install_version().as_deref()).ok()?;
    let installed = state.completed_binary(has_bundled_package(&binary)).await.ok()??;
    let real_installed = std::fs::canonicalize(&installed).ok()?;
    if real_installed == binary || !real_installed.parent()?.join(SELF_SETUP_MARKER).is_file() {
        return None;
    }
    execute_installed(&binary, &installed, false).ok().flatten()
}

pub(crate) async fn maybe_run() -> Result<Option<ExitCode>, Error> {
    let shell = std::env::var(env_vars::VP_SELF_SETUP_SHELL).ok();
    if let Some(shell) = shell.as_deref() {
        if !matches!(shell, "sh" | "powershell") {
            return Err(Error::Other("VP_SELF_SETUP_SHELL must be sh or powershell".into()));
        }
        vp_shared::validate_vp_dir_env().map_err(|error| Error::Other(error.to_string().into()))?;
        output::route_user_output_to_stderr();
    }
    let binary = std::env::current_exe()?;
    // macOS can return the invoking symlink; its parent is the shared shim directory.
    #[cfg(target_os = "macos")]
    let binary = std::fs::canonicalize(binary)?;
    let bin = binary.parent().ok_or(Error::CliBinaryNotFound)?;
    // Once the binary path is resolved, normal commands only check marker existence.
    if !crate::homebrew::owns_current_exe() && bin.join(SELF_SETUP_MARKER).try_exists()? {
        if let Some(shell) = shell.as_deref() {
            print_shell_result(shell);
            return Ok(Some(ExitCode::SUCCESS));
        }
        return Ok(None);
    }

    vp_shared::validate_vp_dir_env().map_err(|error| Error::Other(error.to_string().into()))?;
    let data = normalize_target(&EnvConfig::get().dirs.data)?;
    let external = if !crate::homebrew::owns_current_exe()
        && dunce::simplified(&binary).starts_with(dunce::simplified(data.as_path()))
    {
        None
    } else {
        Some(external::SetupState::new(&binary, local_install_version().as_deref())?)
    };
    let bundled = external.is_some() && has_bundled_package(&binary);
    let user_package = crate::homebrew::user_package_dir()?;
    let retains_binary = bundled || user_package.is_some();
    // Installers explicitly request setup, including same-version reinstalls.
    let explicit_setup =
        shell.is_some() || std::env::var_os(env_vars::VP_SELF_SETUP_REPLACE_EXISTING).is_some();
    let setup_status = async || match &external {
        Some(state) if !explicit_setup => {
            state.status(retains_binary, user_package.as_deref()).await
        }
        _ => Ok(SetupStatus::Missing),
    };
    if let SetupStatus::Complete(installed) = setup_status().await? {
        return reuse_installed(&binary, &installed);
    }
    // Claim fresh roots before the setup lock, preferences, or payload make them nonempty.
    crate::install_dirs::prepare(&EnvConfig::get().dirs)?;
    let lock = if let Some(state) = &external { Some(state.lock().await?) } else { None };
    // Another invocation may have completed setup or saved a mode change while we waited.
    let reuse_preferences = match setup_status().await? {
        SetupStatus::Complete(installed) => {
            drop(lock);
            return reuse_installed(&binary, &installed);
        }
        SetupStatus::PreferencesSaved => {
            crate::homebrew::owns_current_exe() && !EnvConfig::get().env_forbidden
        }
        SetupStatus::Missing => false,
    };
    // Setup diagnostics must not pollute the original command's machine-readable stdout.
    output::route_user_output_to_stderr();
    let installed_binary =
        run(&binary, bundled, user_package.as_deref(), reuse_preferences).await?;
    if let Some(state) = external {
        state.save(&installed_binary).await?;
    }
    drop(lock);
    output::success("Vite+ setup complete.");
    if let Some(shell) = shell.as_deref() {
        print_shell_result(shell);
        return Ok(Some(ExitCode::SUCCESS));
    }
    execute_installed(&binary, &installed_binary, true)
}

fn reuse_installed(current: &Path, installed: &AbsolutePath) -> Result<Option<ExitCode>, Error> {
    if installed.as_path() == current {
        return Ok(None);
    }
    execute_installed(current, installed, false)
}

/// Run the command in the installation at `binary`, which `launcher` set up.
fn execute_installed(
    launcher: &Path,
    binary: &AbsolutePath,
    just_installed: bool,
) -> Result<Option<ExitCode>, Error> {
    let mut args = std::env::args_os();
    let argv0 = args.next();
    let shim_tool =
        argv0.as_deref().and_then(|name| name.to_str()).and_then(crate::shim::detect_shim_tool);
    if just_installed
        && args.len() == 0
        && shim_tool.is_none()
        && std::env::var_os("VP_COMPLETE").is_none()
    {
        return Ok(Some(ExitCode::SUCCESS));
    }
    let mut command = installed_command(launcher, binary, args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        if let Some(argv0) = argv0 {
            command.arg0(argv0);
        }
        Err(command.exec().into())
    }
    #[cfg(windows)]
    {
        if let Some(tool) = shim_tool {
            command.env(env_vars::VP_SHIM_TOOL, tool);
        }
        let status = command.status()?;
        Ok(Some(ExitCode::from(vp_shared::exit_code_from_status(status) as u8)))
    }
}

/// Re-enter through the marked installation at `binary`, inheriting cwd, environment
/// and stdio. `launcher` stays on the user's `PATH`, so `VP_CLI_LAUNCHER` lets a
/// `vp run` task recognize it as this global CLI.
fn installed_command(
    launcher: &Path,
    binary: &AbsolutePath,
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> std::process::Command {
    let mut command = std::process::Command::new(binary.as_path());
    command.args(args).env(env_vars::VP_CLI_LAUNCHER, launcher);
    command
}

pub(crate) fn has_bundled_package(binary: &Path) -> bool {
    let Some(prefix) = binary.parent().and_then(Path::parent) else { return false };
    let package = prefix.join("node_modules/vite-plus");
    // Unix shims can target an external binary; Windows trampolines need the managed layout.
    cfg!(unix) && package.join("package.json").is_file() && package.join("dist/bin.js").is_file()
}

fn local_install_version() -> Option<String> {
    let skip_deps = std::env::var_os("VP_SKIP_DEPS_INSTALL")?;
    if skip_deps.is_empty() {
        return None;
    }
    std::env::var("VP_VERSION").ok()
}

// Only successful setup emits executable output; logs use stderr in this mode.
fn print_shell_result(shell: &str) {
    let dirs = &EnvConfig::get().dirs;
    for (sh_name, powershell_name, path) in [
        ("INSTALL_DIR", "InstallDir", &dirs.data),
        ("SHIM_DIR", "ShimDir", &dirs.bin),
        ("CACHE_DIR", "CacheDir", &dirs.cache),
        ("CONFIG_DIR", "ConfigDir", &dirs.config),
        ("STATE_DIR", "StateDir", &dirs.state),
    ] {
        let value = path.to_string();
        if shell == "powershell" {
            vp_shared::output::print_stdout_line(format_args!(
                "$script:{powershell_name} = '{}'",
                setup::escape_powershell_single_quoted_string(&value)
            ));
        } else {
            vp_shared::output::print_stdout_line(format_args!(
                "{sh_name}=\"{}\"",
                setup::escape_posix_double_quoted_string(&value)
            ));
        }
    }
}

/// Setup Vite+ for the first run
async fn run(
    source: &Path,
    bundled: bool,
    user_package: Option<&AbsolutePath>,
    reuse_preferences: bool,
) -> Result<AbsolutePathBuf, Error> {
    let env = EnvConfig::get();
    let dirs = &env.dirs;
    let active_binary = dirs.data.join("current").join("bin").join(VP_BINARY_NAME);
    let in_place = same_file::is_same_file(source, active_binary.as_path()).unwrap_or(false);
    // External package managers own their payload. Only set up the user's config and shims.
    let externally_owned = bundled || user_package.is_some();
    let deploy = !in_place && !externally_owned;
    #[cfg(windows)]
    if !in_place
        && ["vp.exe", "vpx.exe", "vpr.exe"]
            .iter()
            .any(|name| std::fs::symlink_metadata(dirs.bin.join(name)).is_ok())
        && !env.is_ci
        && std::env::var(env_vars::VP_SELF_SETUP_REPLACE_EXISTING).as_deref() != Ok("1")
        && !confirm(
            &format!("Replace existing Vite+ commands in {}?", dirs.bin.as_path().display()),
            false,
        )?
    {
        return Err(Error::Other(
            "Installation cancelled; existing Vite+ commands were kept.".into(),
        ));
    }
    let previous_install = if deploy { previous_install()? } else { None };
    // A package upgrade can change the executable path or expire its receipt.
    // Preferences belong to the user, not to that particular binary.
    let configured = externally_owned && config::get_config_path()?.as_path().is_file();
    let reuse_preferences = reuse_preferences && configured;
    let node_override = node_management_override();
    let default_mode = if in_place || configured || node_override.is_some() {
        None
    } else {
        management_default()?
    };
    let version = env!("CARGO_PKG_VERSION");
    let registry = std::env::var(env_vars::NPM_CONFIG_REGISTRY)
        .or_else(|_| std::env::var(env_vars::NPM_CONFIG_REGISTRY_UPPER))
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            is_commit_preview_version(version)
                .then(|| "https://registry-bridge.viteplus.dev/".to_string())
        });
    let registry = registry.as_deref();
    // The local bootstrap provisions JS dependencies itself after this invocation.
    let skip_deps = std::env::var_os("VP_SKIP_DEPS_INSTALL").is_some_and(|value| !value.is_empty());
    let local_version = local_install_version();
    let install_version = local_version.as_deref().unwrap_or(version);
    if !in_place
        && (install_version.is_empty()
            || Path::new(install_version).components().count() != 1
            || !matches!(
                Path::new(install_version).components().next(),
                Some(std::path::Component::Normal(_))
            ))
    {
        return Err(Error::Other("Invalid local installation version".into()));
    }

    // VP_ENV_FORBIDDEN=1 installs with the system node and pnpm. Check them before
    // changing anything: a same-version reinstall reuses the active directory, and
    // Homebrew setup saves preferences and creates its package directory below.
    let system_tools = if env.env_forbidden && !skip_deps && !bundled {
        let source = AbsolutePathBuf::new(source.to_path_buf()).ok_or(Error::CliBinaryNotFound)?;
        let installs = if let Some(package) = user_package {
            !external::package_complete(&source, package).await?
        } else if deploy {
            true
        } else {
            // An in-place setup completes the version directory it runs from. Missing or
            // stale installation receipts reinstall, as the lockfile preparation below decides.
            let version_dir = source.parent().and_then(|bin| bin.parent());
            match version_dir {
                Some(version_dir) => {
                    !version_dir.join("node_modules/vite-plus/package.json").as_path().is_file()
                        || !vp_setup::lockfile::is_complete(&source, version_dir).await?
                }
                None => true,
            }
        };
        if installs {
            Some(install::system_install_tools(Some(&runtime::cli_node_range())).await?)
        } else {
            None
        }
    } else {
        None
    };

    // Standalone deployment shares the upgrade lock. In-place setup may run
    // inside an upgrade child, so it must not reacquire the parent's lock.
    let _install_lock =
        if deploy { Some(install::lock_install_dir(&dirs.data).await?) } else { None };

    // 1. Prepare the payload before activating it. Upgrade has already done this in the in-place case.
    let previous_version = install::read_current_version(&dirs.data).await;
    // Homebrew saves preferences before network work so a retry does not ask again.
    let install_node_mode = if user_package.is_some() {
        let settings = if reuse_preferences {
            config::load_config().await?
        } else {
            save_management_preferences(node_override, default_mode).await?
        };
        settings.node_shim_mode
    } else {
        config::ShimMode::Managed
    };
    let version_dir = if let Some(package) = user_package {
        tokio::fs::create_dir_all(package.join("bin")).await?;
        package.to_absolute_path_buf()
    } else if deploy {
        let name =
            install::target_install_dir_name(install_version, previous_version.as_deref(), true);
        dirs.data.join(name)
    } else {
        AbsolutePathBuf::new(
            source.parent().and_then(Path::parent).ok_or(Error::CliBinaryNotFound)?.to_path_buf(),
        )
        .ok_or(Error::CliBinaryNotFound)?
    };
    let binary = if externally_owned {
        AbsolutePathBuf::new(source.to_path_buf()).ok_or(Error::CliBinaryNotFound)?
    } else {
        version_dir.join("bin").join(VP_BINARY_NAME)
    };
    if deploy {
        tokio::fs::create_dir_all(version_dir.join("bin")).await?;
        install::clear_self_setup_marker(&version_dir).await?;
        if !same_file::is_same_file(source, binary.as_path()).unwrap_or(false) {
            // A failed install can leave a read-only copy from a package manager.
            // Replace it atomically instead of opening it for writing on retry.
            let temporary = tempfile::NamedTempFile::new_in(version_dir.join("bin"))?;
            tokio::fs::copy(source, temporary.path()).await?;
            temporary.persist(binary.as_path()).map_err(|error| error.error)?;
        }
    }
    // Old upgrade clients and interrupted installs may leave an incomplete tree.
    // Only an explicit lockfile bypass can reuse a completed unlocked install.
    let needs_dependency_install = if !skip_deps && !bundled {
        let source = AbsolutePathBuf::new(source.to_path_buf()).ok_or(Error::CliBinaryNotFound)?;
        vp_setup::lockfile::prepare(&source, &version_dir, version, registry).await?
    } else {
        false
    };
    let needs_deps = needs_dependency_install
        || if let Some(package) = user_package {
            !external::package_complete(&binary, package).await?
        } else {
            !version_dir.join("node_modules/vite-plus/package.json").as_path().is_file()
        };
    // Standalone retries also return the selected runtime when dependencies already exist.
    let node_version =
        if !skip_deps && (deploy || needs_deps) { runtime::resolve().await? } else { None };
    if needs_deps {
        output::info(&format!("installing vite-plus@{version}..."));
        install::generate_wrapper_package_json(&version_dir, version).await?;
        if !skip_deps {
            // Setup can discover an incomplete installation after the initial check.
            let tools = match system_tools {
                None if env.env_forbidden => {
                    Some(install::system_install_tools(Some(&runtime::cli_node_range())).await?)
                }
                tools => tools,
            };
            let preferred = if let Some(tools) = &tools {
                Some(install::NodeVersion::System(tools))
            } else {
                runtime::preferred_for_install(
                    node_version.as_deref(),
                    install_node_mode,
                    &version_dir,
                )
                .await
            };
            install::install_production_deps(&version_dir, registry, true, preferred).await?;
        }
        if user_package.is_some() && !external::package_matches_binary(&version_dir) {
            return Err(Error::Other("Vite+ dependencies do not match this CLI version".into()));
        }
    }
    if let Some(package) = user_package
        && !external::package_complete(&binary, package).await?
    {
        // Legacy archives and local dependency bypasses may not produce a receipt.
        // Never re-execute into setup when the payload cannot pass its completion check.
        return Err(Error::Other(
            "Homebrew dependency installation has no matching completion receipt. Reinstall a formula with a published installation lockfile."
                .into(),
        ));
    }
    if let Some(version) = node_version {
        runtime::write_resolution(&version).await?;
    }
    #[cfg(windows)]
    if !bundled && !version_dir.join("bin/vp-shim.exe").as_path().is_file() {
        let sibling = source.with_file_name("vp-shim.exe");
        if sibling.is_file() {
            tokio::fs::copy(sibling, version_dir.join("bin/vp-shim.exe")).await?;
        } else {
            // The standalone Windows executable needs its companion trampoline, which is not a JS dependency.
            let suffix = vp_setup::platform::detect_platform_suffix()?;
            let resolved =
                vp_setup::registry::resolve_platform_package(version, &suffix, registry).await?;
            let data =
                vp_pm_cli::HttpClient::new().get_bytes(&resolved.platform_tarball_url).await?;
            vp_setup::integrity::verify_integrity(&data, &resolved.platform_integrity)?;
            let temporary = tempfile::tempdir()?;
            let temporary_dir = AbsolutePathBuf::new(temporary.path().to_path_buf())
                .ok_or(Error::CliBinaryNotFound)?;
            install::extract_platform_package(&data, &temporary_dir).await?;
            tokio::fs::copy(
                temporary_dir.join("bin/vp-shim.exe"),
                version_dir.join("bin/vp-shim.exe"),
            )
            .await?;
        }
    }

    if !in_place {
        // Prepare the payload first, then let the old uninstaller clean its shell entries before writing ours.
        if deploy {
            remove_previous_install(previous_install.as_deref()).await?;
        }
        configure_shell().await;
        if user_package.is_none() && !reuse_preferences {
            save_management_preferences(node_override, default_mode).await?;
        }
    }

    // Existing Windows installs also need the fallback directory in their persistent PATH.
    #[cfg(windows)]
    if in_place && may_modify_shell() {
        shell::configure().await?;
    }

    // 2. Activate a standalone download; an upgrade hook must not overwrite rollback history.
    if deploy {
        install::save_previous_version(&dirs.data).await?;
        let name = version_dir
            .as_path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(Error::CliBinaryNotFound)?;
        install::swap_current_link(&dirs.data, name).await?;
    }

    // 3. Run setup in this process. Spawning the unmarked binary here would reenter self-setup.
    tokio::fs::create_dir_all(&dirs.bin).await?;
    // Setup places each tool according to its effective management mode.
    setup::execute_for_binary(binary.as_path(), true, true, false).await?;
    if deploy {
        let name = version_dir
            .as_path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(Error::CliBinaryNotFound)?;
        let mut protected = vec![name];
        if let Some(previous) = previous_version.as_deref() {
            protected.push(previous);
        }
        if let Err(error) =
            install::cleanup_old_versions(&dirs.data, vp_setup::MAX_VERSIONS_KEEP, &protected).await
        {
            output::warn(&format!("Old version cleanup failed: {error}"));
        }
    }

    // A failure above leaves the marker absent so a later launch can retry.
    if !externally_owned {
        tokio::fs::write(version_dir.join("bin").join(SELF_SETUP_MARKER), b"").await?;
    }
    Ok(binary)
}

fn node_management_override() -> Option<config::ShimMode> {
    let env = EnvConfig::get();
    env.env_forbidden
        .then_some(config::ShimMode::SystemFirst)
        .or_else(|| shim_mode(env.node_manager))
}

/// Whether setup may persist this installation in the user's shell profiles
/// and, on Windows, in the user `PATH`.
///
/// `VP_SELF_SETUP_NO_MODIFY_PATH=1` always opts out. Setup that no installer
/// requested also skips the change when `VP_HOME` or a `VP_*_DIR` variable
/// selects the directories. That override belongs to the process that set it,
/// such as a test or a one-off command. Persisting it would send every new
/// shell to that root, and an externally owned binary runs this setup once for
/// each new root. Homebrew `vp` never sees `VP_HOME` here, because `main`
/// removes it.
fn may_modify_shell() -> bool {
    if std::env::var(env_vars::VP_SELF_SETUP_NO_MODIFY_PATH).as_deref() == Ok("1") {
        return false;
    }
    let installer_request = std::env::var_os(env_vars::VP_SELF_SETUP_SHELL).is_some()
        || std::env::var_os(env_vars::VP_SELF_SETUP_REPLACE_EXISTING).is_some();
    if !installer_request && vp_shared::dir_env_override_set() {
        output::note(
            "Skipped shell profile changes because VP_HOME or VP_*_DIR is set. Run `vp env doctor` with the same variables to see how to load this installation.",
        );
        return false;
    }
    true
}

async fn configure_shell() {
    if may_modify_shell()
        && let Err(error) = shell::configure().await
    {
        output::warn(&format!(
            "Could not configure shell profiles: {error}. Add {} to PATH manually.",
            EnvConfig::get().dirs.bin.as_path().display()
        ));
    }
}

/// Serialize Homebrew mode changes with first-start setup without installing dependencies.
pub(crate) async fn change_mode(scope: EnvScope, mode: config::ShimMode) -> Result<(), Error> {
    let binary = std::env::current_exe()?;
    let Some(homebrew) = crate::homebrew::current() else {
        return apply_mode_change(&binary, config::load_config().await?, scope, mode).await;
    };

    crate::install_dirs::prepare(&EnvConfig::get().dirs)?;
    let state =
        external::SetupState::new(homebrew.binary.as_path(), local_install_version().as_deref())?;
    let _lock = state.lock().await?;
    let settings = prepare_mode_change(scope, &binary).await?;
    apply_mode_change(&binary, settings, scope, mode).await?;
    state.save_preferences().await
}

async fn apply_mode_change(
    binary: &Path,
    mut settings: config::Config,
    scope: EnvScope,
    mode: config::ShimMode,
) -> Result<(), Error> {
    if let EnvScope::PackageManager(package_manager) = scope {
        settings.set_package_manager_shim_mode(package_manager, mode);
    } else {
        settings.set_shim_modes(scope.includes_node(), scope.includes_package_managers(), mode);
    }
    setup::refresh_shims(binary, &settings, false, false).await?;
    config::save_config(&settings).await?;
    Ok(())
}

async fn prepare_mode_change(scope: EnvScope, binary: &Path) -> Result<config::Config, Error> {
    let dirs = &EnvConfig::get().dirs;
    #[cfg(unix)]
    setup::ensure_vp_link(binary, &dirs.bin).await?;
    if !dirs.config.join("env").as_path().try_exists()? {
        setup::create_env_files().await?;
        configure_shell().await;
    }
    // An unscoped command already specifies the mode for every tool.
    if scope == EnvScope::All {
        return Ok(config::load_config().await?);
    }
    let mut settings = if config::get_config_path()?.as_path().try_exists()? {
        config::load_config().await?
    } else {
        // An explicit mode change skips the combined prompt. Detect other tools independently.
        let node_mode = node_management_override().or_else(|| {
            (!scope.includes_node()
                && crate::shim::dispatch::find_tool_outside_vite_plus("node").is_some())
            .then_some(config::ShimMode::SystemFirst)
        });
        save_management_preferences(node_mode, None).await?
    };
    // Detect existing system tools before creating shims for unconfigured families.
    setup::initialize_package_manager_shim_modes(binary, &mut settings).await?;
    Ok(settings)
}

async fn save_management_preferences(
    node_override: Option<config::ShimMode>,
    default_mode: Option<config::ShimMode>,
) -> Result<config::Config, Error> {
    let env = EnvConfig::get();
    let mut settings = config::load_config().await?;
    if let Some(mode) = node_override.or(default_mode) {
        settings.node_shim_mode = mode;
    }
    // VP_ENV_FORBIDDEN=1 places every package manager after the system tools too.
    let forbidden = env.env_forbidden.then_some(config::ShimMode::SystemFirst);
    let pm_mode = shim_mode(env.pm_manager).or(default_mode);
    for (family, preference) in [
        (PackageManagerType::Npm, env.npm_manager),
        (PackageManagerType::Pnpm, env.pnpm_manager),
        (PackageManagerType::Yarn, env.yarn_manager),
        (PackageManagerType::Bun, env.bun_manager),
    ] {
        if let Some(mode) = forbidden.or_else(|| shim_mode(preference)).or(pm_mode) {
            settings.set_package_manager_shim_mode(family, mode);
        }
    }
    config::save_config(&settings).await?;
    Ok(settings)
}

fn interactive() -> bool {
    std::env::var_os("CI").is_none() && vp_shared::is_stderr_terminal()
}

fn find_on_path(name: &str) -> Option<AbsolutePathBuf> {
    let cwd = vt_path::current_dir().ok()?;
    vp_command::resolve_bin(name, None, &cwd).ok()
}

fn confirm(prompt: &str, default: bool) -> Result<bool, Error> {
    if !interactive() {
        return Ok(false);
    }
    Confirm::with_theme(&ColorfulTheme::default())
        .with_prompt(prompt)
        .default(default)
        .interact()
        .map_err(|error| Error::Other(error.to_string().into()))
}

fn shim_mode(preference: Option<ManagerPreference>) -> Option<config::ShimMode> {
    match preference? {
        ManagerPreference::Yes => Some(config::ShimMode::Managed),
        ManagerPreference::No => Some(config::ShimMode::SystemFirst),
    }
}

fn management_default() -> Result<Option<config::ShimMode>, Error> {
    let dirs = &EnvConfig::get().dirs;
    let node = dirs.bin.join(setup::shim_filename("node"));
    let exists = std::fs::symlink_metadata(&node).is_ok();
    #[cfg(unix)]
    let owned = std::fs::symlink_metadata(&node)
        .is_ok_and(|metadata| metadata.file_type().is_symlink())
        && same_file::is_same_file(&node, dirs.data.join("current/bin/vp")).unwrap_or(false);
    #[cfg(windows)]
    let owned = exists && dirs.owns_windows_trampoline(node.as_path());
    if owned {
        // Refresh existing shims without undoing a user's `vp env off` preference.
        return Ok(None);
    }
    let automatic = ["CI", "CODESPACES", "REMOTE_CONTAINERS", "DEVPOD"]
        .iter()
        .any(|name| std::env::var_os(name).is_some())
        || find_on_path("node").is_none();
    if !exists && automatic {
        return Ok(Some(config::ShimMode::Managed));
    }
    let enable =
        confirm("Would you like Vite+ to manage your Node.js and package-manager versions?", true)?;
    Ok(Some(if enable { config::ShimMode::Managed } else { config::ShimMode::SystemFirst }))
}

// PATH discovery only offers cleanup after an explicit move; VpDirs remains the authority for the target.
fn previous_install() -> Result<Option<AbsolutePathBuf>, Error> {
    let env = EnvConfig::get();
    if !env.dir_envs.contains_key(env_vars::VP_HOME) {
        return Ok(None);
    }
    let Some(vp) = find_on_path("vp") else { return Ok(None) };
    let Some(root) = vp.parent().and_then(|bin| bin.parent()) else { return Ok(None) };
    let root =
        AbsolutePathBuf::new(std::fs::canonicalize(root)?).ok_or(Error::CliBinaryNotFound)?;
    let target = normalize_target(&env.dirs.data)?;
    if root.parent().is_none()
        || root == target
        || root == env.user_home
        || ["/", "/bin", "/opt", "/usr", "/usr/bin", "/usr/local", "/usr/local/bin"]
            .iter()
            .any(|path| root.as_path() == Path::new(path))
    {
        return Ok(None);
    }
    let has_entrypoint = ["vp", "vp.exe", "vp.cmd"]
        .iter()
        .any(|name| root.join("bin").join(name).as_path().is_file());
    if !root.join("current").as_path().exists() || !has_entrypoint {
        return Ok(None);
    }
    if root.as_path().starts_with(target.as_path()) || target.as_path().starts_with(root.as_path())
    {
        return Err(Error::Other(format!("The previous Vite+ install at {} overlaps with the new installation at {}. Choose a directory that does not overlap.", root.as_path().display(), target.as_path().display()).into()));
    }
    Ok(Some(root))
}

fn normalize_target(path: &AbsolutePath) -> Result<AbsolutePathBuf, Error> {
    if path.as_path().exists() {
        return AbsolutePathBuf::new(std::fs::canonicalize(path)?).ok_or(Error::CliBinaryNotFound);
    }
    let parent = path.parent().ok_or(Error::CliBinaryNotFound)?;
    let name = path.as_path().file_name().ok_or(Error::CliBinaryNotFound)?;
    Ok(normalize_target(parent)?.join(name))
}

async fn remove_previous_install(previous: Option<&AbsolutePath>) -> Result<(), Error> {
    let Some(previous) = previous else { return Ok(()) };
    if !confirm(
        &format!(
            "Found a previous Vite+ install at {previous}. Remove the previous install directory?"
        ),
        false,
    )? {
        return Ok(());
    }
    let binary = previous.join("current/bin").join(VP_BINARY_NAME);
    // An unmarked new-style installation may consume the first invocation as setup.
    for _ in 0..2 {
        let result = tokio::process::Command::new(binary.as_path())
            .args(["implode", "--yes"])
            // The old installation must dispatch implode instead of returning bootstrap paths.
            .env_remove(env_vars::VP_SELF_SETUP_SHELL)
            .env(env_vars::VP_HOME, previous.as_path())
            .output()
            .await;
        match result {
            Ok(result) if result.status.success() => {
                if !binary.as_path().exists() {
                    output::success("Removed previous Vite+ install.");
                    return Ok(());
                }
            }
            Ok(result) => {
                output::warn(&format!(
                    "Could not remove previous Vite+ install: {}",
                    String::from_utf8_lossy(&result.stderr)
                ));
                return Ok(());
            }
            Err(error) => {
                output::warn(&format!("Could not remove previous Vite+ install: {error}"));
                return Ok(());
            }
        }
    }
    output::warn("The previous Vite+ installation is still present.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::ffi::{OsStr, OsString};

    use super::*;

    #[test]
    fn the_installed_binary_names_its_launcher() {
        let launcher = Path::new("/ci/tools/vp");
        let binary =
            AbsolutePathBuf::new(std::env::temp_dir().join("vp-home/1.0.0/bin/vp")).unwrap();
        let command = installed_command(launcher, &binary, [OsString::from("run"), "build".into()]);
        assert_eq!(command.get_program(), binary.as_path());
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["run", "build"]);
        let launcher_env =
            command.get_envs().find(|(name, _)| *name == OsStr::new(env_vars::VP_CLI_LAUNCHER));
        assert_eq!(
            launcher_env,
            Some((OsStr::new(env_vars::VP_CLI_LAUNCHER), Some(launcher.as_os_str())))
        );
    }
}
