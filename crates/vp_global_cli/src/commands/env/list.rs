use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::ExitStatus,
};

use console::style;
use serde::Serialize;
use vp_pm_cli::{
    PackageManagerType, VERIFIED_NAMESPACE, cached_dist_tag_version, installed_package_manager_dir,
    is_package_manager_dist_tag, package_manager_bin_path,
};
use vp_setup::{DEFAULT_INSTALL_NODE_VERSION, install::PINNED_PNPM_VERSION};
use vt_path::AbsolutePathBuf;

use super::{config, package_manager, spec::EnvScope};
use crate::error::Error;

#[derive(Serialize)]
struct InstalledVersionJson {
    version: String,
    current: bool,
    default: bool,
    /// The copy the installer keeps for itself — the runtime or pinned pnpm
    /// setup downloads to install the global CLI — not a version the shims
    /// resolve for the user.
    internal: bool,
}

#[derive(Serialize)]
struct InstalledEnvironmentJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<Vec<InstalledVersionJson>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    package_managers: Option<BTreeMap<String, Vec<InstalledVersionJson>>>,
}

pub(super) fn list_installed_versions(directory: &std::path::Path) -> Vec<String> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let mut versions = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            (!name.starts_with('.') && entry.path().is_dir()).then_some(name)
        })
        .collect::<Vec<_>>();
    versions.sort_by_cached_key(|version| js_semver::Version::parse(version).ok());
    versions
}

/// Whether a listed version is one the installer keeps for itself: it matches
/// the installation runtime or the pinned bootstrap pnpm that setup downloads to
/// install the global CLI, and the user's current resolution and configured
/// default do not also select it, so the shims never run this copy.
fn is_installer_internal(
    version: &str,
    current: bool,
    default: bool,
    installer_pin: Option<&str>,
) -> bool {
    installer_pin.is_some_and(|pin| pin.trim_start_matches('v') == version) && !current && !default
}

pub async fn execute(
    cwd: AbsolutePathBuf,
    scope: Option<String>,
    json: bool,
) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    let home = vp_shared::EnvConfig::get().dirs.data.clone();
    let config = config::load_config().await?;
    let current_node = if scope.includes_node() {
        config::resolve_version(&cwd).await.ok().map(|resolution| resolution.version)
    } else {
        None
    };
    let current_pm = if scope.includes_package_managers() {
        match scope.package_manager() {
            Some(PackageManagerType::Npm) => {
                package_manager::resolve_shim_for(&cwd, PackageManagerType::Npm)
                    .await
                    .ok()
                    .flatten()
            }
            Some(package_manager) => {
                package_manager::resolve_current_or_fallback_for(&cwd, package_manager).await.ok()
            }
            None => package_manager::resolve_current_for(&cwd, None).await.ok().flatten(),
        }
    } else {
        None
    };
    let default_node = if scope.includes_node() {
        match config.default_node_version.as_deref() {
            Some(alias)
                if alias.eq_ignore_ascii_case("lts")
                    || vp_js_runtime::NodeProvider::is_latest_alias(alias) =>
            {
                vp_js_runtime::NodeProvider::new()
                    .resolve_cached_alias(alias)
                    .await
                    .map(|version| version.to_string())
            }
            version => version.map(str::to_string),
        }
    } else {
        None
    };
    let mut default_package_manager_versions = BTreeMap::new();
    if scope.includes_package_managers() {
        for kind in package_manager::selected(scope) {
            let Some((_, selector, _)) = package_manager::configured_default_for(&config, kind)?
            else {
                continue;
            };
            let version = if is_package_manager_dist_tag(&selector) {
                cached_dist_tag_version(&cwd, kind, &selector).map(|version| version.to_string())
            } else {
                Some(selector)
            };
            if let Some(version) = version {
                default_package_manager_versions.insert(kind.to_string(), version);
            }
        }
    }

    let node = scope.includes_node().then(|| {
        list_installed_versions(
            vp_js_runtime::JsRuntime::managed_dir(vp_js_runtime::JsRuntimeType::Node).as_path(),
        )
        .into_iter()
        .map(|version| {
            let current = current_node.as_deref() == Some(version.as_str());
            let default = default_node.as_deref() == Some(version.as_str());
            InstalledVersionJson {
                internal: is_installer_internal(
                    &version,
                    current,
                    default,
                    Some(DEFAULT_INSTALL_NODE_VERSION),
                ),
                version,
                current,
                default,
            }
        })
        .collect::<Vec<_>>()
    });

    let package_managers = if scope.includes_package_managers() {
        let selected = package_manager::selected(scope);
        Some(
            selected
                .into_iter()
                .map(|kind| {
                    let versions = list_complete_package_manager_versions(&home, kind)
                        .into_iter()
                        .map(|version| {
                            let current = current_pm.as_ref().is_some_and(|current| {
                                current.package_manager_type == kind
                                    && current.version.as_str() == version
                            });
                            let default = default_package_manager_versions.get(&kind.to_string())
                                == Some(&version);
                            // Only pnpm has an installer-internal pin; the other
                            // families never carry setup's bootstrap copy.
                            let installer_pin =
                                (kind == PackageManagerType::Pnpm).then_some(PINNED_PNPM_VERSION);
                            InstalledVersionJson {
                                internal: is_installer_internal(
                                    &version,
                                    current,
                                    default,
                                    installer_pin,
                                ),
                                version,
                                current,
                                default,
                            }
                        })
                        .collect();
                    (kind.to_string(), versions)
                })
                .collect(),
        )
    } else {
        None
    };

    if json {
        vp_shared::output::print_stdout_line(format_args!(
            "{}",
            serde_json::to_string_pretty(&InstalledEnvironmentJson { node, package_managers })?
        ));
        return Ok(ExitStatus::default());
    }

    if let Some(node) = node {
        print_section("Node.js", &node, true);
    }
    if let Some(mut package_managers) = package_managers {
        for kind in package_manager::selected(scope) {
            let name = kind.to_string();
            if scope.includes_node() || kind != PackageManagerType::Npm {
                vp_shared::output::print_stdout_line(format_args!(""));
            }
            print_section(
                package_manager::title(kind),
                &package_managers.remove(&name).unwrap_or_default(),
                false,
            );
        }
    }
    Ok(ExitStatus::default())
}

