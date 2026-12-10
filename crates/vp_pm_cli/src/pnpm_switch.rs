//! Predicts whether pnpm switches to the version that `pnpm-lock.yaml` locks.
//!
//! pnpm makes this decision before it runs a command. It reads its command
//! line, the `PNPM_CONFIG_*` environment variables, `pnpm-workspace.yaml`, and
//! its global `config.yaml`, in that order of priority. This module reads the
//! same sources for the settings that take part in the decision. It also finds
//! the project that pnpm runs the command in, because pnpm reads the lockfile
//! of that project. It starts no pnpm process.

use std::{env, future::Future, iter::Peekable};

use serde::de::DeserializeOwned;
use vp_shared::{EnvConfig, OnFail};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;
use vt_workspace::{WorkspaceFile, WorkspaceRoot, find_workspace_root};

tokio::task_local! {
    static COMMAND_LINE: PnpmCommandLine;
}

/// Select the package manager in `future` for the pnpm command `line`.
///
/// A selection outside this scope is the selection for `pnpm install`. The
/// future goes on the heap, so the scope adds no size to the future of the caller.
pub fn with_pnpm_command_line<F: Future>(
    line: PnpmCommandLine,
    future: F,
) -> impl Future<Output = F::Output> {
    COMMAND_LINE.scope(line, Box::pin(future))
}

#[cfg(test)]
pub(crate) fn with_pnpm_command_line_sync<R>(line: PnpmCommandLine, f: impl FnOnce() -> R) -> R {
    COMMAND_LINE.sync_scope(line, f)
}

/// A directory without a `config.yaml`, for `PNPM_CONFIG_HOME` in tests.
#[cfg(test)]
pub(crate) const NO_GLOBAL_CONFIG: &str =
    if cfg!(windows) { r"C:\vp-test-no-pnpm-config" } else { "/vp-test-no-pnpm-config" };

/// The variables that pnpm reads for this decision. Tests set them so that the
/// environment and the global `config.yaml` of the developer cannot change a
/// result.
#[cfg(test)]
pub(crate) const TEST_ENV: [(&str, Option<&str>); 16] = [
    ("PNPM_CONFIG_PM_ON_FAIL", None),
    ("pnpm_config_pm_on_fail", None),
    ("PNPM_CONFIG_LOCKFILE", None),
    ("pnpm_config_lockfile", None),
    ("PNPM_CONFIG_LOCKFILE_DIR", None),
    ("pnpm_config_lockfile_dir", None),
    ("PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", None),
    ("pnpm_config_manage_package_manager_versions", None),
    ("NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", None),
    ("npm_config_manage_package_manager_versions", None),
    ("PNPM_CONFIG_WORKSPACE_DIR", None),
    ("pnpm_config_workspace_dir", None),
    ("NPM_CONFIG_WORKSPACE_DIR", None),
    ("npm_config_workspace_dir", None),
    ("PNPM_CONFIG_HOME", Some(NO_GLOBAL_CONFIG)),
    ("XDG_CONFIG_HOME", None),
];

/// Commands that pnpm runs with the version that started it, because they do
/// not belong to the project.
const VERSION_EXEMPT_COMMANDS: [&str; 18] = [
    "cat-file",
    "cat-index",
    "completion",
    "completion-server",
    "dlx",
    "doctor",
    "edit",
    "env",
    "find-hash",
    "profile",
    "runtime",
    "rt",
    "self-update",
    "setup",
    "shim",
    "store",
    "token",
    "with",
];

/// Words that come before the command that pnpm runs.
const COMMAND_PREFIXES: [&str; 4] = ["recursive", "multi", "m", "pm"];

/// Commands that run one script. Their arguments belong to the script.
const SCRIPT_SHORTCUTS: [&str; 5] = ["test", "t", "tst", "start", "stop"];

/// Commands that take a script or command name. The arguments after that name
/// belong to the child.
const FOREIGN_COMMANDS: [&str; 4] = ["run", "run-script", "exec", "create"];

/// Commands that read the global configuration of pnpm. pnpm does not check
/// the project version for them, unless `--location project` selects the
/// project.
const GLOBAL_CONFIG_COMMANDS: [&str; 4] = ["config", "c", "get", "set"];

/// The other commands and aliases of pnpm 12.28.0. pnpm reads the options of
/// these commands. A first word that is not a command of pnpm names a script:
/// `pnpm build` is `pnpm run build`, and the arguments after `build` belong to
/// the script.
const PNPM_COMMANDS: [&str; 106] = [
    "access",
    "add",
    "adduser",
    "approve",
    "approve-builds",
    "audit",
    "bin",
    "bugs",
    "c",
    "cache",
    "catalog",
    "change",
    "ci",
    "clean",
    "clean-install",
    "config",
    "create",
    "dedupe",
    "deploy",
    "deprecate",
    "dislink",
    "dist-tag",
    "dist-tags",
    "docs",
    "exec",
    "fetch",
    "find",
    "fund",
    "get",
    "home",
    "i",
    "ic",
    "ignored-builds",
    "import",
    "info",
    "init",
    "install",
    "install-clean",
    "install-test",
    "issues",
    "it",
    "la",
    "lane",
    "licences",
    "licenses",
    "link",
    "list",
    "ll",
    "ln",
    "login",
    "logout",
    "ls",
    "outdated",
    "owner",
    "owners",
    "pack",
    "pack-app",
    "patch",
    "patch-commit",
    "patch-remove",
    "peers",
    "permissions",
    "ping",
    "pipeline",
    "pkg",
    "prefix",
    "prune",
    "publish",
    "purge",
    "rb",
    "rebuild",
    "remove",
    "repo",
    "restart",
    "rm",
    "root",
    "run",
    "run-script",
    "s",
    "sbom",
    "se",
    "search",
    "set",
    "set-script",
    "show",
    "ss",
    "stage",
    "star",
    "stars",
    "tasks",
    "team",
    "un",
    "undeprecate",
    "uni",
    "uninstall",
    "unlink",
    "unpublish",
    "unstar",
    "up",
    "update",
    "upgrade",
    "v",
    "version",
    "view",
    "whoami",
    "why",
];

