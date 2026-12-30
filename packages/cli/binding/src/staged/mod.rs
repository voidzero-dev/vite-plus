//! `vp staged`: runs tasks on staged files with the `staged-core` engine.
//!
//! JavaScript loads the `staged` config and passes its rules here. Rules made of strings and
//! `{ title, task }` objects are fully described up front; for a rule with functions, the
//! resolver asks JavaScript to evaluate them for the matched files. The engine owns everything
//! else: matching, the backup, hiding and restoring unstaged changes, running commands, and
//! staging their fixes.

mod report;

use std::sync::{
    Arc, Mutex, MutexGuard, PoisonError,
    atomic::{AtomicUsize, Ordering},
};

use napi::{
    Either,
    bindgen_prelude::{FromNapiValue, Promise, Result, ToNapiValue},
    threadsafe_function::ThreadsafeFunction,
};
use napi_derive::napi;
use staged_core::{
    BackupMode, CallbackResult, CancelToken, ChangePolicy, CommandResolver, CommandSpec,
    FilePatterns, FileSelection, HideMode, ResolveContext, ResolveError, ResolvedTask, RunOptions,
    StagedFile, TaskAction, TaskCallback,
};

use self::report::StagedReporter;

// Spelled out in `StagedRunOptions`: NAPI does not expand type aliases in generated TypeScript.
type ResolveRuleFn = ThreadsafeFunction<StagedRuleRequest, Promise<Vec<Vec<StagedAction>>>>;
type RunTaskFn = ThreadsafeFunction<StagedTaskRequest, Promise<StagedTaskResult>>;

/// One action of a step. Exactly one of `command` and `taskId` is set.
#[napi(object, object_to_js = false)]
#[derive(Clone)]
pub struct StagedAction {
    /// A command. The engine appends the matched files unless `appendFiles` is false.
    pub command: Option<String>,
    pub append_files: Option<bool>,
    /// A `{ title, task }` object, run through `runTask`.
    pub task_id: Option<u32>,
    pub title: Option<String>,
}

#[napi(object, object_to_js = false)]
pub struct StagedRule {
    pub pattern: String,
    /// Steps run in order; the actions of one step run in parallel.
    pub steps: Vec<Vec<StagedAction>>,
    /// The rule contains functions: call `resolveRule` for its steps.
    pub dynamic: bool,
}

#[napi(object, object_from_js = false)]
pub struct StagedRuleRequest {
    pub index: u32,
    pub files: Vec<String>,
    pub max_arg_length: u32,
}

#[napi(object, object_from_js = false)]
pub struct StagedTaskRequest {
    pub id: u32,
    pub files: Vec<String>,
}

#[napi(object, object_to_js = false)]
pub struct StagedTaskResult {
    pub success: bool,
    pub output: String,
}

#[napi(object, object_to_js = false)]
pub struct StagedRunOptions {
    /// Directory that patterns and relative paths are anchored to.
    pub cwd: String,
    pub allow_empty: Option<bool>,
    pub concurrent: Option<Either<bool, u32>>,
    pub continue_on_error: Option<bool>,
    pub debug: Option<bool>,
    pub diff: Option<String>,
    pub diff_filter: Option<String>,
    pub fail_on_changes: Option<bool>,
    pub hide_partially_staged: Option<bool>,
    pub hide_unstaged: Option<bool>,
    pub max_arg_length: Option<u32>,
    pub quiet: Option<bool>,
    pub relative: Option<bool>,
    pub revert: Option<bool>,
    pub stash: Option<bool>,
    pub verbose: Option<bool>,
    pub rules: Vec<StagedRule>,
    pub resolve_rule: Arc<ThreadsafeFunction<StagedRuleRequest, Promise<Vec<Vec<StagedAction>>>>>,
    pub run_task: Arc<ThreadsafeFunction<StagedTaskRequest, Promise<StagedTaskResult>>>,
}

/// Cancellation for the run in progress. JavaScript calls `cancel_staged` from its signal
/// handlers: Node.js owns SIGINT, SIGTERM, and SIGHUP in this process.
static CANCELLATION: Mutex<Cancellation> = Mutex::new(Cancellation { run: None, early_signals: 0 });

struct Cancellation {
    run: Option<CancelToken>,
    /// Signals that arrived after JavaScript installed its handlers but before `run_staged`
    /// registered the run. The engine counts signals, so none may be lost.
    early_signals: u32,
}

fn cancellation() -> MutexGuard<'static, Cancellation> {
    CANCELLATION.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Number of engine threads waiting for a JavaScript function command or task object.
