#![allow(
    clippy::allow_attributes,
    clippy::disallowed_macros,
    clippy::disallowed_types,
    clippy::print_stderr
)]

#[cfg(unix)]
use std::os::fd::{BorrowedFd, RawFd};
use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    process::{ExitStatus, Stdio},
};

#[cfg(feature = "fspy")]
use bitflags::bitflags;
use tokio::process::Command;
use vp_error::Error;
#[cfg(feature = "fspy")]
use vt_path::RelativePathBuf;
use vt_path::{AbsolutePath, AbsolutePathBuf};

#[cfg(windows)]
mod child_job;
mod external_tool;
mod ps1_shim;

#[cfg(windows)]
pub use child_job::run_in_place;
pub use external_tool::{
    ExternalToolQuery, FirstPathMatch, classify_first_path_match, find_external_tool,
    is_global_package, is_managed_install,
};
pub use ps1_shim::{is_in_node_modules_bin, rewrite_cmd_to_powershell};

#[cfg(feature = "fspy")]
bitflags! {
    /// File-system operations observed for one path.
    ///
    /// fspy reports each operation as its own access. This set combines the
    /// operations that touched the same workspace-relative path.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub struct AccessMode: u8 {
        const READ = 1;
        const WRITE = 1 << 1;
        const READ_DIR = 1 << 2;
    }
}

/// Result of running a command with fspy tracking.
#[cfg(feature = "fspy")]
#[derive(Debug)]
pub struct FspyCommandResult {
    /// The termination status of the command.
    pub status: ExitStatus,
    /// The path accesses of the command.
    pub path_accesses: HashMap<RelativePathBuf, AccessMode>,
}

/// Resolve a binary name to a full path using the `which` crate.
/// Handles PATHEXT (`.cmd`/`.bat`) resolution natively on Windows.
///
/// If `path_env` is `None`, searches the process's current `PATH`.
pub fn resolve_bin(
    bin_name: &str,
    path_env: Option<&OsStr>,
    cwd: impl AsRef<AbsolutePath>,
) -> Result<AbsolutePathBuf, Error> {
    let current_path;
    let path_env = if let Some(p) = path_env {
        p
    } else {
        current_path = std::env::var_os("PATH").unwrap_or_default();
        &current_path
    };
    let path = which::which_in(bin_name, Some(path_env), cwd.as_ref())
        .map_err(|_| Error::CannotFindBinaryPath(bin_name.into()))?;
    AbsolutePathBuf::new(path).ok_or_else(|| Error::CannotFindBinaryPath(bin_name.into()))
}

/// Resolve `bin_name` to a path and apply the Windows `.cmd` → `PowerShell`
/// rewrite. Returns the program to spawn and the arg prefix to prepend
/// before the user args (empty when no rewrite applies).
fn resolve_program(
    bin_name: &str,
    envs: &HashMap<String, String>,
    cwd: &AbsolutePath,
) -> Result<(AbsolutePathBuf, Vec<OsString>), Error> {
    let path_env = envs.get("PATH").map(|p| OsStr::new(p.as_str()));
    let bin_path = resolve_bin(bin_name, path_env, cwd)?;
    Ok(match rewrite_cmd_to_powershell(&bin_path) {
        Some(rewritten) => rewritten,
        None => (bin_path, Vec::new()),
    })
}

/// Keep the child's `PWD` environment variable consistent with its spawn cwd.
///
/// `current_dir` changes where the child runs but leaves the inherited `PWD`
/// pointing wherever this process started, and the global `-C <dir>` flag
/// only changes the process cwd (mutating our own environment is unsound
/// once the runtime has threads). Shells export `PWD` on `cd`, so tools that
/// read it (e.g. Node scripts via `process.env.PWD`) expect it to match the
/// working directory; setting it at spawn time keeps `vp -C <dir>` children
/// equivalent to the `cd <dir> && vp` form. Callers' later `envs()` overlays
/// still win for an explicit `PWD`.
pub fn sync_child_pwd(cmd: &mut Command, cwd: &AbsolutePath) {
    if cfg!(unix) {
        cmd.env("PWD", cwd.as_path());
    }
}

