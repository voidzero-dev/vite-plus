//! Clean command for removing managed caches.
//!
//! Handles `vp env clean` by removing unused Node.js and package manager installs.

use std::{path::Path, process::ExitStatus};

use vp_pm_cli::{PackageManagerType, resolve_package_manager_version_for_cwd};
use vp_shared::output;
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    config,
    lifecycle::npm_packages_in,
    list::{
        list_installed_versions, merged_package_manager_versions, package_manager_version_dirs,
    },
    package_manager,
    package_metadata::PackageMetadata,
    spec::EnvScope,
};
use crate::{error::Error, js_executor::JsExecutor};

/// Execute the clean command.
pub async fn execute(cwd: AbsolutePathBuf, scope: Option<String>) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    let config = vp_shared::EnvConfig::get();
    let data_dir = &config.dirs.data;
    let node_dir = vp_js_runtime::JsRuntime::managed_dir(vp_js_runtime::JsRuntimeType::Node);
    let package_manager_dir = data_dir.join("package_manager");
    if scope.includes_node() {
        // Staging cleanup is lock-guarded and needs no version lookup, so it
        // still runs when resolving the protected versions fails offline.
        let downloads = vp_js_runtime::remove_abandoned_downloads().await;
        if let Some(protected_versions) = protected_node_versions(&cwd, &node_dir).await? {
            let removed = clean_node_runtimes(node_dir.as_path(), &protected_versions).await?;
            output::success(&format!("Removed {removed} Node.js runtime{}", plural(removed)));
        }
        let downloads = downloads?;
        if downloads > 0 {
            output::success(&format!(
                "Removed {downloads} interrupted Node.js download{}",
                plural(downloads)
            ));
        }
    }

    if scope.includes_package_managers() {
        let mut removed = 0;
        for kind in package_manager::selected(scope) {
            let protected = match protected_package_manager(&cwd, kind).await {
                Ok(protected) => protected,
                Err(error) => {
                    output::warn(&format!(
                        "Could not resolve protected {kind} versions; {kind} cleanup was skipped: {error}"
                    ));
                    continue;
                }
            };
            removed += clean_package_managers(
                package_manager_dir.as_path(),
                &[kind],
                &[(kind, protected)],
            )
            .await?;
        }
        output::success(&format!("Removed {removed} package manager install{}", plural(removed)));
    }

    Ok(ExitStatus::default())
}

async fn protected_package_manager(
    cwd: &AbsolutePath,
    kind: PackageManagerType,
) -> Result<Vec<String>, Error> {
    let current = package_manager::resolve_current_or_fallback_for(cwd, kind).await?;
    let mut protected = vec![current.version.to_string()];
    // vp commands can select a different version from the family's direct shims.
    if let Some(selected) =
        package_manager::resolve_current_in(cwd, EnvScope::PackageManager(kind)).await?
    {
        push_unique_version(&mut protected, selected.version.to_string());
    }
    let config = config::load_config().await?;
    if let Some((_, selector, _)) = package_manager::configured_default_for(&config, kind)? {
        let version =
            resolve_package_manager_version_for_cwd(cwd, kind, &selector).await?.to_string();
        push_unique_version(&mut protected, version);
    }
    Ok(protected)
}

/// Returns `None` when the default version cannot be resolved, so cleanup cannot remove it.
async fn protected_node_versions(
    cwd: &AbsolutePath,
    node_dir: &AbsolutePath,
) -> Result<Option<Vec<String>>, Error> {
    let mut versions = Vec::new();
    let config = config::load_config().await?;
    // With a system Node.js, no managed version is current. The cleanup does not
    // need that Node.js, so it continues if the Node.js does not run.
    if !matches!(config::select_default_system_node(&config, cwd).await, Ok(Some(_))) {
        push_unique_version(&mut versions, config::resolve_version(cwd).await?.version);
    }
    for package in PackageMetadata::list_all().await? {
        push_unique_version(&mut versions, package.platform.node);
    }
    // The packages from `npm install -g` are inside the directory of their Node.js version.
    for version in list_installed_versions(node_dir.as_path()) {
        let packages = npm_packages_in(&node_dir.join(&version)).await;
        // Keep a version whose packages cannot be read.
        if !packages.is_ok_and(|packages| packages.is_empty()) {
            push_unique_version(&mut versions, version);
        }
    }
    if config::has_system_default(&config) {
        // This default names no version, but the JavaScript of the global CLI runs on a
        // managed one.
        if let Some(version) = JsExecutor::new(None).offline_cli_node_version().await {
            push_unique_version(&mut versions, version.to_string());
        }
    } else if let Some(default_version) = &config.default_node_version {
        let provider = vp_js_runtime::NodeProvider::new();
        match config::resolve_version_alias(default_version, &provider).await {
            Ok(version) => push_unique_version(&mut versions, version),
            Err(error) => {
                output::warn(&format!(
                    "Could not resolve the default Node.js version; Node.js runtime cleanup was skipped: {error}"
                ));
                return Ok(None);
            }
        }
    }

    Ok(Some(versions))
}

