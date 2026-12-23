use std::{collections::BTreeMap, process::ExitStatus};

use serde::Serialize;
use vp_pm_cli::{package_manager_bin_path, resolve_package_manager_install_dir};
use vt_path::AbsolutePathBuf;

use super::{
    config::{self, ShimMode, resolve_version},
    package_manager, read_tool_version,
    spec::EnvScope,
};
use crate::{error::Error, help};

#[derive(Serialize)]
struct CurrentEnvInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<NodeInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    package_manager: Option<PackageManagerInfo>,
}

#[derive(Serialize)]
struct NodeInfo {
    version: String,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_root: Option<String>,
    bin_path: String,
    installed: bool,
    mode: ShimMode,
}

#[derive(Serialize)]
struct PackageManagerInfo {
    name: String,
    version: String,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_root: Option<String>,
    bin_paths: BTreeMap<String, String>,
    installed: bool,
    mode: ShimMode,
}

fn print_rows(title: &str, rows: &[(String, String)]) {
    vp_shared::output::print_stdout_line(format_args!("{}", help::render_heading(title)));
    let label_width = rows.iter().map(|(label, _)| label.chars().count()).max().unwrap_or(0);
    for (label, value) in rows {
        let padding = " ".repeat(label_width.saturating_sub(label.chars().count()));
        vp_shared::output::print_stdout_line(format_args!(
            "  {}{}  {value}",
            help::accent(label),
            padding
        ));
    }
}

pub async fn execute(
    cwd: AbsolutePathBuf,
    scope: Option<String>,
    json: bool,
) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    let config = config::load_config().await?;

    let node = if scope.includes_node()
        && config.node_shim_mode == ShimMode::SystemFirst
        && let Some(bin_path) = crate::shim::dispatch::find_system_tool("node")
    {
        Some(NodeInfo {
            version: read_tool_version(&bin_path).await.unwrap_or_else(|| "unknown".into()),
            source: "system PATH".into(),
            source_path: None,
            project_root: None,
            bin_path: bin_path.as_path().display().to_string(),
            installed: true,
            mode: config.node_shim_mode,
        })
    } else if scope.includes_node() {
        let resolution = resolve_version(&cwd).await?;
        let bin_path = vp_js_runtime::JsRuntime::managed(
            vp_js_runtime::JsRuntimeType::Node,
            &resolution.version,
        )
        .get_binary_path();
        Some(NodeInfo {
            version: resolution.version,
            source: resolution.source,
            source_path: resolution.source_path.map(|path| path.as_path().display().to_string()),
            project_root: resolution.project_root.map(|path| path.as_path().display().to_string()),
            installed: bin_path.as_path().exists(),
            bin_path: bin_path.as_path().display().to_string(),
            mode: config.node_shim_mode,
        })
    } else {
        None
    };

    let mut unsupported = None;
    let package_manager = if scope.includes_package_managers() {
        match resolve_package_manager_info(&cwd, scope, &config).await {
            Err(error) if error.unsupported_declaration().is_some() => {
                unsupported = Some(error);
                None
            }
            info => info?,
        }
    } else {
        None
    };

    if json {
        vp_shared::output::print_stdout_line(format_args!(
            "{}",
            serde_json::to_string_pretty(&CurrentEnvInfo { node, package_manager })?
        ));
        return Ok(ExitStatus::default());
    }

    if let Some(node) = node {
        print_rows(
            "Node.js",
            &[
                ("Version".into(), node.version),
                ("Source".into(), node.source),
                ("Bin Path".into(), node.bin_path),
                ("Installed".into(), node.installed.to_string()),
                ("Mode".into(), mode_name(node.mode).into()),
            ],
        );
    }
    if let Some(package_manager) = package_manager {
        if scope.includes_node() {
            vp_shared::output::print_stdout_line(format_args!(""));
        }
        let mut rows = vec![
            ("Name".into(), package_manager.name),
            ("Version".into(), package_manager.version),
            ("Source".into(), package_manager.source),
            ("Bin Paths".into(), String::new()),
        ];
        rows.extend(
            package_manager.bin_paths.into_iter().map(|(name, path)| (format!("  {name}"), path)),
        );
        rows.extend([
            ("Installed".into(), package_manager.installed.to_string()),
            ("Mode".into(), mode_name(package_manager.mode).into()),
        ]);
        print_rows("Package Manager", &rows);
    }
    if let Some(declaration) = unsupported.as_ref().and_then(Error::unsupported_declaration) {
        if scope.includes_node() {
            vp_shared::output::print_stdout_line(format_args!(""));
        }
        print_rows(
            "Package Manager",
            &[
                ("Declared".into(), declaration.declared.into()),
                ("Source".into(), declaration.field.into()),
                ("Status".into(), "not managed by Vite+".into()),
            ],
        );
    }

    Ok(ExitStatus::default())
}

