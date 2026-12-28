use std::{collections::BTreeSet, path::PathBuf, process::ExitStatus};

use vp_pm_cli::{download_package_manager_for_cwd, resolve_package_manager_version_for_cwd};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    config,
    list::package_manager_version_dirs,
    package_manager,
    package_metadata::PackageMetadata,
    spec::{EnvScope, EnvSpecs},
};
use crate::{cli::exit_status, commands::global, error::Error};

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
        npm_packages = npm_packages_in(&install_dir).await;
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
async fn npm_packages_in(install_dir: &AbsolutePath) -> BTreeSet<String> {
    let modules = config::get_node_modules_dir(install_dir, "");
    let mut packages = BTreeSet::new();
    for name in directory_names(&modules).await {
        if name.starts_with('@') {
            let scoped = directory_names(&modules.join(&name)).await;
            packages.extend(scoped.into_iter().map(|package| format!("{name}/{package}")));
        } else if !name.starts_with('.') && !matches!(name.as_str(), "npm" | "corepack") {
            // Node.js contains npm, and before version 25 also Corepack.
            packages.insert(name);
        }
    }
    packages
}

async fn directory_names(directory: &AbsolutePath) -> Vec<String> {
    let mut names = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(directory).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    names
}

/// Whether an update of a global package can select this Node.js version again. This reads only
/// local data, because a hint must not wait for the network.
async fn update_can_select(version: &str) -> bool {
    let default = match config::read_session_override().await {
        Some(session) => session,
        None => config::load_config()
            .await
            .ok()
            .and_then(|config| config::default_managed_version(&config).map(str::to_owned))
            .unwrap_or_else(|| "lts".to_string()),
    };
    if let Ok(range) = js_semver::Range::parse(&default) {
        return js_semver::Version::parse(version).is_ok_and(|version| range.satisfies(&version));
    }
    // Without a cached index, an alias can still select this version.
    vp_js_runtime::NodeProvider::new()
        .resolve_cached_alias(&default)
        .await
        .is_none_or(|resolved| resolved == version)
}

/// Name the global packages that run on the removed Node.js version, because they
/// install it again.
async fn warn_packages_on(version: &str) {
    let packages: Vec<_> = PackageMetadata::list_all()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|package| package.platform.node == version)
        .collect();
    if packages.is_empty() {
        return;
    }

    let mut lines = vec![format!(
        "These global packages still use Node.js v{version} and will install it again when you run them:"
    )];
    lines.extend(packages.iter().map(|package| format!("  {}@{}", package.name, package.version)));

    // An update to the same version would not move them.
    if !update_can_select(version).await {
        let mut names = Vec::new();
        // Each source gets its own command, because one source can have no safe command.
        let mut updates = Vec::new();
        for package in &packages {
            match package.non_registry_spec() {
                Some(source) => updates.push(vec![source]),
                None => names.push(package.name.clone()),
            }
        }
        if !names.is_empty() {
            names.push("--reinstall-node-mismatch".to_string());
            updates.insert(0, names);
        }
        let commands: Vec<_> = updates.into_iter().filter_map(global::update_command).collect();
        if !commands.is_empty() {
            lines.push("To move them to your default version, run:".to_string());
            lines.extend(commands.iter().map(|command| format!("  {command}")));
        }
    }
    vp_shared::output::warn(&lines.join("\n"));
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
            [(vp_shared::env_vars::VP_HOME, vp_home.as_os_str())],
            |_| async { uninstall(vec!["pnpm@10.34.7".to_string()]).await },
        )
        .await
    }

    #[tokio::test]
    async fn a_session_range_can_select_the_removed_version_again() {
        let vp_home = TempDir::new().unwrap();
        let vars = [
            (vp_shared::env_vars::VP_HOME, vp_home.path().as_os_str()),
            (config::VERSION_ENV_VAR, "22".as_ref()),
        ];
        vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            assert!(update_can_select("22.23.4").await);
            assert!(!update_can_select("20.20.2").await);
        })
        .await;
    }

    #[tokio::test]
    async fn an_unknown_default_can_select_the_removed_version_again() {
        let vp_home = TempDir::new().unwrap();
        // A request to this mirror gets no response.
        let mirror = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mirror_url = format!("http://{}", mirror.local_addr().unwrap());
        let vars = [
            (vp_shared::env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
            (vp_shared::env_vars::VP_NODE_DIST_MIRROR, Some(mirror_url.as_ref())),
            (config::VERSION_ENV_VAR, None),
        ];
        // The default is the latest LTS, and no cached index names its version.
        vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                update_can_select("22.23.4"),
            );
            assert!(result.await.expect("must not wait for the network"));
        })
        .await;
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
        assert!(
            run_uninstall(temp.path()).await.is_err(),
            "uninstall must fail when no install exists"
        );
    }
}
