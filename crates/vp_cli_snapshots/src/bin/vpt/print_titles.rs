use std::{
    fs::File,
    io::Read,
    os::unix::process::ExitStatusExt,
    process::{Command, Stdio},
};

use nix::{
    pty::openpty,
    sys::signal::{Signal, kill},
    unistd::Pid,
};

const SEQUENCES: [(&str, &str); 3] =
    [("\x1b[22;0t", "save"), ("\x1b[23;0t", "restore"), ("\x1b]0;", "set")];

/// print-titles [--interrupt-after <text>] -- <command> [args...]
///
/// Run a command in its own terminal and print how it changes the title, because a
/// snapshot shows only the screen. `--interrupt-after` sends SIGINT to the command
/// once it prints the text.
pub fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let (mut interrupt_after, command) = match args {
        [separator, command @ ..] if separator == "--" => (None, command),
        [option, text, separator, command @ ..]
            if option == "--interrupt-after" && separator == "--" =>
        {
            (Some(text), command)
        }
        _ => return Err("Usage: vpt print-titles [--interrupt-after <text>] -- <command>".into()),
    };
    let [program, args @ ..] = command else { return Err("missing command".into()) };

    let pty = openpty(None, None)?;
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::from(pty.slave.try_clone()?))
        .stdout(Stdio::from(pty.slave.try_clone()?))
        .stderr(Stdio::from(pty.slave))
        .spawn()?;

    let mut terminal = File::from(pty.master);
    let mut output = Vec::new();
    let mut chunk = [0; 4096];
    // Linux reports an error and not the end of the file when the command is gone.
    while let Ok(length @ 1..) = terminal.read(&mut chunk) {
        output.extend_from_slice(&chunk[..length]);
        if interrupt_after.is_some_and(|text| String::from_utf8_lossy(&output).contains(text)) {
            interrupt_after = None;
            kill(Pid::from_raw(child.id().try_into()?), Signal::SIGINT)?;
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