/// A directory that holds one of these is a project. Without `--dir`, pnpm
/// runs a command in the nearest project at or above the directory that it
/// starts in.
const PROJECT_MARKERS: [&str; 7] = [
    "node_modules",
    "package.json",
    "package.json5",
    "package.yaml",
    WORKSPACE_MANIFEST,
    "Cargo.toml",
    "pyproject.toml",
];

/// The manifest of a pnpm project.
const PROJECT_MANIFESTS: [&str; 3] = ["package.json", "package.json5", "package.yaml"];

const WORKSPACE_MANIFEST: &str = "pnpm-workspace.yaml";

/// Options that pnpm accepts before the command and whose value is the next
/// argument. The scan must not read that value as the command.
const VALUE_OPTIONS: [&str; 18] = [
    "changed-files-ignore-pattern",
    "env-file",
    "filter",
    "filter-prod",
    "http-proxy",
    "https-proxy",
    "loglevel",
    "no-proxy",
    "npmrc-auth-file",
    "registry",
    "reporter",
    "resume-from",
    "state-dir",
    "store-dir",
    "test-pattern",
    "userconfig",
    "workspace-concurrency",
    "workspace-packages",
];

/// What pnpm reads from its command line before it selects its version.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PnpmCommandLine {
    /// The directory that pnpm starts in.
    cwd: Option<AbsolutePathBuf>,
    /// `--dir`: the directory that pnpm runs the command in.
    dir: Option<Str>,
    /// `--ignore-workspace`: pnpm reads no `pnpm-workspace.yaml`.
    ignore_workspace: bool,
    /// pnpm does not switch for this command: the command is exempt, global,
    /// or a query of the global configuration.
    keeps_launcher: bool,
    lockfile: Option<bool>,
    lockfile_dir: Option<Str>,
    pm_on_fail: Option<OnFail>,
}

/// What decides whether a pnpm command belongs to the project.
#[derive(Default)]
struct CommandScope {
    /// One of [`VERSION_EXEMPT_COMMANDS`].
    exempt: bool,
    /// `--global`
    global: bool,
    /// One of [`GLOBAL_CONFIG_COMMANDS`].
    reads_global_config: bool,
    /// `--location project`, which has priority over the two flags above.
    project: bool,
}

/// The directories of the project that pnpm runs a command in.
struct PnpmProject {
    /// The directory that pnpm runs the command in. A relative `lockfileDir`
    /// from the command line or the environment resolves against it.
    run_dir: AbsolutePathBuf,
    /// The directory of the manifest that declares the package manager: the
    /// workspace of `run_dir`, or `run_dir`.
    manifest_dir: AbsolutePathBuf,
}

impl PnpmCommandLine {
    /// Read the arguments of a `pnpm` command that starts in `cwd`.
    ///
    /// The scan stops where pnpm stops: at `--`, and at the arguments that
    /// `run`, `exec`, `create`, the script shortcuts and a script name give to
    /// a child.
    #[must_use]
    pub fn parse<S: AsRef<str>>(cwd: &AbsolutePath, args: &[S]) -> Self {
        let mut line = Self { cwd: Some(cwd.to_absolute_path_buf()), ..Self::default() };
        let mut scope = CommandScope::default();
        let mut command = None;
        let mut args = args.iter().map(AsRef::as_ref).peekable();
        while let Some(arg) = args.next() {
            if arg == "--" {
                break;
            }
            if let Some(long) = arg.strip_prefix("--") {
                line.read_long_option(long, &mut args, &mut scope);
            } else if let Some(shorts) = arg.strip_prefix('-').filter(|shorts| !shorts.is_empty()) {
                line.read_short_options(shorts, &mut args, &mut scope);
            } else {
                match command {
                    None if COMMAND_PREFIXES.contains(&arg) => {}
                    None if VERSION_EXEMPT_COMMANDS.contains(&arg) => {
                        scope.exempt = true;
                        break;
                    }
                    None if SCRIPT_SHORTCUTS.contains(&arg) => break,
                    // `arg` is the name of a script.
                    None if !PNPM_COMMANDS.contains(&arg) => break,
                    None => {
                        scope.reads_global_config = GLOBAL_CONFIG_COMMANDS.contains(&arg);
                        command = Some(arg);
                    }
                    // `arg` is the script or command name.
                    Some(command) if FOREIGN_COMMANDS.contains(&command) => break,
                    Some(_) => {}
                }
            }
        }
        line.keeps_launcher =
            scope.exempt || ((scope.global || scope.reads_global_config) && !scope.project);
        line
    }

