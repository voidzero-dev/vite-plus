//! Run a system tool under `VP_BYPASS`.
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
const MAX_DEPTH: u32 = 50;

/// A loop starts the next tool at once. After a longer pause, the depth starts
/// again, so a server can restart itself without a limit.
const MAX_PAUSE_SECONDS: u64 = 10;

/// The arguments that ask a tool for its version. The second flag marks the
/// question, because a manager can run `node --version` to select a version.
const QUERY: [&str; 2] = ["--version", "--version"];

/// The answer of the shim to a [`QUERY`], which is not a version.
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
    /// The directories to skip for this tool. They contain the asked manager,
    /// which can run the shim for other commands too.
    skipped: Vec<String>,
}

impl Question {
    fn from_env() -> Option<Self> {
        serde_json::from_str(&std::env::var(env_vars::VP_SYSTEM_TOOL_QUERY).ok()?).ok()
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
    let pid = std::process::id();
    let call = call_id(tool, args, &cwd);
    let time = now_timestamp();
    let mut depth = 0;
    let question = Question::from_env();
    let is_question = question.is_some();
    // Another tool can be in the same directory, as the `node` that an asked `npm`
    // needs.
    let question = question.filter(|question| question.tool == tool);
    let mut skipped = question.map(|question| question.skipped).unwrap_or_default();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let next = |skipped: &[String]| next_system_tool(tool, &path, skipped, &cwd);
    if let Some(previous) = Handoff::from_env() {
        depth = previous.depth_at(time);
        // A manager that changes the call to come back looks like a program that
        // calls the tool. Only the depth tells them apart.
        if depth >= MAX_DEPTH {
            let entry = previous.path_entry;
            eprintln!(
                "vp: VP_BYPASS stopped after {MAX_DEPTH} nested tools, because a version manager can run the Vite+ shim in a loop"
            );
            if entry.is_empty() {
                eprintln!("vp: Set VP_BYPASS to an empty string to skip the empty PATH entry");
            } else {
                eprintln!(
                    "vp: If {entry} belongs to a version manager, add it to VP_BYPASS to skip it"
                );
            }
            return 1;
        }
        // The same call means that the tool is a manager without a version, or that
        // a program ran and started itself again. Any other call comes from a
        // program that ran, and searches all of PATH, because a manager can select a
        // version for it.
        if previous.call == call {
            let (for_manager, for_program) = previous.skipped_after(pid);
            let directory = previous.directory();
            let is_on_path = || {
                system_tools(tool, &path, &cwd)
                    .any(|(tool, _)| directory_of(tool.as_path()) == directory)
            };
            let came_back = if is_question {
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
                let question = Question { tool: tool.into(), skipped: for_manager.clone() };
                ask(&previous.tool, &question, &cwd, &env)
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
        eprintln!("vp: VP_BYPASS is set but no system '{tool}' found in PATH");
        for directory in &skipped {
            eprintln!("vp: Skipped {directory}: its '{tool}' runs the Vite+ shim again");
        }
        return 1;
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
    exec::exec_tool_with_var(&system_path, args, env, handoff)
}

/// Ask the tool at `path` whether it is a version manager that runs the Vite+ shim
/// in `cwd`. See [`came_back`] for the result.
///
/// The file does not show this: a manager can be a script, a link, or a copy, and
/// a script can also start a fixed version.
fn ask(path: &str, question: &Question, cwd: &AbsolutePath, env: &ToolPathEnv) -> Option<bool> {
    let output = Command::new(path)
        .args(QUERY)
        .current_dir(cwd.as_path())
        .envs(env.clone().into_envs())
        // User preloads belong to the actual command, not to this question.
        .env_remove("NODE_OPTIONS")
        .env(env_vars::VP_SYSTEM_TOOL_QUERY, serde_json::to_string(question).ok()?)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output();
    came_back(&output.ok()?)
}

/// Read the output of a tool that ran a [`QUERY`]: `Some(true)` if it ran the
/// shim, `Some(false)` if it printed a version, `None` if it gave no answer. Yarn 4,
/// for example, rejects the second flag.
fn came_back(output: &Output) -> Option<bool> {
    // A manager can print other lines before and after the answer.
    let stdout = String::from_utf8_lossy(&output.stdout);
    if stdout.lines().any(|line| line == SHIM_ANSWER) {
        return Some(true);
    }
    let last_line = stdout.trim().lines().last()?;
    let version = last_line.strip_prefix('v').unwrap_or(last_line);
    (output.status.success() && version.starts_with(|c: char| c.is_ascii_digit())).then_some(false)
}

/// Answer a [`QUERY`] for `tool`, because a version manager runs the shim. Returns
/// `None` if this run is not such a question.
pub(super) fn answer_query(tool: &str, args: &[String]) -> Option<i32> {
    if !is_query(args) || Question::from_env()?.tool != tool {
        return None;
    }
    // The manager can leave an unfinished line.
    output::print_and_flush(&mut std::io::stdout(), &format!("\n{SHIM_ANSWER}\n"));
    Some(0)
}

/// A manager can add options to the question, also with a value, as `-r hook.js`.
fn is_query(args: &[String]) -> bool {
    args.first().is_some_and(|arg| arg.starts_with('-'))
        && args.windows(2).any(|pair| pair == QUERY)
}

/// Identify a call. The arguments can carry tokens, so the environment gets
/// only a hash.
fn call_id(tool: &str, args: &[String], cwd: &AbsolutePath) -> u64 {
    let mut hasher = DefaultHasher::new();
    (tool, args, cwd.as_path()).hash(&mut hasher);
    hasher.finish()
}

/// The first external tool outside `skipped` and the PATH entry that supplied it.
fn next_system_tool(
    tool: &str,
    path: &OsStr,
    skipped: &[String],
    cwd: &AbsolutePath,
) -> Option<(AbsolutePathBuf, OsString)> {
    system_tools(tool, path, cwd).find(|(tool, _)| !skipped.contains(&directory_of(tool.as_path())))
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

fn directory_of(tool: &Path) -> String {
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
    fn an_answer_is_the_reply_of_the_shim_or_a_version() {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;

        let output = |success: bool, stdout: &str| Output {
            status: std::process::ExitStatus::from_raw(if success { 0 } else { 256 }),
            stdout: stdout.into(),
            stderr: Vec::new(),
        };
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
            assert_eq!(came_back(&output(success, stdout)), expected, "{stdout:?}");
        }
    }

    #[test]
    fn a_question_can_have_more_options() {
        let is_query =
            |args: &[&str]| is_query(&args.iter().map(|&a| a.into()).collect::<Vec<_>>());
        assert!(is_query(&QUERY));
        assert!(is_query(&["--no-warnings", "--version", "--version", "--verbose"]));
        assert!(is_query(&["-r", "hook.js", "--version", "--version"]));
        // A manager can pass the arguments to its own script.
        assert!(!is_query(&["select.js", "--version", "--version"]));
        // A manager can run this itself.
        assert!(!is_query(&["--version"]));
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
                let (found, entry) = next_system_tool("mytool", &path, &skipped, &cwd).unwrap();
                assert_eq!(entry, directory);
                assert_eq!(found.parent(), Some(cwd.join(directory).as_absolute_path()));
                skipped.push(directory_of(found.as_path()));
            }
            assert_eq!(next_system_tool("mytool", &path, &skipped, &cwd), None);
        });
    }
}
