//! Platform-specific execution for shim operations.
//!
//! On Unix, uses execve to replace the current process.
//! On Windows, spawns the process, waits for completion, and ends it when `vp` is
//! terminated.

use vp_shared::{ToolPathEnv, exit_code_from_status, output};
use vt_path::AbsolutePath;

/// A variable that only the tool receives, not this process.
type ToolVar = (&'static str, String);

/// Keep the child's `PWD` consistent with the process cwd; the std-Command
/// sibling of [`vp_command::sync_child_pwd`] (rationale there). Shim
/// children run in the inherited cwd, which a leading `-C <dir>` changes
/// without touching our own environment, so the inherited `PWD` would
/// otherwise point at the original directory.
fn sync_child_pwd(cmd: &mut std::process::Command) {
    if cfg!(unix)
        && let Ok(cwd) = std::env::current_dir()
    {
        cmd.env("PWD", cwd);
    }
}

/// Spawn a tool as a child process and wait for completion.
///
/// Unlike `exec_tool()`, this does NOT replace the current process on Unix,
/// allowing the caller to run code after the tool exits. Signals still reach the tool.
pub async fn spawn_tool(path: &AbsolutePath, args: &[String], env: ToolPathEnv) -> i32 {
    #[cfg(unix)]
    {
        let cmd = tool_command(path, args, env, None);
        exit_code(path, vp_command::run_forwarding_signals(cmd.into()).await)
    }

    #[cfg(windows)]
    {
        spawn(path, args, env, None)
    }
}

#[cfg(windows)]
fn spawn(path: &AbsolutePath, args: &[String], env: ToolPathEnv, var: Option<ToolVar>) -> i32 {
    // Ctrl+C reaches the child too; wait for its cleanup instead of dying first, so the
    // caller sees the child's exit.
    let mut cmd = tool_command(path, args, env, var);
    exit_code(path, vp_command::run_in_place(&mut cmd))
}

fn tool_command(
    path: &AbsolutePath,
    args: &[String],
    env: ToolPathEnv,
    var: Option<ToolVar>,
) -> std::process::Command {
    // Use the same managed .cmd policy as vp_command. Otherwise an interactive
    // package-manager shim leaves cmd.exe waiting at its batch termination
    // prompt after Ctrl+C, even though the trampoline and vp have exited.
    let mut cmd = match vp_command::rewrite_cmd_to_powershell(path) {
        Some((program, prefix_args)) => {
            let mut cmd = std::process::Command::new(program.as_path());
            cmd.args(prefix_args);
            cmd
        }
        None => std::process::Command::new(path.as_path()),
    };
    cmd.args(args).envs(env.into_envs()).envs(var);
    sync_child_pwd(&mut cmd);
    cmd
}

fn exit_code(path: &AbsolutePath, status: std::io::Result<std::process::ExitStatus>) -> i32 {
    match status {
        Ok(status) => exit_code_from_status(status),
        Err(e) => {
            output::error(&format!("Failed to execute {}: {}", path.as_path().display(), e));
            1
        }
    }
}

/// Execute a tool, replacing the current process on Unix.
///
/// Returns an exit code on Windows or if exec fails on Unix.
pub fn exec_tool(path: &AbsolutePath, args: &[String], env: ToolPathEnv) -> i32 {
    exec_tool_with_var(path, args, env, None)
}

/// Like [`exec_tool`], but also set `var` for the tool.
pub fn exec_tool_with_var(
    path: &AbsolutePath,
    args: &[String],
    env: ToolPathEnv,
    var: Option<ToolVar>,
) -> i32 {
    #[cfg(unix)]
    {
        exec_unix(path, args, env, var)
    }

    #[cfg(windows)]
    {
        spawn(path, args, env, var)
    }
}

/// Unix: Use exec to replace the current process.
#[cfg(unix)]
fn exec_unix(path: &AbsolutePath, args: &[String], env: ToolPathEnv, var: Option<ToolVar>) -> i32 {
    use std::os::unix::process::CommandExt;

    let mut cmd = tool_command(path, args, env, var);

    // exec replaces the current process - this only returns on error
    let err = cmd.exec();
    output::error(&format!("Failed to exec {}: {}", path.as_path().display(), err));
    1
}
