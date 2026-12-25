//! The Node.js that `vp env default system` selects outside pinned projects.
//!
//! The managed shims stay first on PATH, so this module searches past them. The
//! `node` shim runs the next `node` on PATH as it is. The other commands need the
//! path of the executable, and ask a version manager for it.

use std::{fs::File, io::Read, path::Path, process::Output};

use vp_shared::{PrependOptions, ToolPathEnv};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    bypass::{self, Outcome},
    dispatch::is_outside_vite_plus,
};
use crate::error::Error;

/// Run the next system `node` on PATH, or return `None` to use the latest LTS.
pub(super) fn run(args: &[String], cwd: &AbsolutePath, env: ToolPathEnv) -> Option<i32> {
    match bypass::run_next_system_tool("node", args, cwd, env, is_outside_vite_plus) {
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
    let mut skipped = bypass::asked_directories().unwrap_or_default();
    while let Some((node, _)) =
        bypass::next_system_tool("node", &path, &skipped, cwd, is_outside_vite_plus)
    {
        // On Windows, the shim of a manager can also be a `node.exe`.
        if cfg!(unix) && is_installation(&node) {
            return Ok(Some(link_target(node)));
        }
        skipped.push(bypass::directory_of(&node));
        let question = bypass::question(node.as_path(), &skipped, cwd);
        let output = tokio::process::Command::from(question).output().await;
        match output.map_err(|error| error.to_string()).and_then(|output| parse_answer(&output)) {
            Ok(Some(executable)) => return Ok(Some(executable)),
            // A manager without a version runs the next `node` on PATH.
            Ok(None) => {}
            Err(error) => {
                let node = node.as_path().display();
                return Err(Error::Other(
                    format!("The system Node.js at {node} does not run: {error}").into(),
                ));
            }
        }
    }
    Ok(None)
}

/// Whether `node` is in a Node.js installation with headers, and needs no question.
/// Any other `node` can be the shim of a version manager, or a wrapper without npm
/// beside it.
fn is_installation(node: &AbsolutePath) -> bool {
    let Ok(target) = node.as_path().canonicalize() else {
        return false;
    };
    let headers = target.ancestors().nth(2).map(|prefix| prefix.join("include/node"));
    let mut start = [0; 2];
    // Linux distributions can link `node` to a name with a version, as `node-22`.
    let version = target.file_name().and_then(|name| name.to_str()?.strip_prefix("node"));
    version.is_some_and(|version| version.chars().all(|c| c.is_ascii_digit() || "-.".contains(c)))
        && headers.is_some_and(|headers| headers.join("node_version.h").is_file())
        && File::open(&target).and_then(|mut file| file.read_exact(&mut start)).is_ok()
        && start != *b"#!"
}

/// Read the answer of a `node` to [`bypass::question`]. `None` means that it is a
/// manager that runs the shim again.
fn parse_answer(output: &Output) -> Result<Option<AbsolutePathBuf>, String> {
    if bypass::came_back(output) == Some(true) {
        return Ok(None);
    }
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(match stderr.trim() {
            "" => output.status.to_string(),
            stderr => stderr.to_owned(),
        });
    }
    // A wrapper can print other lines before it runs Node.js.
    let stdout = String::from_utf8_lossy(&output.stdout);
    let executable = stdout.trim().lines().last().unwrap_or_default();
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
    use vp_shared::env_vars;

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

    #[cfg(unix)]
    #[test]
    fn only_node_with_headers_needs_no_question() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().canonicalize().unwrap()).unwrap();
        for prefix in ["node", "script", "manager", "no-headers"] {
            std::fs::create_dir_all(root.join(prefix).join("bin")).unwrap();
        }
        for prefix in ["node", "script", "manager"] {
            let headers = root.join(prefix).join("include/node");
            std::fs::create_dir_all(&headers).unwrap();
            std::fs::write(headers.join("node_version.h"), "").unwrap();
        }
        for file in ["node/bin/node", "no-headers/bin/node", "manager/bin/manager"] {
            std::fs::write(root.join(file), b"\x7fELF").unwrap();
        }
        std::fs::write(root.join("script/bin/node"), "#!/bin/sh\n").unwrap();
        std::os::unix::fs::symlink("manager", root.join("manager/bin/node")).unwrap();
        std::os::unix::fs::symlink("node/bin/node", root.join("node-link")).unwrap();
        std::fs::copy(root.join("node/bin/node"), root.join("node/bin/node-22")).unwrap();

        assert!(is_installation(&root.join("node/bin/node")));
        assert!(is_installation(&root.join("node/bin/node-22")));
        assert!(is_installation(&root.join("node-link")));
        assert!(!is_installation(&root.join("script/bin/node")));
        assert!(!is_installation(&root.join("manager/bin/node")));
        assert!(!is_installation(&root.join("no-headers/bin/node")));
    }

    #[cfg(unix)]
    #[test]
    fn an_answer_is_a_path_or_a_manager_that_comes_back() {
        use std::os::unix::process::ExitStatusExt;

        let answer = |code: i32, stdout: &str, stderr: &str| {
            let status = std::process::ExitStatus::from_raw(code << 8);
            parse_answer(&Output { status, stdout: stdout.into(), stderr: stderr.into() })
        };
        let node = AbsolutePathBuf::new("/usr/bin/node".into()).unwrap();
        assert_eq!(answer(0, "Now using node v22\n/usr/bin/node\n", ""), Ok(Some(node)));
        assert_eq!(answer(0, "\nvite-plus-shim\n", ""), Ok(None));
        assert_eq!(answer(3, "\nvite-plus-shim\n", ""), Ok(None));
        assert!(answer(0, "", "").is_err());
        assert!(answer(0, "Now using node v22\n", "").is_err());
        assert_eq!(
            answer(1, "", "node 23 is not installed\n").unwrap_err(),
            "node 23 is not installed"
        );
        assert_eq!(answer(1, "", "").unwrap_err(), "exit status: 1");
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
