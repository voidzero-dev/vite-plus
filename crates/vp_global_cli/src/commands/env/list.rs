use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    process::ExitStatus,
};

use console::style;
use serde::Serialize;
use vp_pm_cli::{
    CACHE_NAMESPACE, LEGACY_VERIFIED_NAMESPACE, PackageManagerType, cached_dist_tag_version,
    is_package_manager_dist_tag, is_package_manager_version_installed,
};
use vt_path::AbsolutePathBuf;

use super::{config, package_manager, spec::EnvScope};
use crate::error::Error;

#[derive(Serialize)]
struct InstalledVersionJson {
    version: String,
    current: bool,
    default: bool,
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
                cached_dist_tag_version(kind, &selector).map(|version| version.to_string())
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
        .map(|version| InstalledVersionJson {
            current: current_node.as_deref() == Some(version.as_str()),
            default: default_node.as_deref() == Some(version.as_str()),
            version,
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
                        .map(|version| InstalledVersionJson {
                            current: current_pm.as_ref().is_some_and(|current| {
                                current.package_manager_type == kind
                                    && current.version.as_str() == version
                            }),
                            default: default_package_manager_versions.get(&kind.to_string())
                                == Some(&version),
                            version,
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
        .filter(|version| is_package_manager_version_installed(package_manager, version))
        .collect()
}

/// Include both legacy layouts for `clean` and `uninstall`. Inventory uses
/// `is_package_manager_version_installed` to exclude unconfirmed legacy copies.
fn package_manager_roots(family_dir: &Path) -> [PathBuf; 3] {
    [
        family_dir.to_owned(),
        family_dir.join(CACHE_NAMESPACE),
        family_dir.join(LEGACY_VERIFIED_NAMESPACE),
    ]
}

/// Count each version once even when several registries or pins have supplied it.
pub(super) fn merged_package_manager_versions(family_dir: &Path) -> Vec<String> {
    let mut versions = BTreeSet::new();
    for root in package_manager_roots(family_dir) {
        versions.extend(list_installed_versions(&root));
    }
    let mut versions = versions.into_iter().collect::<Vec<_>>();
    versions.sort_by_cached_key(|version| js_semver::Version::parse(version).ok());
    versions
}

/// All directories removed together by `clean` and `uninstall` for a version.
pub(super) fn package_manager_version_dirs(family_dir: &Path, version: &str) -> Vec<PathBuf> {
    package_manager_roots(family_dir).into_iter().map(|root| root.join(version)).collect()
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

    #[test]
    fn list_merges_registries_and_pins_and_skips_unconfirmed_legacy_installs() {
        vp_shared::EnvConfig::scoped(|config| {
            let home = &config.dirs.data;
            let family = home.join("package_manager/pnpm");
            let cache = family.join(CACHE_NAMESPACE);
            for dir in [
                family.join("8.0.0"),
                family
                    .join(LEGACY_VERIFIED_NAMESPACE)
                    .join("8.1.0/55555555555555555555555555555555"),
                cache.join("8.2.0/x-00000000000000000000000000000000"),
                cache.join("8.3.0/00000000000000000000000000000000"),
                cache.join("9.0.0/r-00000000000000000000000000000000"),
                cache.join("9.0.0/r-11111111111111111111111111111111"),
                cache.join("9.0.0/p-22222222222222222222222222222222"),
                cache.join("10.0.0/p-33333333333333333333333333333333"),
                cache.join("11.0.0/r-44444444444444444444444444444444"),
            ] {
                let bin = dir.join("pnpm/bin");
                std::fs::create_dir_all(&bin).unwrap();
                for name in PackageManagerType::Pnpm.bin_names() {
                    let path = bin.join(name);
                    std::fs::write(&path, "").unwrap();
                    #[cfg(windows)]
                    for ext in ["cmd", "ps1"] {
                        std::fs::write(path.with_extension(ext), "").unwrap();
                    }
                }
            }
            assert_eq!(
                list_complete_package_manager_versions(home, PackageManagerType::Pnpm),
                ["9.0.0", "10.0.0", "11.0.0"]
            );
        });
    }
}
