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
use vp_pm_cli::{PackageManagerType, get_package_manager_type_and_version};
use vp_shared::{PrependOptions, ToolPathEnv};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_workspace::find_workspace_root;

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

/// The Node.js selection shown in the environment table. Package manager
/// commands can reuse an installed version that satisfies a project range.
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
            if let Some(node) = crate::shim::dispatch::find_system_tool("node")
                && let Some(version) = node_version(&node, cwd).await
            {
                return Some(Self::System { node, version });
            }
            // Resolving a managed version can fetch the Node.js index even without installing Node.
            if forbidden || crate::homebrew::owns_current_exe() {
                return None;
            }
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
    let (package_manager, version, _, source) =
        get_package_manager_type_and_version(&root, None).ok()?;
    if let Some(system_first) =
        config.and_then(|config| SystemFirstPackageManager::new(package_manager, config))
    {
        // npm can come from the runtime itself. A system pnpm can also depend
        // on this runtime, even when its launcher lives outside Vite+.
        let managed = system_first.managed_runtime_for_version(cwd, node).await;
        let node_version = match node {
            Some(SelectedNode::System { version, .. }) => Some(version.as_str()),
            _ => managed.as_ref().map(JsRuntime::version),
        };
        if let Some(executable) = system_first.executable_for_version(node, managed.as_ref())
            && let Some(version) = vp_pm_cli::system_version_for_project(
                package_manager,
                &executable,
                cwd,
                &root,
                source,
                node_version,
            )
        {
            return Some(format!("{package_manager} v{version}"));
        }
    }
    // A devEngines range such as 11.x is not an exact version.
    if js_semver::Version::parse(&version).is_ok() {
        Some(format!("{package_manager} v{version}"))
    } else {
        Some(format!("{package_manager} {version}"))
    }
}

impl SystemFirstPackageManager {
    async fn managed_runtime_for_version(
        &self,
        cwd: &AbsolutePath,
        node: Option<&SelectedNode>,
    ) -> Option<JsRuntime> {
        let needs_runtime = match self.kind() {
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
        // The Node.js row resolves ranges against the release index. Install first
        // reuses a matching local runtime, which can change whether pnpm starts.
        if resolution.is_range
            && let Some(root) = &resolution.project_root
            && let Some(runtime) = JsExecutor::cached_runtime_for_project(root).await
        {
            return Some(runtime);
        }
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
        if self.kind() == PackageManagerType::Npm
            && !matches!(node, Some(SelectedNode::System { .. }))
        {
            // Install obtains the selected runtime before looking up npm. Searching
            // the rest of PATH on a cold cache could pick a parent's managed npm.
            let runtime = managed?;
            if !runtime.get_binary_path().as_path().is_file() {
                return None;
            }
            let path = std::env::join_paths([runtime.get_bin_prefix().as_path()]).ok()?;
            return self.executable(&path);
        }
        let mut path = ToolPathEnv::from_env();
        if let Some(node) = node {
            node.prepend_bin_dir(&mut path, managed)?;
        }
        self.executable(path.path())
    }
}

fn detect_system_node_version() -> Option<String> {
    let output = std::process::Command::new("node")
        .arg("--version")
        .env(vp_shared::env_vars::VP_BYPASS, "1")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8(output.stdout).ok()?;
    let version = version.trim().strip_prefix('v').unwrap_or(version.trim());
    if version.is_empty() {
        return None;
    }
    Some(version.to_string())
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
                (env_vars::VP_HOME, home.path().as_os_str()),
                ("PATH", home.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("24.0.0")),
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

    // The spawned `node` inherits this process's environment, so hold
    // temp_env's lock with PATH/VP_HOME re-pinned to their current values:
    // no concurrent with_vars scope can swap them mid-test and make a vp shim
    // on PATH resolve incorrectly.
    #[test]
    fn detect_system_node_version_returns_version() {
        let path = std::env::var_os("PATH");
        let vp_home = std::env::var_os(vp_shared::env_vars::VP_HOME);
        temp_env::with_vars(
            [("PATH", path.as_deref()), (vp_shared::env_vars::VP_HOME, vp_home.as_deref())],
            || {
                let version = detect_system_node_version();
                assert!(version.is_some(), "expected node to be installed");
                let version = version.unwrap();
                assert!(!version.starts_with('v'), "version should not have v prefix");
                assert!(version.contains('.'), "expected semver-like version, got: {version}");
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