async fn clean_node_runtimes(
    node_dir: &Path,
    protected_versions: &[String],
) -> Result<usize, Error> {
    let mut removed = 0;
    for version in list_installed_versions(node_dir) {
        if protected_versions.iter().any(|protected| protected == &version) {
            continue;
        }
        if remove_dir_all_if_exists(node_dir.join(&version).as_path()).await? {
            removed += 1;
        }
    }
    Ok(removed)
}

async fn clean_package_managers(
    package_manager_dir: &Path,
    selected: &[PackageManagerType],
    protected: &[(PackageManagerType, Vec<String>)],
) -> Result<usize, Error> {
    let mut removed = 0;
    for kind in selected {
        let family = package_manager_dir.join(kind.to_string());
        let protected_versions = protected
            .iter()
            .find(|(protected_kind, _)| protected_kind == kind)
            .map(|(_, versions)| versions.as_slice())
            .unwrap_or_default();
        for version in merged_package_manager_versions(&family) {
            if protected_versions.contains(&version) {
                continue;
            }
            // Remove all copies of this version and count the version once.
            let mut version_removed = false;
            for dir in package_manager_version_dirs(&family, &version) {
                version_removed |= remove_dir_all_if_exists(&dir).await?;
            }
            if version_removed {
                removed += 1;
            }
        }
    }
    Ok(removed)
}

