//! The Node.js that `vp env default system` selects outside pinned projects.
//!
//! The managed shims stay first on PATH, so this module searches past them. The
//! `node` shim runs the next `node` on PATH as it is. The other commands need the
//! path of the executable, and ask a version manager for it.

use std::path::Path;

use vp_shared::{PrependOptions, ToolPathEnv, env_vars};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    bypass::{self, Outcome},
    dispatch::is_outside_vite_plus,
};
use crate::error::Error;

/// The arguments that ask Node.js for the path of its executable.
const QUERY: [&str; 2] = ["-p", "process.execPath"];

/// Run the next system `node` on PATH, or return `None` to use the latest LTS.
pub(super) fn run(args: &[String], cwd: &AbsolutePath, env: ToolPathEnv) -> Option<i32> {
    run_outside(Vec::new(), args, cwd, env)
}

/// Run `node` for [`resolve`], when the version manager that it asks starts the
/// shim. Returns `None` if this run is not a part of such a query.
///
/// The config, a pin, and the tools of a parent process have no effect, because
/// the query is about the Node.js behind the manager.
pub(super) fn answer_query(args: &[String], env: &ToolPathEnv) -> Option<i32> {
    // A manager can also start other Node.js programs, which inherit the variable.
    if args != QUERY {
        return None;
    }
    let query = std::env::var(env_vars::VP_SYSTEM_NODE_QUERY).ok()?;
    let cwd = vt_path::current_dir().ok()?;
    // Without another Node.js, print nothing.
    Some(run_outside(asked_directory(&query), args, &cwd, env.clone()).unwrap_or(0))
}

/// The directory of the manager that [`resolve`] asked, if that manager came back
/// with `exec`. The `node` shim also skips such a manager, but no other one.
fn asked_directory(query: &str) -> Vec<String> {
    #[cfg(unix)]
    if let Some((pid, directory)) = query.split_once(':')
        && pid == std::os::unix::process::parent_id().to_string()
    {
        return vec![directory.to_owned()];
    }
    #[cfg(windows)]
    let _ = query;
    Vec::new()
}

fn run_outside(
    skipped: Vec<String>,
    args: &[String],
    cwd: &AbsolutePath,
    env: ToolPathEnv,
) -> Option<i32> {
    match bypass::run_next_system_tool("node", args, cwd, env, skipped, is_outside_vite_plus) {
        Outcome::Ran(exit_code) => Some(exit_code),
        Outcome::NotFound { .. } => None,
        Outcome::Loop { directory, .. } => {
            eprintln!(
                "vp: Stopped after {} nested runs of Node.js, because a version manager can run the Vite+ shim in a loop",
                bypass::MAX_DEPTH
            );
            eprintln!(
                "vp: If {directory} belongs to a version manager, select a Node.js version in it, or run 'vp env default lts'"
            );
            Some(1)
        }
    }
}

/// Find the executable of the Node.js that [`run`] runs in `cwd`, or `None`
/// when that is the latest LTS.
pub(crate) async fn resolve(cwd: &AbsolutePath) -> Result<Option<AbsolutePathBuf>, Error> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let Some((node, _)) = bypass::next_system_tool("node", &path, &[], cwd, is_outside_vite_plus)
    else {
        return Ok(None);
    };
    // On Windows, the shim of a manager can also be a `node.exe`.
    if cfg!(unix) && is_installation(&node) {
        return Ok(Some(link_target(node)));
    }
    let output = tokio::process::Command::new(node.as_path())
        .args(QUERY)
        .current_dir(cwd.as_path())
        // User preloads belong to the actual command, not to this query.
        .env_remove("NODE_OPTIONS")
        .env(
            env_vars::VP_SYSTEM_NODE_QUERY,
            format!("{}:{}", std::process::id(), bypass::directory_of(&node)),
        )
        .output()
        .await;
    let error = match output {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            match parse_executable(&stdout) {
                Ok(executable) => return Ok(executable),
                Err(error) => error,
            }
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.trim().is_empty() {
                output.status.to_string()
            } else {
                stderr.trim().to_owned()
            }
        }
        Err(error) => error.to_string(),
    };
    Err(Error::Other(
        format!("The system Node.js at {} does not run: {error}", node.as_path().display()).into(),
    ))
}

