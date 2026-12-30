//! Terminal output for `vp staged`, in the shape `vp staged` printed with lint-staged:
//! one `✔`/`✖` line per command as it finishes, then a summary when something failed, then
//! the collected task output. Successful runs print task output only with `--verbose`.
//!
//! Like lint-staged, regular lines go to stdout and warnings/failures go to stderr, task output
//! prints last, and `--quiet` keeps failures, the final explanations, and task output.

use std::{
    io::Write,
    sync::{Mutex, PoisonError},
    time::Instant,
};

use console::Style;
use staged_core::{
    EngineError, Event, EventSink, InterruptedBackup, RecoveryInfo, ResolveError, RunOutcome,
    RunStatus,
};

pub(super) struct StagedReporter {
    quiet: bool,
    verbose: bool,
    debug: bool,
    /// `--diff` runs on changed files rather than staged files.
    diff: bool,
    colors: bool,
    started: Instant,
    state: Mutex<ReportState>,
}

#[derive(Default)]
struct ReportState {
    /// Task output blocks, printed after the summary.
    outputs: Vec<String>,
    /// Commands killed without output; the message depends on why the run stopped.
    killed: Vec<String>,
    applied_changes: bool,
    rolled_back: bool,
    /// Where the edits are that did not come back. A run that ends with an error has no outcome
    /// with this information.
    recovery: Option<RecoveryInfo>,
}

impl StagedReporter {
    pub(super) fn new(quiet: bool, verbose: bool, debug: bool, diff: bool) -> Self {
        Self {
            quiet,
            verbose,
            debug,
            diff,
            colors: colors_enabled(),
            started: Instant::now(),
            state: Mutex::new(ReportState::default()),
        }
    }

    /// Whether output, and the tasks' output, use ANSI colors.
    pub(super) fn colors(&self) -> bool {
        self.colors
    }

    /// lint-staged warns before running when nothing backs up the original state.
    pub(super) fn warn_skipping_backup(&self, reason: &str) {
        self.warn(
            &self.paint(&Style::new().yellow(), &format!("⚠ Skipping backup because {reason}.\n")),
        );
    }

    /// lint-staged warns when hiding partially-staged unstaged changes is disabled.
    pub(super) fn warn_skipping_hide_partial(&self) {
        self.warn(&self.paint(
            &Style::new().yellow(),
            "⚠ Skipping hiding unstaged changes from partially staged files because `--no-hide-partially-staged` was used.\n",
        ));
    }

    fn paint(&self, style: &Style, text: &str) -> String {
        if self.colors {
            style.clone().force_styling(true).apply_to(text).to_string()
        } else {
            text.to_owned()
        }
    }

    fn done(&self) -> String {
        self.paint(&Style::new().green(), "✔")
    }

    fn log(&self, line: &str) {
        if !self.quiet {
            write_line(&mut std::io::stdout().lock(), line);
        }
    }

    fn warn(&self, line: &str) {
        if !self.quiet {
            write_line(&mut std::io::stderr().lock(), line);
        }
    }

    fn error(&self, line: &str) {
        write_line(&mut std::io::stderr().lock(), line);
    }

    /// The explanations lint-staged printed after a failed run, even with `--quiet`.
    fn notice(&self, line: &str) {
        write_line(&mut std::io::stderr().lock(), line);
    }

    /// A killed run left unstaged changes that only exist in its backup. The user has to decide
    /// which version counts, so this prints even with `--quiet`.
    fn print_interrupted_run(&self, backup: &InterruptedBackup) {
        let headline = if backup.files.is_empty() && backup.untracked_files.is_empty() {
            "⚠ An earlier run was killed. Its backup may have unstaged changes that your files lack."
        } else {
            "⚠ An earlier run was killed. Its backup has unstaged changes that differ from your files."
        };
        self.notice(&self.paint(&Style::new().yellow(), headline));
        if !backup.files.is_empty() {
            self.notice(&format!("  Changed files:     {}", shorten(&backup.files)));
        }
        if let Some(diff_cmd) = backup.diff_command() {
            self.notice(&format!("  See the changes:   {diff_cmd}"));
        }
        if !backup.untracked_files.is_empty() {
            self.notice(&format!("  Untracked files:   {}", shorten(&backup.untracked_files)));
            let vault =
                backup.vault_dir.clone().unwrap_or_else(|| backup.run_dir.join("untracked-vault"));
            let manifest_note = backup
                .vault_manifest
                .as_ref()
                .and_then(|path| path.file_name())
                .map(|name| format!(" (names in {})", name.to_string_lossy()))
                .unwrap_or_default();
            self.notice(&format!("  Their content:     {}{manifest_note}", vault.display()));
        }
        self.notice(&match backup.delete_ref_command() {
            Some(delete_cmd) => format!("  Delete the backup: {delete_cmd}\n"),
            None => format!(
                "  To delete the backup, delete this directory: {}\n",
                backup.run_dir.display()
            ),
        });
    }

