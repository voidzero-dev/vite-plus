//! Notes for built-in commands that share a name with a `package.json` script.
//!
//! `vp dev` always runs the built-in dev server; the project's `dev` script is
//! a separate thing, reached with `vpr dev`. Users regularly reach for the
//! built-in when they meant the script, so a built-in whose name a script also
//! uses points at `vpr`.

use console::style;
use vp_shared::{OptionalNote, output, requests_quiet_output};
use vt_path::AbsolutePath;

/// Point a built-in command at `vpr <command>` when a script of that name
/// exists.
///
/// `command` is the built-in as the user spelled it: the global binary forwards
/// the invoked subcommand, so `vp format` stays `format` here. A direct local
/// invocation takes the first argument before help normalization. `args` are the
/// arguments after the command.
pub fn print(command: Option<&str>, args: &[String], cwd: &AbsolutePath) {
    let Some(command) = command.filter(|command| !command.is_empty()) else { return };
    let quiet = requests_quiet_output(command, args);
    let Some((_, manifest)) = package_for_note(cwd, quiet) else { return };
    if !manifest["scripts"][command].is_string() {
        return;
    }

    let built_in = style(format!("`vp {command}`")).for_stderr().blue().bright().to_string();
    let via_run = style(format!("`vpr {command}`")).for_stderr().blue().bright().to_string();
    output::note(&format!(
        "You are running {built_in} as a Vite+ built-in command. \
         If you meant to run the {command} npm script, use {via_run} instead."
    ));
}

/// Read the nearest package, where `vp run` would look for a task, if a note about
/// its scripts can print.
pub fn package_for_note(
    cwd: &AbsolutePath,
    quiet: bool,
) -> Option<(&AbsolutePath, serde_json::Value)> {
    if !OptionalNote::Correction.should_print(quiet) {
        return None;
    }
    nearest_package(cwd)
}

/// Read the nearest package, where `vp run` would look for a task.
pub fn nearest_package(cwd: &AbsolutePath) -> Option<(&AbsolutePath, serde_json::Value)> {
    let package = vt_workspace::find_package_root(cwd).ok()?;
    let content = package.package_json.content();
    let manifest =
        serde_json::from_slice(content.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(content)).ok()?;
    Some((package.path, manifest))
}
