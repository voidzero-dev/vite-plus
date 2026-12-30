use std::{
    fs::File,
    io::{self, Read},
    os::unix::process::{CommandExt, ExitStatusExt},
    process::{Command, Stdio},
};

use nix::{
    fcntl::{FcntlArg, FdFlag, fcntl},
    libc,
    pty::openpty,
    sys::signal::{Signal, kill},
    unistd::Pid,
};

const SEQUENCES: [(&str, &str); 3] =
    [("\x1b[22;0t", "save"), ("\x1b[23;0t", "restore"), ("\x1b]0;", "set")];

/// print-titles [--signal-after <signal> <text>] -- <command> [args...]
///
/// Run a command in its own terminal and print how it changes the title, because a
/// snapshot shows only the screen. `--signal-after` sends the signal to the command once
/// it prints the text.
pub fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let (mut signal_after, command) = match args {
        [separator, command @ ..] if separator == "--" => (None, command),
        [option, signal, text, separator, command @ ..]
            if option == "--signal-after" && separator == "--" =>
        {
            (Some((signal.parse::<Signal>()?, text)), command)
        }
        _ => {
            return Err(
                "Usage: vpt print-titles [--signal-after <signal> <text>] -- <command>".into()
            );
        }
    };
    let [program, args @ ..] = command else { return Err("missing command".into()) };

    let pty = openpty(None, None)?;
    // The terminal hangs up, and the command ends, only when no process has the master open.
    // The command must not inherit it, because the runner can stop this helper at any time.
    fcntl(&pty.master, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC))?;
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::from(pty.slave.try_clone()?))
        .stdout(Stdio::from(pty.slave.try_clone()?))
        .stderr(Stdio::from(pty.slave));
    // A shell needs a controlling terminal to run background jobs.
    // SAFETY: `login_tty` only makes system calls, on a file descriptor that is open.
    unsafe {
        command.pre_exec(|| match libc::login_tty(libc::STDIN_FILENO) {
            0 => Ok(()),
            _ => Err(io::Error::last_os_error()),
        });
    }
    let mut child = command.spawn()?;
    drop(command);

    let mut terminal = File::from(pty.master);
    let mut output = Vec::new();
    let mut chunk = [0; 4096];
    // Linux reports an error and not the end of the file when the command is gone.
    while let Ok(length @ 1..) = terminal.read(&mut chunk) {
        output.extend_from_slice(&chunk[..length]);
        if let Some((signal, text)) = signal_after
            && String::from_utf8_lossy(&output).contains(text)
        {
            signal_after = None;
            kill(Pid::from_raw(child.id().try_into()?), signal)?;
        }
    }

    let output = String::from_utf8_lossy(&output);
    for (index, _) in output.match_indices('\x1b') {
        let rest = &output[index..];
        if let Some((sequence, action)) =
            SEQUENCES.iter().find(|(sequence, _)| rest.starts_with(sequence))
        {
            let title = rest[sequence.len()..].split('\x1b').next().unwrap_or_default();
            if *action == "set" { println!("set {title:?}") } else { println!("{action}") }
        }
    }
    let status = child.wait()?;
    match status.signal() {
        Some(signal) => println!("ended by signal {signal}"),
        None => println!("exit code {}", status.code().unwrap_or_default()),
    }
    Ok(())
}
