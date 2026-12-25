//! Run a system tool instead of a managed one, under `VP_BYPASS` or for
//! `vp env default system`.
//!
//! The next `node` on PATH can be the shim of another version manager, such as
//! mise. When that manager has no version for the directory, it runs the next
//! `node` on PATH, which can be the Vite+ shim that started it. Each run
//! therefore leaves a [`Handoff`] in the environment for the next shim.

use std::{
    ffi::{OsStr, OsString},
    fs::File,
    hash::{DefaultHasher, Hash, Hasher},
    io::Read,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use vp_shared::{ToolPathEnv, env_vars};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

use super::{dispatch::find_external_tool_on_path_in, exec};

/// How many tools can run below each other before the chain counts as a loop.
pub(super) const MAX_DEPTH: u32 = 50;

/// A loop starts the next tool at once. After a longer pause, the depth starts
/// again, so a server can restart itself without a limit.
const MAX_PAUSE_SECONDS: u64 = 10;

/// The system tool that the previous shim ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Handoff {
    pid: u32,
    /// See [`call_id`].
    call: u64,
    /// The resolved directory used to detect a manager that came back.
    directory: String,
    /// The entry that `VP_BYPASS` matches, if it differs from the resolved directory.
    #[serde(skip_serializing_if = "Option::is_none")]
    path_entry: Option<String>,
    /// See [`is_node_executable`].
    is_node: bool,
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

    /// The directories to skip in the process `pid`.
    ///
    /// The same call in the same process means that the tool was a manager that
    /// came back with `exec`, or a Node.js program that replaced itself. Any
    /// other call searches all of PATH: it comes from a program that ran, and a
    /// manager can select a version for it.
    fn skipped_for(&self, pid: u32, call: u64) -> Vec<String> {
        if self.pid != pid || self.call != call {
            return Vec::new();
        }
        let mut skipped = self.skipped.clone();
        if !self.is_node {
            skipped.push(self.directory.clone());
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
    match run_next_system_tool(tool, args, &cwd, env, Vec::new(), |_| true) {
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

/// Run the next `tool` on PATH that is not a Vite+ shim, not in a `skipped`
/// directory, and that `accept` allows. On Unix, this function returns only if
/// it cannot start the tool.
pub(super) fn run_next_system_tool(
    tool: &str,
    args: &[String],
    cwd: &AbsolutePath,
    env: ToolPathEnv,
    mut skipped: Vec<String>,
    accept: impl Fn(&AbsolutePath) -> bool,
) -> Outcome {
    let pid = std::process::id();
    let call = call_id(tool, args, cwd);
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs());
    let mut depth = 0;
    if let Some(previous) = Handoff::from_env() {
        depth = previous.depth_at(time);
        skipped.extend(previous.skipped_for(pid, call));
        // A manager that starts a new process to come back looks like a program
        // that calls the tool. Only the depth tells them apart.
        if depth >= MAX_DEPTH {
            return Outcome::Loop {
                directory: previous.directory,
                path_entry: previous.path_entry,
            };
        }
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
        is_node: is_node_executable(&system_path),
        skipped,
        depth: depth + 1,
        time,
    };
    let handoff = serde_json::to_string(&handoff).ok();
    let handoff = handoff.map(|handoff| (env_vars::VP_BYPASS_HANDOFF, handoff));
    Outcome::Ran(exec::exec_tool_with_var(&system_path, args, env, handoff))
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

/// Whether `path` is Node.js itself. The shim of a manager is a script or a link
/// to an executable with another name. proto copies its executable to each shim,
/// and has a `registry.json` beside them. Linux distributions can link `node` to
/// a name with a version, such as `node-22`.
pub(super) fn is_node_executable(path: &AbsolutePath) -> bool {
    let Ok(target) = path.as_path().canonicalize() else {
        return false;
    };
    let version = target
        .file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("node"))
        .map(|version| version.trim_start_matches('-'));
    let mut start = [0; 2];
    version.is_some_and(|version| version.chars().all(|c| c.is_ascii_digit() || c == '.'))
        && !target.with_file_name("registry.json").is_file()
        && File::open(&target).and_then(|mut file| file.read_exact(&mut start)).is_ok()
        && start != *b"#!"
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
            directory: "/manager".into(),
            path_entry: None,
            is_node: false,
            skipped: vec!["/other".into()],
            depth: 5,
            time: 100,
        }
    }

    #[test]
    fn only_the_same_call_in_the_same_process_skips_a_manager() {
        assert_eq!(handoff().skipped_for(1, 7), ["/other", "/manager"]);
        // A selected Node.js replaced itself with another script, as local `vpx` does.
        assert!(handoff().skipped_for(1, 8).is_empty());
        // A program started itself again with the same arguments.
        assert!(handoff().skipped_for(2, 7).is_empty());
        // A Node.js program replaced itself with the same arguments.
        let handoff = Handoff { is_node: true, ..handoff() };
        assert_eq!(handoff.skipped_for(1, 7), ["/other"]);
    }

    #[cfg(unix)]
    #[test]
    fn manager_shims_are_not_node_executables() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        for directory in ["node/bin", "brew", "fedora", "script", "link", "proto/shims"] {
            std::fs::create_dir_all(root.join(directory)).unwrap();
        }
        std::fs::write(root.join("node/bin/node"), b"\x7fELF").unwrap();
        std::fs::write(root.join("fedora/node-22"), b"\x7fELF").unwrap();
        std::fs::write(root.join("manager"), b"\x7fELF").unwrap();
        std::fs::write(root.join("proto/shims/node"), b"\x7fELF").unwrap();
        std::fs::write(root.join("proto/shims/registry.json"), "{}").unwrap();
        std::fs::write(root.join("script/node"), "#!/bin/sh\n").unwrap();
        std::os::unix::fs::symlink(root.join("node/bin/node"), root.join("brew/node")).unwrap();
        std::os::unix::fs::symlink("node-22", root.join("fedora/node")).unwrap();
        std::os::unix::fs::symlink(root.join("manager"), root.join("link/node")).unwrap();

        assert!(is_node_executable(&root.join("node/bin/node")));
        assert!(is_node_executable(&root.join("brew/node")));
        assert!(is_node_executable(&root.join("fedora/node")));
        assert!(!is_node_executable(&root.join("script/node")));
        assert!(!is_node_executable(&root.join("link/node")));
        assert!(!is_node_executable(&root.join("proto/shims/node")));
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
