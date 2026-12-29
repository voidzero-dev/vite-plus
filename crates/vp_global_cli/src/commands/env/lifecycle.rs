use std::{collections::BTreeSet, path::PathBuf, process::ExitStatus};

use vp_pm_cli::{download_package_manager_for_cwd, resolve_package_manager_version_for_cwd};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    config, ensure_managed_command_allowed,
    list::package_manager_version_dirs,
    package_manager,
    package_metadata::PackageMetadata,
    spec::{EnvScope, EnvSpecs},
};
use crate::{cli::exit_status, error::Error};

fn is_installable_node_source(source: &str) -> bool {
    matches!(
        source,
        ".node-version"
            | ".nvmrc"
            | "engines.node"
            | "devEngines.runtime"
            | config::VERSION_ENV_VAR
            | config::SESSION_VERSION_FILE
    )
}

pub(crate) async fn install(
    cwd: AbsolutePathBuf,
    requests: Vec<String>,
) -> Result<ExitStatus, Error> {
    ensure_managed_command_allowed("vp env install")?;
    let (scope, specs) = EnvSpecs::parse_requests(&requests)?;
    let mut status = ExitStatus::default();

    if scope.includes_node() {
        let resolved = match specs.node {
            Some(version) => {
                let provider = vp_js_runtime::NodeProvider::new();
                Some((config::resolve_version_alias(&version, &provider).await?, false))
            }
            None => {
                let resolution = config::resolve_version(&cwd).await?;
                if !is_installable_node_source(&resolution.source) {
                    eprintln!("No Node.js version found in current project.");
                    eprintln!("Specify a version: vp env install <VERSION>");
                    eprintln!("Or pin one:       vp env pin <VERSION>");
                    status = exit_status(1);
                    None
                } else {
                    let from_session_override = matches!(
                        resolution.source.as_str(),
                        config::VERSION_ENV_VAR | config::SESSION_VERSION_FILE
                    );
                    Some((resolution.version, from_session_override))
                }
            }
        };
        if let Some((version, from_session_override)) = resolved {
            vp_shared::output::print_stdout_line(format_args!("Installing Node.js v{version}..."));
            vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, &version).await?;
            vp_shared::output::print_stdout_line(format_args!("Installed Node.js v{version}"));
            if from_session_override {
                eprintln!("Note: Installed from session override.");
                eprintln!("Run `vp env use --unset` to revert to project version resolution.");
            }
        }
    }

    if scope.includes_package_managers() {
        let requested = if let Some((kind, selector, hash)) = specs.package_manager {
            let version = resolve_package_manager_version_for_cwd(&cwd, kind, &selector).await?;
            Some((kind, version, hash))
        } else if let EnvScope::PackageManager(kind) = scope {
            let resolution = package_manager::resolve_current_or_fallback_for(&cwd, kind).await?;
            Some((
                resolution.package_manager_type,
                resolution.version,
                resolution.hash.map(|hash| hash.to_string()),
            ))
        } else {
            package_manager::resolve_current_in(&cwd, scope).await?.map(|current| {
                (
                    current.package_manager_type,
                    current.version,
                    current.hash.map(|hash| hash.to_string()),
                )
            })
        };
        if let Some((kind, version, hash)) = requested {
            vp_shared::output::print_stdout_line(format_args!("Installing {kind} v{version}..."));
            download_package_manager_for_cwd(&cwd, kind, &version, hash.as_deref()).await?;
            vp_shared::output::print_stdout_line(format_args!("Installed {kind} v{version}"));
        }
    }

    Ok(status)
}

