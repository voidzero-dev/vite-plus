//! Predicts whether pnpm switches to the version that `pnpm-lock.yaml` locks.
//!
//! pnpm makes this decision before it runs a command. It reads its command
//! line, the `PNPM_CONFIG_*` environment variables, `pnpm-workspace.yaml`, and
//! its global `config.yaml`, in that order of priority. This module reads the
//! same sources for the settings that take part in the decision. It also finds
//! the project that pnpm runs the command in, because pnpm reads the lockfile
//! of that project. It starts no pnpm process.

use std::{
    collections::HashMap,
    env,
    fs::File,
    future::Future,
    io::{BufRead, BufReader},
    iter::Peekable,
};

use serde::Deserialize;
use vp_shared::{DevEngineField, EnvConfig, OnFail};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;
use vt_workspace::{WorkspaceFile, WorkspaceRoot, find_workspace_root};

use crate::PackageManagerType;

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

/// The command line in scope. Outside a scope it is that of `pnpm install`,
/// which names no setting.
fn command_line_in_scope() -> PnpmCommandLine {
    COMMAND_LINE.try_with(Clone::clone).unwrap_or_default()
}

/// The names of a pnpm setting in the environment. pnpm reads the name in
/// upper case first, then in lower case. It does not read `npm_config_*`
/// variables for these settings.
const PM_ON_FAIL_VARS: [&str; 2] = ["PNPM_CONFIG_PM_ON_FAIL", "pnpm_config_pm_on_fail"];
const LOCKFILE_VARS: [&str; 2] = ["PNPM_CONFIG_LOCKFILE", "pnpm_config_lockfile"];
const LOCKFILE_DIR_VARS: [&str; 2] = ["PNPM_CONFIG_LOCKFILE_DIR", "pnpm_config_lockfile_dir"];

/// `managePackageManagerVersions`, which pnpm reads from the environment only.
const SWITCH_VARS: [&str; 4] = [
    "PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
    "pnpm_config_manage_package_manager_versions",
    "NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS",
    "npm_config_manage_package_manager_versions",
];

/// The workspace directory, which has priority over the search from the project.
const WORKSPACE_DIR_VARS: [&str; 4] = [
    "PNPM_CONFIG_WORKSPACE_DIR",
    "pnpm_config_workspace_dir",
    "NPM_CONFIG_WORKSPACE_DIR",
    "npm_config_workspace_dir",
];

/// The directory of the global `config.yaml` of pnpm.
const CONFIG_HOME_VAR: &str = "PNPM_CONFIG_HOME";

/// A directory without a `config.yaml`, for [`CONFIG_HOME_VAR`] in tests.
#[cfg(test)]
const NO_GLOBAL_CONFIG: &str =
    if cfg!(windows) { r"C:\vp-test-no-pnpm-config" } else { "/vp-test-no-pnpm-config" };

/// A `pnpm-lock.yaml` whose leading env document locks pnpm `version`, in the
/// layout that pnpm writes.
#[cfg(test)]
pub(crate) fn env_lockfile(version: &str) -> Str {
    vt_str::format!(
        "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {{}}\n    \
         packageManagerDependencies:\n      pnpm:\n        specifier: {version}\n        \
         version: {version}\n\npackages:\n\n  pnpm@{version}:\n    resolution: \
         {{integrity: sha512-test}}\n\nsnapshots:\n\n  pnpm@{version}: {{}}\n\n---\n\
         lockfileVersion: '9.0'\n\nimporters:\n\n  .: {{}}\n"
    )
}

/// The variables that pnpm reads for this decision, unset, and a global
/// configuration directory without a `config.yaml`. Tests set them so that the
/// environment and the global `config.yaml` of the developer cannot change a
/// result.
#[cfg(test)]
pub(crate) fn test_env<'a>() -> impl Iterator<Item = (&'static str, Option<&'a str>)> {
    [
        &PM_ON_FAIL_VARS[..],
        &LOCKFILE_VARS,
        &LOCKFILE_DIR_VARS,
        &SWITCH_VARS,
        &WORKSPACE_DIR_VARS,
        &[vp_shared::env_vars::XDG_CONFIG_HOME],
    ]
    .into_iter()
    .flatten()
    .map(|name| (*name, None))
    .chain([(CONFIG_HOME_VAR, Some(NO_GLOBAL_CONFIG))])
}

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

