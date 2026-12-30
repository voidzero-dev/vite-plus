//! Shared CI-environment and interactive-terminal detection.

pub use vt_powershell::is_stdin_terminal;

/// Common CI environment variables.
const CI_ENV_VARS: &[&str] = &[
    "CI",
    "CONTINUOUS_INTEGRATION",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "CIRCLECI",
    "TRAVIS",
    "JENKINS_URL",
    "BUILDKITE",
    "DRONE",
    "CODEBUILD_BUILD_ID", // AWS CodeBuild
    "TF_BUILD",           // Azure Pipelines
];

/// Check if running in a CI environment.
pub fn is_ci_environment() -> bool {
    CI_ENV_VARS.iter().any(|key| std::env::var_os(key).is_some())
}

/// Whether a git commit hook runs this process. Git sets `GIT_INDEX_FILE` for pre-commit,
/// prepare-commit-msg, and commit-msg hooks. A hook written for the shell inherits the
/// terminal, so the terminal checks do not find it.
#[must_use]
pub fn is_git_commit_hook() -> bool {
    std::env::var_os("GIT_INDEX_FILE").is_some()
}

/// Memoized `stdout` terminal check; the fd's TTY-ness cannot change
/// within a process.
#[expect(clippy::disallowed_methods, reason = "the memoizing wrapper itself")]
pub fn is_stdout_terminal() -> bool {
    use std::{io::IsTerminal, sync::LazyLock};
    static IS_TTY: LazyLock<bool> = LazyLock::new(|| std::io::stdout().is_terminal());
    *IS_TTY
}

/// Memoized `stderr` terminal check; the fd's TTY-ness cannot change
/// within a process.
#[expect(clippy::disallowed_methods, reason = "the memoizing wrapper itself")]
pub fn is_stderr_terminal() -> bool {
    use std::{io::IsTerminal, sync::LazyLock};
    static IS_TTY: LazyLock<bool> = LazyLock::new(|| std::io::stderr().is_terminal());
    *IS_TTY
}

/// A background job that changes or flushes its controlling terminal is
/// stopped with SIGTTOU, so it leaves the terminal to the foreground job.
/// A terminal that is not the controlling one has no foreground job.
/// Async-signal-safe, so signal handlers can call it.
#[cfg(unix)]
#[must_use]
pub fn is_background_job(fd: std::os::fd::RawFd) -> bool {
    use nix::libc;
    // SAFETY: both calls only read process state and are async-signal-safe.
    let (foreground, own) = unsafe { (libc::tcgetpgrp(fd), libc::getpgrp()) };
    foreground != -1 && foreground != own
}

/// Whether a shell with job control started this process as the foreground job. This is false
/// in a background job, and when a script or another program started this process.
#[cfg(unix)]
#[must_use]
pub fn leads_foreground_job(fd: std::os::fd::RawFd) -> bool {
    use nix::libc;
    // SAFETY: both calls only read process state.
    unsafe { libc::tcgetpgrp(fd) == libc::getpid() }
}

/// True when vp can show interactive prompts: stdin and stdout are terminals,
/// the terminal is capable, and this is not a CI environment.
///
/// The CI check is not redundant with the TTY checks: some CI systems run
/// commands in a PTY (Buildkite does by default), where an interactive prompt
/// would hang the job.
pub fn is_interactive_terminal() -> bool {
    is_stdin_terminal()
        && is_stdout_terminal()
        && std::env::var("TERM").map_or(true, |term| term != "dumb")
        && !is_ci_environment()
}