/// Build a `tokio::process::Command` for a pre-resolved binary path.
/// Sets inherited stdio and `fix_stdio_streams` (Unix `pre_exec`).
/// Callers can further customize (add args, envs, override stdio, etc.).
#[must_use]
pub fn build_command(bin_path: &AbsolutePath, cwd: &AbsolutePath) -> Command {
    let mut cmd = Command::new(bin_path.as_path());
    cmd.current_dir(cwd).stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    sync_child_pwd(&mut cmd, cwd);

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            fix_stdio_streams();
            Ok(())
        });
    }

    cmd
}

/// Execute a command while preserving terminal state.
///
/// This prevents escape sequences from appearing in the prompt when the child process
/// is interrupted (e.g., via Ctrl+C) while the terminal is in a non-standard state.
///
/// On Unix, saves the terminal state before spawning the child process and restores
/// it after the child exits, and ignores SIGINT meanwhile. On Windows, Ctrl+C is ignored
/// meanwhile (`ConsoleCtrlGuard`), so this process waits for the child's own cleanup, and
/// the child ends when this process is terminated (`ChildJob`).
pub async fn execute_with_terminal_guard(mut cmd: Command) -> Result<ExitStatus, Error> {
    // Save terminal state and ignore SIGINT (Unix) or Ctrl+C (Windows) until the child exits.
    #[cfg(unix)]
    let _guard = TerminalStateGuard::save(nix::libc::STDIN_FILENO);
    #[cfg(windows)]
    let _guard = ConsoleCtrlGuard::install();

    let mut child = cmd.spawn().map_err(|e| Error::Anyhow(e.into()))?;
    #[cfg(windows)]
    let _job = child.raw_handle().and_then(child_job::ChildJob::assign);
    child.wait().await.map_err(|e| Error::Anyhow(e.into()))
}

/// Execute a command as [`execute_with_terminal_guard`] does, and forward SIGTERM to it.
///
/// For a process that is PID 1. The kernel discards a signal that PID 1 does not
/// handle, so `docker stop` would wait for its timeout and then kill the container.
#[cfg(unix)]
pub async fn execute_forwarding_sigterm(cmd: Command) -> Result<ExitStatus, Error> {
    let _guard = TerminalStateGuard::save(nix::libc::STDIN_FILENO);
    run_forwarding_sigterm(cmd).await.map_err(|e| Error::Anyhow(e.into()))
}

/// Run a command and forward SIGTERM to it, so that it does not outlive this process.
///
/// SIGINT keeps its default action. A terminal sends it to both processes, and a native
/// child would inherit an ignored SIGINT.
#[cfg(unix)]
pub async fn run_forwarding_sigterm(mut cmd: Command) -> std::io::Result<ExitStatus> {
    use nix::{
        sys::signal::{SigHandler, Signal, kill, signal as set_signal_action},
        unistd::Pid,
    };
    use tokio::signal::unix::{SignalKind, signal};

    // Listen before the spawn, so that no signal is lost.
    let mut sigterm = signal(SignalKind::terminate())?;
    let result = async {
        let mut child = cmd.spawn()?;
        loop {
            tokio::select! {
                status = child.wait() => return status,
                _ = sigterm.recv() => {
                    if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
                        // This fails only if the child is gone, and then `wait` returns.
                        let _ = kill(Pid::from_raw(pid), Signal::SIGTERM);
                    }
                }
            }
        }
    }
    .await;
    // Tokio keeps its handler, so a later SIGTERM would not end this process.
    // SAFETY: the default action runs no code of this process.
    let _ = unsafe { set_signal_action(Signal::SIGTERM, SigHandler::SigDfl) };
    result
}

/// Replace this process with the command, which keeps the process ID.
///
/// Returns only when the replacement fails. On success no destructor runs, and a
/// child that this process started becomes a child of the new program.
#[cfg(unix)]
pub fn exec_in_place(mut cmd: Command) -> Error {
    use std::os::unix::process::CommandExt;

    Error::Anyhow(cmd.as_std_mut().exec().into())
}