pub(crate) async fn uninstall(specs: Vec<String>) -> Result<ExitStatus, Error> {
    ensure_managed_command_allowed("vp env uninstall")?;
    let specs = EnvSpecs::parse(&specs)?;
    let package_manager = specs
        .package_manager
        .map(|(kind, version, _)| {
            js_semver::Version::parse(&version).map(|version| (kind, version.to_string())).map_err(
                |_| Error::Other("uninstall requires exact package-manager versions".into()),
            )
        })
        .transpose()?;
    let node = match specs.node {
        Some(version) => {
            let provider = vp_js_runtime::NodeProvider::new();
            Some(config::resolve_version_alias(&version, &provider).await?)
        }
        None => None,
    };

    let home = vp_shared::EnvConfig::get().dirs.data.clone();
    // One package-manager version can have several registry, pinned and legacy installs.
    let mut targets: Vec<(String, Vec<PathBuf>)> = Vec::new();
    let mut npm_packages = BTreeSet::new();
    if let Some(version) = &node {
        let install_dir =
            vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, version)
                .install_dir;
        npm_packages = npm_packages_in(&install_dir).await.unwrap_or_default();
        targets.push((format!("Node.js v{version}"), vec![install_dir.into_path_buf()]));
    }
    if let Some((kind, version)) = package_manager {
        let family = home.join("package_manager").join(kind.to_string());
        targets.push((
            format!("{kind} v{version}"),
            package_manager_version_dirs(family.as_path(), &version),
        ));
    }
    for (label, dirs) in &targets {
        if !dirs.iter().any(|dir| dir.exists()) {
            return Err(Error::Other(format!("{label} is not installed").into()));
        }
        // Check every layout and every requested component before deleting any of them.
        #[cfg(windows)]
        for dir in dirs {
            crate::commands::windows_uninstall::check_tree(dir, |_| false)?;
        }
    }
    for (label, dirs) in targets {
        for dir in dirs {
            if dir.exists() {
                tokio::fs::remove_dir_all(&dir).await?;
            }
        }
        vp_shared::output::print_stdout_line(format_args!("Uninstalled {label}"));
    }
    if !npm_packages.is_empty() {
        let names = npm_packages.into_iter().collect::<Vec<_>>().join(", ");
        vp_shared::output::warn(&format!(
            "This also removed the global packages that `npm install -g` installed on this version: {names}."
        ));
    }
    if let Some(version) = node {
        warn_packages_on(&version).await;
    }
    Ok(ExitStatus::default())
}

/// The packages that `npm install -g` installed in the directory of a Node.js version. This
/// reads the directory, because Vite+ has no record of a package without a linked binary.
pub(super) async fn npm_packages_in(
    install_dir: &AbsolutePath,
) -> std::io::Result<BTreeSet<String>> {
    let modules = config::get_node_modules_dir(install_dir, "");
    let mut packages = BTreeSet::new();
    for name in directory_names(&modules).await? {
        if name.starts_with('@') {
            let scoped = directory_names(&modules.join(&name)).await?;
            packages.extend(scoped.into_iter().map(|package| format!("{name}/{package}")));
        } else if !name.starts_with('.') && !matches!(name.as_str(), "npm" | "corepack") {
            // Node.js contains npm, and before version 25 also Corepack.
            packages.insert(name);
        }
    }
    Ok(packages)
}

async fn directory_names(directory: &AbsolutePath) -> std::io::Result<Vec<String>> {
    let mut names = Vec::new();
    let mut entries = match tokio::fs::read_dir(directory).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(names),
        Err(error) => return Err(error),
    };
    while let Some(entry) = entries.next_entry().await? {
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    Ok(names)
}

