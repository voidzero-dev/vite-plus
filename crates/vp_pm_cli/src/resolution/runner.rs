use std::{collections::HashMap, process::ExitStatus};

use vt_path::AbsolutePath;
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
    let ResolvedCommand { program, mut args, env, pre_run } = command;
    run_pre_run_actions(cwd, pre_run, &mut args).await?;

    let env = env.into_iter().collect::<HashMap<_, _>>();
    Ok(vp_command::run_command(&program, args, &env, cwd).await?)
}

async fn run_pre_run_actions(
    cwd: &AbsolutePath,
    actions: Vec<PreRunAction>,
    args: &mut Vec<String>,
) -> Result<(), Error> {
    for action in actions {
        match action {
            PreRunAction::CreateDir { path } => {
                let path = cwd.join(path);
                tokio::fs::create_dir_all(&path).await.map_err(|err| {
                    Error::Install(vp_error::Error::IoWithPath { path: path.into(), err })
                })?;
            }
            PreRunAction::SetNpmWorkspacePrefix => {
                let (root, _) = match find_workspace_root(cwd) {
                    Ok(result) => result,
                    Err(vt_workspace::Error::PackageJsonNotFound(_)) => continue,
                    Err(err) => return Err(err.into()),
                };
                if matches!(root.workspace_file, WorkspaceFile::NpmWorkspaceJson(_))
                    && root.path.as_ref() != cwd
                {
                    // Keep relative native options anchored to the caller's directory.
                    args.insert(0, vt_str::format!("--prefix={}", root.path).to_string());
                }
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

    #[tokio::test]
    async fn create_dir_is_relative_to_caller_cwd() {
        let temp_dir = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let action = PreRunAction::CreateDir { path: "output/nested".to_string() };

        run_pre_run_actions(&cwd, vec![action], &mut Vec::new()).await.unwrap();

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