    /// The pnpm command line of the shim `tool`. `pnpx` and `pnx` run `pnpm dlx`.
    /// The shim of a different tool has no pnpm command line.
    #[must_use]
    pub fn for_tool<S: AsRef<str>>(tool: &str, cwd: &AbsolutePath, args: &[S]) -> Self {
        match tool {
            "pnpm" | "pn" => Self::parse(cwd, args),
            "pnpx" | "pnx" => Self::parse(cwd, &["dlx"]),
            _ => Self::default(),
        }
    }

    /// The directory that `--dir` names. pnpm runs the command there, so the
    /// project in that directory declares the package manager.
    #[must_use]
    pub fn target_dir(&self) -> Option<AbsolutePathBuf> {
        Some(self.cwd.as_deref()?.join(self.dir.as_deref()?).clean())
    }

    /// Read a cluster of short options.
    fn read_short_options<'a>(
        &mut self,
        shorts: &'a str,
        args: &mut Peekable<impl Iterator<Item = &'a str>>,
        scope: &mut CommandScope,
    ) {
        for (index, short) in shorts.char_indices() {
            match short {
                // `-C <dir>` and `-F <pattern>` take a value: the rest of the
                // argument, or the next argument.
                'C' | 'F' => {
                    let rest = &shorts[index + 1..];
                    let rest = rest.strip_prefix('=').unwrap_or(rest);
                    let value = if rest.is_empty() { args.next() } else { Some(rest) };
                    if short == 'C'
                        && let Some(dir) = value
                    {
                        self.dir = Some(dir.into());
                    }
                    return;
                }
                'g' => scope.global = true,
                _ => {}
            }
        }
    }

    fn read_long_option<'a>(
        &mut self,
        option: &'a str,
        args: &mut Peekable<impl Iterator<Item = &'a str>>,
        scope: &mut CommandScope,
    ) {
        let (name, value) = match option.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (option, None),
        };
        let name = match name.strip_prefix("config.") {
            // `--config.<key>=<value>` names a setting in kebab case or camel case.
            Some(key) => match (key, value) {
                (_, None) => return,
                ("pmOnFail" | "pm-on-fail", _) => "pm-on-fail",
                ("lockfileDir" | "lockfile-dir", _) => "lockfile-dir",
                ("lockfile", _) => "lockfile",
                _ => return,
            },
            None => name,
        };
        match name {
            "no-lockfile" if value.is_none() => self.lockfile = Some(false),
            "lockfile" => {
                // A boolean setting without `=` takes the boolean that follows it.
                let value = value.or_else(|| args.next_if(|next| parse_bool(next).is_some()));
                if let Some(lockfile) = value.map_or(Some(true), parse_bool) {
                    self.lockfile = Some(lockfile);
                }
            }
            "pm-on-fail" => {
                let value = value.or_else(|| args.next_if(|next| OnFail::parse(next).is_some()));
                if let Some(policy) = value.and_then(OnFail::parse) {
                    self.pm_on_fail = Some(policy);
                }
            }
            "lockfile-dir" => {
                let value = value.or_else(|| args.next_if(|next| !next.starts_with('-')));
                if let Some(dir) = value {
                    self.lockfile_dir = Some(dir.into());
                }
            }
            "dir" | "prefix" => {
                if let Some(dir) = value.or_else(|| args.next()) {
                    self.dir = Some(dir.into());
                }
            }
            "location" => {
                if let Some(location) = value.or_else(|| args.next()) {
                    scope.project = location == "project";
                }
            }
            "ignore-workspace" if value.is_none() => self.ignore_workspace = true,
            "no-ignore-workspace" if value.is_none() => self.ignore_workspace = false,
            "global" if value.is_none() => scope.global = true,
            name if value.is_none() && VALUE_OPTIONS.contains(&name) => {
                args.next();
            }
            _ => {}
        }
    }

    /// Find the project that pnpm runs this command in. `None` without a
    /// command line.
    fn project(&self) -> Option<PnpmProject> {
        let cwd = self.cwd.as_deref()?;
        let run_dir = self.target_dir().unwrap_or_else(|| {
            // Without `--dir`, pnpm runs in the nearest project.
            ancestors(cwd)
                .find(|dir| {
                    PROJECT_MARKERS.iter().any(|marker| dir.join(marker).as_path().exists())
                })
                .unwrap_or(cwd)
                .to_absolute_path_buf()
        });
        let workspace_dir = if self.ignore_workspace {
            None
        } else {
            env_workspace_dir().or_else(|| workspace_dir_of(&run_dir))
        };
        let manifest_dir = workspace_dir.unwrap_or_else(|| run_dir.clone());
        Some(PnpmProject { run_dir, manifest_dir })
    }
}

/// `dir` and the directories above it, nearest first.
fn ancestors(dir: &AbsolutePath) -> impl Iterator<Item = &AbsolutePath> {
    std::iter::successors(Some(dir), |dir| dir.parent())
}

/// The nearest directory at or above `dir` that holds a `pnpm-workspace.yaml`.
fn nearest_workspace_dir(dir: &AbsolutePath) -> Option<&AbsolutePath> {
    ancestors(dir).find(|dir| dir.join(WORKSPACE_MANIFEST).as_path().is_file())
}