async fn remove_dir_all_if_exists(path: &Path) -> Result<bool, Error> {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn push_unique_version(versions: &mut Vec<String>, version: String) {
    let normalized = version.strip_prefix('v').unwrap_or(&version).to_string();
    if !versions.iter().any(|existing| existing == &normalized) {
        versions.push(normalized);
    }
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    #[tokio::test]
    async fn clean_node_runtimes_preserves_current_and_default_versions() {
        let temp_dir = TempDir::new().unwrap();
        let node_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::create_dir_all(node_dir.join("20.18.0")).await.unwrap();
        tokio::fs::create_dir_all(node_dir.join("22.18.0")).await.unwrap();
        tokio::fs::create_dir_all(node_dir.join("24.11.0")).await.unwrap();

        let removed = clean_node_runtimes(
            node_dir.as_path(),
            &["20.18.0".to_string(), "24.11.0".to_string()],
        )
        .await
        .unwrap();

        assert_eq!(removed, 1);
        assert!(node_dir.join("20.18.0").as_path().exists());
        assert!(!node_dir.join("22.18.0").as_path().exists());
        assert!(node_dir.join("24.11.0").as_path().exists());
    }

    #[tokio::test]
    async fn execute_keeps_node_runtimes_when_default_version_is_unresolved() {
        use httpmock::prelude::*;
        use vp_shared::env_vars;

        // The index request fails and no cached index exists, as when offline.
        let server = MockServer::start_async().await;
        server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(500);
            })
            .await;
        let temp_dir = TempDir::new().unwrap();
        let home = AbsolutePathBuf::new(temp_dir.path().join("home")).unwrap();
        let project = AbsolutePathBuf::new(temp_dir.path().join("project")).unwrap();
        tokio::fs::create_dir_all(&project).await.unwrap();
        tokio::fs::write(project.join(".node-version"), "20.18.0\n").await.unwrap();

        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(home.as_path().as_os_str().to_os_string())),
                (env_vars::VP_NODE_DIST_MIRROR, Some(server.base_url().into())),
                // The variable takes precedence over `.node-version`.
                (env_vars::VP_NODE_VERSION, None),
            ],
            |config| async move {
                config::save_config(&config::Config {
                    default_node_version: Some("lts".into()),
                    ..Default::default()
                })
                .await
                .unwrap();
                let node_dir = config.dirs.data.join("js_runtime").join("node");
                tokio::fs::create_dir_all(node_dir.join("20.18.0")).await.unwrap();
                tokio::fs::create_dir_all(node_dir.join("24.11.0")).await.unwrap();

                execute(project, Some("node".into())).await.unwrap();

                assert!(node_dir.join("20.18.0").as_path().exists());
                assert!(node_dir.join("24.11.0").as_path().exists());
            },
        )
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_keeps_node_runtimes_that_global_packages_use() {
        use std::os::unix::fs::PermissionsExt;

        use httpmock::prelude::*;
        use vp_shared::env_vars;

        let server = MockServer::start_async().await;
        server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200)
                    .json_body(serde_json::json!([{ "version": "v26.13.0", "lts": "Newer LTS" }]));
            })
            .await;
        let temp_dir = TempDir::new().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap()).unwrap();
        // The system Node.js does not start, as with a manager that has no version.
        let system = root.join("system");
        std::fs::create_dir_all(&system).unwrap();
        std::fs::write(system.join("node"), b"\x7fELF").unwrap();
        std::fs::set_permissions(system.join("node"), PermissionsExt::from_mode(0o755)).unwrap();

        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(root.join("home").as_path().as_os_str().to_os_string())),
                (env_vars::VP_NODE_DIST_MIRROR, Some(server.base_url().into())),
                (env_vars::VP_NODE_VERSION, None),
                ("PATH", Some(system.as_path().as_os_str().to_os_string())),
            ],
            |env| async move {
                PackageMetadata::new(
                    "a".into(),
                    "1.0.0".into(),
                    "20.18.0".into(),
                    None,
                    Vec::new(),
                    Default::default(),
                    "npm".into(),
                )
                .save()
                .await
                .unwrap();
                let node_dir = env.dirs.data.join("js_runtime").join("node");
                // The latest LTS is current with the default `system`.
                for default in [config::SYSTEM_DEFAULT, "26.13.0"] {
                    let config = config::Config {
                        default_node_version: Some(default.into()),
                        ..Default::default()
                    };
                    config::save_config(&config).await.unwrap();
                    for path in [
                        "18.20.0/lib/node_modules/npm",
                        "20.18.0/lib/node_modules/npm",
                        "24.11.0/lib/node_modules/b",
                        "26.13.0/lib/node_modules/npm",
                    ] {
                        tokio::fs::create_dir_all(node_dir.join(path)).await.unwrap();
                    }
                    // The packages of this version cannot be read.
                    tokio::fs::create_dir_all(node_dir.join("22.18.0/lib")).await.unwrap();
                    tokio::fs::write(node_dir.join("22.18.0/lib/node_modules"), "").await.unwrap();

                    execute(root.join("system"), Some("node".into())).await.unwrap();

                    assert_eq!(
                        list_installed_versions(node_dir.as_path()),
                        ["20.18.0", "22.18.0", "24.11.0", "26.13.0"],
                        "{default}"
                    );
                }
            },
        )
        .await;
    }

    #[tokio::test]
    async fn clean_package_managers_preserves_selected_version() {
        let temp_dir = TempDir::new().unwrap();
        let package_manager_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let protected =
            package_manager_dir.join("pnpm/.cache-v1/10.0.0/r-00000000000000000000000000000000");
        let legacy_key =
            package_manager_dir.join("npm/.verified-v1/11.0.0/11111111111111111111111111111111");
        let unused = [
            package_manager_dir.join("npm/11.0.0"),
            package_manager_dir.join("npm/.cache-v1/11.0.0/r-00000000000000000000000000000000"),
            package_manager_dir.join("npm/.cache-v1/11.0.0/p-11111111111111111111111111111111"),
            legacy_key.clone(),
            package_manager_dir.join("pnpm/.cache-v1/9.0.0/r-00000000000000000000000000000000"),
        ];
        tokio::fs::create_dir_all(&protected).await.unwrap();
        for dir in &unused {
            tokio::fs::create_dir_all(dir).await.unwrap();
        }
        tokio::fs::write(legacy_key.join("verified.json"), "{}").await.unwrap();
        tokio::fs::write(package_manager_dir.join("pnpm").join("10.0.0.lock"), "").await.unwrap();

        let removed = clean_package_managers(
            package_manager_dir.as_path(),
            &[PackageManagerType::Npm, PackageManagerType::Pnpm],
            &[(PackageManagerType::Pnpm, vec!["10.0.0".into()])],
        )
        .await
        .unwrap();

        assert_eq!(removed, 2);
        assert!(protected.as_path().exists());
        for dir in unused {
            assert!(!dir.as_path().exists());
        }
    }
}
