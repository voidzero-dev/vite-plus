use std::{collections::HashMap, ffi::OsString, process::ExitStatus};

use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_workspace::{WorkspaceFile, find_workspace_root, load_package_graph};

use crate::{
    Error,
    config::{normalize_env_key, npm_config_env_from},
    resolution::{
        CommandResolution, Resolution,
        command::{PreRunAction, ResolvedCommand},
    },
};

pub(crate) async fn run_resolution(
    cwd: &AbsolutePath,
    resolution: Resolution,
    render_diagnostics: bool,
) -> Result<ExitStatus, Error> {
    if render_diagnostics && !resolution.diagnostics.is_empty() {
        resolution.diagnostics.render();
    }

    match resolution.outcome {
        CommandResolution::Run(command) => run_command(cwd, command).await,
        CommandResolution::Noop => Ok(ExitStatus::default()),
        CommandResolution::InvalidArgument(message) => Err(Error::UserMessage(message.into())),
    }
}

async fn run_command(cwd: &AbsolutePath, command: ResolvedCommand) -> Result<ExitStatus, Error> {
    let ResolvedCommand { program, mut args, env, pre_run, from_npm_workspace_root } = command;
    run_pre_run_actions(cwd, pre_run).await?;

    let mut env = env.into_iter().collect::<HashMap<_, _>>();
    let workspace_root = if from_npm_workspace_root { find_npm_workspace_root(cwd)? } else { None };
    if workspace_root.is_some() {
        resolve_npm_config_args(cwd, &mut args);
        env.extend(resolve_npm_config_env(cwd, std::env::vars_os()));
    }
    let cwd = workspace_root.as_deref().unwrap_or(cwd);
    if workspace_root.is_some() && is_npm_workspace_member(cwd) {
        // npm would select the outer workspace. Only `--prefix` keeps it in this one.
        args.splice(0..0, ["--prefix".to_string(), cwd.as_path().display().to_string()]);
    }
    Ok(vp_command::run_command(&program, args, &env, cwd).await?)
}