/// The workspace that a command in `dir` runs in.
///
/// A project that the `packages` of the workspace do not include stands alone:
/// pnpm reads no workspace for it. A directory without a manifest is a place in
/// the workspace, not such a project.
fn workspace_dir_of(dir: &AbsolutePath) -> Option<AbsolutePathBuf> {
    let workspace_dir = nearest_workspace_dir(dir)?;
    let is_project = workspace_dir != dir
        && PROJECT_MANIFESTS.iter().any(|manifest| dir.join(manifest).as_path().is_file());
    if is_project {
        let (root, _) = find_workspace_root(dir).ok()?;
        let includes_project = matches!(root.workspace_file, WorkspaceFile::PnpmWorkspaceYaml(_))
            && &*root.path == workspace_dir;
        if !includes_project {
            return None;
        }
    }
    Some(workspace_dir.to_absolute_path_buf())
}

/// The workspace directory that the environment names. It has priority over
/// the search from the project. An empty variable counts as unset.
fn env_workspace_dir() -> Option<AbsolutePathBuf> {
    const WORKSPACE_DIR_VARS: [&str; 4] = [
        "PNPM_CONFIG_WORKSPACE_DIR",
        "pnpm_config_workspace_dir",
        "NPM_CONFIG_WORKSPACE_DIR",
        "npm_config_workspace_dir",
    ];
    let dir = WORKSPACE_DIR_VARS
        .iter()
        .find_map(|name| env::var_os(name).filter(|value| !value.is_empty()))?;
    AbsolutePathBuf::new(dir.into())
}

/// Whether `left` and `right` name one directory. A link in one of the paths
/// must not make them different.
fn same_dir(left: &AbsolutePath, right: &AbsolutePath) -> bool {
    left == right
        || matches!(
            (std::fs::canonicalize(left), std::fs::canonicalize(right)),
            (Ok(left), Ok(right)) if left == right
        )
}

/// The pnpm settings that decide whether pnpm switches to the version that its
/// lockfile locks.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PnpmSwitchSettings {
    /// `pmOnFail`. It overrides the `onFail` of `devEngines.packageManager`.
    pub(crate) pm_on_fail: Option<OnFail>,
    /// `lockfile`. pnpm reads the locked version only when it uses the lockfile.
    pub(crate) lockfile: bool,
    /// The directory of the `pnpm-lock.yaml` that locks the version for the
    /// manifest of `root`: `lockfileDir`, or the workspace root. `None` when
    /// pnpm runs the command in a different project, so that it reads a
    /// different manifest.
    pub(crate) lockfile_dir: Option<AbsolutePathBuf>,
    /// pnpm keeps the version that started it, whatever the policy is.
    pub(crate) switch_disabled: bool,
}

impl PnpmSwitchSettings {
    /// Read the settings for the pnpm command line in scope. `root` holds the
    /// manifest that declares the pnpm version.
    ///
    /// The priority of the sources is that of pnpm: the command line, the
    /// environment, `pnpm-workspace.yaml`, then the global `config.yaml`. The
    /// global file gives `pmOnFail` only. pnpm does not read `lockfile` or
    /// `lockfileDir` from it for this decision.
    pub(crate) fn resolve(root: &WorkspaceRoot) -> Self {
        /// `managePackageManagerVersions`, which pnpm reads from the environment only.
        const SWITCH_VARS: [&str; 4] = [
            "PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
            "pnpm_config_manage_package_manager_versions",
            "NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
            "npm_config_manage_package_manager_versions",
        ];

        let line = COMMAND_LINE.try_with(Clone::clone).unwrap_or_default();
        let project = line.project();
        // Without a command line, pnpm runs in the project of `root`.
        let reads_root =
            project.as_ref().is_none_or(|project| same_dir(&project.manifest_dir, &root.path));
        let workspace = match &root.workspace_file {
            WorkspaceFile::PnpmWorkspaceYaml(file) if !line.ignore_workspace => {
                yaml_settings(file.content())
            }
            _ => serde_norway::Mapping::new(),
        };

        let pm_on_fail = line
            .pm_on_fail
            .or_else(|| env_setting("PM_ON_FAIL").as_deref().and_then(OnFail::parse))
            .or_else(|| {
                yaml_setting::<Str>(&workspace, "pmOnFail").as_deref().and_then(OnFail::parse)
            })
            .or_else(global_pm_on_fail);
        let lockfile = line
            .lockfile
            .or_else(|| env_setting("LOCKFILE")?.parse().ok())
            .or_else(|| yaml_setting(&workspace, "lockfile"))
            .unwrap_or(true);
        let lockfile_dir = reads_root.then(|| {
            let run_dir = project.as_ref().map_or(&*root.path, |project| &*project.run_dir);
            line.lockfile_dir
                .or_else(|| env_setting("LOCKFILE_DIR").map(Str::from))
                .map(|dir| run_dir.join(dir.as_str()))
                .or_else(|| {
                    yaml_setting::<Str>(&workspace, "lockfileDir")
                        .map(|dir| root.path.join(dir.as_str()))
                })
                .unwrap_or_else(|| root.path.to_absolute_path_buf())
        });
        let switch_disabled = line.keeps_launcher
            || SWITCH_VARS.iter().any(|name| {
                env::var_os(name).is_some_and(|value| {
                    value.eq_ignore_ascii_case("false") || value.eq_ignore_ascii_case("0")
                })
            });

        Self { pm_on_fail, lockfile, lockfile_dir, switch_disabled }
    }
}

