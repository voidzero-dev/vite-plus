//! Show a title in the terminal window or tab while a command runs.

#![deny(clippy::print_stdout, clippy::print_stderr)]

use std::{
    io::{self, Write},
    sync::atomic::{AtomicBool, Ordering},
};

/// Clears the title, then takes back the title that [`set`] saved. Terminals
/// without a title stack, such as Windows Terminal, show their default title.
const RESTORE: &str = "\x1b]0;\x1b\\\x1b[23;0t";

static CHANGED: AtomicBool = AtomicBool::new(false);

/// Show `title` until [`restore`]. Returns whether the title changed: only a command in the
/// foreground of an interactive terminal changes it.
#[must_use]
pub fn set(title: &str) -> bool {
    if !crate::is_interactive_terminal() {
        return false;
    }
    // At its end, a background job would take back the title of the command in the foreground.
    #[cfg(unix)]
    if crate::is_background_job(nix::libc::STDOUT_FILENO) {
        return false;
    }
    write(&title_sequence(title));
    CHANGED.store(true, Ordering::Relaxed);
    true
}

/// Give the terminal back the title that it had before [`set`], if that changed it.
pub fn restore() {
    if CHANGED.swap(false, Ordering::Relaxed) {
        write(RESTORE);
    }
}

/// Call [`restore`] when `signal` ("SIGINT" or "SIGTERM") ends the process. Call this only
/// while no JavaScript listens for the signal: this replaces the handler that calls the
/// listeners. When Node.js stops to listen, it removes this handler.
pub fn restore_on_signal(signal: &str) {
    #[cfg(unix)]
    if let Ok(signal) = signal.parse() {
        signals::install(signal);
    }
    #[cfg(not(unix))]
    let _ = signal;
}

/// Saves the current title, then sets the new one. This is OSC 0 and not OSC 2,
/// because iTerm2 does not show OSC 2 in its tabs.
fn title_sequence(title: &str) -> String {
    // A control character could end the sequence and start another one.
    let title: String = title.chars().filter(|char| !char.is_control()).collect();
    format!("\x1b[22;0t\x1b]0;{title}\x1b\\")
}

/// The terminal can already be gone, so a failure must not end the command.
fn write(sequence: &str) {
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(sequence.as_bytes()).and_then(|()| stdout.flush());
}

#[cfg(unix)]
mod signals {
    use std::sync::{OnceLock, atomic::Ordering};

    use nix::{
        libc,
        sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, raise, sigaction},
    };

    /// The action to take next. Node.js has a handler that resets the terminal.
    fn previous(signal: Signal) -> Option<&'static OnceLock<SigAction>> {
        static INTERRUPT: OnceLock<SigAction> = OnceLock::new();
        static TERMINATE: OnceLock<SigAction> = OnceLock::new();
        match signal {
            Signal::SIGINT => Some(&INTERRUPT),
            Signal::SIGTERM => Some(&TERMINATE),
            _ => None,
        }
    }

    pub(super) fn install(signal: Signal) {
        let Some(slot) = previous(signal) else { return };
        let action = SigAction::new(
            SigHandler::Handler(restore_and_raise),
            // Without a previous handler, the second signal gets the default action.
            SaFlags::SA_RESETHAND,
            SigSet::empty(),
        );
        // SAFETY: the handler only calls async-signal-safe functions.
        if let Ok(previous) = unsafe { sigaction(signal, &action) } {
            // The handler of Node.js sends the signal again and relies on this flag to
            // not receive it. macOS does not report the flag.
            let flags = previous.flags() | SaFlags::SA_RESETHAND;
            // Only the first call stores it. Later, it can be this handler.
            let _ = slot.set(SigAction::new(previous.handler(), flags, previous.mask()));
        }
    }

    extern "C" fn restore_and_raise(signal: libc::c_int) {
        let Ok(signal) = Signal::try_from(signal) else { return };
        // SAFETY: `write`, `sigaction`, and `raise` are async-signal-safe, and the
        // previous handler was in use before.
        unsafe {
            if super::CHANGED.swap(false, Ordering::Relaxed) {
                let restore = super::RESTORE.as_bytes();
                libc::write(libc::STDOUT_FILENO, restore.as_ptr().cast(), restore.len());
            }
            if let Some(previous) = previous(signal).and_then(OnceLock::get) {
                let _ = sigaction(signal, previous);
            }
        }
        let _ = raise(signal);
    }
}

#[cfg(test)]
mod tests {
    use super::title_sequence;

    #[test]
    fn a_title_cannot_contain_another_sequence() {
        assert_eq!(
            title_sequence("应用\u{1b}]52;c;eA==\u{7}\u{9c}\n - vp dev"),
            "\u{1b}[22;0t\u{1b}]0;应用]52;c;eA== - vp dev\u{1b}\\"
        );
    }

    /// Runs this test again in a process whose terminal is a PTY, because the signal
    /// ends that process.
    #[cfg(unix)]
    #[test]
    fn a_signal_restores_the_title_and_still_ends_the_process() {
        use std::{fs::File, io::Read, os::unix::process::ExitStatusExt, process::Command};

        use nix::{
            libc,
            sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, raise, sigaction},
        };

        const CHILD: &str = "VP_SHARED_TERMINAL_TITLE_CHILD";
        if let Ok(name) = std::env::var(CHILD) {
            // Node.js has such a handler too.
            extern "C" fn raise_again(signal: libc::c_int) {
                // SAFETY: `raise` is async-signal-safe.
                unsafe { libc::raise(signal) };
            }
            let signal: Signal = name.parse().unwrap();
            let handler = SigHandler::Handler(raise_again);
            let action = SigAction::new(handler, SaFlags::SA_RESETHAND, SigSet::empty());
            // SAFETY: the handler is async-signal-safe.
            unsafe { sigaction(signal, &action) }.unwrap();
            assert!(super::set("app - vp dev"));
            super::restore_on_signal(&name);
            raise(signal).unwrap();
            unreachable!("the signal did not end the process");
        }

        for signal in [Signal::SIGINT, Signal::SIGTERM] {
            let pty = nix::pty::openpty(None, None).unwrap();
            let status = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "terminal_title::tests::a_signal_restores_the_title_and_still_ends_the_process",
                ])
                .env_clear()
                .envs([(CHILD, signal.as_str()), ("TERM", "xterm")])
                .stdin(pty.slave.try_clone().unwrap())
                .stdout(pty.slave.try_clone().unwrap())
                .status()
                .unwrap();
            assert_eq!(status.signal(), Some(signal as libc::c_int), "{status}");

            let mut output = [0; 1024];
            let length = File::from(pty.master).read(&mut output).unwrap();
            let output = String::from_utf8_lossy(&output[..length]);
            assert!(
                output.ends_with(
                    "\u{1b}[22;0t\u{1b}]0;app - vp dev\u{1b}\\\u{1b}]0;\u{1b}\\\u{1b}[23;0t"
                ),
                "{output:?}"
            );
        }
    }
}
