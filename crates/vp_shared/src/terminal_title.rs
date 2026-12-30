//! Show a title in the terminal window or tab while a command runs.

#![deny(clippy::print_stdout, clippy::print_stderr)]

use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(unix)]
use nix::libc;

/// Clears the title, then takes back the title that [`set`] saved. Terminals
/// without a title stack, such as Ghostty, show their default title.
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
    if crate::is_background_job(libc::STDOUT_FILENO) {
        return false;
    }
    #[cfg(windows)]
    console::prepare();
    let changed = write(&title_sequence(title));
    CHANGED.store(changed, Ordering::Relaxed);
    changed
}

/// Give the terminal back the title that it had before [`set`], if that changed it.
/// Async-signal-safe on Unix.
pub fn restore() {
    // Ctrl+C calls this on another thread and then ends the process, so it has to wait
    // until a call on this thread is done.
    #[cfg(windows)]
    let previous = console::previous_title();
    if CHANGED.swap(false, Ordering::Relaxed) {
        write(RESTORE);
        #[cfg(windows)]
        console::set_title(&previous);
    }
}

/// Call [`restore`] when `signal` ("SIGINT" or "SIGTERM") ends the process. Call this only
/// while no JavaScript listens for the signal: this replaces the handler that calls the
/// listeners. When Node.js stops to listen, it removes this handler. Windows does not need
/// this call: [`set`] already handles Ctrl+C there, and nothing can handle a `SIGTERM`.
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

/// Returns whether the terminal took the sequence. It can already be gone, or its output can
/// be paused with Ctrl+S. Then a write would block, and a signal could not end the process.
#[cfg(unix)]
fn write(sequence: &str) -> bool {
    // A slow terminal needs some time to show the output before this.
    const TIMEOUT_MS: libc::c_int = 100;
    let mut stdout = libc::pollfd { fd: libc::STDOUT_FILENO, events: libc::POLLOUT, revents: 0 };
    // SAFETY: both pointers are valid for these calls.
    unsafe {
        libc::poll(&raw mut stdout, 1, TIMEOUT_MS) > 0
            && libc::write(stdout.fd, sequence.as_ptr().cast(), sequence.len()) != -1
    }
}

#[cfg(not(unix))]
fn write(sequence: &str) -> bool {
    use std::io::Write;

    let mut stdout = std::io::stdout().lock();
    stdout.write_all(sequence.as_bytes()).and_then(|()| stdout.flush()).is_ok()
}

/// Console Host has no title stack, and an empty title does not change its title.
#[cfg(windows)]
mod console {
    use std::sync::{Mutex, MutexGuard, PoisonError};

    /// Ends with a null. A longer title is cut.
    type Title = [u16; 4096];

    static PREVIOUS: Mutex<Title> = Mutex::new([0; 4096]);

    unsafe extern "system" {
        fn GetConsoleTitleW(title: *mut u16, size: u32) -> u32;
        fn SetConsoleTitleW(title: *const u16) -> i32;
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(ctrl_type: u32) -> i32>,
            add: i32,
        ) -> i32;
    }

    pub(super) fn previous_title() -> MutexGuard<'static, Title> {
        PREVIOUS.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Save the title, and restore it when Ctrl+C ends the process.
    pub(super) fn prepare() {
        let mut title = previous_title();
        // SAFETY: the pointer and the size describe `title`, and the handler is a function.
        unsafe {
            GetConsoleTitleW(title.as_mut_ptr(), title.len() as u32);
            SetConsoleCtrlHandler(Some(restore_on_ctrl), 1);
        }
    }

    pub(super) fn set_title(title: &Title) {
        // SAFETY: `title` ends with a null.
        unsafe { SetConsoleTitleW(title.as_ptr()) };
    }

    /// Runs before the handler of Node.js, because Windows calls the newest handler first.
    /// A JavaScript listener that sends the signal again ends the process at once. Returns
    /// FALSE, so that the next handler still gets the event.
    unsafe extern "system" fn restore_on_ctrl(_ctrl_type: u32) -> i32 {
        super::restore();
        0
    }
}

#[cfg(unix)]
mod signals {
    use std::sync::OnceLock;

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
        // This does not reset itself to the default action. A second signal, for example from
        // `timeout`, could then end the process while the first one restores the title.
        let handler = SigHandler::Handler(restore_and_raise);
        let action = SigAction::new(handler, SaFlags::empty(), SigSet::empty());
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
        super::restore();
        let default = SigAction::new(SigHandler::SigDfl, SaFlags::empty(), SigSet::empty());
        let next = previous(signal).and_then(OnceLock::get).unwrap_or(&default);
        // SAFETY: `sigaction` is async-signal-safe, and the previous handler was in use before.
        let _ = unsafe { sigaction(signal, next) };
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
            sys::{
                signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, raise, sigaction},
                termios::{FlowArg, tcflow},
            },
        };

        const CHILD: &str = "VP_SHARED_TERMINAL_TITLE_CHILD";
        const PAUSED: &str = "VP_SHARED_TERMINAL_TITLE_PAUSED";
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
            if std::env::var_os(PAUSED).is_some() {
                tcflow(std::io::stdout(), FlowArg::TCOOFF).unwrap();
            }
            raise(signal).unwrap();
            unreachable!("the signal did not end the process");
        }

        for (signal, paused) in
            [(Signal::SIGINT, false), (Signal::SIGTERM, false), (Signal::SIGTERM, true)]
        {
            let pty = nix::pty::openpty(None, None).unwrap();
            let status = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "terminal_title::tests::a_signal_restores_the_title_and_still_ends_the_process",
                ])
                .env_clear()
                .envs([(CHILD, signal.as_str()), ("TERM", "xterm")])
                .envs(paused.then_some((PAUSED, "1")))
                .stdin(pty.slave.try_clone().unwrap())
                .stdout(pty.slave.try_clone().unwrap())
                .status()
                .unwrap();
            assert_eq!(status.signal(), Some(signal as libc::c_int), "{status}");

            // macOS lets nothing read from a paused terminal.
            if paused {
                continue;
            }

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