/// A boolean as pnpm reads it from its command line.
fn parse_bool(value: &str) -> Option<bool> {
    if value.eq_ignore_ascii_case("true") || value == "1" {
        Some(true)
    } else if value.eq_ignore_ascii_case("false") || value == "0" {
        Some(false)
    } else {
        None
    }
}

/// The `PNPM_CONFIG_<NAME>` setting. pnpm reads the name in upper case first,
/// then in lower case. An empty value counts as unset. pnpm does not read
/// `npm_config_*` variables.
fn env_setting(name: &str) -> Option<String> {
    use cow_utils::CowUtils;

    let value = env::var_os(vt_str::format!("PNPM_CONFIG_{name}").as_str()).or_else(|| {
        env::var_os(vt_str::format!("pnpm_config_{}", name.cow_to_ascii_lowercase()).as_str())
    })?;
    value.into_string().ok().filter(|value| !value.is_empty())
}

/// The top-level settings of a pnpm YAML file. An invalid file reads as empty.
fn yaml_settings(content: &[u8]) -> serde_norway::Mapping {
    serde_norway::from_slice(content).unwrap_or_default()
}

/// A setting of a pnpm YAML file. An invalid value reads as absent.
fn yaml_setting<T: DeserializeOwned>(settings: &serde_norway::Mapping, key: &str) -> Option<T> {
    serde_norway::from_value(settings.get(key)?.clone()).ok()
}

/// `pmOnFail` in the global `config.yaml` of pnpm.
fn global_pm_on_fail() -> Option<OnFail> {
    let content = std::fs::read(global_config_dir()?.join("config.yaml")).ok()?;
    OnFail::parse(&yaml_setting::<Str>(&yaml_settings(&content), "pmOnFail")?)
}

