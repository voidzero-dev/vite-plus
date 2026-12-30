use std::process::ExitStatus;

use vp_pm_cli::{
    PackageManagerType, download_package_manager_for_cwd, is_package_manager_dist_tag,
    package_manager_bin_path, resolve_package_manager_install_dir, resolve_package_manager_version,
    resolve_package_manager_version_for_cwd,
};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    config::{
        SYSTEM_DEFAULT, ShimMode, get_config_path, is_system_default, load_config, save_config,
    },
    ensure_managed_command_allowed,
    spec::{EnvScope, EnvSpecs},
};
use crate::error::Error;

pub async fn execute(
    cwd: AbsolutePathBuf,
    values: Vec<String>,
    unset: bool,
    no_install: bool,
) -> Result<ExitStatus, Error> {
    if unset {
        let scope = match values.as_slice() {
            [] => EnvScope::All,
            [scope] => EnvScope::parse(Some(scope))?,
            _ => return Err(Error::Other("default --unset accepts at most one scope".into())),
        };
        let mut config = load_config().await?;
        if scope.includes_node() {
            config.default_node_version = None;
        }
        if scope.includes_package_managers() {
            match scope {
                EnvScope::PackageManager(package_manager) => {
                    config.clear_default_package_manager_version(package_manager);
                }
                _ => config.default_package_manager_versions.clear(),
            }
        }
        save_config(&config).await?;
        crate::shim::invalidate_cache();
        vp_shared::output::print_stdout_line(format_args!(
            "Cleared selected environment defaults."
        ));
        return Ok(ExitStatus::default());
    }

    if values.is_empty() {
        return show_default(&cwd, EnvScope::All).await;
    }
    if values.len() == 1
        && let Ok(scope) = EnvScope::parse(values.first().map(String::as_str))
    {
        return show_default(&cwd, scope).await;
    }

    let specs = EnvSpecs::parse(&values)?;
    // The default `system` selects no managed version.
    if specs.package_manager.is_some() || !specs.node.as_deref().is_some_and(is_system_default) {
        ensure_managed_command_allowed("vp env default <version>")?;
    }
    let mut config = load_config().await?;
    let mut updates = Vec::new();
    let mut node_install = None;
    let mut system_node = None;
    if specs.node.as_deref().is_some_and(is_system_default) {
        // Nothing to install: the shims search PATH each time they run.
        let found = find_system_node(&cwd).await;
        config.default_node_version = Some(SYSTEM_DEFAULT.into());
        updates.push(match &found {
            Ok(Some((_, version))) => {
                format!("Default Node.js version set to {SYSTEM_DEFAULT} (currently {version})")
            }
            _ => format!("Default Node.js version set to {SYSTEM_DEFAULT}"),
        });
        system_node = Some(found);
    } else if let Some(version) = specs.node {
        let (stored, resolved) = resolve_node_default(&version).await?;
        let display = if stored == resolved {
            resolved.clone()
        } else {
            format!("{stored} (currently {resolved})")
        };
        config.default_node_version = Some(stored);
        updates.push(format!("Default Node.js version set to {display}"));
        node_install = Some(resolved);
    }
    let mut package_manager_install = None;
    if let Some((package_manager, version, hash)) = specs.package_manager {
        // Dist-tags such as `latest` stay unresolved so the default follows the tag.
        let stored = if is_package_manager_dist_tag(&version) {
            version
        } else {
            resolve_package_manager_version(package_manager, &version).await?.to_string()
        };
        package_manager_install = Some((package_manager, stored.clone(), hash.clone()));
        let mut stored = stored;
        if let Some(hash) = hash {
            stored.push('+');
            stored.push_str(&hash);
        }
        config.set_default_package_manager_version(package_manager, stored.clone());
        updates.push(format!("Default {package_manager} version set to {stored}"));
    }
    let has_install = node_install.is_some() || package_manager_install.is_some();
    if !no_install {
        install_defaults(&cwd, node_install.as_deref(), package_manager_install).await?;
    }
    save_config(&config).await?;
    crate::shim::invalidate_cache();
    for update in updates {
        vp_shared::output::print_stdout_line(format_args!("\u{2713} {update}"));
    }
    if no_install && has_install {
        vp_shared::output::note("Defaults will be downloaded on first use.");
    }
    if system_node.is_some()
        && config.node_shim_mode == ShimMode::SystemFirst
        && !vp_shared::EnvConfig::get().env_forbidden
    {
        vp_shared::output::note(
            "System-first mode uses the system Node.js in pinned projects too. Run `vp env on node` to use managed versions there.",
        );
    }
    match system_node {
        Some(Ok(None)) => vp_shared::output::note(NO_SYSTEM_NODE),
        Some(Err(error)) => vp_shared::output::warn(&error.to_string()),
        Some(Ok(Some(_))) | None => {}
    }
    Ok(ExitStatus::default())
}