    fn state(&self) -> std::sync::MutexGuard<'_, ReportState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Print the summary and collected output, and return the exit code.
    pub(super) fn finish(&self, result: &Result<RunOutcome, EngineError>) -> u32 {
        let ReportState { outputs, killed, applied_changes, rolled_back, recovery } =
            std::mem::take(&mut *self.state());
        let red = Style::new().red();
        let reverted = || {
            if rolled_back {
                self.log(&format!("{} Done reverting to original state!", self.done()));
            }
        };

        let status = match result {
            Ok(outcome) => outcome.status,
            Err(EngineError::Resolve(ResolveError::Custom(message))) => {
                // Function commands that throw or return invalid commands report their own
                // message, already formatted.
                self.error(message);
                self.print_recovery_of_error(recovery.as_ref());
                self.print_outputs(&outputs, true);
                return 1;
            }
            Err(error) => {
                self.error(&self.paint(&red, &format!("✖ {error}")));
                self.print_recovery_of_error(recovery.as_ref());
                self.print_outputs(&outputs, true);
                return 1;
            }
        };

        match status {
            RunStatus::Success => {
                self.print_outputs(&outputs, false);
                0
            }
            RunStatus::NoStagedFiles | RunStatus::NoMatchingTasks => {
                let what = if self.diff { "changed" } else { "staged" };
                let message = if status == RunStatus::NoStagedFiles {
                    format!("No {what} files found.")
                } else {
                    format!("No {what} files match any configured task.")
                };
                self.log(&format!("{} {message}", self.paint(&Style::new().blue(), "→")));
                0
            }
            RunStatus::TaskFailed | RunStatus::Cancelled => {
                let what = if self.diff { "changed" } else { "staged" };
                self.log(&format!(
                    "{} Failed to run tasks for {what} files!",
                    self.paint(&red, "✖")
                ));
                if !applied_changes {
                    self.log(
                        &self.paint(&Style::new().dim(), "↓ Skipped staging changes from tasks…"),
                    );
                }
                reverted();
                let mut outputs = outputs;
                if !self.quiet {
                    let reason = if status == RunStatus::Cancelled {
                        "Task interrupted"
                    } else {
                        "Task killed"
                    };
                    outputs.extend(
                        killed
                            .iter()
                            .map(|title| self.paint(&red, &format!("\n✖ {reason}: {title}"))),
                    );
                }
                self.print_recovery(result);
                self.print_outputs(&outputs, true);
                1
            }
            RunStatus::MergeConflict => {
                self.error(&self.paint(&red, "✖ Failed to restore unstaged changes!"));
                reverted();
                self.print_recovery(result);
                self.print_outputs(&outputs, true);
                1
            }
            RunStatus::FailedOnChanges => {
                self.error(
                    &self.paint(&red, "✖ Tasks modified files and --fail-on-changes was used!"),
                );
                reverted();
                self.notice("\n✖ Failed because `--fail-on-changes` was used.\n");
                self.print_recovery(result);
                self.print_outputs(&outputs, true);
                1
            }
            RunStatus::EmptyCommit => {
                self.error(&self.paint(&red, "✖ Prevented an empty git commit!"));
                reverted();
                self.notice(&self.paint(
                    &Style::new().yellow(),
                    "\n  ⚠ Prevented an empty git commit.\n  Use the --allow-empty option to continue, or check your task configuration\n",
                ));
                self.print_outputs(&outputs, true);
                1
            }
            _ => {
                self.error(&self.paint(&red, &format!("✖ Unexpected staged status: {status:?}")));
                reverted();
                self.print_recovery(result);
                self.print_outputs(&outputs, true);
                1
            }
        }
    }

