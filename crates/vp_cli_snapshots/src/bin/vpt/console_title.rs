use std::{process::Command, thread::sleep, time::Duration};

const PREVIOUS: &str = "previous title";

unsafe extern "system" {
    fn GetConsoleTitleW(title: *mut u16, size: u32) -> u32;
    fn SetConsoleTitleW(title: *const u16) -> i32;
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

/// console-title -- <command> [args...]
///
/// Set the title of the console, run a command, and print the first other title during the
/// command and the title after it. Ctrl+C ends only the command.
pub fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let [separator, program, args @ ..] = args else { return Err("missing command".into()) };
    if separator != "--" {
        return Err("Usage: vpt console-title -- <command>".into());
    }

    // The command inherits the flag to ignore Ctrl+C, but not a handler. See `exit-on-ctrlc`.
    // SAFETY: clears the flag of this process.
    unsafe { SetConsoleCtrlHandler(None, 0) };
    ctrlc::set_handler(|| {})?;

    let previous: Vec<u16> = PREVIOUS.encode_utf16().chain([0]).collect();
    // SAFETY: the title ends with a null.
    unsafe { SetConsoleTitleW(previous.as_ptr()) };

    let mut child = Command::new(program).args(args).spawn()?;
    let mut during = None;
    while child.try_wait()?.is_none() {
        during = during.or_else(|| Some(title()).filter(|title| title != PREVIOUS));
        sleep(Duration::from_millis(10));
    }
    println!("during: {}", during.as_deref().unwrap_or(PREVIOUS));
    println!("after: {}", title());
    Ok(())
}

fn title() -> String {
    let mut title = [0; 1024];
    // SAFETY: the pointer and the size describe `title`.
    let length = unsafe { GetConsoleTitleW(title.as_mut_ptr(), title.len() as u32) };
    String::from_utf16_lossy(&title[..length as usize])
}
