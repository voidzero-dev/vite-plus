//! Exec command for executing commands with a specific Node.js version.
//!
//! Handles two modes:
//! 1. Explicit version: `vp env exec --node <version> [--npm <version>] <command>`
//! 2. Shim mode: `vp env exec <tool> [args...]` where tool is node/npm/npx or a global package binary
//!
//! Direct invocations prefer system-first tools from PATH, then resolve a fresh selection through shim dispatch.
//! Windows .cmd wrappers and Git Bash shell scripts inherit tools like Unix shims.

use std::process::ExitStatus;

use vp_js_runtime::NodeProvider;
use vp_pm_cli::{
    PackageManagerType, download_package_manager_for_cwd, resolve_package_manager_version_for_cwd,
};
use vp_shared::{PrependOptions, ToolPathEnv, env_vars};
use vt_path::AbsolutePath;

use super::{
    config, ensure_managed_command_allowed, package_manager as package_manager_resolution,
    read_tool_version, spec::parse_package_manager_spec_with_hash,
};
use crate::{
    cli::exit_status,
    error::Error,
    shim::{dispatch as shim_dispatch, is_core_shim_tool, is_shim_tool},
};

/// Execute the exec command.
///
/// When `--node` is provided, runs a command with the specified Node.js version.
/// When `--node` is not provided and the command is a shim tool (node/npm/npx or global package),
/// resolves a fresh selection through shim dispatch, unless invoked by a shim wrapper.
pub async fn execute(
    cwd: &AbsolutePath,
    node_version: Option<&str>,
    npm_version: Option<&str>,
    package_manager: Option<&str>,
    command: &[String],
) -> Result<ExitStatus, Error> {
    let from_wrapper = std::env::var_os(env_vars::VP_SHIM_WRAPPER).is_some();
    let command = normalize_wrapper_command(command);

    if command.is_empty() {
        eprintln!("vp env exec: missing command to execute");
        if vp_shared::EnvConfig::get().env_forbidden {
            eprintln!("Usage: vp env exec <command> [args...]");
        } else {
            eprintln!("Usage: vp env exec [--node <version>] <command> [args...]");
        }
        return Ok(exit_status(1));
    }

    // If --node is provided, use explicit version mode (existing behavior)
    if npm_version.is_some() && package_manager.is_some() {
        return Err(Error::Other("--npm and --package-manager cannot be used together".into()));
    }
    let package_manager = package_manager
        .map(str::to_string)
        .or_else(|| npm_version.map(|version| format!("npm@{version}")));

    if node_version.is_some() || package_manager.is_some() {
        ensure_managed_command_allowed("vp env exec --node|--npm|--package-manager")?;
        // The flags of a direct pnpm command decide which pnpm version runs
        // it, and `--dir` names the project that declares the version. An
        // explicit package manager reads neither.
        let line = match package_manager {
            None => vp_pm_cli::PnpmCommandLine::for_tool(&command[0], cwd, &command[1..]),
            Some(_) => vp_pm_cli::PnpmCommandLine::default(),
        };
        let project_dir = line.target_dir();
        let project_dir = project_dir.as_deref().unwrap_or(cwd);
        let execution = execute_with_version(
            cwd,
            project_dir,
            node_version,
            package_manager.as_deref(),
            &command,
        );
        return vp_pm_cli::with_pnpm_command_line(line, execution).await;
    }

    // No --node provided - check if first command is a shim tool
    // This includes:
    // - Core tools (node, npm, npx)
    // - Globally installed package binaries (tsc, eslint, etc.)
    let tool = &command[0];
    if is_shim_tool(tool) {
        // Use the SAME shim dispatch as Unix symlinks - this ensures:
        // - Core tools: Version resolved from .node-version/package.json/default
        // - Package binaries: Uses Node.js version from package metadata
        // - Automatic Node.js download if needed
        // Explicit env exec starts a new selection; wrappers inherit like shims.
        let env = if from_wrapper {
            ToolPathEnv::from_env()
        } else {
            ToolPathEnv::new(std::env::var_os("PATH").unwrap_or_default(), "")
        };
        let args: Vec<String> = command[1..].to_vec();
        // stdout belongs to the dispatched tool; route vp's own output to stderr.
        vp_shared::output::route_user_output_to_stderr();
        // Under VP_ENV_FORBIDDEN=1 a core tool comes from PATH here, not from
        // dispatch: its shim fails without searching PATH, even when a system
        // tool comes before it. The Node.js it runs on comes from the child PATH.
        if !from_wrapper
            && is_core_shim_tool(tool)
            && let Some(path) = crate::shim::dispatch::resolve_env_forbidden_tool(tool)
        {
            let path = path?;
            crate::shim::dispatch::ensure_env_forbidden_child_node(&env)?;
            return Ok(exit_status(crate::shim::exec::exec_tool(&path, &args, env)));
        }
        // Dispatch assumes the shell's PATH lookup already preferred system-first tools, so repeat it here.
        if !from_wrapper
            && is_core_shim_tool(tool)
            && config::load_config().await?.shim_mode_for_tool(tool)
                == config::ShimMode::SystemFirst
            && let Some(path) = crate::shim::dispatch::find_system_tool(tool)
        {
            return Ok(exit_status(crate::shim::exec::exec_tool(&path, &args, env)));
        }
        let exit_code = shim_dispatch(tool, &args, env).await;
        return Ok(exit_status(exit_code));
    }

    // VP_ENV_FORBIDDEN=1 rejects `vp env exec --node`.
    if vp_shared::EnvConfig::get().env_forbidden {
        eprintln!("vp env exec: only shim tools can run with {}=1", env_vars::VP_ENV_FORBIDDEN);
        eprintln!("Usage: vp env exec <command> [args...]");
        eprintln!();
        eprintln!("For example:");
        eprintln!("  vp env exec node script.js");
        eprintln!("  vp env exec npm install");
        return Ok(exit_status(1));
    }

    eprintln!("vp env exec: --node is required when running non-shim commands");
    eprintln!("Usage: vp env exec --node <version> <command> [args...]");
    eprintln!();
    eprintln!("For shim tools, --node is optional (version resolved automatically):");
    eprintln!("  vp env exec node script.js    # Core tool");
    eprintln!("  vp env exec npm install       # Core tool");
    eprintln!("  vp env exec tsc --version     # Global package");
    Ok(exit_status(1))
}

