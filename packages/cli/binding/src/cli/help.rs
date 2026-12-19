use std::sync::Arc;

use clap::error::ErrorKind;
use console::style;
use vp_cli_help::error::{
    extract_invalid_subcommand_details, extract_unknown_argument, format_command_args,
    has_pass_as_value_suggestion, move_flags_after_command, print_subcommand_suggestion,
    print_unknown_argument_error,
};
use vp_error::Error;
use vp_shared::output;
use vt::ExitStatus;
use vt_path::AbsolutePath;
use vt_workspace::package_filter::PackageQueryArgs;

use super::types::SynthesizableSubcommand;

/// Subcommands that exist only in the global `vp` binary.
///
/// Keep in sync with the self-management variants of `Commands` in
/// `crates/vp_global_cli/src/cli.rs`; the local CLI cannot run them and only
/// needs the names to point users at the global installation.
const GLOBAL_ONLY_SUBCOMMANDS: &[&str] = &["env", "upgrade", "implode"];

/// Moves vite-task's package-selection flags after `run` when `vp run` accepts them there.
fn move_package_flags_after_run(args: &[String], cwd: &AbsolutePath) -> Option<Vec<String>> {
    let run_flags = <PackageQueryArgs as clap::Args>::augment_args(clap::Command::new("run"));
    let cwd = Arc::<AbsolutePath>::from(cwd);
    move_flags_after_command(args, "run", &run_flags, |matches| {
        // `vp run` checks combinations such as `-r` with `--filter` here, not in clap.
        <PackageQueryArgs as clap::FromArgMatches>::from_arg_matches(matches)
            .is_ok_and(|query| query.into_package_query(None, &cwd).is_ok())
    })
}

pub(super) fn handle_cli_parse_error(
    err: clap::Error,
    args: &[String],
    cwd: &AbsolutePath,
    chdir: Option<&str>,
) -> Result<ExitStatus, Error> {
    if matches!(err.kind(), ErrorKind::InvalidSubcommand) && print_invalid_subcommand_error(&err) {
        return Ok(ExitStatus(err.exit_code() as u8));
    }
    if matches!(err.kind(), ErrorKind::UnknownArgument)
        && let Some(invalid_argument) = extract_unknown_argument(&err)
    {
        print_unknown_argument_error(&invalid_argument, has_pass_as_value_suggestion(&err));
        if let Some(corrected_args) = move_package_flags_after_run(args, cwd)
            && let Some(suggestion) = format_command_args(chdir, &corrected_args)
        {
            print_subcommand_suggestion(&suggestion);
        }
        return Ok(ExitStatus(err.exit_code() as u8));
    }

    err.print().map_err(|e| Error::Anyhow(e.into()))?;
    Ok(ExitStatus(err.exit_code() as u8))
}

pub(super) fn normalize_help_args(args: Vec<String>) -> Vec<String> {
    match args.as_slice() {
        [arg] if arg == "help" => vec!["--help".to_string()],
        [first, command, rest @ ..] if first == "help" => {
            let mut normalized = Vec::with_capacity(rest.len() + 2);
            normalized.push(command.to_string());
            normalized.push("--help".to_string());
            normalized.extend(rest.iter().cloned());
            normalized
        }
        _ => args,
    }
}

fn is_vitest_help_flag(arg: &str) -> bool {
    matches!(arg, "-h" | "--help")
}

fn is_vitest_watch_flag(arg: &str) -> bool {
    matches!(arg, "-w" | "--watch")
}

fn is_vitest_test_subcommand(arg: &str) -> bool {
    matches!(
        arg,
        "run" | "watch" | "dev" | "related" | "bench" | "init" | "list" | "doctor" | "complete"
    )
}

fn has_flag_before_terminator(args: &[String], flag: &str) -> bool {
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == flag || arg.starts_with(&format!("{flag}=")) {
            return true;
        }
    }
    false
}

pub(super) fn should_suppress_subcommand_stdout(subcommand: &SynthesizableSubcommand) -> bool {
    match subcommand {
        SynthesizableSubcommand::Lint { args } => has_flag_before_terminator(args, "--init"),
        SynthesizableSubcommand::Fmt { args } => {
            has_flag_before_terminator(args, "--init")
                || has_flag_before_terminator(args, "--migrate")
        }
        _ => false,
    }
}