static WAITING_ON_JAVASCRIPT: AtomicUsize = AtomicUsize::new(0);

/// Whether the engine is waiting for JavaScript. Cancellation takes effect only after that
/// JavaScript settles, so a second signal lets the process exit instead of waiting.
#[napi]
pub fn staged_waiting_on_javascript() -> bool {
    WAITING_ON_JAVASCRIPT.load(Ordering::Acquire) > 0
}

/// Stop the run in progress: kill its tasks and restore the original state.
#[napi]
pub fn cancel_staged() {
    let mut cancellation = cancellation();
    match &cancellation.run {
        Some(run) => run.cancel(),
        None => cancellation.early_signals += 1,
    }
}

/// Run the staged tasks and return the process exit code.
#[napi]
pub async fn run_staged(options: StagedRunOptions) -> Result<u32> {
    let flags = StagedFlags {
        allow_empty: options.allow_empty,
        concurrent: options.concurrent,
        continue_on_error: options.continue_on_error,
        diff: options.diff,
        diff_filter: options.diff_filter,
        fail_on_changes: options.fail_on_changes,
        hide_partially_staged: options.hide_partially_staged,
        hide_unstaged: options.hide_unstaged,
        max_arg_length: options.max_arg_length,
        relative: options.relative,
        revert: options.revert,
        stash: options.stash,
    };
    let reporter = StagedReporter::new(
        options.quiet.unwrap_or(false),
        options.verbose.unwrap_or(false),
        options.debug.unwrap_or(false),
        flags.diff.is_some(),
    );
    let run_options = run_options(options.cwd.into(), flags, reporter.colors());

    if matches!(run_options.backup, BackupMode::None) {
        reporter.warn_skipping_backup(
            if matches!(run_options.selection, FileSelection::Diff { .. }) {
                "`--diff` was used"
            } else {
                "`--no-stash` was used. This might result in data loss"
            },
        );
    }
    if matches!(run_options.hide, HideMode::None) {
        reporter.warn_skipping_hide_partial();
    }

    let resolver = JsRulesResolver {
        rules: options.rules,
        relative: run_options.relative,
        resolve_rule: options.resolve_rule,
        run_task: options.run_task,
    };

    let cancel = CancelToken::new();
    {
        let mut cancellation = cancellation();
        for _ in 0..std::mem::take(&mut cancellation.early_signals) {
            cancel.cancel();
        }
        cancellation.run = Some(cancel.clone());
    }

    // The engine blocks on processes and on JavaScript callbacks, so it runs on its own
    // thread while the JavaScript thread stays free to answer those callbacks.
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let result = staged_core::run(&run_options, &resolver, &reporter, &cancel);
        let exit_code = reporter.finish(&result);
        let _ = tx.send(exit_code);
    });
    let exit_code = rx.await;
    cancellation().run = None;
    // Only reachable in builds that unwind: release builds abort on panic.
    exit_code.map_err(|_| napi::Error::from_reason("The staged engine thread panicked"))
}

/// The command-line options of `vp staged`, apart from output and the JavaScript callbacks.
#[derive(Default)]
struct StagedFlags {
    allow_empty: Option<bool>,
    concurrent: Option<Either<bool, u32>>,
    continue_on_error: Option<bool>,
    diff: Option<String>,
    diff_filter: Option<String>,
    fail_on_changes: Option<bool>,
    hide_partially_staged: Option<bool>,
    hide_unstaged: Option<bool>,
    max_arg_length: Option<u32>,
    relative: Option<bool>,
    revert: Option<bool>,
    stash: Option<bool>,
}