/// Commands that take a script or command name. The arguments after that name
/// belong to the child.
const FOREIGN_COMMANDS: [&str; 4] = ["run", "run-script", "exec", "create"];

/// Commands that read the global configuration of pnpm. pnpm does not check
/// the project version for them, unless `--location project` selects the
/// project.
const GLOBAL_CONFIG_COMMANDS: [&str; 4] = ["config", "c", "get", "set"];

/// The other commands and aliases of pnpm 12.28.0, from `CliCommand` in
/// `pnpm/crates/cli/src/cli_args/cli_command/commands.rs` of pnpm. pnpm reads
/// the options of these commands.
///
/// The tables hold each name that pnpm gives to a command, without `test`,
/// `t`, `tst`, `start` and `stop`. Those commands run one script, so pnpm reads
/// them in the same way as the name of a script. Compare the tables with that
/// file when pnpm adds a command.
const OTHER_COMMANDS: [&str; 98] = [
    "access",
    "add",
    "adduser",
    "approve",
    "approve-builds",
    "audit",
    "bin",
    "bugs",
    "cache",
    "catalog",
    "change",
    "ci",
    "clean",
    "clean-install",
    "dedupe",
    "deploy",
    "deprecate",
    "dislink",
    "dist-tag",
    "dist-tags",
    "docs",
    "fetch",
    "find",
    "fund",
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
    "s",
    "sbom",
    "se",
    "search",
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

/// How pnpm reads the word that names its command.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CommandKind {
    /// One of [`COMMAND_PREFIXES`].
    Prefix,
    /// One of [`VERSION_EXEMPT_COMMANDS`].
    VersionExempt,
    /// One of [`FOREIGN_COMMANDS`].
    Foreign,
    /// One of [`GLOBAL_CONFIG_COMMANDS`].
    GlobalConfig,
    /// One of [`OTHER_COMMANDS`].
    Other,
}

impl CommandKind {
    /// The kind of the command `word`. `None` for a word that is not in a
    /// table: it names a script. `pnpm build` is `pnpm run build`, and the
    /// arguments after `build` belong to the script.
    fn of(word: &str) -> Option<Self> {
        [
            (&COMMAND_PREFIXES[..], Self::Prefix),
            (&VERSION_EXEMPT_COMMANDS, Self::VersionExempt),
            (&FOREIGN_COMMANDS, Self::Foreign),
            (&GLOBAL_CONFIG_COMMANDS, Self::GlobalConfig),
            (&OTHER_COMMANDS, Self::Other),
        ]
        .into_iter()
        .find_map(|(commands, kind)| commands.contains(&word).then_some(kind))
    }
}

/// The manifest of a pnpm project.
pub(crate) const PROJECT_MANIFESTS: [&str; 3] = ["package.json", "package.json5", "package.yaml"];

/// A directory that holds a manifest or one of these is a project. Without
/// `--dir`, pnpm runs a command in the nearest project at or above the
/// directory that it starts in.
pub(crate) const OTHER_PROJECT_MARKERS: [&str; 4] =
    ["node_modules", WORKSPACE_MANIFEST, "Cargo.toml", "pyproject.toml"];