pub(super) fn should_prepend_vitest_run(args: &[String]) -> bool {
    let Some(first_arg) = args.first().map(String::as_str) else {
        return true;
    };

    if is_vitest_test_subcommand(first_arg) {
        return false;
    }

    for arg in args.iter().take_while(|arg| arg.as_str() != "--") {
        let arg = arg.as_str();
        if is_vitest_help_flag(arg) || is_vitest_watch_flag(arg) || arg == "--run" {
            return false;
        }
    }

    true
}

pub(super) fn should_print_help(args: &[String]) -> bool {
    args.is_empty() || matches!(args, [arg] if arg == "-h" || arg == "--help")
}

fn print_invalid_subcommand_error(error: &clap::Error) -> bool {
    let Some(details) = extract_invalid_subcommand_details(error) else {
        return false;
    };
    let invalid_subcommand = &details.invalid_subcommand;

    if GLOBAL_ONLY_SUBCOMMANDS.contains(&invalid_subcommand.as_str()) {
        let command =
            style(format!("`{invalid_subcommand}`")).for_stderr().blue().bright().to_string();
        let install_command = if cfg!(windows) {
            "powershell -c \"irm https://vite.plus/ps1 | iex\""
        } else {
            "curl -fsSL https://vite.plus | bash"
        };
        let install_command = style(install_command).for_stderr().blue().bright();
        output::error(&format!(
            "The {command} command is only available in the global `vp` CLI.\n\n\
             {}\n  {install_command}\n\n\
             Then open a new terminal and run the command again.\n\
             If it's already installed, run the command {} instead of through a package manager or package.json script.\n\n\
             {} {}",
            style("Install it with:").for_stderr().bold(),
            style("directly in your terminal").for_stderr().bold(),
            style("Installation Guide:").for_stderr().bold(),
            style(vp_shared::documentation_url("/guide/")).for_stderr().underlined()
        ));
        return true;
    }

    vp_cli_help::error::print_invalid_subcommand_error(invalid_subcommand);

    if let Some(suggestion) = &details.suggestion {
        print_subcommand_suggestion(suggestion);
    }

    true
}

const MIGRATION_ROW: &str = "Migrate all tools to Vite+; run before installing vite-plus";

fn find_local_docs_path() -> Option<String> {
    let cwd = std::env::current_dir().ok()?;
    find_local_docs_path_from(&cwd)
}

fn find_local_docs_path_from(start_dir: &std::path::Path) -> Option<String> {
    for (depth, dir) in start_dir.ancestors().enumerate() {
        if dir.join("package.json").is_file()
            && dir.join("node_modules").join("vite-plus").join("docs").is_dir()
        {
            let prefix = "../".repeat(depth);
            return Some(format!("{prefix}node_modules/vite-plus/docs"));
        }
    }
    None
}

pub(super) fn print_help() {
    let header = if vp_shared::header::should_print_header() {
        format!("{}\n\n", vp_shared::header::vite_plus_header())
    } else {
        String::new()
    };
    let docs_url = vp_shared::documentation_url("/guide/");
    let local_docs_suffix = find_local_docs_path()
        .map(|local_docs| format!(" (local: {local_docs})"))
        .unwrap_or_default();
    let bold = "\x1b[1m";
    let bold_underline = "\x1b[1;4m";
    let reset = "\x1b[0m";
    let local_migration_guide = find_local_docs_path()
        .map(|local_docs| {
            format!(
                "\n  For manual migration, read {local_docs}/guide/migrate.md and /guide/vitest-v5.md."
            )
        })
        .unwrap_or_else(|| {
            format!(
                "\n  Manual migration guide: {}",
                vp_shared::documentation_url("/guide/migrate")
            )
        });
    let migration_row = MIGRATION_ROW;
    println!(
        "{header}{bold_underline}Usage:{reset} {bold}vp{reset} <COMMAND>

{bold_underline}Core Commands:{reset}
  {bold}create{reset}         Create a new project from a template
  {bold}migrate{reset}        {migration_row}
  {bold}dev{reset}            Run the development server
  {bold}build{reset}          Build for production
  {bold}test{reset}           Run tests
  {bold}lint{reset}           Lint code
  {bold}fmt, format{reset}    Format code
  {bold}check{reset}          Run format, lint, and type checks
  {bold}pack{reset}           Build library
  {bold}run{reset}            Run tasks
  {bold}exec{reset}           Execute a command from local node_modules/.bin
  {bold}preview{reset}        Preview production build
  {bold}cache{reset}          Manage the task cache
  {bold}config{reset}         Configure hooks and agent integration
  {bold}hooks{reset}          Manage the Git hook dispatcher
  {bold}staged{reset}         Run linters on staged files
  {bold}toolchain{reset}      Show Vite+ tool versions and relationships

{bold_underline}Migration:{reset}
  Run `vp migrate --no-interactive` before installing vite-plus.
  If vite-plus is already installed, use `vp migrate --full --no-interactive`.
  Migration covers dependencies, scripts, Vite/Vitest, Oxlint/Oxfmt, and configs.{local_migration_guide}

{bold_underline}Package Manager Commands:{reset}
  {bold}install{reset}    Install all dependencies, or add packages if package names are provided

Options:
  -C <DIR>    Run as if vp was started in <DIR> instead of the current working directory
  -h, --help  Print help

{bold_underline}Documentation:{reset} {docs_url}{local_docs_suffix}"
    );
}