    /// Where the unstaged edits are that a run without revert could not merge back into the
    /// tasks' changes. Printed even with `--quiet`, like lint-staged's restore hint.
    fn print_recovery(&self, result: &Result<RunOutcome, EngineError>) {
        let Ok(RunOutcome { recovery: Some(recovery), .. }) = result else {
            return;
        };
        if recovery.restored {
            return;
        }
        if let Some(patch) = &recovery.patch_path {
            self.notice("Unstaged changes have been kept back in a patch file:");
            self.notice(&patch.display().to_string());
        }
        self.print_backup(recovery);
    }

    /// The rollback may have put the unstaged edits back before it failed, so this does not say that
    /// they are missing.
    fn print_recovery_of_error(&self, recovery: Option<&RecoveryInfo>) {
        let Some(recovery) = recovery else { return };
        if let Some(patch) = &recovery.patch_path {
            self.notice("This patch file has the unstaged changes that conflict with the tasks:");
            self.notice(&patch.display().to_string());
        }
        self.print_backup(recovery);
    }

    fn print_backup(&self, recovery: &RecoveryInfo) {
        let Some(backup) = &recovery.backup else { return };
        if let Some(backup_ref) = &backup.backup_ref {
            let mut notice = format!("The original state is backed up in {}.", backup_ref.name);
            // Before the first commit, there is no HEAD to apply it to.
            if let Some(apply_cmd) = recovery.stash_apply_command() {
                notice.push_str(&format!(
                    " To restore it, create a worktree at HEAD and run there: {apply_cmd}"
                ));
            }
            self.notice(&notice);
        }
        if let Some(delete_cmd) = recovery.delete_ref_command() {
            self.notice(&format!(
                "After recovering, delete the backup ref ({delete_cmd}) and directory: {}",
                backup.dir.display()
            ));
        } else {
            self.notice(&format!(
                "After recovering, delete the backup directory: {}",
                backup.dir.display()
            ));
        }
    }

    /// Task output goes to stderr after a failure and to stdout otherwise, even with `--quiet`.
    fn print_outputs(&self, outputs: &[String], failed: bool) {
        let mut out = std::io::stdout().lock();
        let mut err = std::io::stderr().lock();
        for output in outputs {
            let writer: &mut dyn Write = if failed { &mut err } else { &mut out };
            write_line(writer, output);
        }
    }

    fn command_output(stdout: &[u8], stderr: &[u8]) -> String {
        let mut output = String::from_utf8_lossy(stdout).into_owned();
        let stderr = String::from_utf8_lossy(stderr);
        if !stderr.is_empty() {
            if !output.is_empty() && !output.ends_with('\n') {
                output.push('\n');
            }
            output.push_str(&stderr);
        }
        output.trim_end().to_owned()
    }

    fn debug_event(&self, event: &Event<'_>) {
        let elapsed = self.started.elapsed().as_secs_f64() * 1000.0;
        let line = match event {
            Event::RepoInspected { staged_count, partial_count } => {
                format!("found {staged_count} staged file(s), {partial_count} partially staged")
            }
            Event::NoStagedFiles => "no staged files".to_owned(),
            Event::NoMatchingTasks => "no matching tasks".to_owned(),
            Event::BackupCreated { backup_ref } => format!("backed up to {backup_ref}"),
            Event::UnstagedHidden { file_count } => {
                format!("hid unstaged changes in {file_count} file(s)")
            }
            Event::TaskQueued { label, file_count, .. } => {
                format!("queued `{label}` for {file_count} file(s)")
            }
            Event::TaskStarted { label, .. } => format!("started `{label}`"),
            Event::CommandStarted { command, chunk_index, chunk_total, .. } => {
                format!("running `{command}` ({}/{chunk_total})", chunk_index + 1)
            }
            Event::CommandFinished { command, exit_code, duration, .. } => {
                format!("`{command}` exited with {exit_code:?} after {}ms", duration.as_millis())
            }
            Event::CommandSpawnFailed { command, error, .. } => {
                format!("`{command}` failed to start: {error}")
            }
            Event::CommandSkipped { command, .. } => format!("skipped `{command}`"),
            Event::TaskFinished { label, success, .. } => {
                format!("finished `{label}` (success: {success})")
            }
            Event::ApplyingChanges { targeted_count } => {
                format!("staging changes to {targeted_count} file(s)")
            }
            Event::MergeConflict { recovery } => {
                format!("merge conflict in {}", recovery.conflicted_files.join(", "))
            }
            Event::RollbackStarted { reason } => format!("rolling back ({reason:?})"),
            Event::RollbackFinished { preserved_recovery } => {
                format!("rolled back (recovery kept: {preserved_recovery})")
            }
            Event::Completed { status, duration } => {
                format!("completed with {status:?} in {}ms", duration.as_millis())
            }
            _ => return,
        };
        write_line(&mut std::io::stderr().lock(), &format!("[vp staged +{elapsed:.1}ms] {line}"));
    }
}

