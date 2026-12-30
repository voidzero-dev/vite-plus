// This is a standalone test utility binary that deliberately uses std types
// rather than the project's custom types (vt_str, vt_path, etc.). Its
// subcommand names and semantics follow vite-task's `vtt` multitool verbatim
// wherever they overlap, so fixtures and habits transfer between the repos;
// `chmod`, `console-title`, `json-edit`, `print-titles`, and `probe` are vite-plus additions.
#![expect(clippy::disallowed_types, reason = "standalone test utility uses std types")]
#![expect(clippy::disallowed_macros, reason = "standalone test utility uses std macros")]
#![expect(clippy::disallowed_methods, reason = "standalone test utility uses std methods")]
#![expect(clippy::print_stderr, reason = "CLI tool error output")]
#![expect(clippy::print_stdout, reason = "CLI tool output")]

#[cfg(unix)]
mod backpressure_run;
mod barrier;
#[cfg(unix)]
mod check_blocking;
mod check_tty;
mod chmod;
#[cfg(windows)]
mod console_title;
mod cp;
mod exit;
mod exit_code;
mod exit_on_ctrlc;
mod grep_file;
mod head_lines;
mod json_edit;
mod list_dir;
mod mkdir;
mod pipe_stdin;
mod print;
mod print_color;
mod print_cwd;
mod print_env;
mod print_file;
mod print_native_path;
#[cfg(unix)]
mod print_titles;
mod probe;
mod read_stdin;
mod replace_file_content;
mod rm;
mod stat_file;
mod touch_file;
mod write_file;

/// Expand a leading `$NAME` in a path component. Leave unset names verbatim.
fn expand_env_component(arg: &str) -> String {
    let Some(rest) = arg.strip_prefix('$') else {
        return arg.to_owned();
    };
    let end = rest
        .find(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
        .unwrap_or(rest.len());
    let (name, tail) = rest.split_at(end);
    if name.is_empty() {
        return arg.to_owned();
    }
    match std::env::var(name) {
        Ok(value) => format!("{value}{tail}"),
        Err(_) => arg.to_owned(),
    }
}

fn main() {
    let mut args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: vpt <subcommand> [args...]");
        eprintln!(
            "Subcommands: backpressure-run (Unix), barrier, check-blocking (Unix), check-tty, chmod, console-title (Windows), cp, exit, exit-on-ctrlc, grep-file, head-lines, json-edit, list-dir, mkdir, pipe-stdin, print, print-color, print-cwd, print-env, print-file, print-native-path, print-titles (Unix), probe, read-stdin, replace-file-content, rm, stat-file, touch-file, write-file"
        );
        std::process::exit(1);
    }
    for arg in &mut args[2..] {
        // A fixture path can include both $VP_HOME and $VPT_REGISTRY_KEY.
        if arg.starts_with('$') {
            *arg = arg.split('/').map(expand_env_component).collect::<Vec<_>>().join("/");
        }
    }

    let result: Result<(), Box<dyn std::error::Error>> = match args[1].as_str() {
        #[cfg(unix)]
        "backpressure-run" => backpressure_run::run(&args[2..]),
        "barrier" => barrier::run(&args[2..]),
        #[cfg(unix)]
        "check-blocking" => check_blocking::run(),
        "check-tty" => {
            check_tty::run();
            Ok(())
        }
        "chmod" => chmod::run(&args[2..]),
        #[cfg(windows)]
        "console-title" => console_title::run(&args[2..]),
        "cp" => cp::run(&args[2..]),
        "exit" => exit::run(&args[2..]),
        "exit-on-ctrlc" => exit_on_ctrlc::run(),
        "grep-file" => grep_file::run(&args[2..]),
        "head-lines" => head_lines::run(&args[2..]),
        "json-edit" => json_edit::run(&args[2..]),
        "list-dir" => list_dir::run(&args[2..]),
        "mkdir" => mkdir::run(&args[2..]),
        "pipe-stdin" => pipe_stdin::run(&args[2..]),
        "print" => {
            print::run(&args[2..]);
            Ok(())
        }
        "print-color" => print_color::run(&args[2..]),
        "print-cwd" => print_cwd::run(),
        "print-env" => print_env::run(&args[2..]),
        "print-file" => print_file::run(&args[2..]),
        "print-native-path" => {
            print_native_path::run(&args[2..]);
            Ok(())
        }
        #[cfg(unix)]
        "print-titles" => print_titles::run(&args[2..]),
        "probe" => probe::run(),
        "read-stdin" => read_stdin::run(),
        "replace-file-content" => replace_file_content::run(&args[2..]),
        "rm" => rm::run(&args[2..]),
        "stat-file" => stat_file::run(&args[2..]),
        "touch-file" => touch_file::run(&args[2..]),
        "write-file" => write_file::run(&args[2..]),
        other => {
            eprintln!("Unknown subcommand: {other}");
            std::process::exit(1);
        }
    };

    if let Err(err) = result {
        eprintln!("{err}");
        std::process::exit(1);
    }
}