/// Normalize arguments when invoked via Windows shim wrappers.
///
/// Wrappers insert `--` after the tool name so flags like `--help` aren't
/// consumed by clap while parsing `vp env exec`. Remove only that inserted
/// separator before forwarding args to the target tool.
fn normalize_wrapper_command(command: &[String]) -> Vec<String> {
    let from_wrapper = std::env::var_os(env_vars::VP_SHIM_WRAPPER).is_some();
    let normalized = normalize_wrapper_command_inner(command, from_wrapper);

    if from_wrapper {
        // SAFETY: We're in a short-lived CLI process and clearing a wrapper-only
        // marker before tool execution avoids leaking it to child processes.
        unsafe {
            std::env::remove_var(env_vars::VP_SHIM_WRAPPER);
        }
    }

    normalized
}

fn normalize_wrapper_command_inner(command: &[String], from_wrapper: bool) -> Vec<String> {
    let mut normalized = command.to_vec();
    if from_wrapper && normalized.len() >= 2 && normalized[1] == "--" {
        normalized.remove(1);
    }
    normalized
}

/// Execute a command with an explicitly specified Node.js version.
///
/// Without an explicit package manager, the project in `project_dir` selects it.
async fn execute_with_version(
    cwd: &AbsolutePath,
    project_dir: &AbsolutePath,
    node_version: Option<&str>,
    package_manager: Option<&str>,
    command: &[String],
) -> Result<ExitStatus, Error> {
    let mut child_env = ToolPathEnv::from_env();
    let mut path_prefixes = Vec::new();
    let modes = config::load_config().await?;
    // The Node.js that the default `system` selects, behind the managed shims on PATH.
    let default_system_node = match node_version {
        Some(_) => None,
        None => config::select_default_system_node(&modes, cwd).await?,
    };
    let (resolved_node, system_node_bin) = if let Some(node_version) = node_version {
        (Some(config::resolve_version_alias(node_version, &NodeProvider::new()).await?), None)
    } else if default_system_node.is_some() {
        // A child shim would download the version of the system Node.js, so do not export it.
        (None, None)
    } else if modes.node_shim_mode == config::ShimMode::SystemFirst
        && let Some(path) = crate::shim::dispatch::find_system_tool("node")
    {
        (
            Some(read_tool_version(&path).await.unwrap_or_else(|| "unknown".into())),
            path.parent().map(vt_path::AbsolutePath::to_absolute_path_buf),
        )
    } else {
        (Some(config::resolve_version(cwd).await?.version), None)
    };
    let explicit_spec = package_manager.map(parse_package_manager_spec_with_hash).transpose()?;
    let explicit_package_manager = explicit_spec.is_some();
    // Only an explicit npm wins over a system-first npm.
    let system_npm = if matches!(explicit_spec, Some((PackageManagerType::Npm, ..))) {
        None
    } else {
        crate::shim::dispatch::find_system_first_npm(&modes, child_env.path(), cwd)
    };
    let managed_runtime = if let Some(bin_dir) = system_node_bin {
        path_prefixes.push((bin_dir.into_path_buf(), vec!["node"], true));
        None
    } else if let Some(version) = &resolved_node {
        let runtime =
            vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, version).await?;
        if system_npm.is_none() {
            path_prefixes.push((
                runtime.get_bin_prefix().as_path().to_path_buf(),
                vec!["node", "npm", "npx"],
                false,
            ));
        }
        Some(runtime)
    } else {
        None
    };
    let mut system_package_manager = None;
    // Package managers of the system that the command can name, each with its directory.
    let mut system_bin_dirs: Vec<_> = system_npm
        .as_ref()
        .and_then(|npm| Some((PackageManagerType::Npm, npm.parent()?.to_absolute_path_buf())))
        .into_iter()
        .collect();
    let selected_package_manager = if let Some((kind, selector, hash)) = explicit_spec {
        let version =
            resolve_package_manager_version_for_cwd(cwd, kind, &selector).await?.to_string();
        Some((kind, version, hash))
    } else {
        let selected = package_manager_resolution::resolve_current_spec(project_dir).await?;
        if let Some(selected) = &selected
            && modes.package_manager_shim_mode_for(selected.package_manager_type)
                == config::ShimMode::SystemFirst
            && let Some(path) =
                crate::shim::dispatch::find_system_tool(&selected.package_manager_type.to_string())
            && let Some(bin_dir) = path.parent()
        {
            let system_version =
                read_tool_version(&path).await.unwrap_or_else(|| selected.version.to_string());
            path_prefixes.insert(
                0,
                (
                    bin_dir.as_path().to_path_buf(),
                    vec![
                        selected
                            .package_manager_type
                            .bin_name_for_tool(&selected.package_manager_type.to_string()),
                    ],
                    true,
                ),
            );
            system_package_manager =
                Some(format!("{}@{system_version}", selected.package_manager_type));
            system_bin_dirs.push((selected.package_manager_type, bin_dir.to_absolute_path_buf()));
            None
        } else {
            package_manager_resolution::resolve_selection(project_dir, selected, None).await?.map(
                |resolution| {
                    (
                        resolution.package_manager_type,
                        resolution.version.to_string(),
                        resolution.hash.map(|hash| hash.to_string()),
                    )
                },
            )
        }
    };
    let (cmd, args) = command.split_first().unwrap();
    #[cfg(windows)]
    let mut managed_alias = None;
    let resolved_package_manager = if system_package_manager.is_some() {
        system_package_manager
    } else if let Some((kind, version, hash)) = selected_package_manager {
        if !explicit_package_manager
            && modes.package_manager_shim_mode_for(kind) == config::ShimMode::SystemFirst
            && let Some(path) = crate::shim::dispatch::find_system_tool(&kind.to_string())
            && let Some(bin_dir) = path.parent()
        {
            let system_version = read_tool_version(&path).await.unwrap_or(version);
            path_prefixes.insert(
                0,
                (
                    bin_dir.as_path().to_path_buf(),
                    vec![kind.bin_name_for_tool(&kind.to_string())],
                    true,
                ),
            );
            system_bin_dirs.push((kind, bin_dir.to_absolute_path_buf()));
            Some(format!("{kind}@{system_version}"))
        } else {
            let (install_dir, _, _) =
                download_package_manager_for_cwd(cwd, kind, &version, hash.as_deref()).await?;
            let bin_dir = install_dir.join("bin");
            // Managed pnpm provides pnpm and pnpx. Resolve pn and pnx here
            // before an unrelated batch file on PATH can shadow the selection.
            #[cfg(windows)]
            if PackageManagerType::from_tool(cmd) == Some(kind) {
                let name = kind.bin_name_for_tool(cmd);
                if name != cmd.as_str() {
                    managed_alias =
                        vp_command::resolve_bin(name, Some(bin_dir.as_path().as_os_str()), cwd)
                            .ok();
                }
            }
            path_prefixes.insert(0, (bin_dir.into_path_buf(), kind.bin_names().to_vec(), false));
            Some(format!("{kind}@{version}"))
        }
    } else {
        None
    };

    // On Windows, this directory also contains npm, so a pinned npm goes before it.
    if let Some(node) = &default_system_node {
        crate::shim::system_node::prepend(&mut child_env, node)?;
    }
    for (dir, tools, system) in path_prefixes.into_iter().rev() {
        // Preserve system PATH order unless another selected component shadows this tool.
        let already_selected = system
            && vp_command::resolve_bin(tools[0], Some(child_env.path()), cwd)
                .is_ok_and(|path| path.parent().is_some_and(|parent| parent.as_path() == dir));
        child_env.prepend(dir, &tools, PrependOptions { dedupe_anywhere: already_selected })?;
    }
    if let Some(runtime) = &managed_runtime {
        let npm_launcher_dir = crate::shim::dispatch::keep_selected_node_first(
            &mut child_env,
            runtime,
            system_npm.as_deref(),
            cwd,
        )?;
        if let Some(dir) = npm_launcher_dir {
            system_bin_dirs.insert(0, (PackageManagerType::Npm, dir));
        }
    }

    // 5. Execute command
    // Start a system package manager by path. On Windows, a spawn by name finds
    // only `.exe` files, so it skips `npm.cmd` and starts a Vite+ shim.
    let program = system_bin_dirs
        .into_iter()
        .find(|(kind, _)| PackageManagerType::from_tool(cmd) == Some(*kind))
        .and_then(|(_, dir)| {
            vp_command::resolve_bin(cmd, Some(dir.as_path().as_os_str()), cwd).ok()
        });
    // For other bare commands, use PATHEXT on the child's PATH. A spawn by
    // name would miss batch files, including those in the selected runtime.
    #[cfg(windows)]
    let program = program.or(managed_alias).or_else(|| {
        if cmd.contains(['/', '\\', ':']) {
            return None;
        }
        vp_command::resolve_bin(cmd, Some(child_env.path()), cwd).ok()
    });
    let mut child = match program {
        Some(path) => {
            // Avoid the Ctrl+C prompt for bare commands, but honor an explicit .cmd launcher.
            let explicit_cmd = std::path::Path::new(cmd)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"));
            let (program, prefix_args) = if explicit_cmd {
                (path, Vec::new())
            } else {
                vp_command::rewrite_cmd_to_powershell(&path, args)
                    .unwrap_or_else(|| (path, Vec::new()))
            };
            let mut child = tokio::process::Command::new(program.as_path());
            child.args(prefix_args);
            child
        }
        None => tokio::process::Command::new(cmd),
    };
    child.args(args).envs(child_env.into_envs());
    if let Some(version) = &resolved_node {
        child.env(env_vars::VP_NODE_VERSION, version);
    }
    if let Some(package_manager) = resolved_package_manager {
        if explicit_package_manager {
            // Preserve explicit versions when a child removes the injected tool directory from PATH.
            let (kind, version, _) = parse_package_manager_spec_with_hash(&package_manager)?;
            child.env(package_manager_resolution::version_env_var(kind), version);
        }
        child.env(env_vars::VP_PACKAGE_MANAGER, package_manager);
    }
    // The child runs in the inherited cwd, which a leading `-C <dir>` changes
    // without touching our own environment; align its `PWD` accordingly.
    if let Ok(cwd) = vt_path::current_dir() {
        vp_command::sync_child_pwd(&mut child, &cwd);
    }
    let status = child.status().await?;

    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shared VP_HOME for tests that download a real Node.js runtime: pinning
    /// isolates them from concurrent scopes, and one shared root keeps the
    /// download cache warm across crates and runs.
    fn shared_vp_home() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join("vp-node-runtime-tests-vp-home");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn test_execute_missing_command() {
        let cwd = vt_path::current_dir().unwrap();
        let result = execute(&cwd, Some("20.18.0"), None, None, &[]).await;
        assert!(result.is_ok());
        let status = result.unwrap();
        assert!(!status.success());
    }

    #[tokio::test]
    async fn test_execute_node_version() {
        // Shared root keeps the downloaded Node 20.20.2 warm across runs.
        let vp_home = shared_vp_home();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(vp_home.as_os_str())), (env_vars::VP_ENV_FORBIDDEN, None)],
            |_| async {
                // Keep package-manager selection outside the repository so this
                // Node-only test does not download the workspace's pnpm version.
                let project = tempfile::tempdir().unwrap();
                let cwd = vt_path::AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
                tokio::fs::write(cwd.join("package.json"), "{}").await.unwrap();
                let command = vec![
                    "node".to_string(),
                    "-e".to_string(),
                    "require('node:assert/strict').equal(process.version, 'v20.20.2');".to_string(),
                ];
                let result = execute(&cwd, Some("20.20.2"), None, None, &command).await;
                let status = result.expect("Node execution should succeed");
                assert!(status.success(), "Node should run with the requested version");
            },
        )
        .await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn explicit_node_resolves_batch_commands_on_the_child_path() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home with spaces");
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(home.as_os_str())), (env_vars::VP_ENV_FORBIDDEN, None)],
            |env| async move {
                let cwd = vt_path::AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
                std::fs::create_dir(cwd.join(".git")).unwrap();
                std::fs::write(cwd.join("package.json"), "{}").unwrap();
                let bin = env.dirs.data.join("js_runtime/node/22.18.0");
                std::fs::create_dir_all(&bin).unwrap();
                std::fs::write(bin.join("node.exe"), "").unwrap();
                for ext in ["cmd", "bat"] {
                    let name = format!("vp-test-{ext}");
                    std::fs::write(
                        bin.join(format!("{name}.{ext}")),
                        "@if \"%~1\"==\"hello world\" exit /b 42\r\n@exit /b 1\r\n",
                    )
                    .unwrap();
                    let args = [name, "hello world".to_string()];
                    let status = execute(&cwd, Some("22.18.0"), None, None, &args).await.unwrap();
                    assert_eq!(status.code(), Some(42));
                }
            },
        )
        .await;
    }

    #[test]
    fn test_normalize_wrapper_command_strips_only_wrapper_separator() {
        let command = vec!["node".to_string(), "--".to_string(), "--version".to_string()];
        let normalized = normalize_wrapper_command_inner(&command, true);
        assert_eq!(normalized, vec!["node", "--version"]);
    }

    #[test]
    fn test_normalize_wrapper_command_no_wrapper_keeps_separator() {
        let command = vec!["node".to_string(), "--".to_string(), "--version".to_string()];
        let normalized = normalize_wrapper_command_inner(&command, false);
        assert_eq!(normalized, command);
    }
}