impl EventSink for StagedReporter {
    fn on_event(&self, event: Event<'_>) {
        if self.debug {
            self.debug_event(&event);
        }
        let red = Style::new().red();
        match event {
            Event::CommandFinished { command, exit_code, stdout, stderr, .. } => {
                let output = Self::command_output(stdout, stderr);
                if exit_code == Some(0) {
                    self.log(&format!("{} {command}", self.done()));
                    if self.verbose && !output.is_empty() {
                        let block = if self.quiet {
                            output
                        } else {
                            format!(
                                "\n{} {command}:\n{output}",
                                self.paint(&Style::new().blue(), "→")
                            )
                        };
                        self.state().outputs.push(block);
                    }
                    return;
                }
                self.error(&self.paint(&red, &format!("✖ {command}")));
                let mut state = self.state();
                if !output.is_empty() {
                    let block = if self.quiet {
                        output
                    } else {
                        format!("\n{}\n{output}", self.paint(&red, &format!("✖ {command}:")))
                    };
                    state.outputs.push(block);
                } else if exit_code.is_none() {
                    state.killed.push(command.to_owned());
                }
            }
            Event::CommandSpawnFailed { command, error, .. } => {
                self.error(&self.paint(&red, &format!("✖ {command}")));
                if !self.quiet {
                    self.state().outputs.push(format!(
                        "{}\n{error}",
                        self.paint(&red, &format!("\n✖ Task failed to spawn: {command}"))
                    ));
                }
            }
            Event::CommandSkipped { command, .. } => {
                self.warn(&format!("{} {command}", self.paint(&Style::new().dim(), "↓")));
            }
            Event::InterruptedRunRestored { files } => self.notice(&format!(
                "{} An earlier run was killed. Restored the unstaged changes that it had hidden: {}\n",
                self.done(),
                shorten(files)
            )),
            Event::InterruptedRunFound { backup } => self.print_interrupted_run(backup),
            Event::MergeConflict { recovery } => self.state().recovery = Some(recovery.clone()),
            Event::ApplyingChanges { .. } => self.state().applied_changes = true,
            Event::RollbackFinished { .. } => self.state().rolled_back = true,
            _ => {}
        }
    }
}

/// The first files of a list that can be long.
fn shorten(files: &[String]) -> String {
    const SHOWN: usize = 10;
    let mut text = files.iter().take(SHOWN).cloned().collect::<Vec<_>>().join(", ");
    if files.len() > SHOWN {
        text.push_str(&format!(", and {} more", files.len() - SHOWN));
    }
    text
}

/// Write a line, retrying interrupted and would-block writes like
/// `vp_shared::output::print_and_flush`, but ignoring every other error. That helper panics on
/// errors such as `EIO` after a terminal hangup, and release builds abort on panic, which would
/// end the run before it restores the original state.
fn write_line(writer: &mut dyn Write, line: &str) {
    let message = format!("{line}\n");
    let mut remaining = message.as_bytes();
    while !remaining.is_empty() {
        match writer.write(remaining) {
            Ok(0) => return,
            Ok(written) => remaining = &remaining[written..],
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::yield_now();
            }
            Err(_) => return,
        }
    }
    let _ = writer.flush();
}

/// Node.js's color rules, which lint-staged followed: `FORCE_COLOR` decides first (empty, `1`,
/// `true`, `2`, and `3` turn colors on, any other value off), then `NO_COLOR`,
/// `NODE_DISABLE_COLORS`, and `TERM=dumb` turn them off, else colors follow whether stdout is
/// a terminal.
fn colors_enabled() -> bool {
    if let Some(force) = std::env::var_os("FORCE_COLOR") {
        return ["", "1", "true", "2", "3"].iter().any(|value| force == *value);
    }
    let disabled = std::env::var_os("NO_COLOR").is_some()
        || std::env::var_os("NODE_DISABLE_COLORS").is_some()
        || std::env::var_os("TERM").is_some_and(|term| term == "dumb");
    !disabled && vp_shared::is_stdout_terminal()
}