/// The directory of the global `config.yaml` of pnpm: `PNPM_CONFIG_HOME`, then
/// `$XDG_CONFIG_HOME/pnpm`, then the default of the platform. An empty variable
/// counts as unset.
fn global_config_dir() -> Option<AbsolutePathBuf> {
    let dir = |name: &str| {
        let value = env::var_os(name).filter(|value| !value.is_empty())?;
        AbsolutePathBuf::new(value.into())
    };
    if let Some(config_home) = dir("PNPM_CONFIG_HOME") {
        return Some(config_home);
    }
    if let Some(xdg_config_home) = dir(vp_shared::env_vars::XDG_CONFIG_HOME) {
        return Some(xdg_config_home.join("pnpm"));
    }
    if cfg!(windows)
        && let Some(local_app_data) = dir("LOCALAPPDATA")
    {
        return Some(local_app_data.join("pnpm").join("config"));
    }
    let home = &EnvConfig::get().user_home;
    Some(if cfg!(target_os = "macos") {
        home.join("Library").join("Preferences").join("pnpm")
    } else {
        home.join(".config").join("pnpm")
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::{TempDir, tempdir};
    use vt_workspace::find_workspace_root;

    use super::*;

    fn cwd() -> AbsolutePathBuf {
        AbsolutePathBuf::new(if cfg!(windows) { r"C:\project" } else { "/project" }.into()).unwrap()
    }

    fn parse(args: &[&str]) -> PnpmCommandLine {
        PnpmCommandLine::parse(&cwd(), args)
    }

    /// A project with `workspace_yaml` as its `pnpm-workspace.yaml`.
    fn project(workspace_yaml: Option<&str>) -> (TempDir, WorkspaceRoot) {
        let dir = tempdir().unwrap();
        let path = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        fs::write(path.join("package.json"), "{}").unwrap();
        if let Some(workspace_yaml) = workspace_yaml {
            fs::write(path.join("pnpm-workspace.yaml"), workspace_yaml).unwrap();
        }
        let (root, _) = find_workspace_root(&path).unwrap();
        (dir, root)
    }

    /// Resolve the settings for `args` under [`TEST_ENV`] with `vars` on top.
    fn resolve(
        root: &WorkspaceRoot,
        args: &[&str],
        vars: &[(&'static str, Option<&str>)],
    ) -> PnpmSwitchSettings {
        resolve_in(root, &root.path, args, vars)
    }

    /// The same as [`resolve`], for a pnpm command that starts in `cwd`.
    fn resolve_in(
        root: &WorkspaceRoot,
        cwd: &AbsolutePath,
        args: &[&str],
        vars: &[(&'static str, Option<&str>)],
    ) -> PnpmSwitchSettings {
        let vars = TEST_ENV
            .into_iter()
            .filter(|(name, _)| vars.iter().all(|(set, _)| set != name))
            .chain(vars.iter().copied());
        EnvConfig::with_vars(vars, |_| {
            with_pnpm_command_line_sync(PnpmCommandLine::parse(cwd, args), || {
                PnpmSwitchSettings::resolve(root)
            })
        })
    }

    // Each row agrees with `pnpm@12.28.0` in a project that locks `pnpm@12.7.0`.
    #[test]
    fn parse_reads_the_settings_of_a_pnpm_command() {
        use OnFail::Ignore;

        let cases: [(&[&str], Option<bool>, Option<OnFail>, Option<&str>); 33] = [
            (&["install"], None, None, None),
            (&["install", "--no-lockfile"], Some(false), None, None),
            (&["--no-lockfile", "install"], Some(false), None, None),
            (&["add", "is-number", "--no-lockfile"], Some(false), None, None),
            (&["--filter", "app", "install", "--no-lockfile"], Some(false), None, None),
            (&["install", "--lockfile=false"], Some(false), None, None),
            (&["install", "--lockfile", "false"], Some(false), None, None),
            (&["install", "--lockfile", "--offline"], Some(true), None, None),
            (&["install", "--config.lockfile=false"], Some(false), None, None),
            (&["install", "--config.lockfile"], None, None, None),
            (&["install", "--pm-on-fail=ignore"], None, Some(Ignore), None),
            (&["install", "--pm-on-fail", "ignore"], None, Some(Ignore), None),
            (&["install", "--config.pm-on-fail=ignore"], None, Some(Ignore), None),
            (&["install", "--config.pmOnFail=ignore"], None, Some(Ignore), None),
            (&["install", "--pm-on-fail=never"], None, None, None),
            (&["install", "--lockfile-dir", "sub"], None, None, Some("sub")),
            (&["install", "--lockfile-dir=sub"], None, None, Some("sub")),
            (&["install", "--config.lockfileDir=sub"], None, None, Some("sub")),
            // the last value wins
            (&["install", "--no-lockfile", "--lockfile"], Some(true), None, None),
            // arguments that pnpm gives to a child
            (&["install", "--", "--no-lockfile"], None, None, None),
            (&["--filter", "app", "run", "build", "--no-lockfile"], None, None, None),
            (&["test", "--no-lockfile"], None, None, None),
            // pnpm runs a word that is not a command as a script
            (&["build", "--no-lockfile"], None, None, None),
            (&["build", "--pm-on-fail=ignore", "--lockfile-dir", "sub"], None, None, None),
            (&["recursive", "build", "--no-lockfile"], None, None, None),
            (&["pm", "build", "--no-lockfile"], None, None, None),
            (&["pm", "install", "--no-lockfile"], Some(false), None, None),
            // a flag before the script name belongs to pnpm
            (&["--no-lockfile", "build"], Some(false), None, None),
            // commands and aliases of pnpm
            (&["i", "--no-lockfile"], Some(false), None, None),
            (&["up", "--no-lockfile"], Some(false), None, None),
            (&["rm", "is-number", "--no-lockfile"], Some(false), None, None),
            (&["dedupe", "--no-lockfile"], Some(false), None, None),
            (&["ci", "--lockfile-dir", "sub"], None, None, Some("sub")),
        ];
        for (args, lockfile, pm_on_fail, lockfile_dir) in cases {
            let line = parse(args);
            assert_eq!(line.lockfile, lockfile, "{args:?}");
            assert_eq!(line.pm_on_fail, pm_on_fail, "{args:?}");
            assert_eq!(line.lockfile_dir.as_deref(), lockfile_dir, "{args:?}");
            assert!(!line.keeps_launcher, "{args:?}");
        }
        // a flag before the script name belongs to pnpm
        assert_eq!(parse(&["run", "--no-lockfile", "build"]).lockfile, Some(false));
        assert_eq!(parse(&["exec", "tsc", "--no-lockfile"]).lockfile, None);
    }

    #[test]
    fn parse_reads_the_directory_and_the_workspace_flag() {
        let cases: [(&[&str], Option<&str>, bool); 17] = [
            (&["install"], None, false),
            (&["-C", "docs", "install"], Some("docs"), false),
            (&["-Cdocs", "install"], Some("docs"), false),
            (&["-C=docs", "install"], Some("docs"), false),
            (&["-rC", "docs", "install"], Some("docs"), false),
            (&["--dir", "docs", "install"], Some("docs"), false),
            (&["--dir=docs", "install"], Some("docs"), false),
            (&["install", "--dir", "docs"], Some("docs"), false),
            (&["--prefix", "docs", "install"], Some("docs"), false),
            (&["install", "--ignore-workspace"], None, true),
            (&["install", "--ignore-workspace", "--no-ignore-workspace"], None, false),
            // arguments that pnpm gives to a child
            (&["run", "build", "--dir", "docs", "--ignore-workspace"], None, false),
            (&["install", "--", "-C", "docs"], None, false),
            (&["build", "--dir", "../dist"], None, false),
            (&["build", "-C", "docs", "--ignore-workspace"], None, false),
            (&["start", "--dir", "docs"], None, false),
            // before the script name, the option belongs to pnpm
            (&["--dir", "docs", "build"], Some("docs"), false),
        ];
        for (args, dir, ignore_workspace) in cases {
            let line = parse(args);
            assert_eq!(line.dir.as_deref(), dir, "{args:?}");
            assert_eq!(line.ignore_workspace, ignore_workspace, "{args:?}");
        }
        assert_eq!(parse(&["-C", "docs", "install"]).target_dir(), Some(cwd().join("docs")));
        assert_eq!(
            parse(&["-C", "../docs", "install"]).target_dir(),
            cwd().parent().map(|dir| dir.join("docs"))
        );
        assert_eq!(parse(&["install"]).target_dir(), None);
        assert_eq!(PnpmCommandLine::default().target_dir(), None);
    }

    #[test]
    fn parse_finds_the_commands_that_keep_the_pnpm_version() {
        let cases: [(&[&str], bool); 25] = [
            (&["dlx", "cowsay"], true),
            (&["--silent", "dlx", "cowsay"], true),
            (&["store", "path"], true),
            (&["add", "-g", "is-number"], true),
            (&["add", "--global", "is-number"], true),
            (&["add", "-gD", "is-number"], true),
            (&["install"], false),
            (&["recursive", "install"], false),
            // the value of an option is not the command
            (&["--filter", "dlx", "install"], false),
            (&["-C", "store", "install"], false),
            (&["-Fdlx", "install"], false),
            // a query of the global configuration
            (&["config", "get", "registry"], true),
            (&["c", "get", "registry"], true),
            (&["get", "registry"], true),
            (&["set", "registry", "https://example.com"], true),
            (&["config", "list"], true),
            (&["config", "get", "registry", "--location", "global"], true),
            // `--location project` selects the project
            (&["config", "get", "registry", "--location", "project"], false),
            (&["--location=project", "config", "get", "registry"], false),
            (&["get", "registry", "--location", "project"], false),
            (&["add", "-g", "is-number", "--location", "project"], false),
            // the arguments of a script
            (&["build", "-g"], false),
            (&["build", "config", "get", "registry"], false),
            // `config` is not the command
            (&["install", "config"], false),
            (&["--filter", "config", "install"], false),
        ];
        for (args, keeps_launcher) in cases {
            assert_eq!(parse(args).keeps_launcher, keeps_launcher, "{args:?}");
        }
        for tool in ["pnpx", "pnx"] {
            assert!(PnpmCommandLine::for_tool(tool, &cwd(), &["cowsay"]).keeps_launcher);
        }
        assert_eq!(PnpmCommandLine::for_tool("pn", &cwd(), &["dlx"]), parse(&["dlx"]));
        // the arguments of a different tool are not a pnpm command line
        assert_eq!(
            PnpmCommandLine::for_tool("npm", &cwd(), &["install", "--no-lockfile"]),
            PnpmCommandLine::default()
        );
    }

    #[test]
    fn pm_on_fail_follows_the_priority_of_pnpm() {
        let config_home = tempdir().unwrap();
        fs::write(config_home.path().join("config.yaml"), "pmOnFail: ignore\n").unwrap();
        let global = ("PNPM_CONFIG_HOME", config_home.path().to_str());

        // the global `config.yaml`, then `pnpm-workspace.yaml` over it
        let (_dir, root) = project(None);
        assert_eq!(resolve(&root, &["install"], &[]).pm_on_fail, None);
        assert_eq!(resolve(&root, &["install"], &[global]).pm_on_fail, Some(OnFail::Ignore));
        let (_dir, root) = project(Some("pmOnFail: download\n"));
        assert_eq!(resolve(&root, &["install"], &[global]).pm_on_fail, Some(OnFail::Download));

        // the environment over both files
        let upper = ("PNPM_CONFIG_PM_ON_FAIL", Some("warn"));
        let lower = ("pnpm_config_pm_on_fail", Some("error"));
        assert_eq!(resolve(&root, &["install"], &[global, upper]).pm_on_fail, Some(OnFail::Warn));
        assert_eq!(resolve(&root, &["install"], &[lower]).pm_on_fail, Some(OnFail::Error));
        // pnpm reads the upper-case name first, and an empty value counts as unset
        assert_eq!(resolve(&root, &["install"], &[upper, lower]).pm_on_fail, Some(OnFail::Warn));
        let empty = ("PNPM_CONFIG_PM_ON_FAIL", Some(""));
        assert_eq!(
            resolve(&root, &["install"], &[empty, lower]).pm_on_fail,
            Some(OnFail::Download)
        );

        // the command line over each other source
        let args = ["install", "--pm-on-fail=error"];
        assert_eq!(resolve(&root, &args, &[global, upper]).pm_on_fail, Some(OnFail::Error));
    }

    #[test]
    fn lockfile_settings_follow_the_priority_of_pnpm() {
        let (_dir, root) = project(Some("lockfile: false\nlockfileDir: from-yaml\n"));
        let settings = resolve(&root, &["install"], &[]);
        assert!(!settings.lockfile);
        assert_eq!(settings.lockfile_dir, Some(root.path.join("from-yaml")));

        let env = [
            ("PNPM_CONFIG_LOCKFILE", Some("true")),
            ("PNPM_CONFIG_LOCKFILE_DIR", Some("from-env")),
        ];
        let settings = resolve(&root, &["install"], &env);
        assert!(settings.lockfile);
        assert_eq!(settings.lockfile_dir, Some(root.path.join("from-env")));

        let args = ["install", "--no-lockfile", "--lockfile-dir", "from-cli"];
        let settings = resolve(&root, &args, &env);
        assert!(!settings.lockfile);
        assert_eq!(settings.lockfile_dir, Some(root.path.join("from-cli")));

        // the defaults, which the global `config.yaml` does not change
        let config_home = tempdir().unwrap();
        fs::write(config_home.path().join("config.yaml"), "lockfile: false\nlockfileDir: global\n")
            .unwrap();
        let global = ("PNPM_CONFIG_HOME", config_home.path().to_str());
        let (_dir, root) = project(None);
        let settings = resolve(&root, &["install"], &[global]);
        assert!(settings.lockfile);
        assert_eq!(settings.lockfile_dir, Some(root.path.to_absolute_path_buf()));
        assert!(!settings.switch_disabled);
    }

    // Each row agrees with `pnpm@12.28.0`. The lockfile of the root locks the version.
    #[test]
    fn lockfile_dir_is_that_of_the_project_that_pnpm_runs_in() {
        let (_dir, root) = project(Some("packages:\n  - member\n"));
        let dir = |name: &str| {
            let dir = root.path.join(name);
            fs::create_dir(&dir).unwrap();
            dir
        };
        // a member of the workspace, a project that the workspace does not
        // include, a workspace of its own, and a directory without a manifest
        let (member, docs, nested, empty) =
            (dir("member"), dir("docs"), dir("nested"), dir("empty"));
        for project in [&member, &docs, &nested] {
            fs::write(project.join("package.json"), "{}").unwrap();
        }
        fs::write(nested.join("pnpm-workspace.yaml"), "packages: []\n").unwrap();

        let cases: [(&AbsolutePath, &[&str], bool); 13] = [
            (&root.path, &["install"], true),
            (&member, &["install"], true),
            (&empty, &["install"], true),
            (&root.path, &["-C", "member", "install"], true),
            (&root.path, &["-C", "empty", "install"], true),
            (&docs, &["-C", "..", "install"], true),
            (&root.path, &["install", "--ignore-workspace"], true),
            // pnpm reads the manifest of a different project
            (&docs, &["install"], false),
            (&root.path, &["-C", "docs", "install"], false),
            (&root.path, &["--dir=nested", "install"], false),
            (&root.path, &["install", "--prefix", "nested"], false),
            (&member, &["install", "--ignore-workspace"], false),
            (&root.path, &["-C", "empty", "install", "--ignore-workspace"], false),
        ];
        for (cwd, args, reads_root) in cases {
            let expected = reads_root.then(|| root.path.to_absolute_path_buf());
            assert_eq!(
                resolve_in(&root, cwd, args, &[]).lockfile_dir,
                expected,
                "{cwd:?} {args:?}"
            );
        }

        // the environment names the workspace of each project
        let workspace_dir = ("NPM_CONFIG_WORKSPACE_DIR", root.path.as_path().to_str());
        let settings = resolve_in(&root, &docs, &["install"], &[workspace_dir]);
        assert_eq!(settings.lockfile_dir, Some(root.path.to_absolute_path_buf()));

        // a relative `--lockfile-dir` starts from the directory that pnpm runs in
        let args = ["-C", "member", "install", "--lockfile-dir", "locks"];
        let settings = resolve_in(&root, &root.path, &args, &[]);
        assert_eq!(settings.lockfile_dir, Some(member.join("locks")));

        // `--ignore-workspace` also stops the read of `pnpm-workspace.yaml`
        let (_dir, root) = project(Some("pmOnFail: ignore\nlockfileDir: locks\n"));
        let settings = resolve(&root, &["install"], &[]);
        assert_eq!(settings.pm_on_fail, Some(OnFail::Ignore));
        assert_eq!(settings.lockfile_dir, Some(root.path.join("locks")));
        let settings = resolve(&root, &["install", "--ignore-workspace"], &[]);
        assert_eq!(settings.pm_on_fail, None);
        assert_eq!(settings.lockfile_dir, Some(root.path.to_absolute_path_buf()));
    }

    #[test]
    fn switch_is_disabled_by_the_command_and_the_environment() {
        let (_dir, root) = project(None);
        assert!(resolve(&root, &["dlx", "cowsay"], &[]).switch_disabled);
        assert!(resolve(&root, &["add", "-g", "is-number"], &[]).switch_disabled);
        assert!(resolve(&root, &["config", "get", "registry"], &[]).switch_disabled);
        let project_query = ["config", "get", "registry", "--location", "project"];
        assert!(!resolve(&root, &project_query, &[]).switch_disabled);
        let disabled = ("npm_config_manage_package_manager_versions", Some("false"));
        assert!(resolve(&root, &["install"], &[disabled]).switch_disabled);
    }

    #[test]
    fn global_config_dir_follows_pnpm() {
        let dirs = tempdir().unwrap();
        let dir = |name: &str| AbsolutePathBuf::new(dirs.path().join(name)).unwrap();
        let (config_home, xdg, local_app_data, home) =
            (dir("config-home"), dir("xdg"), dir("local-app-data"), dir("home"));
        let vars = |config_home: Option<&AbsolutePathBuf>, xdg: Option<&AbsolutePathBuf>| {
            [
                ("PNPM_CONFIG_HOME", config_home.map(|dir| dir.as_path().as_os_str().to_owned())),
                ("XDG_CONFIG_HOME", xdg.map(|dir| dir.as_path().as_os_str().to_owned())),
                ("LOCALAPPDATA", Some(local_app_data.as_path().as_os_str().to_owned())),
                ("HOME", Some(home.as_path().as_os_str().to_owned())),
                ("USERPROFILE", Some(home.as_path().as_os_str().to_owned())),
            ]
        };

        EnvConfig::with_vars(vars(Some(&config_home), Some(&xdg)), |_| {
            assert_eq!(global_config_dir(), Some(config_home.clone()));
        });
        EnvConfig::with_vars(vars(None, Some(&xdg)), |_| {
            assert_eq!(global_config_dir(), Some(xdg.join("pnpm")));
        });
        let default = if cfg!(windows) {
            local_app_data.join("pnpm").join("config")
        } else if cfg!(target_os = "macos") {
            home.join("Library").join("Preferences").join("pnpm")
        } else {
            home.join(".config").join("pnpm")
        };
        EnvConfig::with_vars(vars(None, None), |_| {
            assert_eq!(global_config_dir(), Some(default));
        });
    }
}
