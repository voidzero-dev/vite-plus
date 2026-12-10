//! Predicts whether pnpm switches to the version that `pnpm-lock.yaml` locks.
//!
//! pnpm makes this decision before it runs a command. It reads its command
//! line, the `PNPM_CONFIG_*` environment variables, `pnpm-workspace.yaml`, and
//! its global `config.yaml`, in that order of priority. This module reads the
//! same sources for the settings that take part in the decision. It starts no
//! pnpm process.

use std::{env, future::Future, iter::Peekable};

use serde::de::DeserializeOwned;
use vp_shared::{EnvConfig, OnFail};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;
use vt_workspace::{WorkspaceFile, WorkspaceRoot};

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
pub(crate) const TEST_ENV: [(&str, Option<&str>); 12] = [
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
const COMMAND_PREFIXES: [&str; 3] = ["recursive", "multi", "m"];

/// Commands that run one script. Their arguments belong to the script.
const SCRIPT_SHORTCUTS: [&str; 5] = ["test", "t", "tst", "start", "stop"];

/// Commands that take a script or command name. The arguments after that name
/// belong to the child.
const FOREIGN_COMMANDS: [&str; 4] = ["run", "run-script", "exec", "create"];

/// Options that pnpm accepts before the command and whose value is the next
/// argument. The scan must not read that value as the command.
const VALUE_OPTIONS: [&str; 20] = [
    "changed-files-ignore-pattern",
    "dir",
    "env-file",
    "filter",
    "filter-prod",
    "http-proxy",
    "https-proxy",
    "loglevel",
    "no-proxy",
    "npmrc-auth-file",
    "prefix",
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
    /// The directory that pnpm starts in. A relative `lockfileDir` from the
    /// command line or the environment resolves against it.
    cwd: Option<AbsolutePathBuf>,
    /// pnpm does not switch for this command: the command is exempt or global.
    keeps_launcher: bool,
    lockfile: Option<bool>,
    lockfile_dir: Option<Str>,
    pm_on_fail: Option<OnFail>,
}

impl PnpmCommandLine {
    /// Read the arguments of a `pnpm` command that starts in `cwd`.
    ///
    /// The scan stops where pnpm stops: at `--`, and at the arguments that
    /// `run`, `exec`, `create` and the script shortcuts give to a child. pnpm
    /// runs an unknown command as a script. This scan does not know each pnpm
    /// command, so it reads the flags after an unknown command as flags of pnpm.
    #[must_use]
    pub fn parse<S: AsRef<str>>(cwd: &AbsolutePath, args: &[S]) -> Self {
        let mut line = Self { cwd: Some(cwd.to_absolute_path_buf()), ..Self::default() };
        let mut command = None;
        let mut args = args.iter().map(AsRef::as_ref).peekable();
        while let Some(arg) = args.next() {
            if arg == "--" {
                break;
            }
            if let Some(long) = arg.strip_prefix("--") {
                line.read_long_option(long, &mut args);
            } else if let Some(shorts) = arg.strip_prefix('-').filter(|shorts| !shorts.is_empty()) {
                // `-C <dir>` and `-F <pattern>` take a value: the rest of the
                // argument, or the next argument.
                if matches!(shorts, "C" | "F") {
                    args.next();
                } else if !shorts.starts_with(['C', 'F']) {
                    line.keeps_launcher |= shorts.contains('g');
                }
            } else {
                match command {
                    None if COMMAND_PREFIXES.contains(&arg) => {}
                    None if VERSION_EXEMPT_COMMANDS.contains(&arg) => {
                        line.keeps_launcher = true;
                        break;
                    }
                    None if SCRIPT_SHORTCUTS.contains(&arg) => break,
                    None => command = Some(arg),
                    // `arg` is the script or command name.
                    Some(command) if FOREIGN_COMMANDS.contains(&command) => break,
                    Some(_) => {}
                }
            }
        }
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

    fn read_long_option<'a>(
        &mut self,
        option: &'a str,
        args: &mut Peekable<impl Iterator<Item = &'a str>>,
    ) {
        let (name, value) = match option.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (option, None),
        };
        let name = match name.strip_prefix("config.") {
            // `--config.<key>=<value>` names a setting in kebab case or camel case.
            Some(key) => match (key, value) {
                (_, None) => return,
                ("pmOnFail", _) => "pm-on-fail",
                ("lockfileDir", _) => "lockfile-dir",
                (key, _) => key,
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
            "global" if value.is_none() => self.keeps_launcher = true,
            name if value.is_none() && VALUE_OPTIONS.contains(&name) => {
                args.next();
            }
            _ => {}
        }
    }
}

/// The pnpm settings that decide whether pnpm switches to the version that its
/// lockfile locks.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PnpmSwitchSettings {
    /// `pmOnFail`. It overrides the `onFail` of `devEngines.packageManager`.
    pub(crate) pm_on_fail: Option<OnFail>,
    /// `lockfile`. pnpm reads the locked version only when it uses the lockfile.
    pub(crate) lockfile: bool,
    /// The directory of `pnpm-lock.yaml`: `lockfileDir`, or the workspace root.
    pub(crate) lockfile_dir: AbsolutePathBuf,
    /// pnpm keeps the version that started it, whatever the policy is.
    pub(crate) switch_disabled: bool,
}