/// Map the options to the engine, with lint-staged 17's defaults (`parseOptions.js`).
fn run_options(cwd: std::path::PathBuf, flags: StagedFlags, colors: bool) -> RunOptions {
    let fail_on_changes = flags.fail_on_changes.unwrap_or(false);
    // As in lint-staged, `--diff` makes no backup by default.
    let stash = flags.stash.unwrap_or(flags.diff.is_none());
    // `--fail-on-changes` keeps the task fixes in the working tree unless `--revert`.
    let revert = flags.revert.unwrap_or(!fail_on_changes) && stash;
    let selection = match (flags.diff, flags.diff_filter) {
        (Some(range), Some(filter)) => FileSelection::diff_with_filter(range, filter),
        (Some(range), None) => FileSelection::diff(range),
        (None, Some(filter)) => FileSelection::staged_with_filter(filter),
        (None, None) => FileSelection::staged(),
    };
    let backup = if !stash {
        BackupMode::None
    } else if revert {
        BackupMode::StashAndRevert
    } else {
        BackupMode::StashOnly
    };
    let hide = if flags.hide_unstaged.unwrap_or(false) {
        // `--hide-unstaged` covers partially staged files too.
        HideMode::Unstaged
    } else if flags.hide_partially_staged.unwrap_or(true) {
        HideMode::PartiallyStaged
    } else {
        HideMode::None
    };
    let change_policy =
        if fail_on_changes { ChangePolicy::FailOnUnstaged } else { ChangePolicy::Stage };

    let mut run_options = RunOptions::new(cwd)
        .with_selection(selection)
        .with_backup(backup)
        .with_hide(hide)
        .with_change_policy(change_policy)
        .with_allow_empty(flags.allow_empty.unwrap_or(false))
        .with_continue_on_error(flags.continue_on_error.unwrap_or(false))
        .with_relative(flags.relative.unwrap_or(false));
    // lint-staged tells tasks whether to print colors.
    run_options = if colors {
        run_options.with_env("FORCE_COLOR", "true")
    } else {
        run_options.with_env("NO_COLOR", "true")
    };
    if let Some(length) = flags.max_arg_length {
        run_options = run_options.with_max_arg_length(length as usize);
    }
    match flags.concurrent {
        Some(Either::A(false)) => run_options = run_options.with_concurrency(1),
        Some(Either::B(limit)) => run_options = run_options.with_concurrency(limit as usize),
        Some(Either::A(true)) | None => {}
    }
    run_options
}

struct JsRulesResolver {
    rules: Vec<StagedRule>,
    relative: bool,
    resolve_rule: Arc<ResolveRuleFn>,
    run_task: Arc<RunTaskFn>,
}

impl CommandResolver for JsRulesResolver {
    // Function commands run before the backup, as in lint-staged, so a commit whose files
    // match no rule exits without touching the repository.
    fn is_pure(&self) -> bool {
        true
    }

    fn resolve(
        &self,
        ctx: &ResolveContext<'_>,
    ) -> std::result::Result<Vec<ResolvedTask>, ResolveError> {
        let mut tasks = Vec::new();
        for (index, rule) in self.rules.iter().enumerate() {
            if ctx.cancel.is_cancelled() {
                return Ok(Vec::new());
            }
            let matched = ctx.matching_files(&FilePatterns::glob(&rule.pattern))?;
            if matched.is_empty() {
                continue;
            }
            let steps = if rule.dynamic {
                let request = StagedRuleRequest {
                    index: u32::try_from(index).unwrap_or(u32::MAX),
                    files: matched.iter().map(|file| self.function_argument(file)).collect(),
                    max_arg_length: u32::try_from(ctx.max_arg_length).unwrap_or(u32::MAX),
                };
                match call_js(&self.resolve_rule, request, ctx.cancel) {
                    Ok(steps) => steps,
                    Err(_) if ctx.cancel.is_cancelled() => return Ok(Vec::new()),
                    Err(message) => return Err(ResolveError::Custom(message)),
                }
            } else {
                rule.steps.clone()
            };
            let steps: Vec<Vec<TaskAction>> = steps
                .into_iter()
                .map(|step| {
                    step.into_iter().filter_map(|action| self.to_action(action)).collect::<Vec<_>>()
                })
                .filter(|step| !step.is_empty())
                .collect();
            if steps.is_empty() {
                continue;
            }
            let files = matched.iter().map(|file| file.repo_path.clone()).collect();
            tasks.push(ResolvedTask::new(rule.pattern.clone(), steps, files));
        }
        Ok(tasks)
    }
}

impl JsRulesResolver {
    /// lint-staged passes functions forward-slash paths: absolute, or relative to cwd with
    /// `--relative`.
    fn function_argument(&self, file: &StagedFile) -> String {
        if self.relative {
            return file.cwd_rel_path.clone();
        }
        let path = file.abs_path.to_string_lossy();
        if cfg!(windows) { path.replace('\\', "/") } else { path.into_owned() }
    }

    fn to_action(&self, action: StagedAction) -> Option<TaskAction> {
        if let Some(id) = action.task_id {
            return Some(TaskAction::callback(
                action.title.unwrap_or_default(),
                Arc::new(JsTask { id, run_task: Arc::clone(&self.run_task) }),
            ));
        }
        let spec = CommandSpec::parse_command_string(&action.command?)?
            .with_append_files(action.append_files.unwrap_or(true));
        Some(TaskAction::command(spec))
    }
}

/// A `{ title, task }` object from the config, run by JavaScript.
struct JsTask {
    id: u32,
    run_task: Arc<RunTaskFn>,
}

