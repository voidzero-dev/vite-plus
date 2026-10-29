//! Version command.

#![deny(clippy::print_stdout)]

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::ExitStatus,
};

use serde::Deserialize;
use vp_pm_cli::{ShimMode, get_package_manager_type_and_version, load_config};
use vt_path::AbsolutePathBuf;
use vt_workspace::find_workspace_root;

use crate::{commands::env::config::resolve_version, error::Error, help};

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

const TOOL_SPECS: [ToolSpec; 8] = [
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
    ToolSpec { id: "varlock", package_name: "varlock", bundled_version_key: None },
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
    load_config().await.is_ok_and(|config| config.node_shim_mode == ShimMode::SystemFirst)
}

async fn get_node_version_info(cwd: &vt_path::AbsolutePath) -> Option<(String, String)> {
    // Resolving a managed version can fetch the Node.js index even without installing Node.
    if crate::homebrew::owns_current_exe() && prefers_system_node().await {
        let (_, version) = crate::commands::env::system_node(cwd).await?;
        return Some((version, "system".into()));
    }

    // Try the full managed resolution chain
    if let Ok(resolution) = resolve_version(cwd).await {
        return Some((resolution.version, resolution.source));
    }

    // Fallback: detect system Node version (with VP_BYPASS to avoid hitting the shim)
    let version = detect_system_node_version()?;
    Some((version, "system".to_string()))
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
    let package_manager_info = find_workspace_root(&cwd)
        .ok()
        .and_then(|(root, _)| {
            get_package_manager_type_and_version(&root, None)
                .ok()
                // a devEngines range (e.g. "^11.0.0") has no meaningful "v" prefix
                .map(|(pm, v, _, _)| {
                    if v.starts_with(|c: char| c.is_ascii_digit()) {
                        format!("{pm} v{v}")
                    } else {
                        format!("{pm} {v}")
                    }
                })
        })
        .unwrap_or(NOT_FOUND.to_string());

    let node_info = get_node_version_info(&cwd)
        .await
        .map(|(v, s)| match s.as_str() {
            "lts" | "default" | "system" => format!("v{v}"),
            _ => format!("v{v} ({s})"),
        })
        .unwrap_or(NOT_FOUND.to_string());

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
    async fn standalone_version_keeps_managed_resolution_in_system_first_mode() {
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
                let (version, _) = super::get_node_version_info(&env.dirs.data).await.unwrap();
                assert_eq!(version, "24.0.0");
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