fn find_npm_workspace_root(cwd: &AbsolutePath) -> Result<Option<AbsolutePathBuf>, Error> {
    match find_workspace_root(cwd) {
        Ok((root, _)) if matches!(root.workspace_file, WorkspaceFile::NpmWorkspaceJson(_)) => {
            Ok(Some(root.path.to_absolute_path_buf()))
        }
        Ok(_) | Err(vt_workspace::Error::PackageJsonNotFound(_)) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// npm settings that npm resolves from the directory it runs in.
const NPM_PATH_CONFIGS: [&str; 9] = [
    "cache",
    "cafile",
    "globalconfig",
    "logs-dir",
    "node-gyp",
    "pack-destination",
    "prefix",
    "provenance-file",
    "userconfig",
];

/// Makes relative paths in npm config flags absolute, so npm can run from another directory.
fn resolve_npm_config_args(cwd: &AbsolutePath, args: &mut [String]) {
    let mut is_path_value = false;
    for arg in args {
        if arg == "--" {
            break;
        }
        if std::mem::take(&mut is_path_value) && !arg.starts_with('-') {
            *arg = resolve_npm_path(cwd, arg);
        } else if let Some(flag) = arg.strip_prefix("--") {
            match flag.split_once('=') {
                Some((name, value)) if NPM_PATH_CONFIGS.contains(&name) => {
                    *arg = vt_str::format!("--{name}={}", resolve_npm_path(cwd, value)).to_string();
                }
                Some(_) => {}
                None => is_path_value = NPM_PATH_CONFIGS.contains(&flag),
            }
        }
    }
}

/// Like [`resolve_npm_config_args`], for `npm_config_*` environment variables.
fn resolve_npm_config_env(
    cwd: &AbsolutePath,
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> Vec<(String, String)> {
    npm_config_env_from(vars)
        .filter(|(key, _)| {
            normalize_env_key(key)
                .strip_prefix("npm-config-")
                .is_some_and(|name| NPM_PATH_CONFIGS.contains(&name))
        })
        .map(|(key, value)| {
            let value = resolve_npm_path(cwd, &value);
            (key, value)
        })
        .collect()
}

fn resolve_npm_path(cwd: &AbsolutePath, path: &str) -> String {
    // npm ignores empty values and expands `~/` itself.
    if path.is_empty() || path.starts_with("~/") {
        return path.to_string();
    }
    cwd.join(path).as_path().display().to_string()
}

/// Whether the npm workspace root at `root` is itself a member of an outer npm workspace.
///
/// Like npm, this looks past packages and workspaces in between that don't include `root`.
fn is_npm_workspace_member(root: &AbsolutePath) -> bool {
    let mut dir = root.parent().map(AbsolutePath::to_absolute_path_buf);
    while let Some((outer, _)) = dir.and_then(|dir| find_workspace_root(&dir).ok()) {
        if matches!(outer.workspace_file, WorkspaceFile::NpmWorkspaceJson(_))
            && load_package_graph(&outer).is_ok_and(|graph| {
                graph.node_weights().any(|package| *package.absolute_path == *root)
            })
        {
            return true;
        }
        dir = outer.path.parent().map(AbsolutePath::to_absolute_path_buf);
    }
    false
}

async fn run_pre_run_actions(cwd: &AbsolutePath, actions: Vec<PreRunAction>) -> Result<(), Error> {
    for action in actions {
        match action {
            PreRunAction::CreateDir { path } => {
                let path = cwd.join(path);
                tokio::fs::create_dir_all(&path).await.map_err(|err| {
                    Error::Install(vp_error::Error::IoWithPath { path: path.into(), err })
                })?;
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use vt_path::AbsolutePathBuf;

    use super::*;
    use crate::resolution::{Diagnostics, command::ResolvedCommand};

    fn resolution(outcome: CommandResolution) -> Resolution {
        Resolution { outcome, diagnostics: Diagnostics::default() }
    }

    #[tokio::test]
    async fn noop_returns_success() {
        let cwd = vt_path::current_dir().unwrap();

        let status = run_resolution(&cwd, resolution(CommandResolution::Noop), true).await.unwrap();

        assert!(status.success());
    }

    #[tokio::test]
    async fn invalid_argument_becomes_user_message() {
        let cwd = vt_path::current_dir().unwrap();

        let error = run_resolution(
            &cwd,
            resolution(CommandResolution::InvalidArgument("invalid option".to_string())),
            true,
        )
        .await
        .unwrap_err();

        assert!(matches!(error, Error::UserMessage(message) if message == "invalid option"));
    }

    #[tokio::test]
    async fn unsupported_options_do_not_run_preparation_even_when_silent() {
        use crate::resolution::{PackArgs, resolve, test_utils::npm};

        let temp_dir = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for render_diagnostics in [true, false] {
            let resolution = resolve(
                &npm("11.16.0"),
                PackArgs {
                    out: Some("package.tgz".to_string()),
                    pack_destination: Some("output".to_string()),
                    ..Default::default()
                },
            );
            let error = run_resolution(&cwd, resolution, render_diagnostics).await.unwrap_err();
            assert!(
                matches!(error, Error::UserMessage(message) if message.contains("npm does not support --out."))
            );
            assert!(!cwd.join("output").as_path().exists());
            assert!(!cwd.join("package.tgz").as_path().exists());
        }
    }

    #[test]
    fn npm_workspace_root_is_found_only_for_members() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for (dir, package_json) in [
            ("", r#"{"workspaces":["packages/*"]}"#),
            ("packages/app", "{}"),
            ("examples/demo", "{}"),
        ] {
            let dir = root.join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), package_json).unwrap();
        }

        for dir in ["", "packages/app"] {
            assert_eq!(find_npm_workspace_root(&root.join(dir)).unwrap(), Some(root.clone()));
        }
        // This package isn't a member, so npm must not edit the workspace root.
        assert_eq!(find_npm_workspace_root(&root.join("examples/demo")).unwrap(), None);
    }

    #[test]
    fn nested_npm_workspace_is_detected_only_for_members() {
        let temp_dir = tempfile::tempdir().unwrap();
        let outer = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for (dir, package_json) in [
            ("", r#"{"workspaces":["suites/*","group/member"]}"#),
            ("suites/member", r#"{"workspaces":["packages/*"]}"#),
            ("group", "{}"),
            ("group/member", r#"{"workspaces":["packages/*"]}"#),
            ("examples/standalone", r#"{"workspaces":["packages/*"]}"#),
        ] {
            let dir = outer.join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), package_json).unwrap();
        }

        assert!(is_npm_workspace_member(&outer.join("suites/member")));
        assert!(is_npm_workspace_member(&outer.join("group/member")));
        assert!(!is_npm_workspace_member(&outer.join("examples/standalone")));
        assert!(!is_npm_workspace_member(&outer));
    }

    #[test]
    fn relative_npm_config_paths_are_resolved_from_the_caller() {
        let cwd = vt_path::current_dir().unwrap();
        let path = |name: &str| cwd.join(name).as_path().display().to_string();

        let mut args = [
            "uninstall",
            "--userconfig",
            "dry-run.npmrc",
            "--cache=.cache",
            "--globalconfig=~/npmrc",
            "--tag",
            "next",
            "--",
            "--cafile=ca.pem",
        ]
        .map(ToString::to_string);
        resolve_npm_config_args(&cwd, &mut args);
        assert_eq!(
            args,
            [
                "uninstall".to_string(),
                "--userconfig".to_string(),
                path("dry-run.npmrc"),
                vt_str::format!("--cache={}", path(".cache")).to_string(),
                "--globalconfig=~/npmrc".to_string(),
                "--tag".to_string(),
                "next".to_string(),
                "--".to_string(),
                "--cafile=ca.pem".to_string(),
            ]
        );

        let vars = [
            ("npm_config_userconfig", "dry-run.npmrc"),
            ("NPM_CONFIG_LOGS_DIR", "logs"),
            ("npm_config_cache", ""),
            ("npm_config_tag", "next"),
            ("PATH", "bin"),
        ]
        .map(|(key, value)| (OsString::from(key), OsString::from(value)));
        assert_eq!(
            resolve_npm_config_env(&cwd, vars.into_iter()),
            [
                ("npm_config_userconfig".to_string(), path("dry-run.npmrc")),
                ("NPM_CONFIG_LOGS_DIR".to_string(), path("logs")),
                ("npm_config_cache".to_string(), String::new()),
            ]
        );
    }

    #[tokio::test]
    async fn create_dir_is_relative_to_caller_cwd() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let action = PreRunAction::CreateDir { path: "output/nested".to_string() };

        run_pre_run_actions(&cwd, vec![action]).await.unwrap();

        assert!(cwd.join("output/nested").as_path().is_dir());
    }

    #[tokio::test]
    async fn pre_run_actions_execute_before_spawn() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let mut command = ResolvedCommand::new("vite-plus-command-that-does-not-exist");
        command.pre_run.push(PreRunAction::CreateDir { path: "created-before-spawn".to_string() });

        let error = run_resolution(&cwd, resolution(CommandResolution::Run(command)), true)
            .await
            .unwrap_err();

        assert!(matches!(error, Error::Install(_)));
        assert!(cwd.join("created-before-spawn").as_path().is_dir());
    }
}
