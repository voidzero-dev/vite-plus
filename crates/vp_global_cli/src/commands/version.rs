//! Version command.

#![deny(clippy::print_stdout)]

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::ExitStatus,
};

use serde::Deserialize;
use vp_js_runtime::{JsRuntime, JsRuntimeType};
use vp_pm_cli::{
    PackageManagerSource, PackageManagerType, get_package_manager_type_and_version,
    project_may_delegate, version_for_lockfile,
};
use vp_shared::{PrependOptions, ToolPathEnv};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_workspace::{WorkspaceRoot, find_workspace_root};

use crate::{
    commands::{
        SystemFirstPackageManager,
        env::{
            config::{self, ShimMode, VersionResolution, resolve_version},
            node_version,
        },
    },
    error::Error,
    help,
    js_executor::JsExecutor,
    shim::dispatch,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageJson {
    version: String,
    #[serde(default)]
    bundled_versions: BTreeMap<String, String>,
}

#[derive(Debug)]
struct LocalVitePlus {
    version: String,
    package_dir: PathBuf,
}

#[derive(Debug, Clone, Copy)]
struct ToolSpec {
    id: &'static str,
    package_name: &'static str,
    bundled_version_key: Option<&'static str>,
}

const TOOL_SPECS: [ToolSpec; 7] = [
    ToolSpec {
        id: "vite",
        package_name: "@voidzero-dev/vite-plus-core",
        bundled_version_key: Some("vite"),
    },
    ToolSpec {
        id: "rolldown",
        package_name: "@voidzero-dev/vite-plus-core",
        bundled_version_key: Some("rolldown"),
    },
    ToolSpec { id: "vitest", package_name: "vitest", bundled_version_key: None },
    ToolSpec { id: "oxfmt", package_name: "oxfmt", bundled_version_key: None },
    ToolSpec { id: "oxlint", package_name: "oxlint", bundled_version_key: None },
    ToolSpec { id: "tsrs", package_name: "tsrs", bundled_version_key: None },
    ToolSpec {
        id: "tsdown",
        package_name: "@voidzero-dev/vite-plus-core",
        bundled_version_key: Some("tsdown"),
    },
];

const NOT_FOUND: &str = "Not found";

fn read_package_json(package_json_path: &Path) -> Option<PackageJson> {
    let content = fs::read_to_string(package_json_path).ok()?;
    serde_json::from_str(&content).ok()
}

fn find_local_vite_plus(start: &Path) -> Option<LocalVitePlus> {
    let mut current = Some(start);
    while let Some(dir) = current {
        let package_json_path = dir.join("node_modules").join("vite-plus").join("package.json");
        if let Some(pkg) = read_package_json(&package_json_path) {
            let package_dir = package_json_path.parent()?.to_path_buf();
            // Follow symlinks (pnpm links node_modules/vite-plus -> node_modules/.pnpm/.../vite-plus)
            // so parent traversal can discover colocated dependency links.
            let package_dir = fs::canonicalize(&package_dir).unwrap_or(package_dir);
            return Some(LocalVitePlus { version: pkg.version, package_dir });
        }
        current = dir.parent();
    }
    None
}

fn read_toolchain_manifest(local: &LocalVitePlus) -> Option<vp_toolchain::Manifest> {
    let manifest_path = local.package_dir.join("dist").join("toolchain.json");
    let manifest_path = vt_path::AbsolutePath::new(&manifest_path)?;
    vp_toolchain::load_manifest(manifest_path).ok()
}

fn resolve_package_json(base_dir: &Path, package_name: &str) -> Option<PackageJson> {
    let mut current = Some(base_dir);
    while let Some(dir) = current {
        let package_json_path = dir.join("node_modules").join(package_name).join("package.json");
        if let Some(pkg) = read_package_json(&package_json_path) {
            return Some(pkg);
        }
        current = dir.parent();
    }
    None
}

fn resolve_legacy_tool_version(local: &LocalVitePlus, tool: ToolSpec) -> Option<String> {
    let pkg = resolve_package_json(&local.package_dir, tool.package_name)?;
    if let Some(key) = tool.bundled_version_key
        && let Some(version) = pkg.bundled_versions.get(key)
    {
        return Some(version.clone());
    }
    Some(pkg.version)
}

fn resolve_tool_version(
    local: Option<&LocalVitePlus>,
    manifest: Option<&vp_toolchain::Manifest>,
    tool: ToolSpec,
) -> Option<String> {
    match manifest {
        Some(manifest) => vp_toolchain::node_by_id(manifest, tool.id)
            .and_then(|node| node.version.as_deref())
            .map(str::to_owned),
        None => local.and_then(|local| resolve_legacy_tool_version(local, tool)),
    }
}

fn print_stdout(message: &str) {
    vp_shared::output::print_and_flush(&mut io::stdout().lock(), message);
}

fn print_rows(title: &str, rows: &[(&str, String)]) {
    print_stdout(&format!("{}\n", help::render_heading(title)));
    let label_width = rows.iter().map(|(label, _)| label.chars().count()).max().unwrap_or(0);
    for (label, value) in rows {
        let padding = " ".repeat(label_width.saturating_sub(label.chars().count()));
        print_stdout(&format!("  {}{}  {value}\n", help::accent(label), padding));
    }
}

fn format_version(version: Option<String>) -> String {
    match version {
        Some(v) => format!("v{v}"),
        None => NOT_FOUND.to_string(),
    }
}

pub(crate) async fn prefers_system_node() -> bool {
    config::load_config().await.is_ok_and(|config| config.node_shim_mode == ShimMode::SystemFirst)
}

/// The Node.js selection shown in the environment table.
enum SelectedNode {
    System { node: AbsolutePathBuf, version: String },
    Managed(VersionResolution),
    PathFallback(String),
}

impl SelectedNode {
    async fn select(cwd: &AbsolutePath, config: Option<&config::Config>) -> Option<Self> {
        let forbidden = vp_shared::EnvConfig::get().env_forbidden;
        if forbidden || config.is_some_and(|config| config.node_shim_mode == ShimMode::SystemFirst)
        {
            if let Some(node) = dispatch::find_system_tool("node")
                && let Some(version) = node_version(&node, cwd).await
            {
                return Some(Self::System { node, version });
            }
            // Resolving a managed version can fetch the Node.js index even without installing Node.
            if forbidden || crate::homebrew::owns_current_exe() {
                return None;
            }
        } else if let Some(config) = config
            && let Some(node) = config::select_default_system_node(config, cwd).await.ok()?
        {
            let version = node_version(&node, cwd).await?;
            return Some(Self::System { node, version });
        }
        match resolve_version(cwd).await {
            Ok(resolution) => Some(Self::Managed(resolution)),
            Err(_) => detect_system_node_version().map(Self::PathFallback),
        }
    }

    fn display_version(&self) -> String {
        match self {
            Self::System { version, .. } | Self::PathFallback(version) => format!("v{version}"),
            Self::Managed(resolution) => match resolution.source.as_str() {
                "lts" | "default" | "system" => format!("v{}", resolution.version),
                source => format!("v{} ({source})", resolution.version),
            },
        }
    }

    /// Like `prepend_js_runtime_to_path_env`, move a managed bin directory to the
    /// front, and keep the position of a system one.
    fn prepend_bin_dir(&self, path: &mut ToolPathEnv, managed: Option<&JsRuntime>) -> Option<()> {
        let (bin_dir, dedupe_anywhere) = match (self, managed) {
            (_, Some(runtime)) => (runtime.get_bin_prefix(), false),
            (Self::PathFallback(_), None) => return Some(()),
            (Self::System { node, .. }, None) => (node.parent()?.to_absolute_path_buf(), true),
            (Self::Managed(resolution), None) => (
                JsRuntime::managed(JsRuntimeType::Node, &resolution.version).get_bin_prefix(),
                false,
            ),
        };
        path.prepend(bin_dir, &["node"], PrependOptions { dedupe_anywhere }).ok()
    }
}

async fn get_package_manager_info(
    cwd: &AbsolutePath,
    config: Option<&config::Config>,
    node: Option<&SelectedNode>,
) -> Option<String> {
    let (root, _) = find_workspace_root(cwd).ok()?;
    let (kind, mut declared, _, source) = get_package_manager_type_and_version(&root, None).ok()?;
    let system_first = config.and_then(|config| SystemFirstPackageManager::new(kind, config));
    if let Some(manager) = &system_first
        && let Some(info) = manager.version_info(cwd, &root, source, node).await
    {
        return Some(info);
    }

    // As in `vp install`, a lockfile only selects the package manager, not its version.
    if source == PackageManagerSource::LockfileOrConfig {
        // A system package manager, the npm of a managed Node.js in system-first mode, or a
        // `yarnPath` release runs whatever the default version is.
        let has_managed_npm =
            kind == PackageManagerType::Npm && !matches!(node, Some(SelectedNode::System { .. }));
        if system_first.is_some_and(|manager| {
            has_managed_npm || manager.executable_on_process_path().is_some()
        }) || (kind == PackageManagerType::Yarn && project_may_delegate(cwd))
        {
            declared = "default".into();
        } else if let Ok(Some((version, _))) = version_for_lockfile(kind).await {
            declared = version.into();
        }
    }

    // Only exact versions get a prefix. Keep ranges such as 11.x as declared.
    let prefix = if js_semver::Version::parse(&declared).is_ok() { "v" } else { "" };
    Some(format!("{kind} {prefix}{declared}"))
}

impl SystemFirstPackageManager {
    async fn version_info(
        &self,
        cwd: &AbsolutePath,
        root: &WorkspaceRoot,
        source: PackageManagerSource,
        node: Option<&SelectedNode>,
    ) -> Option<String> {
        // npm can come from Node.js itself. An external pnpm may require a specific Node.js.
        let managed = self.managed_runtime_for_version(cwd, node).await;
        let executable = self.executable_for_version(node, managed.as_ref())?;
        let node_version = match node {
            Some(SelectedNode::System { version, .. }) => Some(version.as_str()),
            _ => managed.as_ref().map(JsRuntime::version),
        };
        let version = vp_pm_cli::system_version_for_project(
            self.kind,
            &executable,
            cwd,
            root,
            source,
            node_version,
        )?;
        Some(format!("{} v{version}", self.kind))
    }

    async fn managed_runtime_for_version(
        &self,
        cwd: &AbsolutePath,
        node: Option<&SelectedNode>,
    ) -> Option<JsRuntime> {
        let needs_runtime = match self.kind {
            PackageManagerType::Pnpm => true,
            PackageManagerType::Npm => self.outside_vite_plus.is_none(),
            PackageManagerType::Yarn | PackageManagerType::Bun => false,
        };
        if !needs_runtime || matches!(node, Some(SelectedNode::System { .. })) {
            return None;
        }
        if !super::uses_project_runtime(cwd) {
            return JsExecutor::new(None).cached_cli_runtime().await;
        }
        let SelectedNode::Managed(resolution) = node? else { return None };
        Some(JsRuntime::managed(JsRuntimeType::Node, &resolution.version))
    }

    fn executable_for_version(
        &self,
        node: Option<&SelectedNode>,
        managed: Option<&JsRuntime>,
    ) -> Option<AbsolutePathBuf> {
        if let Some(executable) = &self.outside_vite_plus {
            return Some(executable.clone());
        }
        if self.kind == PackageManagerType::Npm
            && !matches!(node, Some(SelectedNode::System { .. }))
        {
            // Install obtains the selected runtime before looking up npm. Searching
            // the rest of PATH on a cold cache could pick a parent's managed npm.
            let runtime = managed?;
            if !runtime.get_binary_path().as_path().is_file() {
                return None;
            }
            let path = std::env::join_paths([runtime.get_bin_prefix().as_path()]).ok()?;
            return dispatch::find_system_tool_on_path(&self.kind.to_string(), &path);
        }
        let mut path = ToolPathEnv::from_env();
        if let Some(node) = node {
            node.prepend_bin_dir(&mut path, managed)?;
        }
        dispatch::find_system_tool_on_path(&self.kind.to_string(), path.path())
    }
}

fn detect_system_node_version() -> Option<String> {
    let output = std::process::Command::new("node")
        .arg("--version")
        .env(vp_shared::env_vars::VP_BYPASS, "1")
        .output()
        .ok()?;
    super::env::parse_node_version(&output)
}

/// Execute the `--version` command.
pub async fn execute(cwd: AbsolutePathBuf) -> Result<ExitStatus, Error> {
    vp_shared::header::print_header();

    print_stdout(concat!("vp v", env!("CARGO_PKG_VERSION"), "\n\n"));

    // Local vite-plus and tools
    let local = find_local_vite_plus(cwd.as_path());
    print_rows(
        "Local vite-plus",
        &[("vite-plus", format_version(local.as_ref().map(|pkg| pkg.version.clone())))],
    );
    print_stdout("\n");

    let manifest = local.as_ref().and_then(read_toolchain_manifest);
    let tool_rows = TOOL_SPECS
        .iter()
        .map(|&tool| {
            let version = resolve_tool_version(local.as_ref(), manifest.as_ref(), tool);
            (tool.id, format_version(version))
        })
        .collect::<Vec<_>>();
    print_rows("Tools", &tool_rows);
    print_stdout("\n");

    // Environment info
    let config = config::load_config().await.ok();
    let node = SelectedNode::select(&cwd, config.as_ref()).await;
    let package_manager_info = get_package_manager_info(&cwd, config.as_ref(), node.as_ref())
        .await
        .unwrap_or(NOT_FOUND.to_string());

    let node_info =
        node.as_ref().map(SelectedNode::display_version).unwrap_or(NOT_FOUND.to_string());

    let env_rows = [("Package manager", package_manager_info), ("Node.js", node_info)];

    print_rows("Environment", &env_rows);

    Ok(ExitStatus::default())
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::{fs, path::Path};

    #[cfg(unix)]
    use super::{TOOL_SPECS, find_local_vite_plus, read_toolchain_manifest, resolve_tool_version};
    use super::{detect_system_node_version, format_version};

    #[cfg(unix)]
    fn symlink_dir(src: &Path, dst: &Path) {
        std::os::unix::fs::symlink(src, dst).unwrap();
    }

    #[test]
    fn format_version_values() {
        assert_eq!(format_version(Some("1.2.3".to_string())), "v1.2.3");
        assert_eq!(format_version(None), "Not found");
    }

    #[tokio::test]
    async fn system_first_without_system_node_keeps_managed_resolution() {
        use vp_pm_cli::{Config, ShimMode, save_config};
        use vp_shared::{EnvConfig, env_vars};

        let home = tempfile::tempdir().unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(home.path().as_os_str())),
                ("PATH", Some(home.path().as_os_str())),
                (env_vars::VP_NODE_VERSION, Some(std::ffi::OsStr::new("24.0.0"))),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |env| async move {
                let config = Config { node_shim_mode: ShimMode::SystemFirst, ..Default::default() };
                save_config(&config).await.unwrap();
                let node = super::SelectedNode::select(&env.dirs.data, Some(&config)).await;
                assert_eq!(node.unwrap().display_version(), "v24.0.0 (VP_NODE_VERSION)");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn package_manager_from_lockfile_uses_default_version() {
        use vp_pm_cli::{Config, PackageManagerType, save_config};
        use vp_shared::{EnvConfig, env_vars};
        use vt_path::AbsolutePathBuf;

        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        std::fs::write(cwd.join("package.json"), "{}").unwrap();
        std::fs::write(cwd.join("yarn.lock"), "# yarn lockfile v1\n").unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(home.path().as_os_str())),
                (env_vars::VP_PACKAGE_MANAGER, None),
                // Ignore the developer's own Yarn settings.
                ("HOME", Some(home.path().as_os_str())),
                ("USERPROFILE", Some(home.path().as_os_str())),
                ("YARN_YARN_PATH", None),
                ("YARN_RC_FILENAME", None),
            ],
            |_| async move {
                let info = async || super::get_package_manager_info(&cwd, None, None).await;
                assert_eq!(info().await.unwrap(), "yarn 1.x");

                let mut config = Config::default();
                config
                    .set_default_package_manager_version(PackageManagerType::Yarn, "4.19.0".into());
                save_config(&config).await.unwrap();
                assert_eq!(info().await.unwrap(), "yarn v4.19.0");

                // The project's own Yarn release runs instead of the default version.
                std::fs::write(cwd.join(".yarnrc.yml"), "yarnPath: yarn.cjs\n").unwrap();
                assert_eq!(info().await.unwrap(), "yarn default");
            },
        )
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unknown_system_package_manager_version_is_not_the_default() {
        use vp_pm_cli::{Config, PackageManagerType, ShimMode, save_config};
        use vp_shared::{EnvConfig, env_vars};
        use vt_path::AbsolutePathBuf;

        let home = tempfile::tempdir().unwrap();
        let bin = tempfile::tempdir().unwrap();
        // Like Corepack's launcher, this has no `package.json` that names the version.
        std::os::unix::fs::symlink(
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-node.sh"),
            bin.path().join("yarn"),
        )
        .unwrap();
        let project = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        std::fs::write(cwd.join("package.json"), "{}").unwrap();
        std::fs::write(cwd.join("yarn.lock"), "# yarn lockfile v1\n").unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(home.path().as_os_str())),
                ("PATH", Some(bin.path().as_os_str())),
                (env_vars::VP_PACKAGE_MANAGER, None),
            ],
            |_| async move {
                let mut config = Config::default();
                config.set_all_package_manager_shim_modes(ShimMode::SystemFirst);
                config
                    .set_default_package_manager_version(PackageManagerType::Yarn, "4.19.0".into());
                config
                    .set_default_package_manager_version(PackageManagerType::Npm, "11.0.0".into());
                save_config(&config).await.unwrap();
                let node = super::SelectedNode::System {
                    node: cwd.join("node"),
                    version: "24.0.0".into(),
                };
                let info =
                    async |node| super::get_package_manager_info(&cwd, Some(&config), node).await;
                assert_eq!(info(None).await.unwrap(), "yarn default");

                // npm comes with Node.js, which is not installed yet.
                std::fs::remove_file(cwd.join("yarn.lock")).unwrap();
                std::fs::write(cwd.join("package-lock.json"), "{}").unwrap();
                assert_eq!(info(None).await.unwrap(), "npm default");
                // This system Node.js has no npm.
                assert_eq!(info(Some(&node)).await.unwrap(), "npm v11.0.0");
            },
        )
        .await;
    }

    /// Create a temporary directory holding a fake `node` that prints `v24.0.0`,
    /// making the version detection independent of a system Node.js on PATH.
    ///
    /// Returns `None` on Windows: a spawned `Command::new("node")` resolves only
    /// `node.exe` there, so a fake script cannot stand in for it. The test then
    /// uses the inherited PATH and skips when it has no system Node.js.
    #[cfg(unix)]
    fn create_fake_node_dir() -> Option<tempfile::TempDir> {
        let temp = tempfile::tempdir().unwrap();
        // Link a checked-in executable instead of writing a script: a process
        // spawned concurrently by another test can inherit a freshly written
        // script's write descriptor and make the exec fail with ETXTBSY on Linux.
        std::os::unix::fs::symlink(
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fake-node.sh"),
            temp.path().join("node"),
        )
        .unwrap();
        Some(temp)
    }

    #[cfg(windows)]
    fn create_fake_node_dir() -> Option<tempfile::TempDir> {
        None
    }

    /// Whether PATH has a `node` outside Vite+, using the search that the Vite+
    /// shim runs under `VP_BYPASS`.
    #[cfg(windows)]
    fn has_node_outside_vite_plus() -> bool {
        let (Some(path), Ok(cwd)) = (std::env::var_os("PATH"), vt_path::current_dir()) else {
            return false;
        };
        let query = vp_command::ExternalToolQuery { path: &path, bypass: &[], self_exe: None };
        vp_command::find_external_tool("node", &query, &cwd).is_some()
    }

    // The spawned `node` inherits this process's environment, so hold
    // temp_env's lock with PATH/VP_HOME pinned to known values: no concurrent
    // with_vars scope can swap them mid-test and make a vp shim on PATH
    // resolve incorrectly.
    #[test]
    fn detect_system_node_version_returns_version() {
        // Without a real system `node`, the Vite+ shim on PATH would exit 1
        // under VP_BYPASS and no version would be detected.
        let fake_bin = create_fake_node_dir();
        let path = match fake_bin.as_ref() {
            Some(temp) => Some(std::env::join_paths([temp.path()]).unwrap()),
            None => std::env::var_os("PATH"),
        };
        let vp_home = std::env::var_os(vp_shared::env_vars::VP_HOME);
        temp_env::with_vars(
            [
                ("PATH", path.as_deref()),
                (vp_shared::env_vars::VP_HOME, vp_home.as_deref()),
                (vp_shared::env_vars::VP_ENV_FORBIDDEN, None),
            ],
            || {
                // A Windows machine that gets Node.js only through Vite+ has no
                // system `node.exe`. CI installs one, so CI still runs the checks.
                #[cfg(windows)]
                if !has_node_outside_vite_plus() {
                    eprintln!("skipping: PATH has no system node.exe outside Vite+");
                    return;
                }
                let version = detect_system_node_version();
                assert!(version.is_some(), "expected node to be installed");
                let version = version.unwrap();
                assert!(!version.starts_with('v'), "version should not have v prefix");
                assert!(version.contains('.'), "expected semver-like version, got: {version}");
                #[cfg(unix)]
                assert_eq!(version, "24.0.0");
            },
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolves_toolchain_manifest_from_pnpm_symlink_layout() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path();

        let pnpm_pkg_dir =
            project.join("node_modules/.pnpm/vite-plus@1.0.0/node_modules/vite-plus");
        fs::create_dir_all(pnpm_pkg_dir.join("dist")).unwrap();
        fs::write(pnpm_pkg_dir.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
        fs::write(
            pnpm_pkg_dir.join("dist/toolchain.json"),
            r#"{
                "schemaVersion": 1,
                "nodes": [
                    {
                        "id": "vite-plus",
                        "name": "vite-plus",
                        "version": "1.0.0",
                        "kind": "package",
                        "delivery": ["dependency"],
                        "aliases": []
                    },
                    {
                        "id": "vite",
                        "name": "vite",
                        "version": "8.0.0",
                        "kind": "tool",
                        "delivery": ["bundled"],
                        "aliases": []
                    }
                ],
                "edges": []
            }"#,
        )
        .unwrap();

        let node_modules_dir = project.join("node_modules");
        fs::create_dir_all(&node_modules_dir).unwrap();
        symlink_dir(
            Path::new(".pnpm/vite-plus@1.0.0/node_modules/vite-plus"),
            &node_modules_dir.join("vite-plus"),
        );

        let local = find_local_vite_plus(project).expect("expected local vite-plus to resolve");
        let manifest = read_toolchain_manifest(&local).expect("expected manifest to resolve");
        assert_eq!(
            resolve_tool_version(Some(&local), Some(&manifest), TOOL_SPECS[0]).as_deref(),
            Some("8.0.0"),
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolves_legacy_tool_versions_when_manifest_is_missing() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path();

        let pnpm_pkg_dir =
            project.join("node_modules/.pnpm/vite-plus@1.0.0/node_modules/vite-plus");
        fs::create_dir_all(&pnpm_pkg_dir).unwrap();
        fs::write(pnpm_pkg_dir.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();

        let tsrs_pkg_dir = project.join("node_modules/.pnpm/vite-plus@1.0.0/node_modules/tsrs");
        fs::create_dir_all(&tsrs_pkg_dir).unwrap();
        fs::write(tsrs_pkg_dir.join("package.json"), r#"{"version":"7.1.0-beta.tsrs4"}"#).unwrap();

        let core_pkg_dir = project
            .join("node_modules/.pnpm/vite-plus@1.0.0/node_modules/@voidzero-dev/vite-plus-core");
        fs::create_dir_all(&core_pkg_dir).unwrap();
        fs::write(
            core_pkg_dir.join("package.json"),
            r#"{"version":"1.0.0","bundledVersions":{"vite":"8.0.0"}}"#,
        )
        .unwrap();

        let node_modules_dir = project.join("node_modules");
        fs::create_dir_all(&node_modules_dir).unwrap();
        symlink_dir(
            Path::new(".pnpm/vite-plus@1.0.0/node_modules/vite-plus"),
            &node_modules_dir.join("vite-plus"),
        );

        let local = find_local_vite_plus(project).expect("expected local vite-plus to resolve");
        assert_eq!(
            resolve_tool_version(Some(&local), None, TOOL_SPECS[0]).as_deref(),
            Some("8.0.0"),
        );
        let tsrs = TOOL_SPECS.into_iter().find(|tool| tool.id == "tsrs").unwrap();
        assert_eq!(
            resolve_tool_version(Some(&local), None, tsrs).as_deref(),
            Some("7.1.0-beta.tsrs4")
        );
    }
}
