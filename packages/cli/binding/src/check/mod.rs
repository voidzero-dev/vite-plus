mod analysis;

use std::{
    ffi::OsStr,
    sync::Arc,
    time::{Duration, Instant},
};

use vp_error::Error;
use vp_shared::output;
use vt::ExitStatus;
use vt_casefold::EnvName;
use vt_path::AbsolutePathBuf;

use self::analysis::{
    LintMessageKind, analyze_fmt_check_output, analyze_lint_output, format_count, format_elapsed,
    json_bool, lint_config_type_check_enabled, print_error_block, print_pass_line,
    print_stdout_block, print_summary_line,
};
use crate::cli::{
    CapturedCommandOutput, EnvMap, SubcommandResolver, SynthesizableSubcommand,
    resolve_and_capture_output,
};

pub(crate) fn fmt_enabled(check: Option<&serde_json::Value>) -> bool {
    json_bool(check, "fmt", true)
}

/// Execute the `vp check` composite command (fmt + lint + optional type checks).
pub(crate) async fn execute_check(
    resolver: &SubcommandResolver,
    continue_on_error: bool,
    fix: bool,
    fix_dangerously: bool,
    quiet: bool,
    deny_warnings: bool,
    no_fmt_flag: bool,
    no_lint_flag: bool,
    no_error_on_unmatched_pattern: bool,
    paths: Vec<String>,
    envs: &Arc<EnvMap>,
    cwd: &AbsolutePathBuf,
) -> Result<ExitStatus, Error> {
    let fix = fix || fix_dangerously;
    let mut status = ExitStatus::SUCCESS;
    let mut first_failure = None;
    let has_paths = !paths.is_empty();
    // In --fix mode with file paths (the lint-staged use case), implicitly suppress
    // "no matching files" errors. This is also available as an explicit flag for
    // non-fix use cases.
    let suppress_unmatched = no_error_on_unmatched_pattern || (fix && has_paths);
    let mut fmt_fix_elapsed: Option<Duration> = None;
    let mut deferred_lint_pass: Option<(String, String)> = None;
    let resolved_vite_config = resolver.resolve_check_config(no_fmt_flag).await?;

    // Keep package runs on the root settings selected by `vp check`.
    // Direct `vp lint` and `vp fmt` leave config discovery to the tools.
    let explicit_config = paths
        .iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| arg.starts_with("-c") || arg == "--config" || arg.starts_with("--config="));
    let root_config_file = resolved_vite_config
        .config_file
        .as_deref()
        .filter(|_| !explicit_config && cwd.as_path() != resolver.workspace_path().as_path());
    let config_args = |has_block: bool| match root_config_file.filter(|_| has_block) {
        Some(path) => vec!["-c".to_string(), path.to_string()],
        None => Vec::new(),
    };
    let fmt_config_args = config_args(resolved_vite_config.fmt.is_some());
    let lint_config_args = config_args(resolved_vite_config.lint.is_some());

    // A step is skipped when either the CLI flag is passed OR `check.fmt`/
    // `check.lint` is disabled in vite.config.ts. The skip note is printed only
    // when CONFIG (not the CLI flag) turned a step off, so existing `--no-fmt` /
    // `--no-lint` output stays byte-identical.
    let config_fmt_off = !fmt_enabled(resolved_vite_config.check.as_ref());
    let config_lint_off = !json_bool(resolved_vite_config.check.as_ref(), "lint", true);
    if config_fmt_off && !no_fmt_flag {
        output::note("Format skipped (check.fmt: false in vite.config.ts)");
    }
    if config_lint_off && !no_lint_flag {
        output::note("Lint skipped (check.lint: false in vite.config.ts)");
    }
    let no_fmt = no_fmt_flag || config_fmt_off;
    let no_lint = no_lint_flag || config_lint_off;

    let type_check_enabled = lint_config_type_check_enabled(resolved_vite_config.lint.as_ref());
    let lint_enabled = !no_lint;
    let run_lint_phase = lint_enabled || type_check_enabled;

    if no_fmt && !run_lint_phase {
        output::error("No checks enabled");
        print_summary_line(
            "Enable `lint.options.typeCheck` in vite.config.ts for type-check only, drop a `--no-fmt`/`--no-lint` flag, or re-enable `check.fmt`/`check.lint` in vite.config.ts.",
        );
        return Ok(ExitStatus(1));
    }

    // Lint fixes can break formatting (e.g. the curly rule adding braces to if-statements).
    let run_fmt_again = fix && !no_fmt && lint_enabled;

    // A tool without `-c` looks for a config itself. At the workspace root it finds the one
    // that is already loaded.
    if !explicit_config && cwd.as_path() != resolver.workspace_path().as_path() {
        let reads: Vec<_> = [
            ("fmt", !no_fmt && fmt_config_args.is_empty()),
            ("lint", run_lint_phase && lint_config_args.is_empty()),
            ("fmt", run_fmt_again && fmt_config_args.is_empty()),
        ]
        .into_iter()
        .filter_map(|(field, reads)| reads.then_some(field))
        .collect();
        if reads.len() > 1 {
            resolver.share_nearest_config(&reads, envs, cwd).await?;
        }
    }

    if !no_fmt {
        let mut args = fmt_config_args.clone();
        if !fix {
            args.push("--check".to_string());
        }
        if suppress_unmatched {
            args.push("--no-error-on-unmatched-pattern".to_string());
        }
        if has_paths {
            args.extend(paths.iter().cloned());
        }
        let fmt_start = Instant::now();
        let captured = resolve_and_capture_output(
            resolver,
            SynthesizableSubcommand::Fmt { args },
            envs,
            cwd,
            false,
        )
        .await?;
        if fix {
            fmt_fix_elapsed = Some(fmt_start.elapsed());
        }
        let (fmt_status, combined_output) = combine_output(captured);
        status = fmt_status;

        if !fix {
            match analyze_fmt_check_output(&combined_output) {
                Some(Ok(success)) => print_pass_line(
                    &format!(
                        "All {} are correctly formatted",
                        format_count(success.summary.files, "file", "files")
                    ),
                    Some(&format!(
                        "({}, {} threads)",
                        success.summary.duration, success.summary.threads
                    )),
                ),
                Some(Err(failure)) => {
                    output::error("Formatting issues found");
                    print_stdout_block(&failure.issue_files.join("\n"));
                    print_summary_line(&format!(
                        "Found formatting issues in {} ({}, {} threads). Run `vp check --fix` to fix them.",
                        format_count(failure.issue_count, "file", "files"),
                        failure.summary.duration,
                        failure.summary.threads
                    ));
                }
                None => {
                    // oxfmt handles --no-error-on-unmatched-pattern natively and
                    // exits 0 when no files match, so we only need to guard
                    // against the edge case where output is unparsable but the
                    // process still succeeded.
                    if !(suppress_unmatched && status == ExitStatus::SUCCESS) {
                        print_error_block(
                            "Formatting could not start",
                            &combined_output,
                            "Formatting failed before analysis started",
                        );
                    }
                }
            }
        }

        if fix && !run_lint_phase && status == ExitStatus::SUCCESS {
            flush_deferred_pass_lines(&mut fmt_fix_elapsed, &mut deferred_lint_pass);
        }
        if status != ExitStatus::SUCCESS {
            first_failure.get_or_insert(status);
            if fix {
                print_error_block(
                    "Formatting could not complete",
                    &combined_output,
                    "Formatting failed during fix",
                );
                // A failed formatting pass must not later be reported as successful.
                fmt_fix_elapsed = None;
            }
            if !continue_on_error {
                return Ok(status);
            }
        }
    }

    if run_lint_phase {
        let lint_message_kind = LintMessageKind::from_flags(lint_enabled, type_check_enabled);
        let mut args = lint_config_args;
        // oxlint cannot auto-fix type diagnostics, so fix flags are dropped on the
        // type-check-only path.
        if fix && lint_enabled {
            args.push(if fix_dangerously { "--fix-dangerously" } else { "--fix" }.to_string());
        }
        if quiet {
            args.push("--quiet".to_string());
        }
        if deny_warnings {
            args.push("--deny-warnings".to_string());
        }
        args.push(lint_format_arg(envs).to_string());
        if !lint_enabled && type_check_enabled {
            args.push("--type-check-only".to_string());
        }
        if suppress_unmatched {
            args.push("--no-error-on-unmatched-pattern".to_string());
        }
        if has_paths {
            args.extend(paths.iter().cloned());
        }
        let captured = resolve_and_capture_output(
            resolver,
            SynthesizableSubcommand::Lint { args },
            envs,
            cwd,
            true,
        )
        .await?;
        let (lint_status, combined_output) = combine_output(captured);
        status = lint_status;

        match analyze_lint_output(&combined_output) {
            Some(Ok(success)) => {
                let message = format!(
                    "{} in {}",
                    lint_message_kind.success_label(quiet),
                    format_count(success.summary.files, "file", "files"),
                );
                let detail =
                    format!("({}, {} threads)", success.summary.duration, success.summary.threads);

                if fix && !no_fmt {
                    deferred_lint_pass = Some((message, detail));
                } else {
                    print_pass_line(&message, Some(&detail));
                }
            }
            Some(Err(failure)) => {
                // `--quiet` suppresses warning diagnostics, but oxlint still
                // reports warning counts in its summary. Preserve those counts
                // so `vp check --quiet` matches `vp lint --quiet` semantics.
                let quiet_warning_only =
                    quiet && failure.errors == 0 && status == ExitStatus::SUCCESS;
                if !quiet_warning_only {
                    if failure.errors == 0 && failure.warnings > 0 {
                        output::warn(lint_message_kind.warning_heading());
                    } else {
                        output::error(lint_message_kind.issue_heading());
                    }
                }
                print_stdout_block(&failure.diagnostics);
                print_summary_line(&format!(
                    "Found {} and {} in {} ({}, {} threads)",
                    format_count(failure.errors, "error", "errors"),
                    format_count(failure.warnings, "warning", "warnings"),
                    format_count(failure.summary.files, "file", "files"),
                    failure.summary.duration,
                    failure.summary.threads
                ));
            }
            None => {
                // oxlint handles --no-error-on-unmatched-pattern natively and
                // exits 0 when no files match, so we only need to guard
                // against the edge case where output is unparsable but the
                // process still succeeded.
                if !(suppress_unmatched && status == ExitStatus::SUCCESS) {
                    output::error("Linting could not start");
                    if !combined_output.trim().is_empty() {
                        print_stdout_block(&combined_output);
                    }
                    print_summary_line("Linting failed before analysis started");
                }
            }
        }
        if status != ExitStatus::SUCCESS {
            first_failure.get_or_insert(status);
            // Surface fmt `--fix` completion before bailing so users can see
            // the working tree was mutated before the lint/type-check error.
            if !continue_on_error {
                if fix && !no_fmt {
                    flush_deferred_pass_lines(&mut fmt_fix_elapsed, &mut deferred_lint_pass);
                }
                return Ok(status);
            }
        }
    }

    if run_fmt_again {
        let mut args = fmt_config_args;
        if suppress_unmatched {
            args.push("--no-error-on-unmatched-pattern".to_string());
        }
        if has_paths {
            args.extend(paths.into_iter());
        }
        let refmt_start = Instant::now();
        let captured = resolve_and_capture_output(
            resolver,
            SynthesizableSubcommand::Fmt { args },
            envs,
            cwd,
            false,
        )
        .await?;
        if let Some(elapsed) = &mut fmt_fix_elapsed {
            *elapsed += refmt_start.elapsed();
        }
        let (refmt_status, combined_output) = combine_output(captured);
        status = refmt_status;
        if status != ExitStatus::SUCCESS {
            print_error_block(
                "Formatting could not finish after lint fixes",
                &combined_output,
                "Formatting failed after lint fixes were applied",
            );
            return Ok(first_failure.unwrap_or(status));
        }
        flush_deferred_pass_lines(&mut fmt_fix_elapsed, &mut deferred_lint_pass);
    }

    // Type-check-only mode skips the re-fmt block above, so flush deferred
    // pass lines here.
    if fix && !no_fmt && run_lint_phase && !lint_enabled {
        flush_deferred_pass_lines(&mut fmt_fix_elapsed, &mut deferred_lint_pass);
    }

    Ok(first_failure.unwrap_or(status))
}