impl TaskCallback for JsTask {
    fn run(&self, files: &[String], cancel: &CancelToken) -> CallbackResult {
        if cancel.is_cancelled() {
            return CallbackResult::failed(String::new());
        }
        // lint-staged gives task objects forward-slash paths, like function commands.
        let files = files
            .iter()
            .map(|file| if cfg!(windows) { file.replace('\\', "/") } else { file.clone() })
            .collect();
        let request = StagedTaskRequest { id: self.id, files };
        match call_js(&self.run_task, request, cancel) {
            Ok(result) => CallbackResult::new(result.success, result.output),
            Err(message) => CallbackResult::failed(message),
        }
    }
}

struct WaitingGuard;

impl Drop for WaitingGuard {
    fn drop(&mut self) {
        WAITING_ON_JAVASCRIPT.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Call a JavaScript function from an engine thread and wait for its promise.
fn call_js<T, R>(
    function: &ThreadsafeFunction<T, Promise<R>>,
    value: T,
    cancel: &CancelToken,
) -> std::result::Result<R, String>
where
    T: ToNapiValue + Send + 'static,
    R: FromNapiValue + Send + 'static,
{
    if cancel.is_cancelled() {
        return Err(String::new());
    }
    let runtime =
        tokio::runtime::Builder::new_current_thread().build().map_err(|error| error.to_string())?;
    WAITING_ON_JAVASCRIPT.fetch_add(1, Ordering::AcqRel);
    let _waiting = WaitingGuard;
    if cancel.is_cancelled() {
        return Err(String::new());
    }
    runtime.block_on(async {
        let promise = function.call_async(Ok(value)).await.map_err(|error| error.reason.clone())?;
        promise.await.map_err(|error| error.reason.clone())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mapped(flags: StagedFlags) -> RunOptions {
        run_options("/repo".into(), flags, false)
    }

    #[test]
    fn defaults_match_lint_staged() {
        let options = mapped(StagedFlags::default());
        assert_eq!(options.selection, FileSelection::staged());
        assert_eq!(options.backup, BackupMode::StashAndRevert);
        assert_eq!(options.hide, HideMode::PartiallyStaged);
        assert_eq!(options.change_policy, ChangePolicy::Stage);
        assert_eq!(options.task_env, [("NO_COLOR".into(), Some("true".into()))]);
    }

    #[test]
    fn fail_on_changes_keeps_fixes_unless_revert_is_passed() {
        let kept = mapped(StagedFlags { fail_on_changes: Some(true), ..StagedFlags::default() });
        assert_eq!(kept.change_policy, ChangePolicy::FailOnUnstaged);
        assert_eq!(kept.backup, BackupMode::StashOnly);

        let reverted = mapped(StagedFlags {
            fail_on_changes: Some(true),
            revert: Some(true),
            ..StagedFlags::default()
        });
        assert_eq!(reverted.change_policy, ChangePolicy::FailOnUnstaged);
        assert_eq!(reverted.backup, BackupMode::StashAndRevert);
    }

    #[test]
    fn diff_and_no_stash_disable_backup_and_revert() {
        let options = mapped(StagedFlags { diff: Some("HEAD~1".into()), ..StagedFlags::default() });
        assert_eq!(options.selection, FileSelection::diff("HEAD~1"));
        assert_eq!(options.backup, BackupMode::None);

        let options = mapped(StagedFlags { stash: Some(false), ..StagedFlags::default() });
        assert_eq!(options.backup, BackupMode::None);
    }

    #[test]
    fn hide_unstaged_replaces_hide_partially_staged() {
        let options = mapped(StagedFlags {
            hide_unstaged: Some(true),
            hide_partially_staged: Some(true),
            ..StagedFlags::default()
        });
        assert_eq!(options.hide, HideMode::Unstaged);
    }

    #[test]
    fn concurrent_maps_to_a_task_limit() {
        let serial =
            mapped(StagedFlags { concurrent: Some(Either::A(false)), ..StagedFlags::default() });
        assert_eq!(serial.concurrency, 1);
        let limited =
            mapped(StagedFlags { concurrent: Some(Either::B(3)), ..StagedFlags::default() });
        assert_eq!(limited.concurrency, 3);
        let default = mapped(StagedFlags::default());
        assert_eq!(default.concurrency, RunOptions::default().concurrency);
    }

    #[test]
    fn colors_reach_tasks() {
        let options = run_options("/repo".into(), StagedFlags::default(), true);
        assert_eq!(options.task_env, [("FORCE_COLOR".into(), Some("true".into()))]);
    }
}