#[cfg(test)]
mod tests {
    use clap::Parser;
    use vt::Command;

    use super::{super::types::CLIArgs, *};

    #[test]
    fn unknown_argument_detected_without_pass_as_value_hint() {
        let error = CLIArgs::try_parse_from(["vp", "--cache"]).expect_err("Expected parse error");
        assert_eq!(extract_unknown_argument(&error).as_deref(), Some("--cache"));
        assert!(!has_pass_as_value_suggestion(&error));
    }

    #[test]
    fn run_flags_before_command_are_unknown_arguments() {
        // `handle_cli_parse_error` suggests the corrected order only for this error kind.
        let error = CLIArgs::try_parse_from(["vp", "--filter", "backend", "run", "dev"])
            .expect_err("Expected parse error");
        assert_eq!(error.kind(), ErrorKind::UnknownArgument);
        assert_eq!(extract_unknown_argument(&error).as_deref(), Some("--filter"));
    }

    #[test]
    fn every_vite_task_package_selection_flag_moves_after_run() {
        // `vp_cli_help` tests a copy of these options; check each real one here.
        use clap::{Args, Command};

        let command = PackageQueryArgs::augment_args(Command::new("run"));
        let cwd = vt_path::current_dir().unwrap();
        let mut checked = 0;
        for arg in command.get_arguments() {
            let takes_value = arg.get_action().takes_values();
            let long = arg.get_long().map(|long| format!("--{long}"));
            let short = arg.get_short().map(|short| format!("-{short}"));
            for flag in long.into_iter().chain(short) {
                let mut leading = vec![flag.clone()];
                if takes_value {
                    leading.push("app".to_owned());
                }
                let input = [leading.clone(), vec!["run".to_owned(), "build".to_owned()]].concat();
                let expected = [vec!["run".to_owned()], leading, vec!["build".to_owned()]].concat();
                assert_eq!(move_package_flags_after_run(&input, &cwd), Some(expected), "{flag}");
                checked += 1;
            }
        }
        assert!(checked > 0, "PackageQueryArgs exposes no flags");
    }

    #[test]
    fn package_flags_that_vp_run_rejects_have_no_suggestion() {
        let cwd = vt_path::current_dir().unwrap();
        for input in [
            &["-r", "--filter", "backend", "run", "build"][..],
            &["-r", "-t", "run", "build"],
            &["-t", "--filter", "backend", "run", "build"],
            &["--filter", "-r", "run", "build"],
        ] {
            let input: Vec<String> = input.iter().map(|arg| (*arg).to_owned()).collect();
            assert_eq!(move_package_flags_after_run(&input, &cwd), None, "{input:?}");
        }
    }

    #[test]
    fn run_accepts_unknown_flags_as_task_args() {
        // After trailing_var_arg change, unknown flags like --yolo are
        // accepted as task arguments instead of producing a parse error.
        let args = CLIArgs::try_parse_from(["vp", "run", "--yolo"]).unwrap();
        let debug = vt_str::format!("{args:?}");
        assert!(debug.contains("\"--yolo\""), "Expected --yolo in task args, got: {debug}");
        assert!(matches!(args, CLIArgs::ViteTask(Command::Run(_))));
    }

    #[test]
    fn test_without_args_defaults_to_run_mode() {
        assert!(should_prepend_vitest_run(&[]));
    }

    #[test]
    fn test_with_filters_defaults_to_run_mode() {
        assert!(should_prepend_vitest_run(&["src/foo.test.ts".to_string()]));
    }

    #[test]
    fn test_with_options_defaults_to_run_mode() {
        assert!(should_prepend_vitest_run(&["--coverage".to_string()]));
    }