fn flush_deferred_pass_lines(
    fmt_fix_elapsed: &mut Option<Duration>,
    deferred_lint_pass: &mut Option<(String, String)>,
) {
    if let Some(elapsed) = fmt_fix_elapsed.take() {
        print_pass_line(
            "Formatting completed for checked files",
            Some(&format!("({})", format_elapsed(elapsed))),
        );
    }
    if let Some((message, detail)) = deferred_lint_pass.take() {
        print_pass_line(&message, Some(&detail));
    }
}

/// Select the oxlint reporter. `vp check` parses the summary that oxlint prints
/// after the diagnostics. The default and GitHub reporters print that summary, the
/// agent reporter does not. Without `--format`, oxlint selects the agent reporter
/// in an agent environment, also on GitHub Actions, so `vp check` passes a format.
fn lint_format_arg(envs: &EnvMap) -> &'static str {
    let github_actions = envs
        .get(EnvName::from_ref(OsStr::new("GITHUB_ACTIONS")))
        .is_some_and(|value| value.as_ref() == OsStr::new("true"));
    if github_actions { "--format=github" } else { "--format=default" }
}

/// Combine stdout and stderr from a captured command output.
fn combine_output(captured: CapturedCommandOutput) -> (ExitStatus, String) {
    let combined = if captured.stderr.is_empty() {
        captured.stdout
    } else if captured.stdout.is_empty() {
        captured.stderr
    } else {
        format!("{}{}", captured.stdout, captured.stderr)
    };
    (captured.status, combined)
}
