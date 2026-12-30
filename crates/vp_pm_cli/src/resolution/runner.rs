use std::{collections::HashMap, ffi::OsStr, process::ExitStatus};

use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_workspace::{WorkspaceFile, find_workspace_root};

use crate::{
    Error,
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
    let ResolvedCommand { program, mut args, env, pre_run, npm_workspace_prefix } = command;
    run_pre_run_actions(cwd, pre_run).await?;

    let env = env.into_iter().collect::<HashMap<_, _>>();
    // npm looks for its global config under `--prefix`, so pass the real path too. The lookup fails
    // when the user's npm config selects a workspace, and npm then doesn't need the prefix.
    if npm_workspace_prefix
        && let Some(root) = find_npm_workspace_root(cwd)?
        && let Some(global_config) = npm_global_config(&program, &env, cwd).await
    {
        // Keep the values separate: on Windows, PowerShell splits `--prefix=C:\repo` at the colon.
        args.splice(
            0..0,
            [
                "--prefix".to_string(),
                root.as_path().display().to_string(),
                "--globalconfig".to_string(),
                global_config,
            ],
        );
    }
    Ok(vp_command::run_command(&program, args, &env, cwd).await?)
}

/// Returns the npm workspace root when `cwd` is inside one of its members.
fn find_npm_workspace_root(cwd: &AbsolutePath) -> Result<Option<AbsolutePathBuf>, Error> {
    match find_workspace_root(cwd) {
        Ok((root, _)) if matches!(root.workspace_file, WorkspaceFile::NpmWorkspaceJson(_)) => {
            if root.path.as_ref() == cwd {
                return Ok(None);
            }
            let root = root.path.to_absolute_path_buf();
            // `vp -C` keeps symlinks, and npm finds no workspaces when `--prefix` contains one.
            // Windows can return a `\\?\` path here, so keep the original there.
            let real_root = if cfg!(windows) { None } else { root.as_path().canonicalize().ok() };
            Ok(Some(real_root.and_then(AbsolutePathBuf::new).unwrap_or(root)))
        }
        Ok(_) | Err(vt_workspace::Error::PackageJsonNotFound(_)) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

async fn npm_global_config(
    npm: &str,
    env: &HashMap<String, String>,
    cwd: &AbsolutePath,
) -> Option<String> {
    let npm = vp_command::resolve_bin(npm, env.get("PATH").map(OsStr::new), cwd).ok()?;
    let output = tokio::process::Command::new(npm.as_path())
        // `npm config` rejects workspaces, which npm selects by default in a member.
        .args(["config", "get", "globalconfig", "--workspaces=false"])
        .envs(env)
        // User preloads can print to stdout.
        .env_remove("NODE_OPTIONS")
        .current_dir(cwd)
        .output()
        .await
        .ok()?;
    let path = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (output.status.success() && !path.is_empty()).then_some(path)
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
    fn npm_workspace_root_is_found_only_from_members() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = temp_dir.path();
        // The temporary directory itself is behind a symlink on macOS.
        #[cfg(unix)]
        let temp_path = &temp_path.canonicalize().unwrap();
        let outer = AbsolutePathBuf::new(temp_path.to_path_buf()).unwrap();
        for (dir, package_json) in [
            ("", r#"{"workspaces":["suite"]}"#),
            ("suite", r#"{"workspaces":["packages/*"]}"#),
            ("suite/packages/app", "{}"),
            ("suite/examples/demo", "{}"),
        ] {
            let dir = outer.join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), package_json).unwrap();
        }
        let suite = outer.join("suite");
        let find = |dir: &str| find_npm_workspace_root(&suite.join(dir)).unwrap();

        assert_eq!(find("packages/app"), Some(suite.clone()));
        std::fs::write(outer.join("pnpm-workspace.yaml"), "packages:\n  - suite\n").unwrap();
        assert_eq!(find("packages/app"), Some(suite.clone()));
        // npm must not edit the root for its own directory or for a package it doesn't include.
        assert_eq!(find_npm_workspace_root(&suite).unwrap(), None);
        assert_eq!(find("examples/demo"), None);

        #[cfg(unix)]
        {
            let link = outer.join("link");
            std::os::unix::fs::symlink(&suite, &link).unwrap();
            let app = link.join("packages/app");
            assert_eq!(find_npm_workspace_root(&app).unwrap(), Some(suite));
        }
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
