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

use super::{cache::now_timestamp, dispatch::external_tool_finder, exec};

/// How many tools can run below each other before the chain counts as a loop.
pub(super) const MAX_DEPTH: u32 = 50;

/// A loop starts the next tool at once. After a longer pause, the depth starts
/// again, so a server can restart itself without a limit.
const MAX_PAUSE_SECONDS: u64 = 10;

/// The arguments that ask a `node` for the path of its executable.
const QUERY: [&str; 2] = ["-p", "process.execPath"];

/// The answer of the shim to a [`QUERY`], which is not the path of a Node.js.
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

/// Skip the Vite+ shims and run the next `tool` on PATH.
pub(super) fn bypass_to_system(tool: &str, args: &[String], env: ToolPathEnv) -> i32 {
    let cwd = match current_dir() {
        Ok(cwd) => cwd,
        Err(error) => {
            eprintln!("vp: Failed to get current directory: {error}");
            return 1;
        }
    };
    match run_next_system_tool(tool, args, &cwd, env, |_| true) {
        Outcome::Ran(exit_code) => exit_code,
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

/// The result of [`run_next_system_tool`].
pub(super) enum Outcome {
    /// The exit code of the tool, or of the attempt to start it.
    Ran(i32),
    /// PATH has no other tool. The tools in the `skipped` directories came back.
    NotFound { skipped: Vec<String> },
    /// [`MAX_DEPTH`] tools run below each other. The last one is in `directory`,
    /// from the PATH entry `path_entry`.
    Loop { directory: String, path_entry: String },
}

/// Run the next `tool` on PATH that is not a Vite+ shim, and that `accept` allows.
/// On Unix, this function returns only if it cannot start the tool.
pub(super) fn run_next_system_tool(
    tool: &str,
    args: &[String],
    cwd: &AbsolutePath,
    env: ToolPathEnv,
    accept: impl Fn(&AbsolutePath) -> bool,
) -> Outcome {
    let pid = std::process::id();
    let call = call_id(tool, args, cwd);
    let time = now_timestamp();
    let mut depth = 0;
    let asked = asked_directories();
    let is_question = asked.is_some();
    let mut skipped = asked.unwrap_or_default();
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
            let came_back = match tool {
                // The asked manager is in `skipped`. Another tool that comes back
                // during the question has no version either. Do not ask it here, or
                // the questions could start each other without end.
                "node" if is_question => Some(true),
                // A manager such as Volta removes its directory from PATH before it
                // comes back, so there is no directory to skip. The answer then
                // matters only if a program can use a manager that was skipped.
                "node" if !is_on_path() && next(&for_manager) == next(&for_program) => Some(false),
                "node" => ask(&previous.tool, &for_manager, cwd, &env),
                _ => None,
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
    let handoff = serde_json::to_string(&handoff).ok();
    let handoff = handoff.map(|handoff| (env_vars::VP_BYPASS_HANDOFF, handoff));
    Outcome::Ran(exec::exec_tool_with_var(&system_path, args, env, handoff))
}

/// Ask `node` whether it is a version manager that runs the Vite+ shim in `cwd`.
/// Returns `None` without an answer. See [`question`] for `asked`.
///
/// The file does not show this: a manager can be a script, a link, or a copy, and
/// a script can also start a fixed Node.js.
fn ask(node: &str, asked: &[String], cwd: &AbsolutePath, env: &ToolPathEnv) -> Option<bool> {
    let mut question = question(node, asked, cwd);
    let output = question.envs(env.clone().into_envs()).stderr(Stdio::null()).output();
    match read_answer(&output.ok()?) {
        Answer::Shim => Some(true),
        Answer::Node(_) => Some(false),
        Answer::Failed(_) => None,
    }
}

/// The command that asks `node` for the path of its executable in `cwd`. `asked`
/// contains its directory, see [`asked_directories`].
pub(super) fn question(node: impl AsRef<OsStr>, asked: &[String], cwd: &AbsolutePath) -> Command {
    let mut command = Command::new(node);
    command
        .args(QUERY)
        .current_dir(cwd.as_path())
        // User preloads belong to the actual command, not to this question.
        .env_remove("NODE_OPTIONS")
        .env(env_vars::VP_SYSTEM_NODE_QUERY, serde_json::to_string(asked).unwrap_or_default())
        .stdin(Stdio::null());
    command
}

/// The answer of a `node` to a [`question`].
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Answer {
    /// It runs the Node.js at this path.
    Node(AbsolutePathBuf),
    /// It is a version manager that runs the shim.
    Shim,
    /// It gave no answer, for this reason.
    Failed(String),
}

pub(super) fn read_answer(output: &Output) -> Answer {
    // A manager can print other lines.
    let stdout = String::from_utf8_lossy(&output.stdout);
    let last_line = stdout.trim().lines().last().unwrap_or_default();
    let success = output.status.success();
    if success && let Some(node) = AbsolutePathBuf::new(last_line.into()) {
        return Answer::Node(node);
    }
    if stdout.lines().any(|line| line == SHIM_ANSWER) {
        return Answer::Shim;
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Answer::Failed(match stderr.trim() {
        _ if success => format!("it reports the invalid path '{last_line}'"),
        "" => output.status.to_string(),
        stderr => stderr.to_owned(),
    })
}

/// The directories to skip if this process is a part of a question. They contain
/// the manager that is asked, which can run the shim for other commands too.
pub(super) fn asked_directories() -> Option<Vec<String>> {
    let asked = std::env::var(env_vars::VP_SYSTEM_NODE_QUERY).ok()?;
    Some(serde_json::from_str(&asked).unwrap_or_default())
}

/// Answer a [`QUERY`], because a version manager runs the shim. Returns `None` if
/// this run is not such a question.
pub(super) fn answer_query(tool: &str, args: &[String]) -> Option<i32> {
    if !is_query(tool, args) || asked_directories().is_none() {
        return None;
    }
    // The manager can leave an unfinished line.
    output::print_and_flush(&mut std::io::stdout(), &format!("\n{SHIM_ANSWER}\n"));
    Some(0)
}

/// A manager can add options to the question, also with a value, as `-r hook.js`.
fn is_query(tool: &str, args: &[String]) -> bool {
    tool == "node"
        && args.first().is_some_and(|arg| arg.starts_with('-'))
        && args.windows(2).any(|pair| pair == QUERY)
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

    #[test]
    fn an_answer_is_a_path_the_reply_of_the_shim_or_an_error() {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;

        let failure = std::process::ExitStatus::from_raw(256);
        let answer = |success: bool, stdout: &str, stderr: &str| {
            let status = if success { std::process::ExitStatus::from_raw(0) } else { failure };
            read_answer(&Output { status, stdout: stdout.into(), stderr: stderr.into() })
        };
        let node = AbsolutePathBuf::new(std::env::temp_dir().join("node")).unwrap();
        let path = node.as_path().display();
        assert_eq!(answer(true, &format!("{path}\n"), ""), Answer::Node(node.clone()));
        assert_eq!(
            answer(true, &format!("using node 22\n{path}\n"), ""),
            Answer::Node(node.clone())
        );

        for (success, stdout) in [
            (true, "\nvite-plus-shim\n"),
            (true, "using system node: \r\nvite-plus-shim\r\n\x1b[0m"),
            (false, "\nvite-plus-shim\n"),
        ] {
            assert_eq!(answer(success, stdout, ""), Answer::Shim, "{stdout:?}");
        }

        for (success, stdout, stderr, error) in [
            (true, "", "", "it reports the invalid path ''".to_owned()),
            (true, "using node 22\n", "", "it reports the invalid path 'using node 22'".to_owned()),
            (false, "", "node 23 is not installed\n", "node 23 is not installed".to_owned()),
            (false, &format!("{path}\n"), "", failure.to_string()),
            (false, "", "", failure.to_string()),
        ] {
            assert_eq!(answer(success, stdout, stderr), Answer::Failed(error), "{stdout:?}");
        }
    }

    #[test]
    fn a_question_can_have_more_options() {
        let is_query = |tool, args: &[&str]| {
            is_query(tool, &args.iter().map(|&a| a.into()).collect::<Vec<_>>())
        };
        assert!(is_query("node", &QUERY));
        assert!(is_query("node", &["--no-warnings", "-p", "process.execPath", "--verbose"]));
        assert!(is_query("node", &["-r", "hook.js", "-p", "process.execPath"]));
        // A manager can pass the arguments to its own script.
        assert!(!is_query("node", &["select.js", "-p", "process.execPath"]));
        assert!(!is_query("node", &["-p"]));
        assert!(!is_query("npm", &QUERY));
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