    #[test]
    fn test_with_subcommand_does_not_prepend_run() {
        for args in [
            vec!["run".to_string(), "--coverage".to_string()],
            vec!["watch".to_string()],
            vec!["doctor".to_string()],
            vec!["complete".to_string(), "zsh".to_string()],
        ] {
            assert!(!should_prepend_vitest_run(&args), "unexpected run prefix for {args:?}");
        }
    }

    #[test]
    fn test_with_watch_flag_does_not_prepend_run() {
        assert!(!should_prepend_vitest_run(&["--watch".to_string()]));
        assert!(!should_prepend_vitest_run(&["-w".to_string()]));
    }

    #[test]
    fn test_with_help_flag_does_not_prepend_run() {
        assert!(!should_prepend_vitest_run(&["--help".to_string()]));
        assert!(!should_prepend_vitest_run(&["-h".to_string()]));
    }

    #[test]
    fn test_with_explicit_run_flag_does_not_prepend_run() {
        assert!(!should_prepend_vitest_run(&["--run".to_string(), "--coverage".to_string()]));
    }

    #[test]
    fn test_ignores_flags_after_option_terminator() {
        assert!(should_prepend_vitest_run(&[
            "--".to_string(),
            "--watch".to_string(),
            "src/foo.test.ts".to_string(),
        ]));
    }

    #[test]
    fn lint_init_suppresses_stdout() {
        let subcommand = SynthesizableSubcommand::Lint { args: vec!["--init".to_string()] };
        assert!(should_suppress_subcommand_stdout(&subcommand));
    }

    #[test]
    fn fmt_migrate_suppresses_stdout() {
        let subcommand =
            SynthesizableSubcommand::Fmt { args: vec!["--migrate=prettier".to_string()] };
        assert!(should_suppress_subcommand_stdout(&subcommand));
    }

    #[test]
    fn normal_lint_does_not_suppress_stdout() {
        let subcommand = SynthesizableSubcommand::Lint { args: vec!["src/index.ts".to_string()] };
        assert!(!should_suppress_subcommand_stdout(&subcommand));
    }

    #[test]
    fn global_subcommands_produce_invalid_subcommand_error() {
        use clap::error::ErrorKind;

        for subcommand in ["config", "create", "env", "hooks", "implode", "migrate", "upgrade"] {
            let error = CLIArgs::try_parse_from(["vp", subcommand])
                .expect_err(&format!("expected error for global subcommand '{subcommand}'"));
            assert_eq!(
                error.kind(),
                ErrorKind::InvalidSubcommand,
                "expected InvalidSubcommand for '{subcommand}', got {:?}",
                error.kind()
            );
        }
    }

    #[test]
    fn find_local_docs_path_resolves_root_nested_and_missing_dirs() {
        let missing_dir = tempfile::tempdir().unwrap();
        assert_eq!(find_local_docs_path_from(missing_dir.path()), None);

        let bare_node_modules_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(
            bare_node_modules_dir.path().join("node_modules").join("vite-plus").join("docs"),
        )
        .unwrap();
        let bare_nested_dir = bare_node_modules_dir.path().join("work").join("case");
        std::fs::create_dir_all(&bare_nested_dir).unwrap();
        assert_eq!(find_local_docs_path_from(bare_node_modules_dir.path()), None);
        assert_eq!(find_local_docs_path_from(&bare_nested_dir), None);

        let file_dir = tempfile::tempdir().unwrap();
        let vite_plus_dir = file_dir.path().join("node_modules").join("vite-plus");
        std::fs::create_dir_all(&vite_plus_dir).unwrap();
        std::fs::write(file_dir.path().join("package.json"), "{}").unwrap();
        std::fs::write(vite_plus_dir.join("docs"), "not a directory").unwrap();
        assert_eq!(find_local_docs_path_from(file_dir.path()), None);

        let project_root = tempfile::tempdir().unwrap();
        let docs_dir = project_root.path().join("node_modules").join("vite-plus").join("docs");
        let nested_dir = project_root.path().join("packages").join("app");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::create_dir_all(&nested_dir).unwrap();
        std::fs::write(project_root.path().join("package.json"), "{}").unwrap();

        assert_eq!(
            find_local_docs_path_from(project_root.path()).as_deref(),
            Some("node_modules/vite-plus/docs")
        );
        assert_eq!(
            find_local_docs_path_from(&nested_dir).as_deref(),
            Some("../../node_modules/vite-plus/docs")
        );
    }

    #[test]
    fn top_level_migrate_row_starts_with_full_toolchain_migration() {
        assert!(MIGRATION_ROW.contains("Migrate all tools to Vite+"));
        assert!(MIGRATION_ROW.contains("before installing vite-plus"));
    }
}