/// Build a `tokio::process::Command` for shell execution.
/// Uses `/bin/sh -c` on Unix, `cmd.exe /C` on Windows.
#[must_use]
pub fn build_shell_command(shell_cmd: &str, cwd: &AbsolutePath) -> Command {
    #[cfg(unix)]
    let mut cmd = {
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(shell_cmd);
        cmd
    };

    #[cfg(windows)]
    let mut cmd = {
        let mut cmd = Command::new("cmd.exe");
        cmd.arg("/C").arg(shell_cmd);
        cmd
    };

    cmd.current_dir(cwd).stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    sync_child_pwd(&mut cmd, cwd);

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            fix_stdio_streams();
            Ok(())
        });
    }

    cmd
}

/// Run a command with the given bin name, arguments, environment variables, and current working directory.
///
/// # Arguments
///
/// * `bin_name`: The name of the binary to run.
/// * `args`: The arguments to pass to the binary.
/// * `envs`: The custom environment variables to set for the command, will be merged with the system environment variables.
/// * `cwd`: The current working directory for the command.
///
/// # Returns
///
/// Returns the exit status of the command.
pub async fn run_command<I, S>(
    bin_name: &str,
    args: I,
    envs: &HashMap<String, String>,
    cwd: impl AsRef<AbsolutePath>,
) -> Result<ExitStatus, Error>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let cwd = cwd.as_ref();
    let (program, prefix_args) = resolve_program(bin_name, envs, cwd)?;
    let args: Vec<OsString> = args.into_iter().map(|s| s.as_ref().to_owned()).collect();
    // User args can carry tokens or one-time passwords, so log only their count.
    tracing::debug!(
        target: "vp_command::spawn",
        program = %program.as_path().display(),
        prefix_args = ?prefix_args,
        arg_count = args.len(),
        cwd = %cwd.as_path().display(),
        "spawn",
    );
    let mut cmd = build_command(&program, cwd);
    cmd.args(&prefix_args).args(&args).envs(envs);
    // Wait out the child's own Ctrl+C cleanup; see `ConsoleCtrlGuard`.
    #[cfg(windows)]
    let _guard = ConsoleCtrlGuard::install();
    let status = cmd.status().await?;
    Ok(status)
}