async fn show_default(cwd: &AbsolutePath, scope: EnvScope) -> Result<ExitStatus, Error> {
    let config = load_config().await?;
    let mut has_configured_default = false;
    if scope.includes_node() {
        match config.default_node_version.as_deref() {
            Some(version) if is_system_default(version) => {
                has_configured_default = true;
                vp_shared::output::print_stdout_line(format_args!(
                    "Default Node.js version: {SYSTEM_DEFAULT}"
                ));
                let resolved = match find_system_node(cwd).await {
                    Ok(Some((path, version))) => {
                        format!("Currently resolves to: {version} ({})", path.as_path().display())
                    }
                    Ok(None) => NO_SYSTEM_NODE.into(),
                    Err(error) => error.to_string(),
                };
                vp_shared::output::print_stdout_line(format_args!("  {resolved}"));
            }
            Some(version) => {
                has_configured_default = true;
                vp_shared::output::print_stdout_line(format_args!(
                    "Default Node.js version: {version}"
                ));
                if matches!(version, "lts" | "latest") {
                    let provider = vp_js_runtime::NodeProvider::new();
                    if let Ok(resolved) =
                        super::config::resolve_version_alias(version, &provider).await
                    {
                        vp_shared::output::print_stdout_line(format_args!(
                            "  Currently resolves to: {resolved}"
                        ));
                    }
                }
            }
            None => {
                let provider = vp_js_runtime::NodeProvider::new();
                match provider.resolve_latest_version().await {
                    Ok(version) => {
                        vp_shared::output::print_stdout_line(format_args!(
                            "No default Node.js version configured. Using latest LTS ({version})."
                        ));
                    }
                    Err(_) => vp_shared::output::print_stdout_line(format_args!(
                        "No default Node.js version configured."
                    )),
                }
                // VP_ENV_FORBIDDEN=1 rejects `vp env default <version>`.
                if !vp_shared::EnvConfig::get().env_forbidden {
                    vp_shared::output::print_stdout_line(format_args!(
                        "  Run 'vp env default <version>' to set a default."
                    ));
                }
            }
        }
    }
    if scope.includes_package_managers() {
        let selected = super::package_manager::selected(scope);
        let configured = selected
            .into_iter()
            .filter_map(|package_manager| {
                config
                    .default_package_manager_version_for(package_manager)
                    .map(|version| (package_manager, version))
            })
            .collect::<Vec<_>>();
        if configured.is_empty() {
            match scope {
                EnvScope::PackageManager(kind) => vp_shared::output::print_stdout_line(
                    format_args!("Default {kind} version: not configured"),
                ),
                _ => vp_shared::output::print_stdout_line(format_args!(
                    "Package manager defaults: not configured"
                )),
            }
        } else {
            for (package_manager, version) in configured {
                has_configured_default = true;
                vp_shared::output::print_stdout_line(format_args!(
                    "Default {package_manager} version: {version}"
                ));
            }
        }
    }
    if has_configured_default {
        vp_shared::output::print_stdout_line(format_args!(
            "  Set via: {}",
            get_config_path()?.as_path().display()
        ));
    }
    Ok(ExitStatus::default())
}

const NO_SYSTEM_NODE: &str =
    "No system Node.js found on PATH. Vite+ uses the latest LTS until you install one.";

/// The path and the version of the Node.js that the default `system` selects
/// without a pin, or `None` when that is the latest LTS.
async fn find_system_node(cwd: &AbsolutePath) -> Result<Option<(AbsolutePathBuf, String)>, Error> {
    let Some(path) = crate::shim::system_node::resolve(cwd).await? else {
        return Ok(None);
    };
    let version = super::read_tool_version(&path).await.ok_or_else(|| {
        let path = path.as_path().display();
        Error::Other(format!("The system Node.js at {path} does not run.").into())
    })?;
    Ok(Some((path, version)))
}

async fn resolve_node_default(version: &str) -> Result<(String, String), Error> {
    let provider = vp_js_runtime::NodeProvider::new();
    match version.to_lowercase().as_str() {
        "lts" => Ok(("lts".into(), provider.resolve_latest_version().await?.to_string())),
        "latest" => {
            Ok(("latest".into(), provider.resolve_absolute_latest_version().await?.to_string()))
        }
        _ => {
            let resolved = super::config::resolve_version_alias(version, &provider).await?;
            Ok((resolved.clone(), resolved))
        }
    }
}

async fn install_defaults(
    cwd: &AbsolutePathBuf,
    node: Option<&str>,
    package_manager: Option<(PackageManagerType, String, Option<String>)>,
) -> Result<(), Error> {
    if let Some(version) = node {
        super::ensure_node_installed(version)
            .await
            .map_err(|error| install_error(&format!("Node.js {version}"), &error))?;
    }
    if let Some((kind, version, hash)) = package_manager {
        let concrete_version = if is_package_manager_dist_tag(&version) {
            resolve_package_manager_version_for_cwd(cwd, kind, &version)
                .await
                .map_err(|error| install_error(&format!("{kind} {version}"), &error))?
                .to_string()
        } else {
            version
        };
        let installed =
            resolve_package_manager_install_dir(kind, &concrete_version, hash.as_deref())
                .is_ok_and(|directory| {
                    kind.bin_names()
                        .iter()
                        .all(|name| package_manager_bin_path(&directory, name).as_path().exists())
                });
        if !installed {
            vp_shared::output::raw_stderr(&format!("Installing {kind} v{concrete_version}..."));
        }
        download_package_manager_for_cwd(cwd, kind, &concrete_version, hash.as_deref())
            .await
            .map_err(|error| install_error(&format!("{kind} {concrete_version}"), &error))?;
    }
    Ok(())
}

fn install_error(component: &str, error: &dyn std::fmt::Display) -> Error {
    let error = error.to_string();
    let error = error.trim_end_matches('.');
    Error::Other(
        format!(
            "Failed to install {component}: {error}. The default was not changed. Use --no-install to set it without downloading."
        )
        .into(),
    )
}