/// Name the global packages that run on the removed Node.js version, because they
/// install it again.
async fn warn_packages_on(version: &str) {
    let packages: Vec<_> = PackageMetadata::list_all()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|package| package.platform.node == version)
        .map(|package| format!("  {}@{}\n", package.name, package.version))
        .collect();
    if !packages.is_empty() {
        vp_shared::output::warn(&format!(
            "These global packages still use Node.js v{version} and will install it again when you run them:\n\
             {}\
             To use another version, reinstall them with:\n  \
             vp install -g --node <version> <package or source>",
            packages.concat()
        ));
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    /// Create a package-manager install directory so the version directory exists.
    fn seed(install_dir: &std::path::Path) {
        std::fs::create_dir_all(install_dir.join("bin")).unwrap();
        std::fs::write(install_dir.join("bin/pnpm.cjs"), "cli").unwrap();
    }

    async fn run_uninstall(vp_home: &std::path::Path) -> Result<ExitStatus, Error> {
        vp_shared::EnvConfig::with_vars_async(
            [
                (vp_shared::env_vars::VP_HOME, Some(vp_home.as_os_str())),
                (vp_shared::env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async { uninstall(vec!["pnpm@10.34.7".to_string()]).await },
        )
        .await
    }

    #[tokio::test]
    async fn uninstall_removes_a_pinned_only_install() {
        let temp = TempDir::new().unwrap();
        let cache_version = temp.path().join("package_manager/pnpm/.cache-v1/10.34.7");
        seed(&cache_version.join("p-0123456789abcdef0123456789abcdef/pnpm"));

        assert!(run_uninstall(temp.path()).await.unwrap().success());
        assert!(!cache_version.exists(), "the pinned install must be removed");
    }

    #[tokio::test]
    async fn uninstall_removes_a_legacy_only_install() {
        let temp = TempDir::new().unwrap();
        let unpinned_version = temp.path().join("package_manager/pnpm/10.34.7");
        seed(&unpinned_version.join("pnpm"));

        assert!(run_uninstall(temp.path()).await.unwrap().success());
        assert!(!unpinned_version.exists(), "the unpinned install must be removed");
    }

    #[tokio::test]
    async fn uninstall_removes_all_copies_of_a_version() {
        let temp = TempDir::new().unwrap();
        let unpinned_version = temp.path().join("package_manager/pnpm/10.34.7");
        let cache_version = temp.path().join("package_manager/pnpm/.cache-v1/10.34.7");
        let legacy_verified = temp.path().join("package_manager/pnpm/.verified-v1/10.34.7");
        seed(&unpinned_version.join("pnpm"));
        for hash in ["00000000000000000000000000000000", "11111111111111111111111111111111"] {
            seed(&cache_version.join(format!("r-{hash}/pnpm")));
            seed(&cache_version.join(format!("p-{hash}/pnpm")));
        }
        let legacy_key = legacy_verified.join("00000000000000000000000000000000");
        seed(&legacy_key.join("pnpm"));
        std::fs::write(legacy_key.join("verified.json"), "{}").unwrap();

        assert!(run_uninstall(temp.path()).await.unwrap().success());
        assert!(!unpinned_version.exists(), "the unpinned install must be removed");
        assert!(!cache_version.exists(), "all registry and pinned keys must be removed");
        assert!(!legacy_verified.exists(), "legacy pins and their records must be removed");
    }

    #[tokio::test]
    async fn uninstall_reports_an_absent_manager() {
        let temp = TempDir::new().unwrap();
        let error = run_uninstall(temp.path()).await.unwrap_err().to_string();
        assert!(error.contains("pnpm v10.34.7 is not installed"), "unexpected error: {error}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn uninstall_preserves_a_running_node_installation() {
        let temp = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(vp_shared::env_vars::VP_HOME, temp.path())],
            |env| async move {
                let dir = env.dirs.data.join("js_runtime/node/22.18.0");
                std::fs::create_dir_all(&dir).unwrap();
                let marker = dir.join("a.txt");
                std::fs::write(&marker, "keep").unwrap();
                let exe = dir.join("node.exe");
                let mut child = crate::commands::windows_uninstall::run_executable(exe.as_path());
                let specs = vec!["22.18.0".to_string()];

                let error = uninstall(specs.clone()).await.unwrap_err();
                assert!(error.to_string().contains("node.exe is in use"));
                assert!(child.try_wait().unwrap().is_none());
                assert!(marker.as_path().exists());

                child.wait().unwrap();
                assert!(uninstall(specs).await.unwrap().success());
                assert!(!dir.as_path().exists());
            },
        )
        .await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn uninstall_checks_every_target_before_removing_the_first() {
        let temp = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(vp_shared::env_vars::VP_HOME, temp.path())],
            |env| async move {
                let node = env.dirs.data.join("js_runtime/node/22.18.0");
                let family = env.dirs.data.join("package_manager/bun");
                let legacy = family.join("1.5.0");
                let cached = family.join(".cache-v1/1.5.0");
                let bin = cached.join("r-00000000000000000000000000000000/bun/bin");
                for dir in [&node, &legacy, &bin] {
                    std::fs::create_dir_all(dir).unwrap();
                }
                let exe = bin.join("bun.exe");
                let mut child = crate::commands::windows_uninstall::run_executable(exe.as_path());
                let specs = vec!["22.18.0".to_string(), "bun@1.5.0".to_string()];

                let error = uninstall(specs.clone()).await.unwrap_err();
                assert!(error.to_string().contains("bun.exe is in use"));
                assert!(child.try_wait().unwrap().is_none());
                assert!(node.as_path().exists());
                assert!(legacy.as_path().exists());
                assert!(exe.as_path().exists());

                child.wait().unwrap();
                assert!(uninstall(specs).await.unwrap().success());
                for dir in [&node, &legacy, &cached] {
                    assert!(!dir.as_path().exists());
                }
            },
        )
        .await;
    }
}
