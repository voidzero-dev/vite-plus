//! Run a system tool instead of a managed one, under `VP_BYPASS` or for
//! `vp env default system`.
//!
//! The next `node` on PATH can be the shim of another version manager, such as
//! mise. When that manager has no version for the directory, it runs the next
//! `node` on PATH, which can be the Vite+ shim that started it. Each run
//! therefore leaves a [`Handoff`] in the environment for the next shim.

use std::{
    ffi::{OsStr, OsString},
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
    process::{Command, Output, Stdio},
};

use serde::{Deserialize, Serialize};
use vp_shared::{ToolPathEnv, env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

use super::{cache::now_timestamp, dispatch::external_tool_finder, exec, is_core_shim_tool};

/// How many tools can run below each other before the chain counts as a loop.
pub(super) const MAX_DEPTH: u32 = 50;

/// A loop starts the next tool at once. After a longer pause, the depth starts
/// again, so a server can restart itself without a limit.
const MAX_PAUSE_SECONDS: u64 = 10;

/// The argument that asks a tool for its version.
const VERSION_QUERY: [&str; 1] = ["--version"];

/// The arguments that ask a `node` for the path of its executable.
const EXECUTABLE_QUERY: [&str; 2] = ["-p", "process.execPath"];

/// The answer of the shim to both questions, which is no version and no path.
const SHIM_ANSWER: &str = "vite-plus-shim";

/// The system tool that the previous shim ran.
#[derive(Serialize, Deserialize)]
struct Handoff {
    pid: u32,
    /// See [`call_id`].
    call: u64,
    /// The path of the tool.
    tool: String,
    /// The PATH entry of the tool, which `VP_BYPASS` matches.
    path_entry: String,
    /// Directories that the shim skipped, because their tool came back to it.
    skipped: Vec<String>,
    depth: u32,
    /// Seconds since the Unix epoch.
    time: u64,
}

impl Handoff {
    fn from_env() -> Option<Self> {
        serde_json::from_str(&std::env::var(env_vars::VP_BYPASS_HANDOFF).ok()?).ok()
    }

    /// The resolved directory of the tool, which identifies a manager to skip.
    fn directory(&self) -> String {
        directory_of(Path::new(&self.tool))
    }

    /// The directories to skip if the same call comes back in the process `pid`:
    /// the first list if the tool is a manager without a version, the second list
    /// if a program ran and started itself again.
    fn skipped_after(&self, pid: u32) -> (Vec<String>, Vec<String>) {
        let mut for_manager = self.skipped.clone();
        for_manager.push(self.directory());
        // The program can set a variable that selects a version in a skipped
        // manager. In the same process, such a manager can report a loop.
        let for_program = if self.pid == pid { self.skipped.clone() } else { Vec::new() };
        (for_manager, for_program)
    }

    fn depth_at(&self, time: u64) -> u32 {
        if time.saturating_sub(self.time) > MAX_PAUSE_SECONDS { 0 } else { self.depth }
    }
}

/// The question that a shim asks a tool, for the shims that the tool runs.
#[derive(Serialize, Deserialize)]
struct Question {
    /// The name of the asked tool.
    tool: String,
    /// The arguments that the shim answers. A manager can run other commands to
    /// select a version.
    query: Vec<String>,
    /// The directories to skip for this tool. They contain the asked manager,
    /// which can run the shim for other commands too.
    skipped: Vec<String>,
}

impl Question {
    fn from_env() -> Option<Self> {
        serde_json::from_str(&std::env::var(env_vars::VP_SYSTEM_TOOL_QUERY).ok()?).ok()
    }

    fn new(tool: &str, query: &[&str], skipped: &[String]) -> Self {
        let query = query.iter().map(|&arg| arg.into()).collect();
        Self { tool: tool.into(), query, skipped: skipped.to_vec() }
    }

    /// The command that asks the tool at `path` in `cwd`.
    fn command(&self, path: impl AsRef<OsStr>, cwd: &AbsolutePath) -> Command {
        let mut command = Command::new(path);
        command
            .args(&self.query)
            .current_dir(cwd.as_path())
            // User preloads belong to the actual command, not to this question.
            .env_remove("NODE_OPTIONS")
            .env(env_vars::VP_SYSTEM_TOOL_QUERY, serde_json::to_string(self).unwrap_or_default())
            .stdin(Stdio::null());
        command
    }
}

/// Skip the Vite+ shims and run the next `tool` on PATH.
pub(super) fn bypass_to_system(tool: &str, args: &[String], env: ToolPathEnv) -> i32 {
    let cwd = match current_dir() {
        Ok(cwd) => cwd,
        Err(error) => {
            eprintln!("vp: Failed to get current directory: {error}");
            return 1;
        }
    };
    match select_next_tool(tool, args, &cwd, &env, |_| true) {
        Outcome::Found(tool) => tool.run(args, env),
        Outcome::NotFound { skipped } => {
            eprintln!("vp: VP_BYPASS is set but no system '{tool}' found in PATH");
            for directory in &skipped {
                eprintln!("vp: Skipped {directory}: its '{tool}' runs the Vite+ shim again");
            }
            1
        }
        Outcome::Loop { path_entry, .. } => {
            eprintln!(
                "vp: VP_BYPASS stopped after {MAX_DEPTH} nested tools, because a version manager can run the Vite+ shim in a loop"
            );
            if path_entry.is_empty() {
                eprintln!("vp: Set VP_BYPASS to an empty string to skip the empty PATH entry");
            } else {
                eprintln!(
                    "vp: If {path_entry} belongs to a version manager, add it to VP_BYPASS to skip it"
                );
            }
            1
        }
    }
}

/// The result of [`select_next_tool`].
pub(super) enum Outcome {
    Found(NextTool),
    /// PATH has no other tool. The tools in the `skipped` directories came back.
    NotFound {
        skipped: Vec<String>,
    },
    /// [`MAX_DEPTH`] tools run below each other. The last one is in `directory`,
    /// from the PATH entry `path_entry`.
    Loop {
        directory: String,
        path_entry: String,
    },
}

/// The tool to run, and the [`Handoff`] for the next shim.
pub(super) struct NextTool {
    path: AbsolutePathBuf,
    handoff: Option<String>,
}

impl NextTool {
    /// Run the tool and return its exit code. On Unix, this function returns only if
    /// it cannot start the tool.
    pub(super) fn run(self, args: &[String], env: ToolPathEnv) -> i32 {
        let handoff = self.handoff.map(|handoff| (env_vars::VP_BYPASS_HANDOFF, handoff));
        exec::exec_tool_with_var(&self.path, args, env, handoff)
    }
}

/// Select the next `tool` on PATH that is not a Vite+ shim, and that `accept` allows.
pub(super) fn select_next_tool(
    tool: &str,
    args: &[String],
    cwd: &AbsolutePath,
    env: &ToolPathEnv,
    accept: impl Fn(&AbsolutePath) -> bool,
) -> Outcome {
    let pid = std::process::id();
    let call = call_id(tool, args, cwd);
    let time = now_timestamp();
    let mut depth = 0;
    let mut skipped = asked_directories(tool);
    let path = std::env::var_os("PATH").unwrap_or_default();
    let next = |skipped: &[String]| next_system_tool(tool, &path, skipped, cwd, &accept);
    if let Some(previous) = Handoff::from_env() {
        depth = previous.depth_at(time);
        // A manager that changes the call to come back looks like a program that
        // calls the tool. Only the depth tells them apart.
        if depth >= MAX_DEPTH {
            return Outcome::Loop {
                directory: previous.directory(),
                path_entry: previous.path_entry,
            };
        }
        // The same call means that the tool is a manager without a version, or that
        // a program ran and started itself again. Any other call comes from a
        // program that ran, and searches all of PATH, because a manager can select a
        // version for it.
        if previous.call == call {
            let (for_manager, for_program) = previous.skipped_after(pid);
            let directory = previous.directory();
            let is_on_path = || {
                system_tools(tool, &path, cwd)
                    .any(|(tool, _)| directory_of(tool.as_path()) == directory)
            };
            let came_back = if is_question() {
                // A tool that comes back during a question has no version either. Do
                // not ask it here, or the questions could start each other without
                // end.
                Some(true)
            } else if !is_on_path() && next(&for_manager) == next(&for_program) {
                // A manager such as Volta removes its directory from PATH before it
                // comes back, so there is no directory to skip. The answer then
                // matters only if a program can use a manager that was skipped.
                Some(false)
            } else if is_core_shim_tool(tool) {
                let question = Question::new(tool, &VERSION_QUERY, &for_manager);
                ask(&previous.tool, &question, cwd, env)
            } else {
                // The binary of a package can ignore `--version` and do its work.
                None
            };
            // Without an answer, a manager that uses `exec` is more likely than a
            // program that replaces itself with the same call.
            let came_back = came_back.unwrap_or(previous.pid == pid);
            skipped.extend(if came_back { for_manager } else { for_program });
        }
    }

    let Some((system_path, entry)) = next(&skipped) else {
        return Outcome::NotFound { skipped };
    };
    let handoff = Handoff {
        pid,
        call,
        tool: system_path.as_path().to_string_lossy().into_owned(),
        path_entry: entry.to_string_lossy().into_owned(),
        skipped,
        depth: depth + 1,
        time,
    };
    Outcome::Found(NextTool { path: system_path, handoff: serde_json::to_string(&handoff).ok() })
}

/// Ask the tool at `path` whether it is a version manager that runs the Vite+ shim
/// in `cwd`. See [`came_back`] for the result.
///
/// The file does not show this: a manager can be a script, a link, or a copy, and
/// a script can also start a fixed version.
fn ask(path: &str, question: &Question, cwd: &AbsolutePath, env: &ToolPathEnv) -> Option<bool> {
    let mut command = question.command(path, cwd);
    let output = command.envs(env.clone().into_envs()).stderr(Stdio::null()).output();
    came_back(&output.ok()?)
}

/// Read the output of a tool that ran a [`VERSION_QUERY`]: `Some(true)` if it ran
/// the shim, `Some(false)` if it printed a version, `None` if it gave no answer.
/// `pnpx`, for example, has no version.
fn came_back(output: &Output) -> Option<bool> {
    let stdout = String::from_utf8_lossy(&output.stdout);
    if is_shim_answer(&stdout) {
        return Some(true);
    }
    let last_line = last_line(&stdout);
    let version = last_line.strip_prefix('v').unwrap_or(last_line);
    (output.status.success() && version.starts_with(|c: char| c.is_ascii_digit())).then_some(false)
}

/// The command that asks `node` for the path of its executable in `cwd`. See
/// [`read_executable`] for the answer. `skipped` contains its directory, see
/// [`Question`].
pub(super) fn executable_question(
    node: &AbsolutePath,
    skipped: &[String],
    cwd: &AbsolutePath,
) -> Command {
    Question::new("node", &EXECUTABLE_QUERY, skipped).command(node.as_path(), cwd)
}

/// Ask the `node` from an [`Answer::Node`] for its version. A wrapper can report its
/// own path, and run the shim for other commands.
pub(super) fn ask_version(node: &AbsolutePath, cwd: &AbsolutePath) -> Option<String> {
    let skipped = [directory_of(node.as_path())];
    let mut command = Question::new("node", &VERSION_QUERY, &skipped).command(node.as_path(), cwd);
    let output = command.output().ok()?;
    let is_version = came_back(&output) == Some(false);
    let stdout = String::from_utf8_lossy(&output.stdout);
    is_version.then(|| last_line(&stdout).trim_start_matches('v').to_owned())
}

/// The answer of a `node` to [`executable_question`].
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Answer {
    /// It runs the Node.js at this path.
    Node(AbsolutePathBuf),
    /// It is a version manager that runs the shim.
    Shim,
    /// It gave no answer, for this reason.
    Failed(String),
}

pub(super) fn read_executable(output: &Output) -> Answer {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let last_line = last_line(&stdout);
    let success = output.status.success();
    if is_shim_answer(&stdout) {
        return Answer::Shim;
    }
    if success && let Some(node) = AbsolutePathBuf::new(last_line.into()) {
        return Answer::Node(node);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Answer::Failed(match stderr.trim() {
        _ if success => format!("it reports the invalid path '{last_line}'"),
        "" => output.status.to_string(),
        stderr => stderr.to_owned(),
    })
}

/// The line with the answer of a tool. A manager can print other lines before it.
fn last_line(stdout: &str) -> &str {
    stdout.trim().lines().last().unwrap_or_default()
}

/// A manager can also print other lines after the answer of the shim.
fn is_shim_answer(stdout: &str) -> bool {
    stdout.lines().any(|line| line == SHIM_ANSWER)
}

/// Whether this process is a part of a question to a tool.
pub(super) fn is_question() -> bool {
    Question::from_env().is_some()
}

/// The directories to skip for `tool` if this process is a part of a question.
/// Another tool can be in the same directory, as the `node` that an asked `npm`
/// needs.
pub(super) fn asked_directories(tool: &str) -> Vec<String> {
    let question = Question::from_env().filter(|question| question.tool == tool);
    question.map(|question| question.skipped).unwrap_or_default()
}

/// Answer a question to `tool`, because a version manager runs the shim. Returns
/// `None` if this run is no question.
pub(super) fn answer_query(tool: &str, args: &[String]) -> Option<i32> {
    let question = Question::from_env()?;
    if question.tool != tool || !is_query(args, &question.query) {
        return None;
    }
    // The manager can leave an unfinished line.
    output::print_and_flush(&mut std::io::stdout(), &format!("\n{SHIM_ANSWER}\n"));
    Some(0)
}

/// A manager can add options to the question, also with a value, as `-r hook.js`.
fn is_query(args: &[String], query: &[String]) -> bool {
    args.first().is_some_and(|arg| arg.starts_with('-'))
        && args.windows(query.len()).any(|part| part == query)
}

/// Identify a call. The arguments can carry tokens, so the environment gets
/// only a hash.
fn call_id(tool: &str, args: &[String], cwd: &AbsolutePath) -> u64 {
    let mut hasher = DefaultHasher::new();
    (tool, args, cwd.as_path()).hash(&mut hasher);
    hasher.finish()
}

/// The first external tool outside `skipped` that `accept` allows, and the PATH
/// entry that supplied it.
pub(super) fn next_system_tool(
    tool: &str,
    path: &OsStr,
    skipped: &[String],
    cwd: &AbsolutePath,
    accept: impl Fn(&AbsolutePath) -> bool,
) -> Option<(AbsolutePathBuf, OsString)> {
    system_tools(tool, path, cwd)
        .find(|(tool, _)| !skipped.contains(&directory_of(tool.as_path())) && accept(tool))
}

/// The external tools on PATH, each with the PATH entry that supplied it.
///
/// Compare resolved directories for loop detection, but keep the original entry
/// for `VP_BYPASS`, which matches before relative paths and `~` are expanded.
fn system_tools(
    tool: &str,
    path: &OsStr,
    cwd: &AbsolutePath,
) -> impl Iterator<Item = (AbsolutePathBuf, OsString)> {
    let find = external_tool_finder(tool, cwd);
    std::env::split_paths(path).filter_map(move |entry| {
        let entry = std::env::join_paths([entry]).ok()?;
        Some((find(&entry)?, entry))
    })
}

pub(super) fn directory_of(tool: &Path) -> String {
    tool.parent().unwrap_or(tool).to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handoff() -> Handoff {
        Handoff {
            pid: 1,
            call: 7,
            tool: "/manager/node".into(),
            path_entry: "/manager".into(),
            skipped: vec!["/other".into()],
            depth: 5,
            time: 100,
        }
    }

    #[test]
    fn only_a_manager_that_comes_back_is_skipped() {
        for (pid, for_program) in [
            // A program replaced itself.
            (1, vec!["/other".to_owned()]),
            // A program started itself again in a new process.
            (2, Vec::new()),
        ] {
            let for_manager = vec!["/other".to_owned(), "/manager".to_owned()];
            assert_eq!(handoff().skipped_after(pid), (for_manager, for_program));
        }
    }

    fn output(success: bool, stdout: &str, stderr: &str) -> Output {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;

        let status = std::process::ExitStatus::from_raw(if success { 0 } else { 256 });
        Output { status, stdout: stdout.into(), stderr: stderr.into() }
    }

    #[test]
    fn a_tool_that_prints_a_version_did_not_come_back() {
        for (success, stdout, expected) in [
            (true, "\nvite-plus-shim\n", Some(true)),
            (true, "using system node: \r\nvite-plus-shim\r\n\x1b[0m", Some(true)),
            (true, "\nvite-plus-shim\n12 ms\n", Some(true)),
            (false, "\nvite-plus-shim\n", Some(true)),
            (true, "v22.21.0\n", Some(false)),
            (true, "11.6.2\r\n", Some(false)),
            (true, "using node 22\nv22.21.0\n", Some(false)),
            (false, "v22.21.0\n", None),
            (false, "", None),
            (true, "using node 22\n", None),
        ] {
            assert_eq!(came_back(&output(success, stdout, "")), expected, "{stdout:?}");
        }
    }

    #[test]
    fn an_executable_is_a_path_the_reply_of_the_shim_or_an_error() {
        let read =
            |success, stdout: &str, stderr: &str| read_executable(&output(success, stdout, stderr));
        let node = AbsolutePathBuf::new(std::env::temp_dir().join("node")).unwrap();
        let path = node.as_path().display();
        assert_eq!(read(true, &format!("{path}\n"), ""), Answer::Node(node.clone()));
        assert_eq!(read(true, &format!("using node 22\n{path}\n"), ""), Answer::Node(node.clone()));

        for (success, stdout) in [
            (true, "\nvite-plus-shim\n"),
            (true, "using system node: \r\nvite-plus-shim\r\n\x1b[0m"),
            (false, "\nvite-plus-shim\n"),
        ] {
            assert_eq!(read(success, stdout, ""), Answer::Shim, "{stdout:?}");
        }

        let failure = output(false, "", "").status.to_string();
        for (success, stdout, stderr, error) in [
            (true, "", "", "it reports the invalid path ''"),
            (true, "using node 22\n", "", "it reports the invalid path 'using node 22'"),
            (false, "", "node 23 is not installed\n", "node 23 is not installed"),
            (false, &format!("{path}\n"), "", &failure),
            (false, "", "", &failure),
        ] {
            assert_eq!(read(success, stdout, stderr), Answer::Failed(error.into()), "{stdout:?}");
        }
    }

    #[test]
    fn a_question_can_have_more_options() {
        let strings = |args: &[&str]| args.iter().map(|&arg| arg.into()).collect::<Vec<_>>();
        let is_query = |args: &[&str], query: &[&str]| is_query(&strings(args), &strings(query));
        for args in [
            &["--version"][..],
            &["--no-warnings", "--version", "--verbose"],
            &["-r", "hook.js", "--version"],
        ] {
            assert!(is_query(args, &VERSION_QUERY), "{args:?}");
            assert!(!is_query(args, &EXECUTABLE_QUERY), "{args:?}");
        }
        assert!(is_query(&["-p", "process.execPath"], &EXECUTABLE_QUERY));
        assert!(!is_query(&["-p", "process.version"], &EXECUTABLE_QUERY));
        // A manager can pass the arguments to its own script.
        assert!(!is_query(&["select.js", "--version"], &VERSION_QUERY));
    }

    #[test]
    fn depth_restarts_after_a_pause() {
        assert_eq!(handoff().depth_at(100 + MAX_PAUSE_SECONDS), 5);
        assert_eq!(handoff().depth_at(101 + MAX_PAUSE_SECONDS), 0);
        // The clock can go back.
        assert_eq!(handoff().depth_at(0), 5);
    }

    #[test]
    fn a_call_depends_on_tool_arguments_and_directory() {
        let root = AbsolutePathBuf::new(std::env::temp_dir()).unwrap();
        let args = ["-v".to_owned()];
        let call = call_id("node", &args, &root);
        assert_eq!(call, call_id("node", &args, &root));
        assert_ne!(call, call_id("npm", &args, &root));
        assert_ne!(call, call_id("node", &[], &root));
        assert_ne!(call, call_id("node", &args, &root.join("project")));
    }

    fn write_tool(directory: &AbsolutePath) {
        std::fs::create_dir_all(directory).unwrap();
        let tool = directory.join(if cfg!(windows) { "mytool.exe" } else { "mytool" });
        std::fs::write(&tool, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn next_system_tool_skips_relative_path_entries() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().canonicalize().unwrap()).unwrap();
        let path = std::env::join_paths(["manager", "system"]).unwrap();
        temp_env::with_vars([(env_vars::VP_BYPASS, Some("1"))], || {
            let mut skipped = Vec::new();
            for directory in ["manager", "system"] {
                write_tool(&cwd.join(directory));
            }
            for directory in ["manager", "system"] {
                let (found, entry) =
                    next_system_tool("mytool", &path, &skipped, &cwd, |_| true).unwrap();
                assert_eq!(entry, directory);
                assert_eq!(found.parent(), Some(cwd.join(directory).as_absolute_path()));
                skipped.push(directory_of(found.as_path()));
            }
            assert_eq!(next_system_tool("mytool", &path, &skipped, &cwd, |_| true), None);
        });
    }
}
