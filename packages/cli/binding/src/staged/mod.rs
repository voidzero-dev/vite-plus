//! `vp staged`: runs tasks on staged files with the `staged-core` engine.
//!
//! JavaScript loads the `staged` config and passes its rules here. Rules made of strings and
//! `{ title, task }` objects are fully described up front; for a rule with functions, the
//! resolver asks JavaScript to evaluate them for the matched files. The engine owns everything
//! else: matching, the backup, hiding and restoring unstaged changes, running commands, and
//! staging their fixes.

mod report;

use std::sync::{Arc, Mutex, PoisonError};

use napi::{
    Either,
    bindgen_prelude::{FromNapiValue, Promise, Result, ToNapiValue},
    threadsafe_function::ThreadsafeFunction,
};
use napi_derive::napi;
use staged_core::{
    CallbackResult, CancelToken, CommandResolver, CommandSpec, ResolveContext, ResolveError,
    ResolvedTask, RunOptions, StagedFile, TaskAction, TaskCallback,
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
static ACTIVE_RUN: Mutex<Option<CancelToken>> = Mutex::new(None);

/// Stop the run in progress: kill its tasks and restore the original state.
#[napi]
pub fn cancel_staged() {
    if let Some(cancel) = ACTIVE_RUN.lock().unwrap_or_else(PoisonError::into_inner).as_ref() {
        cancel.cancel();
    }
}

/// Run the staged tasks and return the process exit code.
#[napi]
pub async fn run_staged(options: StagedRunOptions) -> Result<u32> {
    let reporter = StagedReporter::new(
        options.quiet.unwrap_or(false),
        options.verbose.unwrap_or(false),
        options.debug.unwrap_or(false),
        options.diff.is_some(),
    );

    let mut run_options = RunOptions {
        cwd: options.cwd.into(),
        allow_empty: options.allow_empty.unwrap_or(false),
        continue_on_error: options.continue_on_error.unwrap_or(false),
        diff: options.diff,
        diff_filter: options.diff_filter,
        fail_on_changes: options.fail_on_changes.unwrap_or(false),
        hide_unstaged: options.hide_unstaged.unwrap_or(false),
        max_arg_length: options.max_arg_length.map(|length| length as usize),
        relative: options.relative.unwrap_or(false),
        revert: options.revert.unwrap_or(true),
        stash: options.stash.unwrap_or(true),
        verbose: options.verbose.unwrap_or(false),
        // lint-staged tells tasks whether to print colors.
        task_env: vec![if reporter.colors() {
            ("FORCE_COLOR".into(), "true".into())
        } else {
            ("NO_COLOR".into(), "true".into())
        }],
        ..RunOptions::default()
    };
    if let Some(hide) = options.hide_partially_staged {
        run_options.hide_partially_staged = hide;
    }
    if run_options.hide_unstaged {
        run_options.hide_partially_staged = false;
    }
    match options.concurrent {
        Some(Either::A(false)) => run_options.concurrency = 1,
        Some(Either::B(limit)) => run_options.concurrency = (limit as usize).max(1),
        Some(Either::A(true)) | None => {}
    }

    if run_options.diff.is_some() {
        reporter.warn_skipping_backup("`--diff` was used");
    } else if !run_options.stash {
        reporter.warn_skipping_backup("`--no-stash` was used. This might result in data loss");
    }

    let resolver = JsRulesResolver {
        rules: options.rules,
        relative: run_options.relative,
        resolve_rule: options.resolve_rule,
        run_task: options.run_task,
    };

    let cancel = CancelToken::new();
    *ACTIVE_RUN.lock().unwrap_or_else(PoisonError::into_inner) = Some(cancel.clone());

    // The engine blocks on processes and on JavaScript callbacks, so it runs on its own
    // thread while the JavaScript thread stays free to answer those callbacks.
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let result = staged_core::run(&run_options, &resolver, &reporter, &cancel);
        let exit_code = reporter.finish(&result);
        let _ = tx.send(exit_code);
    });
    let exit_code = rx.await;
    *ACTIVE_RUN.lock().unwrap_or_else(PoisonError::into_inner) = None;
    exit_code.map_err(|_| napi::Error::from_reason("The staged engine thread panicked"))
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
            let matched = ctx.matching_files(&rule.pattern)?;
            if matched.is_empty() {
                continue;
            }
            let steps = if rule.dynamic {
                let request = StagedRuleRequest {
                    index: u32::try_from(index).unwrap_or(u32::MAX),
                    files: matched.iter().map(|file| self.function_argument(file)).collect(),
                    max_arg_length: u32::try_from(ctx.max_arg_length).unwrap_or(u32::MAX),
                };
                call_js(&self.resolve_rule, request).map_err(ResolveError::Custom)?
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
            tasks.push(ResolvedTask {
                label: rule.pattern.clone(),
                steps,
                files: matched.iter().map(|file| file.repo_path.clone()).collect(),
            });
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
            return Some(TaskAction::Callback {
                title: action.title.unwrap_or_default(),
                callback: Arc::new(JsTask { id, run_task: Arc::clone(&self.run_task) }),
            });
        }
        let mut spec = CommandSpec::parse_command_string(&action.command?)?;
        spec.append_files = action.append_files.unwrap_or(true);
        Some(TaskAction::Command(spec))
    }
}

/// A `{ title, task }` object from the config, run by JavaScript.
struct JsTask {
    id: u32,
    run_task: Arc<RunTaskFn>,
}

impl TaskCallback for JsTask {
    fn run(&self, files: &[String]) -> CallbackResult {
        let request = StagedTaskRequest { id: self.id, files: files.to_vec() };
        match call_js(&self.run_task, request) {
            Ok(result) => CallbackResult { success: result.success, output: result.output },
            Err(message) => CallbackResult { success: false, output: message },
        }
    }
}

/// Call a JavaScript function from an engine thread and wait for its promise.
fn call_js<T, R>(
    function: &ThreadsafeFunction<T, Promise<R>>,
    value: T,
) -> std::result::Result<R, String>
where
    T: ToNapiValue + Send + 'static,
    R: FromNapiValue + Send + 'static,
{
    let runtime =
        tokio::runtime::Builder::new_current_thread().build().map_err(|error| error.to_string())?;
    runtime.block_on(async {
        let promise = function.call_async(Ok(value)).await.map_err(|error| error.reason.clone())?;
        promise.await.map_err(|error| error.reason.clone())
    })
}
