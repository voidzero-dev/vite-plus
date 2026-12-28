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

/// Show `title` until [`restore`]. Does nothing without an interactive terminal.
pub fn set(title: &str) {
    if crate::is_interactive_terminal() {
        write(&title_sequence(title));
        CHANGED.store(true, Ordering::Relaxed);
        restore_on_interrupt();
    }
}

/// Give the terminal back the title that it had before [`set`], if that changed it.
pub fn restore() {
    if CHANGED.swap(false, Ordering::Relaxed) {
        write(RESTORE);
    }
}

/// Call [`restore`] on Ctrl+C, which otherwise ends the process before anything can do
/// that. [`set`] does this too. It is needed again after JavaScript listened for SIGINT,
/// because Node.js then removes this handler.
pub fn restore_on_interrupt() {
    #[cfg(unix)]
    if CHANGED.load(Ordering::Relaxed) {
        interrupt::install();
    }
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
mod interrupt {
    use std::sync::{OnceLock, atomic::Ordering};

    use nix::{
        libc,
        sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, raise, sigaction},
    };

    /// The handler to call next. Node.js has one that resets the terminal.
    static PREVIOUS: OnceLock<SigAction> = OnceLock::new();

    pub(super) fn install() {
        let action = SigAction::new(
            SigHandler::Handler(restore_and_interrupt),
            // Without a previous handler, the second signal gets the default action.
            SaFlags::SA_RESETHAND,
            SigSet::empty(),
        );
        // SAFETY: the handler only calls async-signal-safe functions.
        if let Ok(previous) = unsafe { sigaction(Signal::SIGINT, &action) } {
            // The handler of Node.js sends the signal again and relies on this flag to
            // not receive it. macOS does not report the flag.
            let flags = previous.flags() | SaFlags::SA_RESETHAND;
            // Only the first call stores it. Later, it can be this handler.
            let _ = PREVIOUS.set(SigAction::new(previous.handler(), flags, previous.mask()));
        }
    }

    extern "C" fn restore_and_interrupt(_: libc::c_int) {
        // SAFETY: `write`, `sigaction`, and `raise` are async-signal-safe, and the
        // previous handler was in use before.
        unsafe {
            if super::CHANGED.swap(false, Ordering::Relaxed) {
                let restore = super::RESTORE.as_bytes();
                libc::write(libc::STDOUT_FILENO, restore.as_ptr().cast(), restore.len());
            }
            if let Some(previous) = PREVIOUS.get() {
                let _ = sigaction(Signal::SIGINT, previous);
            }
        }
        let _ = raise(Signal::SIGINT);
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
    fn an_interrupt_restores_the_title_and_still_ends_the_process() {
        use std::{fs::File, io::Read, os::unix::process::ExitStatusExt, process::Command};

        use nix::{
            libc,
            sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction},
        };

        const CHILD: &str = "VP_SHARED_TERMINAL_TITLE_CHILD";
        if std::env::var_os(CHILD).is_some() {
            // Node.js has such a handler too.
            extern "C" fn interrupt_again(signal: libc::c_int) {
                // SAFETY: `raise` is async-signal-safe.
                unsafe { libc::raise(signal) };
            }
            let handler = SigHandler::Handler(interrupt_again);
            let action = SigAction::new(handler, SaFlags::SA_RESETHAND, SigSet::empty());
            // SAFETY: the handler is async-signal-safe, and the signal is expected to
            // end this process.
            unsafe {
                sigaction(Signal::SIGINT, &action).unwrap();
                super::set("app - vp dev");
                libc::raise(libc::SIGINT);
            }
            unreachable!("the signal did not end the process");
        }

        let pty = nix::pty::openpty(None, None).unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "terminal_title::tests::an_interrupt_restores_the_title_and_still_ends_the_process",
            ])
            .env_clear()
            .envs([(CHILD, "1"), ("TERM", "xterm")])
            .stdin(pty.slave.try_clone().unwrap())
            .stdout(pty.slave.try_clone().unwrap())
            .status()
            .unwrap();
        assert_eq!(status.signal(), Some(libc::SIGINT), "{status}");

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