/// Run a command with fspy tracking.
///
/// # Arguments
///
/// * `bin_name`: The name of the binary to run.
/// * `args`: The arguments to pass to the binary.
/// * `envs`: The custom environment variables to set for the command.
/// * `cwd`: The current working directory for the command.
///
/// # Returns
///
/// Returns a `FspyCommandResult` containing the exit status and path accesses.
#[cfg(feature = "fspy")]
pub async fn run_command_with_fspy<I, S>(
    bin_name: &str,
    args: I,
    envs: &HashMap<String, String>,
    cwd: impl AsRef<AbsolutePath>,
) -> Result<FspyCommandResult, Error>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let cwd = cwd.as_ref();
    let args: Vec<OsString> = args.into_iter().map(|s| s.as_ref().to_owned()).collect();
    tracing::debug!(
        target: "vp_command::spawn",
        bin_name,
        arg_count = args.len(),
        cwd = %cwd.as_path().display(),
        "spawn (fspy)",
    );
    let mut cmd = fspy::Command::new(bin_name);
    cmd.args(&args)
        // set system environment variables first
        .envs(std::env::vars_os());
    // Same PWD/cwd alignment as `sync_child_pwd` (fspy has its own Command
    // type); writing before the `envs` overlay keeps last-write-wins for a
    // caller's explicit `PWD`.
    if cfg!(unix) {
        cmd.env("PWD", cwd.as_path());
    }
    cmd
        // then set custom environment variables
        .envs(envs)
        .current_dir(cwd)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    // fspy::Command has no `pre_exec` hook, so clear FD_CLOEXEC on this
    // process's stdio before spawning; the child then inherits them.
    #[cfg(unix)]
    fix_stdio_streams();

    let (mut child, tracker) = cmd.spawn().map_err(|e| Error::Anyhow(e.into()))?;
    let status = child.wait().await?;
    let tracked_accesses = tracker.finish().map_err(|e| Error::Anyhow(e.into()))?;

    let mut path_accesses = HashMap::<RelativePathBuf, AccessMode>::new();
    for access in tracked_accesses.iter() {
        tracing::debug!("Path access: {:?}", access);
        let (tracked_path, mode) = match access {
            fspy::PathAccess::Read(path) => (path, AccessMode::READ),
            fspy::PathAccess::Write(path) => (path, AccessMode::WRITE),
            fspy::PathAccess::ReadWrite(path) => (path, AccessMode::READ | AccessMode::WRITE),
            fspy::PathAccess::ReadDir(path) => (path, AccessMode::READ_DIR),
            // fspy records rename destinations and `mkdir` calls for vite-task's
            // cache. They aren't reads or writes of the path itself, so they stay
            // out of this map, as before fspy reported them.
            fspy::PathAccess::RenameTarget(_) | fspy::PathAccess::Mkdir(_) => continue,
        };
        let path = tracked_path.to_path();
        // The command has already run, so an invalid path must not make it fail.
        let Some(Ok(Some(relative_path))) =
            AbsolutePath::new(&path).map(|abs_path| abs_path.strip_prefix(cwd))
        else {
            continue;
        };
        if relative_path.as_str().is_empty() {
            continue;
        }
        tracing::debug!("stripped_path: {:?}", relative_path);
        path_accesses.entry(relative_path).and_modify(|existing| *existing |= mode).or_insert(mode);
    }

    Ok(FspyCommandResult { status, path_accesses })
}

#[cfg(unix)]
pub fn fix_stdio_streams() {
    // libuv may mark stdin/stdout/stderr as close-on-exec, which interferes with Rust's subprocess spawning.
    // As a workaround, we clear the FD_CLOEXEC flag on these file descriptors to prevent them from being closed when spawning child processes.
    //
    // For details see https://github.com/libuv/libuv/issues/2062
    // Fixed by reference from https://github.com/electron/electron/pull/15555

    use std::os::fd::BorrowedFd;

    use nix::{
        fcntl::{FcntlArg, FdFlag, fcntl},
        libc::{STDERR_FILENO, STDIN_FILENO, STDOUT_FILENO},
    };

    // Safe function to clear FD_CLOEXEC flag
    fn clear_cloexec(fd: BorrowedFd<'_>) {
        // Borrow RawFd as BorrowedFd to satisfy AsFd constraint
        if let Ok(flags) = fcntl(fd, FcntlArg::F_GETFD) {
            let mut fd_flags = FdFlag::from_bits_retain(flags);
            if fd_flags.contains(FdFlag::FD_CLOEXEC) {
                fd_flags.remove(FdFlag::FD_CLOEXEC);
                // Ignore errors: some fd may be closed
                let _ = fcntl(fd, FcntlArg::F_SETFD(fd_flags));
            }
        }
    }

    // Clear FD_CLOEXEC on stdin, stdout, stderr
    clear_cloexec(unsafe { BorrowedFd::borrow_raw(STDIN_FILENO) });
    clear_cloexec(unsafe { BorrowedFd::borrow_raw(STDOUT_FILENO) });
    clear_cloexec(unsafe { BorrowedFd::borrow_raw(STDERR_FILENO) });
}

/// Guard that saves terminal state and restores it on drop.
/// This prevents escape sequences from appearing in the prompt when a child process
/// is interrupted (e.g., via Ctrl+C) while the terminal is in a non-standard state.
#[cfg(unix)]
struct TerminalStateGuard {
    fd: RawFd,
    original: nix::sys::termios::Termios,
    original_sigint: Option<nix::sys::signal::SigAction>,
}