impl PnpmSwitchSettings {
    /// Read the settings for the pnpm command line in scope.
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
        let workspace = match &root.workspace_file {
            WorkspaceFile::PnpmWorkspaceYaml(file) => yaml_settings(file.content()),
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
        let cwd = line.cwd.as_deref().unwrap_or(&root.path);
        let lockfile_dir = line
            .lockfile_dir
            .or_else(|| env_setting("LOCKFILE_DIR").map(Str::from))
            .map(|dir| cwd.join(dir.as_str()))
            .or_else(|| {
                yaml_setting::<Str>(&workspace, "lockfileDir")
                    .map(|dir| root.path.join(dir.as_str()))
            })
            .unwrap_or_else(|| root.path.to_absolute_path_buf());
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
        let vars = TEST_ENV
            .into_iter()
            .filter(|(name, _)| vars.iter().all(|(set, _)| set != name))
            .chain(vars.iter().copied());
        EnvConfig::with_vars(vars, |_| {
            with_pnpm_command_line_sync(PnpmCommandLine::parse(&root.path, args), || {
                PnpmSwitchSettings::resolve(root)
            })
        })
    }

    // Each row agrees with `pnpm@12.28.0` in a project that locks `pnpm@12.7.0`.
    #[test]
    fn parse_reads_the_settings_of_a_pnpm_command() {
        use OnFail::Ignore;

        let cases: [(&[&str], Option<bool>, Option<OnFail>, Option<&str>); 22] = [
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
    fn parse_finds_the_commands_that_keep_the_pnpm_version() {
        let cases: [(&[&str], bool); 11] = [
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
        assert_eq!(settings.lockfile_dir, root.path.join("from-yaml"));

        let env = [
            ("PNPM_CONFIG_LOCKFILE", Some("true")),
            ("PNPM_CONFIG_LOCKFILE_DIR", Some("from-env")),
        ];
        let settings = resolve(&root, &["install"], &env);
        assert!(settings.lockfile);
        assert_eq!(settings.lockfile_dir, root.path.join("from-env"));

        let args = ["install", "--no-lockfile", "--lockfile-dir", "from-cli"];
        let settings = resolve(&root, &args, &env);
        assert!(!settings.lockfile);
        assert_eq!(settings.lockfile_dir, root.path.join("from-cli"));

        // the defaults, which the global `config.yaml` does not change
        let config_home = tempdir().unwrap();
        fs::write(config_home.path().join("config.yaml"), "lockfile: false\nlockfileDir: global\n")
            .unwrap();
        let global = ("PNPM_CONFIG_HOME", config_home.path().to_str());
        let (_dir, root) = project(None);
        let settings = resolve(&root, &["install"], &[global]);
        assert!(settings.lockfile);
        assert_eq!(settings.lockfile_dir, root.path.to_absolute_path_buf());
        assert!(!settings.switch_disabled);
    }

    #[test]
    fn switch_is_disabled_by_the_command_and_the_environment() {
        let (_dir, root) = project(None);
        assert!(resolve(&root, &["dlx", "cowsay"], &[]).switch_disabled);
        assert!(resolve(&root, &["add", "-g", "is-number"], &[]).switch_disabled);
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