pub(super) fn list_complete_package_manager_versions(
    home: &AbsolutePathBuf,
    package_manager: PackageManagerType,
) -> Vec<String> {
    let family = home.join("package_manager").join(package_manager.to_string());
    merged_package_manager_versions(family.as_path())
        .into_iter()
        .filter(|version| {
            installed_package_manager_dir(package_manager, version).is_some_and(|directory| {
                package_manager
                    .bin_names()
                    .iter()
                    .all(|name| package_manager_bin_path(&directory, name).as_path().exists())
            })
        })
        .collect()
}

/// Version directory names with any cached install for one package manager,
/// merging the unpinned version-directory root with the verified namespace.
/// `family_dir` is `<data>/package_manager/<name>`. Shared by `list` and `clean`.
pub(super) fn merged_package_manager_versions(family_dir: &Path) -> Vec<String> {
    let mut versions = list_installed_versions(family_dir);
    for version in list_installed_versions(&family_dir.join(VERIFIED_NAMESPACE)) {
        if !versions.contains(&version) {
            versions.push(version);
        }
    }
    versions.sort_by_cached_key(|version| js_semver::Version::parse(version).ok());
    versions
}

/// The directories that back one package-manager version: the unpinned install at
/// the version-directory root and the pinned installs under the verified
/// namespace. `family_dir` is `<data>/package_manager/<name>`. Shared by `clean`
/// and `uninstall` so the layout lives in one place.
pub(super) fn package_manager_version_dirs(family_dir: &Path, version: &str) -> Vec<PathBuf> {
    vec![family_dir.join(version), family_dir.join(VERIFIED_NAMESPACE).join(version)]
}

fn print_section(title: &str, versions: &[InstalledVersionJson], node: bool) {
    vp_shared::output::print_stdout_line(format_args!("{title}"));
    if versions.is_empty() {
        vp_shared::output::print_stdout_line(format_args!("  No versions installed."));
        return;
    }
    let colorize = use_color();
    for version in versions {
        let mut markers = Vec::new();
        if version.current {
            markers.push("current");
        }
        if version.default {
            markers.push("default");
        }
        if version.internal {
            markers.push("internal");
        }
        let suffix = if markers.is_empty() {
            String::new()
        } else if colorize {
            format!(" {}", style(&markers.join(" ")).dim())
        } else {
            format!(" {}", markers.join(" "))
        };
        let display = if node { format!("v{}", version.version) } else { version.version.clone() };
        let line = format!("* {display}");
        if version.current && colorize {
            vp_shared::output::print_stdout_line(format_args!(
                "  {}{suffix}",
                style(&line).blue().bright()
            ));
        } else {
            vp_shared::output::print_stdout_line(format_args!("  {line}{suffix}"));
        }
    }
}

pub(super) fn use_color() -> bool {
    console::colors_enabled()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the installer's pinned versions are internal, and only while the
    /// user's resolution or default does not also select them.
    #[test]
    fn internal_requires_the_installer_pin_and_no_user_selection() {
        assert!(is_installer_internal("24.24.0", false, false, Some("24.24.0")));
        assert!(is_installer_internal("24.24.0", false, false, Some("v24.24.0")));
        assert!(!is_installer_internal("20.18.0", false, false, Some("24.24.0")));
        assert!(!is_installer_internal("24.24.0", true, false, Some("24.24.0")));
        assert!(!is_installer_internal("24.24.0", false, true, Some("24.24.0")));
        assert!(!is_installer_internal("24.24.0", false, false, None));
    }
}
