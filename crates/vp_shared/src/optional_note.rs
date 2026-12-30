//! One decision for all optional notes.
//!
//! A message of `vp` belongs to one of three groups:
//!
//! - The result of the command goes to stdout.
//! - A diagnostic tells what the command did or could not do. It goes to stderr through
//!   [`crate::output`] and needs no decision.
//! - An optional note gives advice that the result does not need. It goes to stderr too, but
//!   only if [`OptionalNote::should_print`] allows it.
//!
//! Add a condition for all notes here, not in the code of one note.

use crate::{
    env_vars, is_ci_environment, is_git_commit_hook, is_stderr_terminal, is_stdin_terminal,
    is_stdout_terminal,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OptionalNote {
    /// The user may have wanted another command, for example the `build` script instead of
    /// `vp build`. The result can be the wrong one, so a CI log and an AI agent need the
    /// note too.
    Correction,
    /// Advice that can wait, for example a slow config or a new version. It is only for a
    /// person who watches the command.
    Tip,
}

impl OptionalNote {
    /// `quiet` tells whether the arguments ask for less output, or for output that a program
    /// reads. Take it from the parsed arguments, or from [`requests_quiet_output`] if another
    /// tool parses them.
    #[must_use]
    pub fn should_print(self, quiet: bool) -> bool {
        !quiet && self.fits(&Surroundings::detect())
    }

    fn fits(self, surroundings: &Surroundings) -> bool {
        match self {
            Self::Correction => !surroundings.task && !surroundings.package_script,
            Self::Tip => {
                surroundings.terminal
                    && !surroundings.ci
                    && !surroundings.git_hook
                    && !surroundings.task
                    && !surroundings.snapshot_test
            }
        }
    }
}

struct Surroundings {
    /// Git hooks and editors can keep the terminal for the output and use a pipe for stdin,
    /// so all three streams count.
    terminal: bool,
    /// Some CI systems run commands in a terminal.
    ci: bool,
    git_hook: bool,
    /// Vite Task sets `VP_RUN`. It can start many commands, and replays their output from its
    /// cache.
    task: bool,
    /// The npm-compatible runners set `npm_lifecycle_event`.
    package_script: bool,
    /// Tips depend on the time and on the network, so they would change other snapshots.
    snapshot_test: bool,
}

impl Surroundings {
    fn detect() -> Self {
        Self {
            terminal: is_stdin_terminal() && is_stdout_terminal() && is_stderr_terminal(),
            ci: is_ci_environment(),
            git_hook: is_git_commit_hook(),
            task: std::env::var_os(env_vars::VP_RUN).is_some(),
            package_script: std::env::var_os("npm_lifecycle_event")
                .is_some_and(|event| !event.is_empty()),
            snapshot_test: std::env::var_os("VP_CLI_TEST").is_some(),
        }
    }
}

/// Whether the arguments of a tool ask for less output, or for output that a program reads.
/// For commands whose arguments the tool parses, so `vp` has only the raw list: everything
/// after the command, as the local CLI receives it.
#[must_use]
pub fn requests_quiet_output(command: &str, args: &[String]) -> bool {
    // The local CLI consumes a leading `--` of these commands, so the tool still reads the
    // options after it. `vp dev`, `vp build` and `vp preview` pass it to Vite.
    let args = match (command, args) {
        ("lint" | "fmt" | "format" | "test" | "pack", [first, rest @ ..]) if first == "--" => rest,
        _ => args,
    };
    args.iter().take_while(|arg| *arg != "--").enumerate().any(|(index, arg)| {
        let (name, inline) =
            arg.split_once('=').map_or((arg.as_str(), None), |(name, value)| (name, Some(value)));
        let value = || inline.or_else(|| args.get(index + 1).map(String::as_str));
        match (command, name) {
            // Vitest also accepts the value as the next argument.
            ("test", "--silent") => !matches!(value(), Some("false" | "no")),
            (_, "--json" | "--quiet" | "--silent") => inline != Some("false"),
            ("lint", "--format" | "--print-config" | "--lsp") => true,
            // Oxlint also accepts `-fjson`.
            ("lint", _) => name.starts_with("-f"),
            ("fmt" | "format", "--list-different" | "--lsp" | "--stdin-filepath") => true,
            ("npm" | "pnpm", "-s") => true,
            ("npm" | "pnpm", "--loglevel") => matches!(value(), Some("warn" | "error" | "silent")),
            ("pnpm", "--reporter") => matches!(value(), Some("silent" | "ndjson")),
            // `--format` selects the module format in `vp pack`.
            ("dev" | "build" | "preview" | "pack", "-l" | "--logLevel" | "--log-level") => {
                matches!(value(), Some("warn" | "error" | "silent"))
            }
            _ => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at_a_terminal() -> Surroundings {
        Surroundings {
            terminal: true,
            ci: false,
            git_hook: false,
            task: false,
            package_script: false,
            snapshot_test: false,
        }
    }

    #[test]
    fn a_tip_needs_a_person_and_a_correction_does_not() {
        for (surroundings, correction, tip) in [
            (at_a_terminal(), true, true),
            (Surroundings { terminal: false, ..at_a_terminal() }, true, false),
            (Surroundings { ci: true, ..at_a_terminal() }, true, false),
            (Surroundings { git_hook: true, ..at_a_terminal() }, true, false),
            (Surroundings { snapshot_test: true, ..at_a_terminal() }, true, false),
            // The script already names the command, but its config can still be slow.
            (Surroundings { package_script: true, ..at_a_terminal() }, false, true),
            (Surroundings { task: true, ..at_a_terminal() }, false, false),
        ] {
            assert_eq!(OptionalNote::Correction.fits(&surroundings), correction);
            assert_eq!(OptionalNote::Tip.fits(&surroundings), tip);
        }
    }

    #[test]
    fn quiet_output_hides_every_note() {
        assert!(!OptionalNote::Correction.should_print(true));
        assert!(!OptionalNote::Tip.should_print(true));
    }

    #[test]
    fn finds_the_quiet_and_machine_readable_options_of_each_tool() {
        for (args, expected) in [
            (&["check"][..], false),
            (&["check", "--quiet"], true),
            (&["run", "--json"], true),
            (&["test", "--silent"], true),
            (&["test", "--silent=passed-only"], true),
            (&["test", "--silent", "passed-only"], true),
            (&["test", "--silent", "--run"], true),
            (&["test", "--silent=false"], false),
            (&["test", "--silent=no"], false),
            (&["test", "run", "--silent", "false"], false),
            (&["test", "--silent", "no"], false),
            (&["lint", "--fix", "src"], false),
            (&["lint", "-f", "json"], true),
            (&["lint", "-fjson"], true),
            (&["lint", "--format=json"], true),
            (&["lint", "--print-config"], true),
            (&["lint", "--lsp"], true),
            (&["fmt", "--check"], false),
            (&["fmt", "--list-different"], true),
            (&["format", "--stdin-filepath=a.ts"], true),
            (&["npm", "install", "-g", "x"], false),
            (&["npm", "install", "-g", "x", "-s"], true),
            (&["npm", "install", "-g", "x", "--loglevel", "error"], true),
            (&["pnpm", "add", "-g", "x"], false),
            (&["pnpm", "add", "-g", "x", "-s"], true),
            (&["pnpm", "add", "-g", "x", "--loglevel=error"], true),
            (&["pnpm", "add", "-g", "x", "--loglevel", "debug"], false),
            (&["pnpm", "add", "-g", "x", "--reporter", "ndjson"], true),
            (&["pnpm", "add", "-g", "x", "--reporter=append-only"], false),
            (&["bun", "add", "-g", "x", "--silent"], true),
            (&["pack", "--format", "esm"], false),
            (&["pack", "-l", "silent"], true),
            (&["build", "--logLevel", "info"], false),
            (&["build", "--logLevel", "error"], true),
            (&["preview", "--logLevel=warn"], true),
            (&["build", "--logLevel"], false),
            // The local CLI consumes the first `--`, and the tool reads the next one.
            (&["lint", "--", "--format", "json", "src"], true),
            (&["fmt", "--", "--list-different", "src"], true),
            (&["format", "--", "--list-different"], true),
            (&["test", "--", "--silent"], true),
            (&["pack", "--", "--logLevel", "error"], true),
            (&["lint", "--", "--", "--format"], false),
            (&["lint", "src", "--", "--format"], false),
            (&["test", "--", "--", "--silent"], false),
            // Vite receives the first `--` too.
            (&["build", "--", "--logLevel", "error"], false),
            (&["check", "--", "--quiet"], false),
        ] {
            let rest = args[1..].iter().map(ToString::to_string).collect::<Vec<_>>();
            assert_eq!(requests_quiet_output(args[0], &rest), expected, "vp {}", args.join(" "));
        }
    }
}