async fn resolve_package_manager_info(
    cwd: &vt_path::AbsolutePath,
    scope: EnvScope,
    config: &config::Config,
) -> Result<Option<PackageManagerInfo>, Error> {
    // A concrete family resolves through its shim overrides before project metadata.
    let selected = if scope.package_manager().is_some() {
        None
    } else {
        package_manager::resolve_declared_spec(cwd)?
    };
    let selected_type = selected
        .as_ref()
        .map(|resolution| resolution.package_manager_type)
        .or_else(|| scope.package_manager());
    let Some(selected_type) = selected_type else {
        return Ok(None);
    };
    let mode = config.package_manager_shim_mode_for(selected_type);
    if mode == ShimMode::SystemFirst {
        let bin_paths = selected_type
            .bin_names()
            .iter()
            .filter_map(|name| {
                crate::shim::dispatch::find_system_tool(name)
                    .map(|path| ((*name).to_string(), path.as_path().display().to_string()))
            })
            .collect::<BTreeMap<_, _>>();
        if let Some(primary) = bin_paths.get(selected_type.to_string().as_str())
            && let Some(primary) = AbsolutePathBuf::new(primary.into())
        {
            let selected = if scope.package_manager().is_some() {
                // Project provenance is optional when the executable comes from PATH.
                vp_pm_cli::resolve_environment_package_manager_spec(cwd, None)
                    .ok()
                    .flatten()
                    .filter(|resolution| resolution.package_manager_type == selected_type)
            } else {
                selected
            };
            return Ok(Some(PackageManagerInfo {
                name: selected_type.to_string(),
                version: read_tool_version(&primary).await.unwrap_or_else(|| "unknown".into()),
                source: "system PATH".into(),
                source_path: None,
                project_root: selected.as_ref().and_then(|resolution| {
                    resolution
                        .project_root
                        .as_ref()
                        .map(|path| path.as_path().display().to_string())
                }),
                installed: true,
                bin_paths,
                mode,
            }));
        }
    }

    let resolution = match scope.package_manager() {
        Some(vp_pm_cli::PackageManagerType::Npm) => {
            package_manager::resolve_shim_for(cwd, vp_pm_cli::PackageManagerType::Npm).await?
        }
        Some(package_manager) => {
            Some(package_manager::resolve_current_or_fallback_for(cwd, package_manager).await?)
        }
        None => package_manager::resolve_selection(cwd, selected.clone(), None).await?,
    };
    let Some(resolution) = resolution else {
        // A detected npm project without a version pin runs Node's bundled npm.
        let bin_dir = if config.node_shim_mode == ShimMode::SystemFirst
            && let Some(node_path) = crate::shim::dispatch::find_system_tool("node")
        {
            let node_path = crate::shim::dispatch::resolve_external_node_executable(node_path)
                .map_err(|error| Error::Other(error.into()))?;
            node_path
                .parent()
                .ok_or_else(|| Error::Other("Node has no bin directory".into()))?
                .to_absolute_path_buf()
        } else {
            // Inspect the selected runtime without installing it just to report its state.
            let resolution = resolve_version(cwd).await?;
            vp_js_runtime::JsRuntime::managed(
                vp_js_runtime::JsRuntimeType::Node,
                &resolution.version,
            )
            .get_bin_prefix()
        };
        let bin_paths = selected_type
            .bin_names()
            .iter()
            .map(|name| {
                let path = bin_dir.join(name);
                let path = if cfg!(windows) { path.with_extension("cmd") } else { path };
                ((*name).to_string(), path.as_path().display().to_string())
            })
            .collect();
        let manifest = bin_dir.join(if cfg!(windows) {
            "node_modules/npm/package.json"
        } else {
            "../lib/node_modules/npm/package.json"
        });
        let version = tokio::fs::read_to_string(&manifest)
            .await
            .ok()
            .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
            .and_then(|manifest| manifest["version"].as_str().map(str::to_string));
        return Ok(Some(PackageManagerInfo {
            name: selected_type.to_string(),
            version: version.clone().unwrap_or_else(|| "unknown".into()),
            source: "Node.js bundled npm".into(),
            source_path: None,
            project_root: selected
                .and_then(|resolution| resolution.project_root)
                .map(|path| path.as_path().display().to_string()),
            installed: version.is_some(),
            bin_paths,
            mode,
        }));
    };
    let package_manager_type = resolution.package_manager_type;
    let version = resolution.version.to_string();
    let source = resolution.source.to_string();
    let source_path = resolution.source_path.map(|path| path.as_path().display().to_string());
    let project_root = resolution.project_root.map(|path| path.as_path().display().to_string());
    // Report only the install the shim selects for this workspace.
    let install_dir = resolve_package_manager_install_dir(
        package_manager_type,
        &version,
        resolution.hash.as_deref(),
    )?;
    let bin_paths = package_manager_type
        .bin_names()
        .iter()
        .map(|name| {
            (
                (*name).to_string(),
                package_manager_bin_path(&install_dir, name).as_path().display().to_string(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let installed = bin_paths.values().all(|path| std::path::Path::new(path).exists());
    Ok(Some(PackageManagerInfo {
        name: package_manager_type.to_string(),
        version,
        source,
        source_path,
        project_root,
        bin_paths,
        installed,
        mode,
    }))
}

fn mode_name(mode: ShimMode) -> &'static str {
    match mode {
        ShimMode::Managed => "managed",
        ShimMode::SystemFirst => "system_first",
    }
}

#[cfg(test)]
mod tests {
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    #[tokio::test]
    async fn current_uses_the_user_registry_and_ignores_the_project_registry() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().join("project")).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(cwd.join("package.json"), r#"{"packageManager":"pnpm@10.18.0"}"#).unwrap();
        let user_config = temp.path().join("user.npmrc");
        std::fs::write(&user_config, "registry=https://example.org/first/").unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(temp.path().as_os_str())),
                (env_vars::VP_SELF_SETUP_NO_MODIFY_PATH, Some(std::ffi::OsStr::new("1"))),
                (env_vars::VP_PNPM_VERSION, None),
                (env_vars::VP_PM_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
                // Windows preserves the first spelling of a variable until it is removed.
                ("npm_config_userconfig", None),
                ("NPM_CONFIG_USERCONFIG", Some(user_config.as_os_str())),
                ("npm_config_globalconfig", None),
                ("NPM_CONFIG_GLOBALCONFIG", None),
            ],
            |_| async {
                let scope = EnvScope::PackageManager(vp_pm_cli::PackageManagerType::Pnpm);
                let config = config::Config::default();
                let current = || resolve_package_manager_info(&cwd, scope, &config);
                let first = current().await.unwrap().unwrap();
                for bin in first.bin_paths.values() {
                    std::fs::create_dir_all(std::path::Path::new(bin).parent().unwrap()).unwrap();
                    std::fs::write(bin, "").unwrap();
                }
                assert!(current().await.unwrap().unwrap().installed);

                std::fs::write(cwd.join(".npmrc"), "registry=https://example.org/project/")
                    .unwrap();
                let project = current().await.unwrap().unwrap();
                assert_eq!(first.bin_paths, project.bin_paths);
                assert!(project.installed);

                std::fs::write(&user_config, "registry=https://example.org/second/").unwrap();
                let second = current().await.unwrap().unwrap();
                assert_eq!(first.version, second.version);
                assert_ne!(first.bin_paths, second.bin_paths);
                assert!(!second.installed);
            },
        )
        .await;
    }
}
