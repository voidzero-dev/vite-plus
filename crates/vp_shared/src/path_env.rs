//! PATH and PATHEXT environment variable manipulation utilities.
//!
//! This module provides functions for prepending directories to the PATH
//! environment variable with various deduplication strategies.

use std::{
    collections::BTreeSet,
    env,
    ffi::{OsStr, OsString},
    io,
    path::{Path, PathBuf},
};

use vt_path::AbsolutePath;

use crate::env_vars;

/// Add uppercase and lowercase variants of each configured Windows extension.
/// Call during CLI initialization, before `which` caches PATHEXT. This also
/// supplies the same extension order to Vite Task, fspy, and child processes.
pub fn ensure_windows_pathext() {
    #[cfg(windows)]
    if let Ok(pathext) = env::var("PATHEXT") {
        let expanded = expand_pathext_case_variants(&pathext);
        if expanded != pathext {
            // SAFETY: Environment mutation is thread-safe on Windows. This is
            // also called when the NAPI binding loads in a Node.js process.
            unsafe { env::set_var("PATHEXT", expanded) };
        }
    }
}

#[cfg(any(windows, test))]
fn expand_pathext_case_variants(pathext: &str) -> String {
    use std::borrow::Cow;

    use cow_utils::CowUtils;

    let mut extensions = Vec::new();
    for extension in pathext.split(';') {
        // Keep each variant next to its original extension so .EXE and .exe
        // both precede .CMD and .cmd in the standard Windows search order.
        for variant in [
            Cow::Borrowed(extension),
            extension.cow_to_ascii_uppercase(),
            extension.cow_to_ascii_lowercase(),
        ] {
            if !extensions.contains(&variant) {
                extensions.push(variant);
            }
        }
    }
    extensions.join(";")
}

/// PATH and the tools whose real binary directories Vite+ has injected into it.
/// Keep both values together when preparing a child process environment.
#[derive(Debug, Clone)]
pub struct ToolPathEnv {
    path: OsString,
    tools: BTreeSet<String>,
}

impl ToolPathEnv {
    pub fn new(path: OsString, tools: &str) -> Self {
        Self {
            path,
            tools: tools.split(',').filter(|tool| !tool.is_empty()).map(str::to_owned).collect(),
        }
    }

    pub fn from_env() -> Self {
        Self::new(
            env::var_os("PATH").unwrap_or_default(),
            &env::var(env_vars::VP_PATH_INJECTED_TOOLS).unwrap_or_default(),
        )
    }

    pub fn contains(&self, tool: &str) -> bool {
        self.tools.contains(tool)
    }

    /// The PATH that a child process receives.
    pub fn path(&self) -> &OsStr {
        &self.path
    }

    /// Only pass tools supplied by this directory, never the names of vp shims.
    /// Use `dedupe_anywhere` to retain an existing directory's PATH precedence;
    /// explicit version selection instead moves the directory to the front.
    pub fn prepend(
        &mut self,
        dir: impl AsRef<Path>,
        tools: &[&str],
        options: PrependOptions,
    ) -> io::Result<()> {
        let dir = dir.as_ref();
        let cwd = if options.dedupe_anywhere { vt_path::current_dir().ok() } else { None };
        if let Some(paths) = self.entries_with(dir, options, cwd.as_ref().map(|cwd| cwd.as_path()))
        {
            self.path = env::join_paths(paths)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
        }
        self.tools.extend(tools.iter().map(|tool| (*tool).to_owned()));
        Ok(())
    }

    /// Add `dir` as the last PATH entry, unless PATH already lists it.
    ///
    /// Every tool that another entry supplies keeps its precedence.
    pub fn append(&mut self, dir: impl AsRef<Path>) -> io::Result<()> {
        let dir = dir.as_ref();
        let mut paths: Vec<PathBuf> = env::split_paths(&self.path).collect();
        if !paths.iter().any(|path| path == dir) {
            paths.push(dir.to_path_buf());
            self.path = env::join_paths(paths)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
        }
        Ok(())
    }

    /// The PATH entries after adding `dir`, or `None` when PATH already lists it.
    ///
    /// With `dedupe_anywhere`, a PATH lookup can also reach `dir` through a
    /// relative entry that resolves against `cwd`. Then `dir` goes directly
    /// before that entry: it keeps the entry's precedence, and it still names
    /// `dir` for a child process that runs in another directory.
    fn entries_with(
        &self,
        dir: &Path,
        options: PrependOptions,
        cwd: Option<&Path>,
    ) -> Option<Vec<PathBuf>> {
        let mut paths: Vec<PathBuf> = env::split_paths(&self.path).collect();
        if options.dedupe_anywhere {
            if paths.iter().any(|path| path == dir) {
                return None;
            }
            if let Some(cwd) = cwd
                && let Some(index) =
                    paths.iter().position(|path| path.is_relative() && cwd.join(path) == dir)
            {
                paths.insert(index, dir.to_path_buf());
                return Some(paths);
            }
        }
        paths.retain(|path| path != dir);
        paths.insert(0, dir.to_path_buf());
        Some(paths)
    }

    /// Set these values for the current process.
    ///
    /// Only call before spawning threads or when no other threads access the
    /// process environment.
    pub fn apply_to_process(self) {
        for (key, value) in self.into_envs() {
            // SAFETY: Caller ensures exclusive environment access, as for PATH initialization.
            unsafe { env::set_var(key, value) };
        }
    }