#[cfg(unix)]
impl TerminalStateGuard {
    /// Save the current terminal state for the given file descriptor.
    /// Returns None if the fd is not a terminal or if saving fails.
    fn save(fd: RawFd) -> Option<Self> {
        use nix::sys::termios::tcgetattr;

        // SAFETY: fd comes from a valid stdin/stdout/stderr file descriptor
        let borrowed_fd = unsafe { BorrowedFd::borrow_raw(fd) };

        // Only save state if this is actually a terminal
        if !nix::unistd::isatty(borrowed_fd).unwrap_or(false) {
            return None;
        }

        match tcgetattr(borrowed_fd) {
            Ok(original) => Some(Self { fd, original, original_sigint: Self::ignore_sigint() }),
            Err(_) => None,
        }
    }

    fn ignore_sigint() -> Option<nix::sys::signal::SigAction> {
        use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};

        let ignore = SigAction::new(SigHandler::SigIgn, SaFlags::empty(), SigSet::empty());
        // SAFETY: installs a process signal disposition for SIGINT and returns
        // the previous disposition, which this guard restores on drop.
        unsafe { sigaction(Signal::SIGINT, &ignore).ok() }
    }
}

#[cfg(unix)]
impl Drop for TerminalStateGuard {
    fn drop(&mut self) {
        use nix::sys::{
            signal::{Signal, sigaction},
            termios::{SetArg, tcsetattr},
        };

        // SAFETY: fd comes from stdin/stdout/stderr and the guard does not outlive the process
        let borrowed_fd = unsafe { BorrowedFd::borrow_raw(self.fd) };

        // Best effort: ignore errors during cleanup. A background job would be stopped by
        // SIGTTOU, and the shell restored its own modes when it moved this job there.
        if !vp_shared::is_background_job(self.fd) {
            let _ = tcsetattr(borrowed_fd, SetArg::TCSANOW, &self.original);
        }

        // SAFETY: restores the signal disposition captured by save().
        if let Some(original_sigint) = self.original_sigint.take() {
            let _ = unsafe { sigaction(Signal::SIGINT, &original_sigint) };
        }
    }
}

/// While alive, Ctrl+C and Ctrl+Break do not end this process, as `TerminalStateGuard`
/// ignores SIGINT on Unix: the console sends them to the child too, and this process
/// waits for the child to finish its cleanup and exits with its code. A handler routine,
/// unlike `SetConsoleCtrlHandler(NULL, TRUE)`, is not inherited, so the child still gets
/// the event. The `vpx.exe` trampoline does the same.
#[cfg(windows)]
pub struct ConsoleCtrlGuard(());

#[cfg(windows)]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(ctrl_type: u32) -> i32>,
        add: i32,
    ) -> i32;
}

#[cfg(windows)]
impl ConsoleCtrlGuard {
    const CTRL_BREAK_EVENT: u32 = 1;
    const CTRL_C_EVENT: u32 = 0;

    /// Handle Ctrl+C and Ctrl+Break by doing nothing; leave other events, such as closing
    /// the console, to the next handler.
    unsafe extern "system" fn ignore(ctrl_type: u32) -> i32 {
        i32::from(ctrl_type == Self::CTRL_C_EVENT || ctrl_type == Self::CTRL_BREAK_EVENT)
    }

    #[must_use]
    pub fn install() -> Self {
        // SAFETY: registers a handler routine that only returns a value.
        unsafe { SetConsoleCtrlHandler(Some(Self::ignore), 1) };
        Self(())
    }
}

#[cfg(windows)]
impl Drop for ConsoleCtrlGuard {
    fn drop(&mut self) {
        // SAFETY: removes the routine install() registered; a no-op if it was not.
        unsafe { SetConsoleCtrlHandler(Some(Self::ignore), 0) };
    }
}

#[cfg(test)]
mod tests {
    use tempfile::{TempDir, tempdir};
    use vt_path::AbsolutePathBuf;

    use super::*;

    fn create_temp_dir() -> TempDir {
        tempdir().expect("Failed to create temp directory")
    }