/// Whether `node` is in a Node.js installation with headers. Any other `node` can
/// be a wrapper without npm beside it, so [`resolve`] asks it for its path.
fn is_installation(node: &AbsolutePath) -> bool {
    bypass::is_node_executable(node)
        && node.as_path().canonicalize().is_ok_and(|node| {
            let prefix = node.ancestors().nth(2);
            prefix.is_some_and(|prefix| prefix.join("include/node/node_version.h").is_file())
        })
}

/// Read the path that `node -p process.execPath` printed. An empty output means
/// that a manager came back to the shim, which found no other Node.js.
fn parse_executable(stdout: &str) -> Result<Option<AbsolutePathBuf>, String> {
    // A wrapper can print other lines before it runs Node.js.
    let Some(executable) = stdout.trim().lines().last() else {
        return Ok(None);
    };
    AbsolutePathBuf::new(executable.into())
        .map(Some)
        .ok_or_else(|| format!("it reports the invalid path '{executable}'"))
}

/// Put `node` first on the child PATH.
///
/// The managed shims come before the system Node.js, and select a Node.js for
/// each directory. The scripts of a package manager or a task must keep the
/// Node.js of their parent, also in a package with its own `engines.node`.
/// The directory of `node` can contain unrelated tools, so only a link to `node`
/// goes on PATH.
pub(crate) fn prepend(env: &mut ToolPathEnv, node: &AbsolutePath) -> std::io::Result<()> {
    let directory = platform::node_directory(node).unwrap_or_else(|error| {
        // The shims still select the system Node.js in a directory without a pin.
        tracing::debug!("Failed to link {node:?}: {error}");
        None
    });
    match directory {
        Some(directory) => env.prepend(directory, &["node"], PrependOptions::default()),
        None => Ok(()),
    }
}

/// The Node.js behind a link from [`prepend`], which a child process finds first.
fn link_target(node: AbsolutePathBuf) -> AbsolutePathBuf {
    if !node.as_path().starts_with(links_directory()) {
        return node;
    }
    std::fs::read_link(&node).ok().and_then(AbsolutePathBuf::new).unwrap_or(node)
}

fn links_directory() -> AbsolutePathBuf {
    vp_shared::EnvConfig::get().dirs.cache.join("system-node")
}

/// The directory whose files select the Node.js version for `cwd`.
///
/// A package in `node_modules` belongs to the project around it. Its
/// `engines.node` lists the versions that it supports, and is no pin.
pub(crate) fn project_directory(cwd: &AbsolutePath) -> &AbsolutePath {
    cwd.as_path()
        .ancestors()
        .filter(|directory| directory.file_name().is_some_and(|name| name == "node_modules"))
        .last()
        .and_then(Path::parent)
        .and_then(AbsolutePath::new)
        .unwrap_or(cwd)
}

#[cfg(unix)]
mod platform {
    use std::{
        hash::{Hash, Hasher},
        io,
    };

    use vt_path::{AbsolutePath, AbsolutePathBuf};