    pub fn into_envs(self) -> [(&'static str, OsString); 2] {
        [
            ("PATH", self.path),
            (
                env_vars::VP_PATH_INJECTED_TOOLS,
                self.tools.into_iter().collect::<Vec<_>>().join(",").into(),
            ),
        ]
    }
}

/// Inject tools at existing process-wide PATH initialization boundaries.
/// Child-process-only callers should use `ToolPathEnv::into_envs` instead.
///
/// Only call before spawning threads or when no other threads access the
/// process environment.
pub fn prepend_tools_to_path_env(
    dir: &AbsolutePath,
    tools: &[&str],
    options: PrependOptions,
) -> io::Result<()> {
    let mut env = ToolPathEnv::from_env();
    env.prepend(dir, tools, options)?;
    env.apply_to_process();
    Ok(())
}

/// Options for deduplication behavior when prepending to PATH.
#[derive(Debug, Clone, Copy, Default)]
pub struct PrependOptions {
    /// Retain an existing directory's position instead of moving it to the front.
    pub dedupe_anywhere: bool,
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn pathext_keeps_exe_variants_before_cmd_variants() {
        assert_eq!(
            expand_pathext_case_variants(".COM;.EXE;.BAT;.CMD"),
            ".COM;.com;.EXE;.exe;.BAT;.bat;.CMD;.cmd"
        );
    }

    #[test]
    fn pathext_preserves_custom_order_and_is_idempotent() {
        let expanded = expand_pathext_case_variants(".cmd;.exe;.CMD;.PY");
        assert_eq!(expanded, ".cmd;.CMD;.exe;.EXE;.PY;.py");
        assert_eq!(expand_pathext_case_variants(&expanded), expanded);
        assert_eq!(expand_pathext_case_variants(""), "");
    }

    #[test]
    fn injected_tools_accumulate_without_changing_other_environments() {
        let original = ToolPathEnv::new(OsString::new(), "node,npm,npx,node");
        let mut child = original.clone();
        child.prepend("/pnpm/bin", &["pnpm", "pnpx"], PrependOptions::default()).unwrap();
        assert!(child.contains("node"));
        assert!(child.contains("pnpx"));
        assert!(!child.contains("npmx"));
        assert!(!original.contains("pnpm"));
        assert_eq!(child.into_envs()[1].1, "node,npm,npx,pnpm,pnpx");
    }

    #[test]
    fn reinjecting_a_directory_moves_it_ahead_of_other_versions() {
        let path = env::join_paths(["/system/bin", "/selected/bin", "/vp/bin"]).unwrap();
        let mut child = ToolPathEnv::new(path, "");
        child.prepend("/selected/bin", &["node"], PrependOptions::default()).unwrap();
        child.prepend("/selected/bin", &["npm", "npx"], PrependOptions::default()).unwrap();
        let envs = child.into_envs();
        let paths: Vec<_> = env::split_paths(&envs[0].1).collect();
        assert_eq!(
            paths,
            [
                PathBuf::from("/selected/bin"),
                PathBuf::from("/system/bin"),
                PathBuf::from("/vp/bin")
            ]
        );
        assert_eq!(envs[1].1, "node,npm,npx");
    }

    #[test]
    fn recording_an_existing_runtime_preserves_package_manager_precedence() {
        let path = env::join_paths(["/npm/bin", "/node/bin", "/vp/bin"]).unwrap();
        let mut child = ToolPathEnv::new(path.clone(), "npm,npx");
        child.prepend("/node/bin", &["node"], PrependOptions { dedupe_anywhere: true }).unwrap();
        let envs = child.into_envs();
        assert_eq!(envs[0].1, path);
        assert_eq!(envs[1].1, "node,npm,npx");
    }

    #[test]
    fn a_directory_behind_a_relative_entry_goes_directly_before_it() {
        let path = env::join_paths(["/node/bin", "tools/bin", "/system/bin"]).unwrap();
        let child = ToolPathEnv::new(path, "");
        let cwd = Some(Path::new("/project"));
        let keep = PrependOptions { dedupe_anywhere: true };
        assert_eq!(
            child.entries_with(Path::new("/project/tools/bin"), keep, cwd),
            Some(vec![
                PathBuf::from("/node/bin"),
                PathBuf::from("/project/tools/bin"),
                PathBuf::from("tools/bin"),
                PathBuf::from("/system/bin"),
            ])
        );
        assert_eq!(child.entries_with(Path::new("/system/bin"), keep, cwd), None);
        assert_eq!(
            child.entries_with(Path::new("/other/bin"), keep, cwd).unwrap()[0],
            PathBuf::from("/other/bin")
        );
        assert_eq!(
            child.entries_with(Path::new("/project/tools/bin"), keep, None).unwrap()[0],
            PathBuf::from("/project/tools/bin")
        );
    }

    #[test]
    fn an_appended_directory_does_not_move_other_entries() {
        let path = env::join_paths(["/system/bin", "/vp/bin"]).unwrap();
        let mut child = ToolPathEnv::new(path, "node");
        child.append("/system/bin").unwrap();
        child.append("/node/bin").unwrap();
        child.append("/node/bin").unwrap();
        let envs = child.into_envs();
        let expected = env::join_paths(["/system/bin", "/vp/bin", "/node/bin"]).unwrap();
        assert_eq!(envs[0].1, expected);
        assert_eq!(envs[1].1, "node");
    }

    #[test]
    fn failed_path_injection_does_not_record_tools_or_change_path() {
        let mut child = ToolPathEnv::new("/original/bin".into(), "node");
        let original = child.clone().into_envs();
        let invalid = if cfg!(windows) { "/invalid\"path" } else { "/invalid:path" };
        assert!(child.prepend(invalid, &["pnpm", "pnpx"], PrependOptions::default()).is_err());
        assert_eq!(child.into_envs(), original);
    }
}