    #[cfg(unix)]
    fn create_executable(path: &std::path::Path) {
        use std::{fs, os::unix::fs::PermissionsExt};

        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(path, permissions).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_forwarding_sigterm_passes_the_signal_to_the_child() {
        use std::time::Duration;

        use nix::{
            sys::signal::{Signal, kill},
            unistd::getpid,
        };

        let temp_dir = create_temp_dir();
        let ready = temp_dir.path().join("ready");
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg("trap 'exit 7' TERM; touch \"$0\"; while :; do sleep 0.05; done")
            .arg(&ready)
            .kill_on_drop(true);
        let signal_when_ready = async {
            while !ready.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            // The child exists, so this process already handles SIGTERM.
            kill(getpid(), Signal::SIGTERM).unwrap();
        };
        let (status, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(execute_forwarding_sigterm(cmd), signal_when_ready)
        })
        .await
        .expect("the child must end on the forwarded SIGTERM");
        assert_eq!(vp_shared::exit_code_from_status(status.unwrap()), 7);
    }

    #[cfg(unix)]
    #[test]
    fn exec_in_place_returns_the_error_of_a_missing_program() {
        let temp_dir = create_temp_dir();
        let error = exec_in_place(Command::new(temp_dir.path().join("missing")));
        assert!(matches!(
            error,
            Error::Anyhow(error)
                if error.downcast_ref::<std::io::Error>().map(std::io::Error::kind)
                    == Some(std::io::ErrorKind::NotFound)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_with_relative_path_entry() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path.clone()).unwrap();
        let bin_dir = cwd_path.join("node_modules/.bin");
        let bin_path = bin_dir.join("fake-node");
        let fallback_bin_dir = cwd_path.join("fallback-bin");
        let fallback_bin_path = fallback_bin_dir.join("fake-node");

        create_executable(&bin_path);
        create_executable(&fallback_bin_path);

        let path_env =
            std::env::join_paths([PathBuf::from("./node_modules/.bin"), fallback_bin_dir]).unwrap();
        let resolved = resolve_bin("fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), bin_path);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_continues_after_missing_relative_path_entry() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path.clone()).unwrap();
        let fallback_bin_dir = cwd_path.join("fallback-bin");
        let fallback_bin_path = fallback_bin_dir.join("fake-node");

        create_executable(&fallback_bin_path);

        let path_env =
            std::env::join_paths([PathBuf::from("./missing-bin"), fallback_bin_dir]).unwrap();
        let resolved = resolve_bin("fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), fallback_bin_path);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_with_empty_path_entry() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path.clone()).unwrap();
        let bin_path = cwd_path.join("fake-node");

        create_executable(&bin_path);

        let path_env = std::env::join_paths([PathBuf::new()]).unwrap();
        let resolved = resolve_bin("fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), bin_path);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_with_relative_path_entry_when_cwd_contains_path_separator() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().join("project:fixture");
        std::fs::create_dir_all(&cwd_path).unwrap();
        let cwd_path = cwd_path.canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path.clone()).unwrap();
        let bin_path = cwd_path.join("tools/fake-node");
        create_executable(&bin_path);
        let path_env = std::env::join_paths([PathBuf::from("./tools")]).unwrap();

        let resolved = resolve_bin("fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), bin_path);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_continues_after_relative_entry_when_cwd_contains_path_separator() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().join("project:fixture");
        std::fs::create_dir_all(&cwd_path).unwrap();
        let cwd_path = cwd_path.canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path).unwrap();
        let fallback_bin_dir = temp_dir.path().join("fallback-bin");
        let fallback_bin_path = fallback_bin_dir.join("fake-node");
        create_executable(&fallback_bin_path);
        let path_env =
            std::env::join_paths([PathBuf::from("./missing-bin"), fallback_bin_dir]).unwrap();

        let resolved = resolve_bin("fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), fallback_bin_path);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_bin_with_explicit_relative_program_path() {
        use std::path::PathBuf;

        let temp_dir = create_temp_dir();
        let cwd_path = temp_dir.path().join("project:fixture");
        std::fs::create_dir_all(&cwd_path).unwrap();
        let cwd_path = cwd_path.canonicalize().unwrap();
        let cwd = AbsolutePathBuf::new(cwd_path.clone()).unwrap();
        let bin_path = cwd_path.join("scripts/fake-node");
        create_executable(&bin_path);
        let path_env = std::env::join_paths([PathBuf::from("./tools")]).unwrap();

        let resolved = resolve_bin("./scripts/fake-node", Some(&path_env), &cwd).unwrap();

        assert_eq!(resolved.into_path_buf(), bin_path);
    }

    mod run_command_tests {
        use vp_shared::EnvConfig;

        use super::*;

        #[tokio::test]
        async fn test_run_command_and_find_binary_path() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result = EnvConfig::with_path_tools_async(|| {
                run_command("npm", &["--version"], &envs, &temp_dir_path)
            })
            .await;
            assert!(result.is_ok(), "Should run command successfully, but got error: {:?}", result);
        }

        #[tokio::test]
        async fn test_run_command_and_not_find_binary_path() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result = run_command("npm-not-exists", &["--version"], &envs, &temp_dir_path).await;
            assert!(result.is_err(), "Should not find binary path, but got: {:?}", result);
            assert_eq!(
                result.unwrap_err().to_string(),
                "Cannot find binary path for command 'npm-not-exists'"
            );
        }
    }

    #[cfg(feature = "fspy")]
    mod run_command_with_fspy_tests {
        use vp_shared::EnvConfig;

        use super::*;

        #[tokio::test]
        async fn test_run_command_with_fspy() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result = EnvConfig::with_path_tools_async(|| {
                run_command_with_fspy("node", &["-p", "process.cwd()"], &envs, &temp_dir_path)
            })
            .await;
            assert!(result.is_ok(), "Should run command successfully, but got error: {:?}", result);
            let cmd_result = result.unwrap();
            assert!(cmd_result.status.success());
        }

        #[tokio::test]
        async fn test_run_command_with_fspy_and_capture_path_accesses_write_file() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result = EnvConfig::with_path_tools_async(|| {
                run_command_with_fspy(
                    "node",
                    &[
                        "-p",
                        "fs.writeFileSync(path.join(process.cwd(), 'package.json'), '{}');'done'",
                    ],
                    &envs,
                    &temp_dir_path,
                )
            })
            .await;
            assert!(result.is_ok(), "Should run command successfully, but got error: {:?}", result);
            let cmd_result = result.unwrap();
            assert!(cmd_result.status.success());
            eprintln!("cmd_result: {:?}", cmd_result);
            // Verify package.json is in path accesses with WRITE mode.
            // Note: We don't assert exact count of path accesses because `node` may be a shim
            // from tool version managers (volta, mise, fnm, etc.) that read additional config
            // files (e.g., .tool-versions, .mise.toml, .nvmrc) to determine which Node version
            // to use.
            let path_access = cmd_result
                .path_accesses
                .get(&RelativePathBuf::new("package.json").unwrap())
                .expect("package.json should be in path accesses");
            assert!(path_access.contains(AccessMode::WRITE));
            // Note: We don't assert !READ because writeFileSync may trigger reads
            // depending on Node.js internals and OS filesystem behavior
        }

        #[tokio::test]
        async fn test_run_command_with_fspy_and_capture_path_accesses_write_and_read_file() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result = EnvConfig::with_path_tools_async(|| {
                run_command_with_fspy(
                    "node",
                    &["-p", "fs.writeFileSync(path.join(process.cwd(), 'package.json'), '{}'); fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'); 'done'"],
                    &envs,
                    &temp_dir_path,
                )
            })
            .await;
            assert!(result.is_ok(), "Should run command successfully, but got error: {:?}", result);
            let cmd_result = result.unwrap();
            assert!(cmd_result.status.success());
            eprintln!("cmd_result: {:?}", cmd_result);
            // Verify package.json is in path accesses with WRITE and READ modes.
            // Note: We don't assert exact count of path accesses because `node` may be a shim
            // from tool version managers (volta, mise, fnm, etc.) that read additional config
            // files (e.g., .tool-versions, .mise.toml, .nvmrc) to determine which Node version
            // to use.
            let path_access = cmd_result
                .path_accesses
                .get(&RelativePathBuf::new("package.json").unwrap())
                .expect("package.json should be in path accesses");
            assert!(path_access.contains(AccessMode::WRITE));
            assert!(path_access.contains(AccessMode::READ));
        }