pub(crate) const WORKSPACE_MANIFEST: &str = "pnpm-workspace.yaml";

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
    /// `run`, `exec`, `create` and a script name give to a child.
    #[must_use]
    pub(crate) fn parse<S: AsRef<str>>(cwd: &AbsolutePath, args: &[S]) -> Self {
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
                    None => match CommandKind::of(arg) {
                        Some(CommandKind::Prefix) => {}
                        Some(CommandKind::VersionExempt) => {
                            scope.exempt = true;
                            break;
                        }
                        // `arg` is the name of a script.
                        None => break,
                        kind => {
                            scope.reads_global_config = kind == Some(CommandKind::GlobalConfig);
                            command = kind;
                        }
                    },
                    // `arg` is the script or command name.
                    Some(CommandKind::Foreign) => break,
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
        use PackageManagerType::Pnpm;

        if PackageManagerType::from_tool(tool) != Some(Pnpm) {
            Self::default()
        } else if Pnpm.bin_name_for_tool(tool) == "pnpx" {
            Self::parse(cwd, &["dlx"])
        } else {
            Self::parse(cwd, args)
        }
    }

    /// The directory that `--dir` names. pnpm runs the command there, so the
    /// project in that directory declares the package manager.
    #[must_use]
    pub fn target_dir(&self) -> Option<AbsolutePathBuf> {
        self.cwd.as_deref()?.join(self.dir.as_deref()?).clean()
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
                    PROJECT_MANIFESTS
                        .iter()
                        .chain(&OTHER_PROJECT_MARKERS)
                        .any(|marker| dir.join(marker).as_path().exists())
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

/// The workspace directory that the environment names. An empty variable
/// counts as unset.
fn env_workspace_dir() -> Option<AbsolutePathBuf> {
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
///
/// The priority of the sources is that of pnpm: the command line, the
/// environment, `pnpm-workspace.yaml`, then the global `config.yaml`. The
/// global file gives `pmOnFail` only. pnpm does not read `lockfile` or
/// `lockfileDir` from it for this decision.
pub(crate) struct PnpmSwitchSettings<'a> {
    line: PnpmCommandLine,
    /// The workspace of the manifest that declares the pnpm version.
    root: &'a WorkspaceRoot,
    workspace: YamlSettings,
}

impl<'a> PnpmSwitchSettings<'a> {
    /// The settings for the pnpm command line in scope. `root` holds the
    /// manifest that declares the pnpm version.
    pub(crate) fn resolve(root: &'a WorkspaceRoot) -> Self {
        Self::for_line(root, command_line_in_scope())
    }

    fn for_line(root: &'a WorkspaceRoot, line: PnpmCommandLine) -> Self {
        let workspace = match &root.workspace_file {
            WorkspaceFile::PnpmWorkspaceYaml(file) if !line.ignore_workspace => {
                YamlSettings::parse(file.content())
            }
            _ => YamlSettings::default(),
        };
        Self { line, root, workspace }
    }

    /// `pmOnFail`. It overrides the `onFail` of `devEngines.packageManager`.
    pub(crate) fn pm_on_fail(&self) -> Option<OnFail> {
        self.line
            .pm_on_fail
            .or_else(|| env_setting(PM_ON_FAIL_VARS).as_deref().and_then(OnFail::parse))
            .or_else(|| self.workspace.pm_on_fail())
            .or_else(global_pm_on_fail)
    }

    /// The policy that pnpm applies to the `devEngines.packageManager` entry at
    /// `index`. pnpm defaults a single declaration to download and uses
    /// positional defaults for arrays. `pmOnFail` overrides both.
    pub(crate) fn effective_on_fail(&self, field: &DevEngineField, index: usize) -> OnFail {
        self.pm_on_fail().unwrap_or_else(|| match field {
            DevEngineField::Single(entry) => entry.on_fail.unwrap_or(OnFail::Download),
            DevEngineField::Multiple(_) => field.effective_on_fail(index),
        })
    }

    /// `lockfile`. pnpm reads the locked version only when it uses the lockfile.
    fn lockfile(&self) -> bool {
        self.line
            .lockfile
            .or_else(|| env_setting(LOCKFILE_VARS)?.parse().ok())
            .or_else(|| self.workspace.lockfile())
            .unwrap_or(true)
    }

    /// The directory of the `pnpm-lock.yaml` that locks the version for the
    /// manifest of `root`: `lockfileDir`, or the workspace root. `None` when
    /// pnpm runs the command in a different project, so that it reads a
    /// different manifest.
    fn lockfile_dir(&self) -> Option<AbsolutePathBuf> {
        let root_dir = &*self.root.path;
        let project = self.line.project();
        // Without a command line, pnpm runs in the project of `root`.
        if project.as_ref().is_some_and(|project| !same_dir(&project.manifest_dir, root_dir)) {
            return None;
        }
        let run_dir = project.as_ref().map_or(root_dir, |project| &*project.run_dir);
        Some(
            self.line
                .lockfile_dir
                .as_deref()
                .map(|dir| run_dir.join(dir))
                .or_else(|| env_setting(LOCKFILE_DIR_VARS).map(|dir| run_dir.join(dir)))
                .or_else(|| self.workspace.lockfile_dir().map(|dir| root_dir.join(dir)))
                .unwrap_or_else(|| root_dir.to_absolute_path_buf()),
        )
    }
}

/// Narrow a pnpm `devEngines.packageManager` range to the version that pnpm runs.
///
/// pnpm 11 and later record the version they install with in the env document of
/// `pnpm-lock.yaml`. On startup, pnpm switches to that version when it satisfies
/// the range, whichever version launched it. Vite+ launches that version
/// directly. pnpm then does not download it a second time, and an offline run
/// does not depend on pnpm's own cache.
///
/// pnpm switches only under the `download` policy, and reads the locked version
/// only when it uses the lockfile. Otherwise pnpm runs any launcher that
/// satisfies the range, and this function returns `None` to keep the range.
///
/// `root` holds the manifest that declares the range in the
/// `devEngines.packageManager` entry of `field` at `index`.
pub(crate) fn locked_range_version(
    root: &WorkspaceRoot,
    field: &DevEngineField,
    index: usize,
    version_req: &str,
) -> Option<Str> {
    if semver::Version::parse(version_req).is_ok() {
        return None;
    }
    let range = js_semver::Range::parse(version_req).ok()?;
    // The checks go from the source that costs the least to read to the one
    // that costs the most: the command line and the environment, then
    // `pnpm-workspace.yaml`, the global `config.yaml`, and the lockfile.
    let line = command_line_in_scope();
    if switch_disabled(&line) {
        return None;
    }
    let settings = PnpmSwitchSettings::for_line(root, line);
    if !settings.lockfile() || settings.effective_on_fail(field, index) != OnFail::Download {
        return None;
    }
    let locked = env_lockfile_version(&settings.lockfile_dir()?)?;
    if !range.satisfies(&locked) {
        return None;
    }
    tracing::debug!("pnpm-lock.yaml locks pnpm {locked}, which satisfies {version_req}");
    Some(locked.to_string().into())
}

/// Whether pnpm keeps the version that started it, whatever the policy is: the
/// command of `line` does not belong to the project, or the environment stops
/// the switch.
fn switch_disabled(line: &PnpmCommandLine) -> bool {
    line.keeps_launcher
        || SWITCH_VARS.iter().any(|name| {
            env::var_os(name)
                .is_some_and(|value| value.to_str().and_then(parse_bool) == Some(false))
        })
}

/// Read the pnpm version that the env document of `<dir>/pnpm-lock.yaml` locks
/// under `importers["."].packageManagerDependencies`.
///
/// Like pnpm, read the env document only when the file opens with it: a `---`
/// line, then the document up to the next `---` line. The read stops there, so
/// the dependency graph after it stays unread.
fn env_lockfile_version(dir: &AbsolutePath) -> Option<js_semver::Version> {
    #[derive(Deserialize)]
    struct EnvLockfile {
        #[serde(default)]
        importers: HashMap<Str, EnvImporter>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct EnvImporter {
        #[serde(default)]
        package_manager_dependencies: HashMap<Str, LockedDependency>,
    }
    #[derive(Deserialize)]
    struct LockedDependency {
        version: Str,
    }

    fn is_separator(line: &str) -> bool {
        line.trim_end_matches(['\r', '\n']) == "---"
    }

    let mut reader = BufReader::new(File::open(dir.join("pnpm-lock.yaml")).ok()?);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    if !is_separator(line.strip_prefix('\u{feff}').unwrap_or(&line)) {
        return None;
    }
    let mut document = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 || is_separator(&line) {
            break;
        }
        document.push_str(&line);
    }
    let env_lockfile: EnvLockfile = serde_norway::from_str(&document).ok()?;
    let locked =
        &env_lockfile.importers.get(".")?.package_manager_dependencies.get("pnpm")?.version;
    js_semver::Version::parse(locked).ok()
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

/// The pnpm setting in the first variable of `names` that is set. An empty
/// value counts as unset.
fn env_setting(names: [&str; 2]) -> Option<String> {
    let value = names.into_iter().find_map(env::var_os)?;
    value.into_string().ok().filter(|value| !value.is_empty())
}

/// The settings that this module reads from a YAML file of pnpm. An invalid
/// file reads as empty, and a value of a different type reads as absent.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct YamlSettings {
    pm_on_fail: Option<serde_norway::Value>,
    lockfile: Option<serde_norway::Value>,
    lockfile_dir: Option<serde_norway::Value>,
}

impl YamlSettings {
    fn parse(content: &[u8]) -> Self {
        serde_norway::from_slice(content).unwrap_or_default()
    }

    fn pm_on_fail(&self) -> Option<OnFail> {
        OnFail::parse(self.pm_on_fail.as_ref()?.as_str()?)
    }

    fn lockfile(&self) -> Option<bool> {
        self.lockfile.as_ref()?.as_bool()
    }

    fn lockfile_dir(&self) -> Option<&str> {
        self.lockfile_dir.as_ref()?.as_str()
    }
}

/// `pmOnFail` in the global `config.yaml` of pnpm.
fn global_pm_on_fail() -> Option<OnFail> {
    let content = std::fs::read(global_config_dir()?.join("config.yaml")).ok()?;
    YamlSettings::parse(&content).pm_on_fail()
}

/// The directory of the global `config.yaml` of pnpm: `PNPM_CONFIG_HOME`, then
/// `$XDG_CONFIG_HOME/pnpm`, then the default of the platform. An empty variable
/// counts as unset.
pub(crate) fn global_config_dir() -> Option<AbsolutePathBuf> {
    dir_from_env(CONFIG_HOME_VAR).or_else(default_global_config_dir)
}

/// The same directory without `PNPM_CONFIG_HOME`, which pnpm 11 and older do not read.
pub(crate) fn default_global_config_dir() -> Option<AbsolutePathBuf> {
    if let Some(xdg_config_home) = dir_from_env(vp_shared::env_vars::XDG_CONFIG_HOME) {
        return Some(xdg_config_home.join("pnpm"));
    }
    if cfg!(windows)
        && let Some(local_app_data) = dir_from_env("LOCALAPPDATA")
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

fn dir_from_env(name: &str) -> Option<AbsolutePathBuf> {
    let value = env::var_os(name).filter(|value| !value.is_empty())?;
    AbsolutePathBuf::new(value.into())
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

    type Vars<'a> = &'a [(&'static str, Option<&'a str>)];

    /// Run `read` under [`test_env`] with `vars` on top.
    fn with_env<R>(vars: Vars, read: impl FnOnce() -> R) -> R {
        EnvConfig::with_vars(test_env().chain(vars.iter().copied()), |_| read())
    }

    /// Read a setting for the pnpm command `args` that starts in `cwd`.
    fn setting_in<'a, R>(
        root: &'a WorkspaceRoot,
        cwd: &AbsolutePath,
        args: &[&str],
        vars: Vars,
        read: impl FnOnce(&PnpmSwitchSettings<'a>) -> R,
    ) -> R {
        let line = PnpmCommandLine::parse(cwd, args);
        with_env(vars, || read(&PnpmSwitchSettings::for_line(root, line)))
    }

    fn pm_on_fail(root: &WorkspaceRoot, args: &[&str], vars: Vars) -> Option<OnFail> {
        setting_in(root, &root.path, args, vars, PnpmSwitchSettings::pm_on_fail)
    }

    fn lockfile(root: &WorkspaceRoot, args: &[&str], vars: Vars) -> bool {
        setting_in(root, &root.path, args, vars, PnpmSwitchSettings::lockfile)
    }

    fn lockfile_dir(root: &WorkspaceRoot, args: &[&str], vars: Vars) -> Option<AbsolutePathBuf> {
        lockfile_dir_in(root, &root.path, args, vars)
    }

    fn lockfile_dir_in(
        root: &WorkspaceRoot,
        cwd: &AbsolutePath,
        args: &[&str],
        vars: Vars,
    ) -> Option<AbsolutePathBuf> {
        setting_in(root, cwd, args, vars, PnpmSwitchSettings::lockfile_dir)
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
        assert_eq!(pm_on_fail(&root, &["install"], &[]), None);
        assert_eq!(pm_on_fail(&root, &["install"], &[global]), Some(OnFail::Ignore));
        let (_dir, root) = project(Some("pmOnFail: download\n"));
        assert_eq!(pm_on_fail(&root, &["install"], &[global]), Some(OnFail::Download));

        // the environment over both files
        let upper = ("PNPM_CONFIG_PM_ON_FAIL", Some("warn"));
        let lower = ("pnpm_config_pm_on_fail", Some("error"));
        assert_eq!(pm_on_fail(&root, &["install"], &[global, upper]), Some(OnFail::Warn));
        assert_eq!(pm_on_fail(&root, &["install"], &[lower]), Some(OnFail::Error));
        // an empty value counts as unset
        let empty = ("PNPM_CONFIG_PM_ON_FAIL", Some(""));
        assert_eq!(pm_on_fail(&root, &["install"], &[empty]), Some(OnFail::Download));
        // pnpm reads the upper-case name first. On Windows, the two names are
        // one variable.
        if !cfg!(windows) {
            assert_eq!(pm_on_fail(&root, &["install"], &[upper, lower]), Some(OnFail::Warn));
            assert_eq!(pm_on_fail(&root, &["install"], &[empty, lower]), Some(OnFail::Download));
        }

        // the command line over each other source
        let args = ["install", "--pm-on-fail=error"];
        assert_eq!(pm_on_fail(&root, &args, &[global, upper]), Some(OnFail::Error));
    }

    #[test]
    fn lockfile_settings_follow_the_priority_of_pnpm() {
        let (_dir, root) = project(Some("lockfile: false\nlockfileDir: from-yaml\n"));
        assert!(!lockfile(&root, &["install"], &[]));
        assert_eq!(lockfile_dir(&root, &["install"], &[]), Some(root.path.join("from-yaml")));

        let env = [
            ("PNPM_CONFIG_LOCKFILE", Some("true")),
            ("PNPM_CONFIG_LOCKFILE_DIR", Some("from-env")),
        ];
        assert!(lockfile(&root, &["install"], &env));
        assert_eq!(lockfile_dir(&root, &["install"], &env), Some(root.path.join("from-env")));

        let args = ["install", "--no-lockfile", "--lockfile-dir", "from-cli"];
        assert!(!lockfile(&root, &args, &env));
        assert_eq!(lockfile_dir(&root, &args, &env), Some(root.path.join("from-cli")));

        // the defaults, which the global `config.yaml` does not change
        let config_home = tempdir().unwrap();
        fs::write(config_home.path().join("config.yaml"), "lockfile: false\nlockfileDir: global\n")
            .unwrap();
        let global = ("PNPM_CONFIG_HOME", config_home.path().to_str());
        let (_dir, root) = project(None);
        assert!(lockfile(&root, &["install"], &[global]));
        assert_eq!(
            lockfile_dir(&root, &["install"], &[global]),
            Some(root.path.to_absolute_path_buf())
        );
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
            assert_eq!(lockfile_dir_in(&root, cwd, args, &[]), expected, "{cwd:?} {args:?}");
        }

        // the environment names the workspace of each project
        let workspace_dir = ("NPM_CONFIG_WORKSPACE_DIR", root.path.as_path().to_str());
        assert_eq!(
            lockfile_dir_in(&root, &docs, &["install"], &[workspace_dir]),
            Some(root.path.to_absolute_path_buf())
        );

        // a relative `--lockfile-dir` starts from the directory that pnpm runs in
        let args = ["-C", "member", "install", "--lockfile-dir", "locks"];
        assert_eq!(lockfile_dir(&root, &args, &[]), Some(member.join("locks")));

        // `--ignore-workspace` also stops the read of `pnpm-workspace.yaml`
        let (_dir, root) = project(Some("pmOnFail: ignore\nlockfileDir: locks\n"));
        assert_eq!(pm_on_fail(&root, &["install"], &[]), Some(OnFail::Ignore));
        assert_eq!(lockfile_dir(&root, &["install"], &[]), Some(root.path.join("locks")));
        let args = ["install", "--ignore-workspace"];
        assert_eq!(pm_on_fail(&root, &args, &[]), None);
        assert_eq!(lockfile_dir(&root, &args, &[]), Some(root.path.to_absolute_path_buf()));
    }

    #[test]
    fn switch_is_disabled_by_the_command_and_the_environment() {
        let disabled = |args: &[&str], vars: Vars| with_env(vars, || switch_disabled(&parse(args)));
        assert!(!disabled(&["install"], &[]));
        assert!(disabled(&["dlx", "cowsay"], &[]));
        assert!(disabled(&["add", "-g", "is-number"], &[]));
        assert!(disabled(&["config", "get", "registry"], &[]));
        assert!(!disabled(&["config", "get", "registry", "--location", "project"], &[]));
        let off = ("npm_config_manage_package_manager_versions", Some("false"));
        assert!(disabled(&["install"], &[off]));
    }

    #[test]
    fn env_lockfile_version_reads_only_the_leading_document() {
        use cow_utils::CowUtils;

        let dir = tempdir().unwrap();
        let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        let lockfile = root.join("pnpm-lock.yaml");
        let locked = |content: &str| {
            fs::write(&lockfile, content).unwrap();
            env_lockfile_version(&root).map(|version| version.to_string())
        };
        let env_lockfile = env_lockfile("12.7.0");

        assert_eq!(locked(&env_lockfile).as_deref(), Some("12.7.0"));
        // a Windows checkout can add a byte-order mark and CRLF line endings
        assert_eq!(
            locked(&vt_str::format!("\u{feff}{}", env_lockfile.cow_replace('\n', "\r\n")))
                .as_deref(),
            Some("12.7.0")
        );
        // a project without dependencies has only the env document
        let env_only = &env_lockfile[..env_lockfile.rfind("---\n").unwrap()];
        assert_eq!(locked(env_only).as_deref(), Some("12.7.0"));
        // without a leading `---` line the file holds only the main document,
        // which pnpm never reads for its own version
        assert_eq!(locked(env_lockfile.strip_prefix("---\n").unwrap()), None);
        // an env document without a pnpm entry, or with an invalid version
        assert_eq!(
            locked("---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n"),
            None
        );
        assert_eq!(locked(&env_lockfile.cow_replace("version: 12.7.0", "version: next")), None);

        fs::remove_file(&lockfile).unwrap();
        assert_eq!(env_lockfile_version(&root), None);
    }

    #[test]
    fn each_command_is_in_one_table() {
        let tables: [&[&str]; 5] = [
            &COMMAND_PREFIXES,
            &VERSION_EXEMPT_COMMANDS,
            &FOREIGN_COMMANDS,
            &GLOBAL_CONFIG_COMMANDS,
            &OTHER_COMMANDS,
        ];
        let mut commands = tables.concat();
        commands.sort_unstable();
        let total = commands.len();
        commands.dedup();
        assert_eq!(commands.len(), total);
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
