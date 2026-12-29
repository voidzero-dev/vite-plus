//! Wait for a command, and pass on the signals that only this process received.

use std::{
    future::poll_fn,
    mem::MaybeUninit,
    os::unix::process::ExitStatusExt,
    process::{ExitStatus, Stdio},
    ptr,
    task::Poll,
    time::Duration,
};

use nix::{
    libc,
    sys::signal::{SigHandler, Signal, kill, raise, signal as set_action},
    unistd::Pid,
};
use tokio::{
    process::{Child, ChildStdin, Command},
    signal::unix::{self, SignalKind},
};

/// How long the [`GroupWitness`] can take to end after a signal to its process group.
const WITNESS_TIMEOUT: Duration = Duration::from_millis(500);

/// Run a command so that signals work as if it had replaced this process with `exec`.
///
/// SIGHUP, SIGINT, and SIGTERM to this process also reach the command, and if one of them
/// ends the command, it ends this process too.
///
/// Ctrl+C and some supervisors signal the whole process group, so the command already has
/// the signal. It must not get it again: npm answers the first signal with a rollback, and a
/// second one kills it.
///
/// Call this only once in a process: Tokio does not install its signal handlers again.
///
/// # Errors
///
/// Returns an error if the command cannot start or if waiting for it fails.
pub async fn run_forwarding_signals(mut cmd: Command) -> std::io::Result<ExitStatus> {
    // Listen before the spawn, so that no signal is lost.
    let mut signals = Vec::new();
    for signal in [Signal::SIGHUP, Signal::SIGINT, Signal::SIGTERM] {
        // For example, `nohup` ignores SIGHUP for this process and the command.
        if !is_ignored(signal) {
            signals.push((signal, unix::signal(SignalKind::from_raw(signal as i32))?));
        }
    }
    let status = wait(&mut cmd, &mut signals).await;

    // Tokio keeps its handlers, so a later signal would not end this process.
    for (signal, _) in &signals {
        // SAFETY: the default action runs no code of this process.
        let _ = unsafe { set_action(*signal, SigHandler::SigDfl) };
    }
    if let Ok(status) = &status
        && let Some((signal, _)) =
            signals.iter().find(|(signal, _)| status.signal() == Some(*signal as i32))
    {
        let _ = raise(*signal);
    }
    status
}

async fn wait(
    cmd: &mut Command,
    signals: &mut [(Signal, unix::Signal)],
) -> std::io::Result<ExitStatus> {
    let mut child = cmd.spawn()?;
    let mut witness = GroupWitness::spawn();
    loop {
        let signal = tokio::select! {
            status = child.wait() => return status,
            signal = next_signal(signals) => signal,
        };
        let sent_to_group = tokio::select! {
            status = child.wait() => return status,
            ended = has_ended(&mut witness) => ended,
        };
        if sent_to_group {
            witness = GroupWitness::spawn();
        } else if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
            // This fails only if the child is gone, and then `wait` returns.
            let _ = kill(Pid::from_raw(pid), signal);
        }
    }
}

async fn next_signal(signals: &mut [(Signal, unix::Signal)]) -> Signal {
    poll_fn(|cx| {
        signals
            .iter_mut()
            .find_map(|(signal, stream)| stream.poll_recv(cx).is_ready().then_some(*signal))
            .map_or(Poll::Pending, Poll::Ready)
    })
    .await
}

/// A shell that waits in this process group until a signal ends it.
///
/// A process cannot see whether a signal was for it alone or for its group. If the signal
/// also ended the witness, then it was for the group.
struct GroupWitness {
    shell: Child,
    /// The shell reads from it, so the shell also ends with this process.
    _stdin: Option<ChildStdin>,
}

impl GroupWitness {
    fn spawn() -> Option<Self> {
        let mut shell = Command::new("/bin/sh")
            .args(["-c", "read _"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        // `Child::wait` closes the stdin that the child still owns.
        let stdin = shell.stdin.take();
        Some(Self { shell, _stdin: stdin })
    }
}

async fn has_ended(witness: &mut Option<GroupWitness>) -> bool {
    match witness {
        Some(witness) => tokio::time::timeout(WITNESS_TIMEOUT, witness.shell.wait()).await.is_ok(),
        None => false,
    }
}

fn is_ignored(signal: Signal) -> bool {
    let mut action = MaybeUninit::<libc::sigaction>::uninit();
    // SAFETY: without a new action, `sigaction` only writes the current one to `action`.
    unsafe {
        libc::sigaction(signal as i32, ptr::null(), action.as_mut_ptr()) == 0
            && action.assume_init().sa_sigaction == libc::SIG_IGN
    }
}