        /// Yarn on Windows looks up `<cwd>\C:\Temp/xfs-1/bin`. A backslash in a file name
        /// is as invalid in a relative path, and lets this test run on each platform.
        #[tokio::test]
        async fn test_run_command_with_fspy_ignores_invalid_relative_paths() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let script = r"
                const name = process.platform === 'win32' ? 'C:\\Temp/xfs-1/bin' : 'back\\slash';
                try { fs.readFileSync(process.cwd() + path.sep + name); } catch {}
                fs.writeFileSync(path.join(process.cwd(), 'package.json'), '{}');
            ";
            let result = EnvConfig::with_path_tools_async(|| {
                run_command_with_fspy("node", ["-e", script], &envs, &temp_dir_path)
            })
            .await
            .unwrap();
            assert!(result.status.success());
            let path_access = result
                .path_accesses
                .get(&RelativePathBuf::new("package.json").unwrap())
                .expect("package.json should be in path accesses");
            assert!(path_access.contains(AccessMode::WRITE));
        }

        #[tokio::test]
        async fn test_run_command_with_fspy_and_not_find_binary_path() {
            let temp_dir = create_temp_dir();
            let temp_dir_path =
                AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap().to_path_buf())
                    .unwrap();
            let envs = HashMap::from([(
                "PATH".to_string(),
                std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
            )]);
            let result =
                run_command_with_fspy("npm-not-exists", &["--version"], &envs, &temp_dir_path)
                    .await;
            assert!(result.is_err(), "Should not find binary path, but got: {:?}", result);
            assert!(
                result
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("could not find program 'npm-not-exists'")
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn terminal_guard_leaves_a_background_terminal_alone() {
        use std::os::fd::AsRawFd;

        use nix::{libc, pty::openpty};

        let pty = openpty(None, None).unwrap();
        let slave = pty.slave.as_raw_fd();

        // Only a new session can make the pty its controlling terminal, so fork.
        // SAFETY: the children neither allocate nor take locks before `_exit`.
        let status = unsafe {
            let session = libc::fork();
            assert!(session >= 0, "fork failed");
            if session == 0 {
                // A new session on the pty as stdin, whose group is the foreground job.
                if libc::login_tty(slave) == -1 {
                    libc::_exit(3);
                }
                let job = libc::fork();
                if job == 0 {
                    // Another group in the session is a background job.
                    libc::setpgid(0, 0);
                    let guard = TerminalStateGuard::save(libc::STDIN_FILENO);
                    let saved = guard.is_some();
                    drop(guard);
                    libc::_exit(i32::from(!saved));
                }
                let mut status = 0;
                libc::waitpid(job, &raw mut status, libc::WUNTRACED);
                if libc::WIFSTOPPED(status) {
                    libc::kill(job, libc::SIGKILL);
                    libc::_exit(2);
                }
                libc::_exit(if libc::WIFEXITED(status) { libc::WEXITSTATUS(status) } else { 4 });
            }
            let mut status = 0;
            libc::waitpid(session, &raw mut status, 0);
            status
        };

        // A session that died from a signal also reports exit status 0.
        assert!(libc::WIFEXITED(status), "session ended abnormally: {status:#x}");
        assert_eq!(
            libc::WEXITSTATUS(status),
            0,
            "1: guard not saved, 2: stopped by SIGTTOU, 3: no session, 4: job ended abnormally"
        );
    }
}
