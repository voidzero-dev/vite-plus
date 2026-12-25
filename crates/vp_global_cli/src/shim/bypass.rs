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
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use vp_shared::{ToolPathEnv, env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

use super::{dispatch::find_external_tool_on_path_in, exec};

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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Handoff {
    pid: u32,
    /// See [`call_id`].
    call: u64,
    /// The path of the tool.
    tool: String,
    /// The resolved directory of the tool, which identifies a manager to skip.
    directory: String,
    /// The entry that `VP_BYPASS` matches, if it differs from the resolved directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    path_entry: Option<String>,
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

    /// The directories to skip for `call` in the process `pid`.
    ///
    /// The same call means that the tool is a manager without a version, or that
    /// a program ran and started itself again. `came_back` tells them apart. Any
    /// other call comes from a program that ran, and searches all of PATH, because
    /// a manager can select a version for it.
    fn skipped_for(
        &self,
        pid: u32,
        call: u64,
        came_back: impl FnOnce(&Self) -> bool,
    ) -> Vec<String> {
        if self.call != call {
            return Vec::new();
        }
        let mut skipped = self.skipped.clone();
        if came_back(self) {
            skipped.push(self.directory.clone());
        } else if self.pid != pid {
            // The program can set a variable that selects a version in a skipped
            // manager. In the same process, such a manager can report a loop.
            skipped.clear();
        }
        skipped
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
        Outcome::Loop { directory, path_entry } => {
            let entry = path_entry.unwrap_or(directory);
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
    /// see [`Handoff`] for the fields.
    Loop { directory: String, path_entry: Option<String> },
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
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs());
    let mut depth = 0;
    let mut skipped = Vec::new();
    if let Some(previous) = Handoff::from_env() {
        depth = previous.depth_at(time);
        // A manager that changes the call to come back looks like a program that
        // calls the tool. Only the depth tells them apart.
        if depth >= MAX_DEPTH {
            return Outcome::Loop {
                directory: previous.directory,
                path_entry: previous.path_entry,
            };
        }
        skipped = previous.skipped_for(pid, call, |previous| {
            if tool == "node" {
                runs_the_shim(&previous.tool, cwd, &env)
            } else {
                // Only `node` can answer the question. A program behind another
                // tool rarely replaces itself with the same call.
                previous.pid == pid
            }
        });
    }

    let path = std::env::var_os("PATH").unwrap_or_default();
    let Some((system_path, entry)) = next_system_tool(tool, &path, &skipped, cwd, accept) else {
        return Outcome::NotFound { skipped };
    };
    let directory = directory_of(&system_path);
    let handoff = Handoff {
        pid,
        call,
        path_entry: entry.into_string().ok().filter(|entry| entry != &directory),
        directory,
        tool: system_path.as_path().to_string_lossy().into_owned(),
        skipped,
        depth: depth + 1,
        time,
    };
    let handoff = serde_json::to_string(&handoff).ok();
    let handoff = handoff.map(|handoff| (env_vars::VP_BYPASS_HANDOFF, handoff));
    Outcome::Ran(exec::exec_tool_with_var(&system_path, args, env, handoff))
}

/// Whether `node` is a version manager that runs the Vite+ shim in `cwd`.
///
/// The file does not show this: a manager can be a script, a link, or a copy, and
/// a script can also start a fixed Node.js. A `node` that selects a version prints
/// a path, and one that comes back prints the answer of the shim.
fn runs_the_shim(node: &str, cwd: &AbsolutePath, env: &ToolPathEnv) -> bool {
    question(node, cwd)
        .envs(env.clone().into_envs())
        .output()
        .is_ok_and(|output| is_shim_answer(&output.stdout))
}

/// The command that asks `node` for the path of its executable in `cwd`.
pub(super) fn question(node: impl AsRef<OsStr>, cwd: &AbsolutePath) -> Command {
    let mut command = Command::new(node);
    command
        .args(QUERY)
        .current_dir(cwd.as_path())
        // User preloads belong to the actual command, not to this question.
        .env_remove("NODE_OPTIONS")
        .env(env_vars::VP_SYSTEM_NODE_QUERY, "1")
        .stdin(Stdio::null());
    command
}

/// A manager can print other lines before it runs the shim.
pub(super) fn is_shim_answer(stdout: &[u8]) -> bool {
    String::from_utf8_lossy(stdout).trim().lines().last() == Some(SHIM_ANSWER)
}

/// Answer a [`QUERY`], because a version manager runs the shim. Returns `None` if
/// this run is not a part of such a question.
pub(super) fn answer_query(tool: &str, args: &[String]) -> Option<i32> {
    if !is_query(tool, args) {
        return None;
    }
    output::print_and_flush(&mut std::io::stdout(), &format!("{SHIM_ANSWER}\n"));
    Some(0)
}

/// A manager can also start other Node.js programs, which inherit the variable.
fn is_query(tool: &str, args: &[String]) -> bool {
    tool == "node" && args == QUERY && std::env::var_os(env_vars::VP_SYSTEM_NODE_QUERY).is_some()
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
///
/// Compare resolved directories for loop detection, but keep the original entry
/// for `VP_BYPASS`, which matches before relative paths and `~` are expanded.
pub(super) fn next_system_tool(
    tool: &str,
    path: &OsStr,
    skipped: &[String],
    cwd: &AbsolutePath,
    accept: impl Fn(&AbsolutePath) -> bool,
) -> Option<(AbsolutePathBuf, OsString)> {
    std::env::split_paths(path).find_map(|entry| {
        let entry = std::env::join_paths([entry]).ok()?;
        let candidate = find_external_tool_on_path_in(tool, &entry, cwd)?;
        let selected = !skipped.contains(&directory_of(&candidate)) && accept(&candidate);
        selected.then_some((candidate, entry))
    })
}

pub(super) fn directory_of(tool_path: &AbsolutePath) -> String {
    let directory = tool_path.parent().unwrap_or(tool_path);
    directory.as_path().to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handoff() -> Handoff {
        Handoff {
            pid: 1,
            call: 7,
            tool: "/manager/node".into(),
            directory: "/manager".into(),
            path_entry: None,
            skipped: vec!["/other".into()],
            depth: 5,
            time: 100,
        }
    }

    #[test]
    fn only_a_manager_that_comes_back_with_the_same_call_is_skipped() {
        for pid in [1, 2] {
            assert_eq!(handoff().skipped_for(pid, 7, |_| true), ["/other", "/manager"]);
            // A selected Node.js runs another script, as local `vpx` does.
            assert!(handoff().skipped_for(pid, 8, |_| unreachable!()).is_empty());
        }
        // A program replaced itself, or started itself again in a new process.
        assert_eq!(handoff().skipped_for(1, 7, |_| false), ["/other"]);
        assert!(handoff().skipped_for(2, 7, |_| false).is_empty());
    }

    #[test]
    fn only_the_last_line_answers_the_question() {
        assert!(is_shim_answer(b"vite-plus-shim\n"));
        assert!(is_shim_answer(b"manager: no version\r\nvite-plus-shim\r\n"));
        assert!(!is_shim_answer(b"/usr/bin/node\n"));
        assert!(!is_shim_answer(b"vite-plus-shim\n/usr/bin/node\n"));
        assert!(!is_shim_answer(b""));
    }

    #[test]
    fn only_the_question_itself_gets_an_answer() {
        let query = QUERY.map(str::to_owned);
        temp_env::with_var(env_vars::VP_SYSTEM_NODE_QUERY, Some("1"), || {
            assert!(is_query("node", &query));
            assert!(!is_query("npm", &query));
            assert!(!is_query("node", &["script.js".to_owned()]));
        });
        temp_env::with_var(env_vars::VP_SYSTEM_NODE_QUERY, None::<&str>, || {
            assert!(!is_query("node", &query));
        });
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
                skipped.push(directory_of(&found));
            }
            assert_eq!(next_system_tool("mytool", &path, &skipped, &cwd, |_| true), None);
        });
    }
}