    /// Create a directory that contains only a link to `node`.
    pub(super) fn node_directory(node: &AbsolutePath) -> io::Result<Option<AbsolutePathBuf>> {
        // One directory for each `node`, so concurrent commands can share it. Some
        // managers put a new link to the same Node.js on PATH for each shell.
        let node = node.as_path().canonicalize()?;
        let mut hash = rustc_hash::FxHasher::default();
        node.hash(&mut hash);
        let directory = super::links_directory().join(format!("{:016x}", hash.finish()));
        std::fs::create_dir_all(&directory)?;
        match std::os::unix::fs::symlink(node, directory.join("node")) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => Err(error),
            _ => Ok(Some(directory)),
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::io;

    use vt_path::{AbsolutePath, AbsolutePathBuf};

    /// Use the install directory of Node.js. A link needs a privilege on Windows,
    /// and a hard link keeps the old version after an upgrade. The directory can
    /// also contain global packages, which then come before the managed shims.
    pub(super) fn node_directory(node: &AbsolutePath) -> io::Result<Option<AbsolutePathBuf>> {
        Ok(node.parent().map(AbsolutePath::to_absolute_path_buf))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_package_in_node_modules_belongs_to_the_project_around_it() {
        let root = AbsolutePathBuf::new(std::env::temp_dir()).unwrap();
        for (cwd, project) in [
            ("project", "project"),
            ("project/packages/lib", "project/packages/lib"),
            ("project/node_modules/dependency", "project"),
            ("project/node_modules/.pnpm/a@1.0.0/node_modules/a/lib", "project"),
        ] {
            assert_eq!(project_directory(&root.join(cwd)), &*root.join(project));
        }
    }

    #[test]
    fn only_the_query_itself_gets_an_answer() {
        temp_env::with_var(env_vars::VP_SYSTEM_NODE_QUERY, Some("1:/manager"), || {
            let args = ["script.js".to_owned()];
            assert_eq!(answer_query(&args, &ToolPathEnv::new("".into(), "")), None);
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_wrapper_is_no_installation() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().canonicalize().unwrap()).unwrap();
        for directory in ["node/bin", "node/include/node", "wrapper/bin", "links"] {
            std::fs::create_dir_all(root.join(directory)).unwrap();
        }
        std::fs::write(root.join("node/include/node/node_version.h"), "").unwrap();
        for node in ["node/bin/node", "wrapper/bin/node"] {
            std::fs::write(root.join(node), b"\x7fELF").unwrap();
        }
        std::os::unix::fs::symlink(root.join("node/bin/node"), root.join("links/node")).unwrap();

        assert!(is_installation(&root.join("node/bin/node")));
        assert!(is_installation(&root.join("links/node")));
        assert!(!is_installation(&root.join("wrapper/bin/node")));
    }

    #[test]
    fn only_an_empty_answer_means_that_path_has_no_other_node() {
        let node = std::env::temp_dir().join("node");
        let answer = format!("Now using node v22\n{}\n", node.display());
        assert_eq!(parse_executable(&answer).unwrap().unwrap().as_path(), node);
        assert_eq!(parse_executable("\n"), Ok(None));
        assert!(parse_executable("Now using node v22").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn prepend_adds_only_node_and_a_child_finds_the_original_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().canonicalize().unwrap()).unwrap();
        let system = root.join("system");
        std::fs::create_dir_all(&system).unwrap();
        for tool in ["node", "npm", "git"] {
            std::fs::write(system.join(tool), b"\x7fELF").unwrap();
        }
        let node = system.join("node");
        // Another PATH entry can link to the same Node.js.
        let linked = root.join("linked");
        std::os::unix::fs::symlink(&system, &linked).unwrap();
        vp_shared::EnvConfig::with_vars(
            [(env_vars::VP_HOME, Some(root.join("home").as_path().as_os_str()))],
            |_| {
                let mut env = ToolPathEnv::new("/usr/bin".into(), "");
                prepend(&mut env, &node).unwrap();
                // A second command reuses the link.
                prepend(&mut env, &linked.join("node")).unwrap();

                let directories: Vec<_> = std::env::split_paths(env.path()).collect();
                assert_eq!(directories.len(), 2);
                assert_eq!(directories[1], Path::new("/usr/bin"));
                let files: Vec<_> = std::fs::read_dir(&directories[0])
                    .unwrap()
                    .map(|entry| entry.unwrap().path())
                    .collect();
                assert_eq!(files, [directories[0].join("node")]);
                assert!(env.contains("node"));
                let link = AbsolutePathBuf::new(files[0].clone()).unwrap();
                assert_eq!(link_target(link), node);
                assert_eq!(link_target(node.clone()), node);
            },
        );
    }
}
