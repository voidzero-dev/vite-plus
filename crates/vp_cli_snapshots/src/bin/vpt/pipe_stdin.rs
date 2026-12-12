/// pipe-stdin `<data | --keep-open>` -- `<command>` \[`<args>`...\]
///
/// Pipes data to the command and closes stdin. `--keep-open` leaves an empty
/// pipe open until the child exits.
pub fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let usage = "Usage: vpt pipe-stdin <data | --keep-open> -- <command> [args...]";
    let sep = args.iter().position(|a| a == "--").ok_or(usage)?;
    let keep_open = args[..sep] == ["--keep-open"];
    let cmd_args = &args[sep + 1..];
    if cmd_args.is_empty() {
        return Err(usage.into());
    }

    let mut child = std::process::Command::new(&cmd_args[0])
        .args(&cmd_args[1..])
        .stdin(std::process::Stdio::piped())
        .spawn()?;

    use std::io::Write;
    let mut stdin = child.stdin.take().unwrap();
    if !keep_open {
        let data = args[..sep].join(" ");
        if !data.is_empty() {
            stdin.write_all(data.as_bytes())?;
            stdin.write_all(b"\n")?;
        }
        drop(stdin);
    }

    let status = child.wait()?;
    std::process::exit(crate::exit_code::exit_code_from_status(status));
}
