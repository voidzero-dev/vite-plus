//! Typed clap surface for every package-manager command.
//!
//! [`PackageManagerCommand`] is flattened into both the global CLI and the
//! local NAPI CLI. Each variant owns the same typed argument value that is
//! later diagnosed and resolved for the detected package manager. There is no
//! parser-to-options compatibility layer between clap and dispatch.

use clap::Subcommand;
use vt_path::AbsolutePath;

use crate::{
    Error, PackageManager, PackageManagerType, PnpmCommandLine,
    resolution::{
        AddArgs, ApproveBuildsArgs, AuditArgs, CacheArgs, CiArgs, CommandResolution, ConfigCommand,
        DedupeArgs, DeprecateArgs, DistTagCommand, DlxArgs, FundArgs, InstallArgs, LicensesCommand,
        LinkArgs, ListArgs, LoginArgs, LogoutArgs, OutdatedArgs, OutdatedFormat, OwnerCommand,
        PackArgs, PatchArgs, PatchCommitArgs, PingArgs, PkgCommand, PruneArgs, PublishArgs,
        RebuildArgs, RemoveArgs, Resolution, SearchArgs, StageCommand, TeamCommand, TokenCommand,
        UnlinkArgs, UpdateArgs, VersionArgs, ViewArgs, WhoamiArgs, WhyArgs,
        resolve_for_manager as resolve_args_for_manager,
    },
};

/// The first pnpm version that records its version in the env document of
/// `pnpm-lock.yaml`. A locked version is never lower.
const PNPM_ENV_LOCKFILE_VERSION: &str = "11.0.0";

// Nested `pm` commands with top-level equivalents also use this hint.
const PACKAGE_MANAGER_HELP: &str = "\
Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)";

fn with_package_manager_help(command: clap::Command) -> clap::Command {
    // Flattening also passes us commands already added by the parent CLI.
    if PackageManagerCommand::has_subcommand(command.get_name()) {
        command.after_help(PACKAGE_MANAGER_HELP)
    } else {
        command
    }
}

/// A parsed package-manager command.
///
/// The variants intentionally hold the production resolver argument types
/// directly. Aliases match the existing public `vp` command surface.
#[derive(Subcommand, Clone, Debug, PartialEq, Eq)]
#[command(mut_subcommands = with_package_manager_help)]
pub enum PackageManagerCommand {
    /// Install all dependencies, or add packages if package names are provided
    #[command(visible_alias = "i")]
    Install(InstallArgs),

    /// Add packages to dependencies
    Add(AddArgs),

    /// Remove packages from dependencies
    #[command(visible_alias = "rm", visible_alias = "un", visible_alias = "uninstall")]
    Remove(RemoveArgs),

    /// Update packages
    #[command(visible_alias = "up")]
    Update(UpdateArgs),

    /// Deduplicate dependencies
    Dedupe(DedupeArgs),

    /// Check for outdated packages
    Outdated(OutdatedArgs),

    /// Show why a package is installed
    #[command(visible_alias = "explain")]
    Why(WhyArgs),

    /// View package information from the registry
    #[command(visible_alias = "view", visible_alias = "show")]
    Info(ViewArgs),

    /// Link packages for local development
    #[command(visible_alias = "ln")]
    Link(LinkArgs),

    /// Unlink packages
    Unlink(UnlinkArgs),

    /// Download and execute a package without installing it globally
    Dlx(DlxArgs),

    /// Forward a command to the package manager
    #[command(subcommand)]
    Pm(PmCommand),
}

/// Commands nested below `vp pm`.
#[derive(Subcommand, Clone, Debug, PartialEq, Eq)]
pub enum PmCommand {
    /// Clean install dependencies for CI environments
    Ci(CiArgs),

    /// Approve dependency lifecycle scripts (install/postinstall) to run
    #[command(name = "approve-builds")]
    ApproveBuilds(ApproveBuildsArgs),

    /// Remove unnecessary packages
    Prune(PruneArgs),

    /// Prepare a package for local patching
    Patch(PatchArgs),

    /// Commit a prepared package patch
    #[command(name = "patch-commit")]
    PatchCommit(PatchCommitArgs),

    /// Create a tarball of the package
    Pack(PackArgs),

    /// List installed packages
    #[command(visible_alias = "ls", after_help = PACKAGE_MANAGER_HELP)]
    List(ListArgs),

    /// Inspect licenses of installed dependencies
    #[command(subcommand)]
    Licenses(LicensesCommand),

    /// View package information from the registry
    #[command(visible_alias = "info", visible_alias = "show", after_help = PACKAGE_MANAGER_HELP)]
    View(ViewArgs),

    /// Forward the native package version command
    Version(VersionArgs),

    /// Manage package.json fields
    #[command(subcommand)]
    Pkg(PkgCommand),

    /// Publish package to registry
    Publish(PublishArgs),

    /// Stage a package for publishing (npm staged publishing workflow)
    #[command(subcommand)]
    Stage(StageCommand),

    /// Manage package owners
    #[command(subcommand, visible_alias = "author")]
    Owner(OwnerCommand),

    /// Manage organization teams and memberships
    #[command(subcommand)]
    Team(TeamCommand),

    /// Manage package cache
    Cache(CacheArgs),

    /// Manage package manager configuration
    #[command(subcommand, visible_alias = "c")]
    Config(ConfigCommand),

    /// Log in to a registry
    #[command(visible_alias = "adduser")]
    Login(LoginArgs),

    /// Log out from a registry
    Logout(LogoutArgs),

    /// Show the current logged-in user
    Whoami(WhoamiArgs),

    /// Manage authentication tokens
    #[command(subcommand)]
    Token(TokenCommand),

    /// Run a security audit
    Audit(AuditArgs),

    /// Manage distribution tags
    #[command(name = "dist-tag", subcommand)]
    DistTag(DistTagCommand),

    /// Deprecate a package version
    Deprecate(DeprecateArgs),

    /// Search for packages in the registry
    Search(SearchArgs),

    /// Rebuild native modules
    #[command(visible_alias = "rb", after_help = PACKAGE_MANAGER_HELP)]
    Rebuild(RebuildArgs),

    /// Show funding information for installed packages
    Fund(FundArgs),

    /// Ping the registry
    Ping(PingArgs),
}

/// A package-manager command handled by Vite+'s managed global-package store.
///
/// This borrowed projection keeps the clap argument layout private while
/// exposing the small set of values required by the global CLI dispatcher.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManagedGlobalCommand<'a> {
    /// Install packages into the managed global store.
    Install {
        packages: &'a [String],
        node: Option<&'a str>,
        force: bool,
        ignore_scripts: bool,
        concurrency: Option<usize>,
    },
    /// Remove packages from the managed global store.
    Remove { packages: &'a [String], dry_run: bool },
    /// Update packages in the managed global store.
    Update {
        packages: &'a [String],
        latest: bool,
        concurrency: Option<usize>,
        reinstall_node_mismatch: bool,
        ignore_node_mismatch: bool,
    },
    /// Check managed global packages for updates.
    Outdated {
        packages: &'a [String],
        long: bool,
        format: Option<OutdatedFormat>,
        concurrency: Option<usize>,
    },
    /// List packages in the managed global store.
    List { json: bool, pattern: Option<&'a str> },
}

impl PackageManagerCommand {
    /// Build a `dlx` command for callers that do not use the clap parser.
    #[must_use]
    pub fn dlx(package: Vec<String>, shell_mode: bool, silent: bool, args: Vec<String>) -> Self {
        Self::Dlx(DlxArgs { package, shell_mode, silent, args })
    }

    /// The pnpm command line that this command resolves to, for the selection of
    /// the pnpm version.
    ///
    /// pnpm is not selected yet, so the command resolves for
    /// [`PNPM_ENV_LOCKFILE_VERSION`]. pnpm reads the flags that count here in the
    /// same way from that version on.
    #[must_use]
    pub fn pnpm_command_line(&self, cwd: &AbsolutePath) -> PnpmCommandLine {
        let pnpm = PackageManager::from_bin_prefix(
            PackageManagerType::Pnpm,
            PNPM_ENV_LOCKFILE_VERSION,
            cwd.to_absolute_path_buf(),
        );
        match self.clone().resolve_for_manager(&pnpm).map(|resolution| resolution.outcome) {
            Ok(CommandResolution::Run(command)) if command.program == "pnpm" => {
                PnpmCommandLine::parse(cwd, &command.args)
            }
            _ => PnpmCommandLine::default(),
        }
    }

    /// Resolve this parsed command for a detected package manager.
    ///
    /// `install <packages>` normalizes directly into [`AddArgs`]. This is the
    /// only command whose typed clap shape selects between two resolvers.
    pub(crate) fn resolve_for_manager(self, manager: &PackageManager) -> Result<Resolution, Error> {
        match self {
            Self::Install(args) => args.resolve_for_manager(manager),
            Self::Add(args) => resolve_args_for_manager(manager, args),
            Self::Remove(args) => resolve_args_for_manager(manager, args),
            Self::Update(args) => resolve_args_for_manager(manager, args),
            Self::Dedupe(args) => resolve_args_for_manager(manager, args),
            Self::Outdated(args) => resolve_args_for_manager(manager, args),
            Self::Why(args) => resolve_args_for_manager(manager, args),
            Self::Info(args) => resolve_args_for_manager(manager, args),
            Self::Link(args) => resolve_args_for_manager(manager, args),
            Self::Unlink(args) => resolve_args_for_manager(manager, args),
            Self::Dlx(args) => resolve_args_for_manager(manager, args),
            Self::Pm(command) => command.resolve_for_manager(manager),
        }
    }

    /// Whether this command must bypass normal dispatch and use Vite+'s
    /// managed global-package store.
    #[must_use]
    pub fn is_managed_global(&self) -> bool {
        self.managed_global_command().is_some()
    }

    /// Borrow the values needed by Vite+'s managed global-package dispatcher.
    ///
    /// Returns `None` when normal package-manager dispatch should be used.
    #[must_use]
    pub fn managed_global_command(&self) -> Option<ManagedGlobalCommand<'_>> {
        match self {
            Self::Install(args) if args.global => Some(ManagedGlobalCommand::Install {
                packages: &args.packages,
                node: args.node.as_deref(),
                force: args.force,
                ignore_scripts: args.ignore_scripts,
                concurrency: args.concurrency,
            }),
            Self::Add(args) if args.global => Some(ManagedGlobalCommand::Install {
                packages: &args.packages,
                node: args.node.as_deref(),
                force: args.force,
                ignore_scripts: args.ignore_scripts,
                concurrency: args.concurrency,
            }),
            Self::Remove(args) if args.global => Some(ManagedGlobalCommand::Remove {
                packages: &args.packages,
                dry_run: args.dry_run,
            }),
            Self::Update(args) if args.global => Some(ManagedGlobalCommand::Update {
                packages: &args.packages,
                latest: args.latest,
                concurrency: args.concurrency,
                reinstall_node_mismatch: args.reinstall_node_mismatch,
                ignore_node_mismatch: args.ignore_node_mismatch,
            }),
            Self::Outdated(args) if args.global => Some(ManagedGlobalCommand::Outdated {
                packages: &args.packages,
                long: args.long,
                format: args.format,
                concurrency: args.concurrency,
            }),
            Self::Pm(PmCommand::List(args)) if args.global => Some(ManagedGlobalCommand::List {
                json: args.json,
                pattern: args.pattern.as_deref(),
            }),
            _ => None,
        }
    }

    fn is_silent(&self) -> bool {
        match self {
            Self::Install(args) => args.silent,
            Self::Add(args) => args.silent,
            Self::Dedupe(args) => args.silent,
            Self::Dlx(args) => args.silent,
            _ => false,
        }
    }

    /// Whether normal informational output would corrupt or pollute the
    /// command's requested output format.
    #[must_use]
    pub fn is_quiet_or_machine_readable(&self) -> bool {
        match self {
            Self::Outdated(args) => {
                matches!(args.format, Some(OutdatedFormat::Json | OutdatedFormat::List))
            }
            Self::Why(args) => args.is_machine_readable(),
            Self::Info(args) => args.json,
            Self::Pm(command) => command.is_quiet_or_machine_readable(),
            _ => self.is_silent(),
        }
    }

    /// Whether compatibility diagnostics should be rendered for this command.
    ///
    /// Machine-readable output uses stdout while diagnostics use stderr, so
    /// only explicit silent modes suppress them.
    pub(crate) fn should_render_diagnostics(&self) -> bool {
        !self.is_silent()
    }

    /// Return the install command's `--silent` value when this is `install`.
    ///
    /// The global CLI uses this before dispatch to decide whether to print its
    /// managed-runtime header.
    #[must_use]
    pub fn install_silent(&self) -> Option<bool> {
        match self {
            Self::Install(args) => Some(args.silent),
            _ => None,
        }
    }

    /// Package names for the Vite+ toolchain hint.
    ///
    /// Do not add the hint to JSON or parseable `why` output.
    #[must_use]
    pub fn why_hint_packages(&self, manager: PackageManagerType) -> Option<&[String]> {
        match self {
            Self::Why(args) if !args.is_machine_readable() => {
                if manager == PackageManagerType::Yarn {
                    args.packages.get(..1)
                } else {
                    Some(&args.packages)
                }
            }
            _ => None,
        }
    }
}

impl PmCommand {
    fn resolve_for_manager(self, manager: &PackageManager) -> Result<Resolution, Error> {
        match self {
            Self::Ci(args) => resolve_args_for_manager(manager, args),
            Self::ApproveBuilds(args) => resolve_args_for_manager(manager, args),
            Self::Prune(args) => resolve_args_for_manager(manager, args),
            Self::Patch(args) => resolve_args_for_manager(manager, args),
            Self::PatchCommit(args) => resolve_args_for_manager(manager, args),
            Self::Pack(args) => resolve_args_for_manager(manager, args),
            Self::List(args) => resolve_args_for_manager(manager, args),
            Self::Licenses(args) => resolve_args_for_manager(manager, args),
            Self::View(args) => resolve_args_for_manager(manager, args),
            Self::Version(args) => resolve_args_for_manager(manager, args),
            Self::Pkg(args) => resolve_args_for_manager(manager, args),
            Self::Publish(args) => resolve_args_for_manager(manager, args),
            Self::Stage(args) => resolve_args_for_manager(manager, args),
            Self::Owner(args) => resolve_args_for_manager(manager, args),
            Self::Team(args) => resolve_args_for_manager(manager, args),
            Self::Cache(args) => resolve_args_for_manager(manager, args),
            Self::Config(args) => resolve_args_for_manager(manager, args),
            Self::Login(args) => resolve_args_for_manager(manager, args),
            Self::Logout(args) => resolve_args_for_manager(manager, args),
            Self::Whoami(args) => resolve_args_for_manager(manager, args),
            Self::Token(args) => resolve_args_for_manager(manager, args),
            Self::Audit(args) => resolve_args_for_manager(manager, args),
            Self::DistTag(args) => resolve_args_for_manager(manager, args),
            Self::Deprecate(args) => resolve_args_for_manager(manager, args),
            Self::Search(args) => resolve_args_for_manager(manager, args),
            Self::Rebuild(args) => resolve_args_for_manager(manager, args),
            Self::Fund(args) => resolve_args_for_manager(manager, args),
            Self::Ping(args) => resolve_args_for_manager(manager, args),
        }
    }

    fn is_quiet_or_machine_readable(&self) -> bool {
        match self {
            Self::List(args) => args.json || args.parseable,
            Self::Licenses(LicensesCommand::List { json, .. }) => *json,
            Self::Pack(args) => args.json,
            Self::View(args) => args.json,
            Self::Version(args) => args.json,
            Self::Pkg(args) => matches!(args, PkgCommand::Get { .. }),
            Self::Publish(args) => args.json,
            Self::Audit(args) => args.json,
            Self::Search(args) => args.json,
            Self::Fund(args) => args.json,
            Self::Config(args) => match args {
                ConfigCommand::List { json, .. }
                | ConfigCommand::Get { json, .. }
                | ConfigCommand::Set { json, .. } => *json,
                ConfigCommand::Delete { .. } => false,
            },
            Self::Team(args) => match args {
                TeamCommand::Create { json, .. }
                | TeamCommand::Destroy { json, .. }
                | TeamCommand::Add { json, .. }
                | TeamCommand::Rm { json, .. }
                | TeamCommand::List { json, .. } => *json,
            },
            Self::Token(args) => match args {
                TokenCommand::List { json, .. } | TokenCommand::Create { json, .. } => *json,
                TokenCommand::Revoke { .. } => false,
            },
            Self::Stage(args) => match args {
                StageCommand::Publish { json, .. }
                | StageCommand::List { json, .. }
                | StageCommand::View { json, .. } => *json,
                StageCommand::Download { .. }
                | StageCommand::Approve { .. }
                | StageCommand::Reject { .. } => false,
            },
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use clap::{FromArgMatches, Subcommand};

    use super::*;
    use crate::{PackageManagerType, resolution::test_utils::expect_run};

    fn parse(args: &[&str]) -> Result<PackageManagerCommand, clap::Error> {
        let command = PackageManagerCommand::augment_subcommands(clap::Command::new("vp"));
        let matches =
            command.try_get_matches_from(std::iter::once("vp").chain(args.iter().copied()))?;
        PackageManagerCommand::from_arg_matches(&matches)
    }

    fn package_manager(client: PackageManagerType, version: &str) -> PackageManager {
        let workspace_root = vt_path::current_dir().unwrap();
        PackageManager {
            client,
            version: version.into(),
            bin_prefix: workspace_root.join(".test-package-manager").join("bin"),
        }
    }

    #[test]
    fn pnpm_command_line_is_that_of_the_resolved_pnpm_command() {
        let cwd = vt_path::current_dir().unwrap();
        let cases: [(&[&str], &[&str]); 7] = [
            (&["install", "--no-lockfile"], &["install", "--no-lockfile"]),
            (&["add", "is-number", "--no-lockfile"], &["add", "--no-lockfile", "is-number"]),
            (
                &["install", "--", "--lockfile-dir", "locks"],
                &["install", "--lockfile-dir", "locks"],
            ),
            (&["install", "--filter", "app"], &["--filter", "app", "install"]),
            (&["dlx", "cowsay"], &["dlx", "cowsay"]),
            (&["pm", "config", "get", "registry"], &["config", "get", "registry"]),
            (
                &["pm", "config", "get", "registry", "--location", "project"],
                &["config", "get", "registry", "--location", "project"],
            ),
        ];
        for (vp_args, pnpm_args) in cases {
            assert_eq!(
                parse(vp_args).unwrap().pnpm_command_line(&cwd),
                PnpmCommandLine::parse(&cwd, pnpm_args),
                "{vp_args:?}"
            );
        }
    }

    #[test]
    fn parses_top_level_aliases() {
        assert!(matches!(parse(&["i"]).unwrap(), PackageManagerCommand::Install(_)));
        assert!(matches!(parse(&["up"]).unwrap(), PackageManagerCommand::Update(_)));
        for alias in ["rm", "un", "uninstall"] {
            assert!(matches!(parse(&[alias, "react"]).unwrap(), PackageManagerCommand::Remove(_)));
        }
        assert!(matches!(parse(&["explain", "react"]).unwrap(), PackageManagerCommand::Why(_)));
        for alias in ["view", "show"] {
            assert!(matches!(parse(&[alias, "react"]).unwrap(), PackageManagerCommand::Info(_)));
        }
        assert!(matches!(parse(&["ln", "react"]).unwrap(), PackageManagerCommand::Link(_)));
    }

    #[test]
    fn parses_pm_aliases_and_nested_commands() {
        assert!(matches!(
            parse(&["pm", "ls"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::List(_))
        ));
        for alias in ["info", "show"] {
            assert!(matches!(
                parse(&["pm", alias, "react"]).unwrap(),
                PackageManagerCommand::Pm(PmCommand::View(_))
            ));
        }
        assert!(matches!(
            parse(&["pm", "author", "ls", "react"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Owner(OwnerCommand::List { .. }))
        ));
        assert!(matches!(
            parse(&["pm", "c", "list"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Config(ConfigCommand::List { .. }))
        ));
        assert!(matches!(
            parse(&["pm", "adduser"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Login(_))
        ));
        assert!(matches!(
            parse(&["pm", "rb"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Rebuild(_))
        ));
        assert!(matches!(
            parse(&["pm", "token", "ls"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Token(TokenCommand::List { .. }))
        ));
        assert!(matches!(
            parse(&["pm", "dist-tag", "ls"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::DistTag(DistTagCommand::List { .. }))
        ));
        assert!(matches!(
            parse(&["pm", "stage", "ls"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Stage(StageCommand::List { .. }))
        ));
    }

    #[test]
    fn team_list_routes_native_commands_and_npm_fallbacks() {
        for (client, version, program, subcommand, scope, fallback) in [
            (PackageManagerType::Npm, "11.12.0", "npm", "ls", "@org:team", false),
            (PackageManagerType::Pnpm, "11.13.0", "pnpm", "ls", "@org:team", false),
            (PackageManagerType::Pnpm, "11.12.0", "npm", "ls", "@org:team", true),
            (PackageManagerType::Yarn, "1.22.22", "yarn", "list", "@org:team", false),
            (PackageManagerType::Bun, "1.4.0", "npm", "ls", "@org:team", true),
        ] {
            for alias in ["ls", "list"] {
                let command = parse(&["pm", "team", alias, "@org:team", "--json"]).unwrap();
                assert!(command.is_quiet_or_machine_readable());
                assert!(command.should_render_diagnostics());
                let result =
                    command.resolve_for_manager(&package_manager(client, version)).unwrap();
                assert_eq!(!result.diagnostics.is_empty(), fallback);
                let resolved = expect_run(result.outcome);
                assert_eq!(resolved.program, program);
                assert_eq!(resolved.args, vec!["team", subcommand, scope, "--json"]);
            }
        }
    }

    #[test]
    fn team_list_warns_and_noops_for_yarn_modern() {
        for alias in ["ls", "list"] {
            let command = parse(&["pm", "team", alias, "@org:team", "--json"]).unwrap();
            assert!(command.is_quiet_or_machine_readable());
            assert!(command.should_render_diagnostics());
            let result = command
                .resolve_for_manager(&package_manager(PackageManagerType::Yarn, "4.18.0"))
                .unwrap();
            assert_eq!(result.outcome, crate::resolution::CommandResolution::Noop);
            assert_eq!(result.diagnostics.len(), 1);
        }
    }

    #[test]
    fn licenses_list_parses_and_resolves_for_supported_managers() {
        for (client, version, program, prefix) in [
            (PackageManagerType::Pnpm, "7.17.0", "pnpm", vec!["licenses", "list"]),
            (PackageManagerType::Yarn, "1.22.22", "yarn", vec!["licenses", "list"]),
            (PackageManagerType::Bun, "1.4.0", "bun", vec!["pm", "licenses"]),
        ] {
            for subcommand in ["list", "ls"] {
                for json in [false, true] {
                    let mut argv = vec!["pm", "licenses", subcommand];
                    let mut expected = prefix.clone();
                    if json {
                        argv.push("--json");
                        expected.push("--json");
                    }
                    let command = parse(&argv).unwrap();
                    assert_eq!(command.is_quiet_or_machine_readable(), json);
                    assert!(command.should_render_diagnostics());
                    let result =
                        command.resolve_for_manager(&package_manager(client, version)).unwrap();
                    assert!(result.diagnostics.is_empty());
                    let resolved = expect_run(result.outcome);
                    assert_eq!(resolved.program, program);
                    assert_eq!(resolved.args, expected);
                }
            }
        }
    }

    #[test]
    fn pkg_parses_and_resolves_nested_commands() {
        for (client, version, program, prefix) in [
            (PackageManagerType::Npm, "11.0.0", "npm", vec!["pkg"]),
            (PackageManagerType::Pnpm, "11.3.0", "pnpm", vec!["pkg"]),
            (PackageManagerType::Bun, "1.2.19", "bun", vec!["pm", "pkg"]),
        ] {
            for args in [
                vec!["get"],
                vec!["get", "name", "scripts.build"],
                vec!["set", "scripts.build=vite build", "private=true", "--json"],
                vec!["delete", "scripts.build", "description"],
                vec!["fix"],
            ] {
                let mut argv = vec!["pm", "pkg"];
                argv.extend(&args);
                let parsed = parse(&argv).unwrap();
                assert_eq!(parsed.is_quiet_or_machine_readable(), args[0] == "get");
                let resolution =
                    parsed.resolve_for_manager(&package_manager(client, version)).unwrap();
                assert!(resolution.diagnostics.is_empty());
                let command = expect_run(resolution.outcome);
                assert_eq!(command.program, program);
                let mut expected = prefix.clone();
                expected.extend(args);
                assert_eq!(command.args, expected);
            }
        }
    }

    #[test]
    fn command_minimum_versions_warn_and_skip_unsupported_releases() {
        use crate::resolution::CommandResolution;

        for (client, versions, argv, expected, message) in [
            (
                PackageManagerType::Npm,
                ["11.14.1", "11.15.0-beta.1", "11.15.0"],
                vec!["pm", "stage", "list"],
                vec!["stage", "list"],
                "npm stage requires npm >= 11.15.0. Skipping.",
            ),
            (
                PackageManagerType::Pnpm,
                ["11.2.0", "11.3.0-beta.1", "11.3.0"],
                vec!["pm", "stage", "list"],
                vec!["stage", "list"],
                "pnpm stage requires pnpm >= 11.3.0. Skipping.",
            ),
            (
                PackageManagerType::Pnpm,
                ["10.0.0", "10.1.0-beta.1", "10.1.0"],
                vec!["pm", "approve-builds"],
                vec!["approve-builds"],
                "pnpm approve-builds requires pnpm >= 10.1.0. Skipping.",
            ),
            (
                PackageManagerType::Yarn,
                ["2.4.3", "3.0.0-rc.1", "3.0.0"],
                vec!["unlink", "react", "--", "--recursive"],
                vec!["unlink", "react", "--recursive"],
                "yarn unlink requires Yarn Classic or yarn >= 3.0.0. Skipping.",
            ),
            (
                PackageManagerType::Yarn,
                ["2.4.3", "3.0.0-rc.1", "3.0.0"],
                vec!["pm", "patch-commit", "patch-dir"],
                vec!["patch-commit", "--save", "patch-dir"],
                "yarn patch-commit --save requires yarn >= 3.0.0. Skipping.",
            ),
            (
                PackageManagerType::Yarn,
                ["2.3.1", "2.4.0-rc.1", "2.4.0"],
                vec!["pm", "audit", "--json"],
                vec!["npm", "audit", "--json"],
                "yarn npm audit requires yarn >= 2.4.0. Skipping.",
            ),
            (
                PackageManagerType::Pnpm,
                ["7.3.0", "7.4.0-beta.1", "7.4.0"],
                vec!["pm", "patch", "react"],
                vec!["patch", "react"],
                "pnpm patch requires pnpm >= 7.4.0. Skipping.",
            ),
            (
                PackageManagerType::Pnpm,
                ["7.3.0", "7.4.0-beta.1", "7.4.0"],
                vec!["pm", "patch-commit", "patch-dir"],
                vec!["patch-commit", "patch-dir"],
                "pnpm patch-commit requires pnpm >= 7.4.0. Skipping.",
            ),
        ] {
            for version in &versions[..2] {
                let parsed = parse(&argv).unwrap();
                assert!(parsed.should_render_diagnostics(), "{argv:?}");
                let result = parsed.resolve_for_manager(&package_manager(client, version)).unwrap();
                assert_eq!(result.outcome, CommandResolution::Noop, "{client}@{version}: {argv:?}");
                assert_eq!(result.diagnostics.len(), 1);
                assert_eq!(result.diagnostics[0].message, message);
            }
            let result = parse(&argv)
                .unwrap()
                .resolve_for_manager(&package_manager(client, versions[2]))
                .unwrap();
            assert!(result.diagnostics.is_empty());
            let command = expect_run(result.outcome);
            assert_eq!(command.program, client.to_string());
            assert_eq!(command.args, expected);
        }
    }

    #[test]
    fn option_minimum_versions_preserve_the_base_command() {
        use crate::resolution::test_utils::expect_unsupported;

        for (versions, command, option, expected_option, message) in [
            (
                ["7.20.0", "7.21.0-beta.1", "7.21.0"],
                vec!["dlx", "create-vue"],
                vec!["--shell-mode"],
                "-c",
                "pnpm < 7.21.0 does not support --shell-mode.",
            ),
            (
                ["9.15.9", "10.0.0-beta.1", "10.0.0"],
                vec!["pm", "pack"],
                vec!["--out", "package.tgz"],
                "--out",
                "pnpm < 10.0.0 does not support --out.",
            ),
            (
                ["9.13.2", "9.14.0-beta.1", "9.14.0"],
                vec!["pm", "pack"],
                vec!["--json"],
                "--json",
                "pnpm < 9.14.0 does not support --json.",
            ),
            (
                ["8.2.0", "8.3.0-beta.1", "8.3.0"],
                vec!["pm", "pack"],
                vec!["--pack-gzip-level", "0"],
                "--pack-gzip-level",
                "pnpm < 8.3.0 does not support --pack-gzip-level.",
            ),
        ] {
            let mut argv = command.clone();
            let option_index = if command[0] == "pm" { 2 } else { 1 };
            argv.splice(option_index..option_index, option);
            for version in &versions[..2] {
                let manager = package_manager(PackageManagerType::Pnpm, version);
                let base = parse(&command).unwrap().resolve_for_manager(&manager).unwrap();
                assert!(base.diagnostics.is_empty());
                expect_run(base.outcome);
                let result = parse(&argv).unwrap().resolve_for_manager(&manager).unwrap();
                expect_unsupported(result, &[message]);
            }
            let result = parse(&argv)
                .unwrap()
                .resolve_for_manager(&package_manager(PackageManagerType::Pnpm, versions[2]))
                .unwrap();
            assert!(result.diagnostics.is_empty());
            assert!(expect_run(result.outcome).args.iter().any(|arg| arg == expected_option));
        }
    }

    #[test]
    fn command_minimum_versions_preserve_unknown_npm_and_yarn_classic() {
        for (client, version, argv, expected) in [
            (PackageManagerType::Npm, "latest", vec!["pm", "stage", "list"], vec!["stage", "list"]),
            (PackageManagerType::Yarn, "1.22.22", vec!["unlink", "react"], vec!["unlink", "react"]),
            (PackageManagerType::Yarn, "1.22.22", vec!["pm", "audit"], vec!["audit"]),
        ] {
            let result = parse(&argv)
                .unwrap()
                .resolve_for_manager(&package_manager(client, version))
                .unwrap();
            assert!(result.diagnostics.is_empty());
            assert_eq!(expect_run(result.outcome).args, expected);
        }
    }

    #[test]
    fn ci_parses_and_captures_pass_through_args() {
        assert!(matches!(
            parse(&["pm", "ci"]).unwrap(),
            PackageManagerCommand::Pm(PmCommand::Ci(_))
        ));

        let PackageManagerCommand::Pm(PmCommand::Ci(args)) =
            parse(&["pm", "ci", "--", "--ignore-scripts"]).unwrap()
        else {
            panic!("expected ci command");
        };
        assert_eq!(args.pass_through_args, vec!["--ignore-scripts".to_string()]);
    }

    #[test]
    fn install_uses_install_or_add_resolver_from_packages() {
        for (client, version, install_args, add_args) in [
            (
                PackageManagerType::Pnpm,
                "10.0.0",
                vec!["install", "--frozen-lockfile"],
                vec!["add", "--save-dev", "react"],
            ),
            (
                PackageManagerType::Npm,
                "11.16.0",
                vec!["ci"],
                vec!["install", "--save-dev", "react"],
            ),
            (
                PackageManagerType::Bun,
                "1.4.0",
                vec!["install", "--frozen-lockfile"],
                vec!["add", "--dev", "react"],
            ),
            (
                PackageManagerType::Yarn,
                "1.22.22",
                vec!["install", "--frozen-lockfile"],
                vec!["add", "--dev", "react"],
            ),
            (
                PackageManagerType::Yarn,
                "4.16.0",
                vec!["install", "--immutable"],
                vec!["add", "--dev", "react"],
            ),
        ] {
            let manager = package_manager(client, version);
            let install = parse(&["install", "--frozen-lockfile"]).unwrap();
            let add = parse(&["install", "-D", "react"]).unwrap();

            let install = expect_run(install.resolve_for_manager(&manager).unwrap().outcome);
            let add = expect_run(add.resolve_for_manager(&manager).unwrap().outcome);

            assert_eq!(install.args, install_args);
            assert_eq!(add.args, add_args);
        }
    }

    #[test]
    fn npm_workspace_scopes_pass_the_workspace_prefix() {
        let manager = package_manager(PackageManagerType::Npm, "11.19.0");
        for (args, expected) in [
            (vec!["remove", "react"], false),
            (vec!["remove", "-w", "react"], true),
            (vec!["remove", "-r", "react"], true),
            (vec!["remove", "-w", "--filter", "app", "react"], false),
            (vec!["add", "react"], false),
            (vec!["add", "-w", "react"], true),
            (vec!["add", "-w", "--filter", "app", "react"], false),
            (vec!["install", "-w", "react"], true),
            (vec!["install", "-w"], false),
            (vec!["update", "-w"], false),
            (vec!["update", "-r"], true),
            (vec!["update", "-r", "--filter", "app"], false),
            (vec!["unlink", "-r", "react"], true),
        ] {
            let resolution = parse(&args).unwrap().resolve_for_manager(&manager).unwrap();
            let command = expect_run(resolution.outcome);
            assert_eq!(command.npm_workspace_prefix, expected, "{args:?}");
        }
    }

    #[test]
    fn yarn_before_3_rejects_lockfile_only_when_adding_packages() {
        for version in ["2.4.2", "2.0.0", "1.22.22"] {
            let manager = package_manager(PackageManagerType::Yarn, version);
            for command in ["add", "install", "i"] {
                let resolution = parse(&[command, "./dep", "--lockfile-only"])
                    .unwrap()
                    .resolve_for_manager(&manager)
                    .unwrap();
                crate::resolution::test_utils::expect_unsupported(
                    resolution,
                    &["yarn < 3 does not support --lockfile-only."],
                );
            }
        }
    }

    #[test]
    fn yarn_from_3_preserves_lockfile_only_when_adding_packages() {
        for version in ["3.0.0", "3.1.0", "4.10.3"] {
            let manager = package_manager(PackageManagerType::Yarn, version);
            for command in ["add", "install", "i"] {
                let resolution = parse(&[command, "./dep", "--lockfile-only"])
                    .unwrap()
                    .resolve_for_manager(&manager)
                    .unwrap();
                let resolved = crate::resolution::test_utils::expect_run(resolution.outcome);

                assert_eq!(
                    resolved.args,
                    ["add", "--mode", "update-lockfile", "./dep"],
                    "yarn@{version}: {command}"
                );
                assert!(resolution.diagnostics.is_empty(), "yarn@{version}: {command}");
            }
        }
    }

    #[test]
    fn yarn_classic_install_and_add_prioritize_offline() {
        let manager = package_manager(PackageManagerType::Yarn, "1.22.22");
        for (input, expected) in [
            (vec!["install", "--prefer-offline", "--offline"], vec!["install", "--offline"]),
            (
                vec!["add", "react", "--offline", "--prefer-offline"],
                vec!["add", "--offline", "react"],
            ),
            (
                vec!["install", "react", "--prefer-offline", "--offline"],
                vec!["add", "--offline", "react"],
            ),
            (vec!["add", "react", "--prefer-offline"], vec!["add", "--prefer-offline", "react"]),
        ] {
            let resolution = parse(&input).unwrap().resolve_for_manager(&manager).unwrap();
            assert_eq!(expect_run(resolution.outcome).args, expected, "{input:?}");
        }
    }

    #[test]
    fn install_and_add_preserve_ignore_scripts() {
        for (client, version, add_command, flags) in [
            (PackageManagerType::Npm, "11.0.0", "install", vec!["--ignore-scripts"]),
            (PackageManagerType::Pnpm, "10.0.0", "add", vec!["--ignore-scripts"]),
            (PackageManagerType::Yarn, "1.22.22", "add", vec!["--ignore-scripts"]),
            (PackageManagerType::Yarn, "4.0.0", "add", vec!["--mode", "skip-build"]),
            (PackageManagerType::Bun, "1.3.11", "add", vec!["--ignore-scripts"]),
        ] {
            let manager = package_manager(client, version);
            for input in [
                vec!["install", "--ignore-scripts"],
                vec!["install", "--ignore-scripts", "react"],
                vec!["install", "react", "--ignore-scripts"],
                vec!["i", "react", "--ignore-scripts"],
                vec!["add", "--ignore-scripts", "react"],
                vec!["add", "react", "--ignore-scripts"],
            ] {
                let resolution = parse(&input).unwrap().resolve_for_manager(&manager).unwrap();
                let command = crate::resolution::test_utils::expect_run(resolution.outcome);
                let has_packages = input.contains(&"react");
                let mut expected = vec![if has_packages { add_command } else { "install" }];
                expected.extend(&flags);
                if has_packages {
                    expected.push("react");
                }

                assert_eq!(command.program, client.to_string(), "{client}@{version}: {input:?}");
                assert_eq!(command.args, expected, "{client}@{version}: {input:?}");
                assert!(resolution.diagnostics.is_empty(), "{client}@{version}: {input:?}");
            }
        }
    }

    #[test]
    fn managed_global_install_preserves_install_flags() {
        for command in ["install", "i", "add"] {
            for input in [
                vec![command, "-g", "react"],
                vec![command, "-g", "--ignore-scripts", "react"],
                vec![command, "-g", "react", "--ignore-scripts"],
                vec![command, "-g", "--force", "react"],
            ] {
                let parsed = parse(&input).unwrap();
                let Some(ManagedGlobalCommand::Install { ignore_scripts, force, .. }) =
                    parsed.managed_global_command()
                else {
                    panic!("expected managed install command: {input:?}");
                };
                assert_eq!(ignore_scripts, input.contains(&"--ignore-scripts"), "{input:?}");
                assert_eq!(force, input.contains(&"--force"), "{input:?}");
            }
        }
    }

    #[test]
    fn frozen_lockfile_flags_use_last_value() {
        let PackageManagerCommand::Install(first) =
            parse(&["install", "--frozen-lockfile", "--no-frozen-lockfile"]).unwrap()
        else {
            panic!("expected install command");
        };
        let PackageManagerCommand::Install(second) =
            parse(&["install", "--no-frozen-lockfile", "--frozen-lockfile"]).unwrap()
        else {
            panic!("expected install command");
        };

        assert!(!first.frozen_lockfile);
        assert!(first.no_frozen_lockfile);
        assert!(second.frozen_lockfile);
        assert!(!second.no_frozen_lockfile);
    }

    #[test]
    fn validates_managed_global_options() {
        assert!(parse(&["install", "-g"]).is_err());
        assert!(parse(&["add", "--node", "22", "react"]).is_err());

        let install =
            parse(&["install", "-g", "--node", "22", "--concurrency", "2", "tsx"]).unwrap();
        let add = parse(&["add", "-g", "--node", "22", "--concurrency", "2", "tsx"]).unwrap();

        assert!(install.is_managed_global());
        assert!(add.is_managed_global());
    }

    #[test]
    fn managed_global_rejects_project_only_options() {
        let cases: &[(&[&str], &[&[&str]])] = &[
            (
                &["install"],
                &[
                    &["--prod"],
                    &["--dev"],
                    &["--no-optional"],
                    &["--frozen-lockfile"],
                    &["--no-frozen-lockfile"],
                    &["--lockfile-only"],
                    &["--prefer-offline"],
                    &["--offline"],
                    &["--no-lockfile"],
                    &["--fix-lockfile"],
                    &["--shamefully-hoist"],
                    &["--resolution-only"],
                    &["--filter", "app"],
                    &["--workspace-root"],
                    &["--save-exact"],
                    &["--save-peer"],
                    &["--save-optional"],
                    &["--save-catalog"],
                ],
            ),
            (
                &["add"],
                &[
                    &["--save-prod"],
                    &["--save-dev"],
                    &["--save-peer"],
                    &["--save-optional"],
                    &["--save-exact"],
                    &["--save-catalog-name", "default"],
                    &["--save-catalog"],
                    &["--allow-build", "react"],
                    &["--filter", "app"],
                    &["--workspace-root"],
                    &["--workspace"],
                ],
            ),
            (
                &["remove"],
                &[
                    &["--save-dev"],
                    &["--save-optional"],
                    &["--save-prod"],
                    &["--filter", "app"],
                    &["--workspace-root"],
                    &["--recursive"],
                ],
            ),
            (
                &["update"],
                &[
                    &["--recursive"],
                    &["--filter", "app"],
                    &["--workspace-root"],
                    &["--dev"],
                    &["--prod"],
                    &["--interactive"],
                    &["--no-optional"],
                    &["--no-save"],
                    &["--workspace"],
                ],
            ),
            (
                &["outdated"],
                &[
                    &["--recursive"],
                    &["--filter", "app"],
                    &["--workspace-root"],
                    &["--prod"],
                    &["--dev"],
                    &["--no-optional"],
                    &["--compatible"],
                    &["--sort-by", "name"],
                ],
            ),
            (
                &["pm", "list"],
                &[
                    &["--depth", "0"],
                    &["--long"],
                    &["--parseable"],
                    &["--prod"],
                    &["--dev"],
                    &["--no-optional"],
                    &["--exclude-peers"],
                    &["--only-projects"],
                    &["--find-by", "finder"],
                    &["--recursive"],
                    &["--filter", "app"],
                ],
            ),
        ];
        for &(command, options) in cases {
            for option in options {
                let mut argv = command.to_vec();
                argv.extend_from_slice(option);
                argv.push("react");
                assert!(parse(&argv).is_ok(), "{argv:?}");
                for global in ["-g", "--global"] {
                    let mut argv = argv.clone();
                    argv.push(global);
                    let error = parse(&argv).unwrap_err();
                    assert_eq!(error.kind(), clap::error::ErrorKind::ArgumentConflict, "{argv:?}");
                    assert!(error.to_string().contains("--global"), "{error}");
                }
            }
        }
    }

    #[test]
    fn projects_managed_global_commands() {
        let install = parse(&[
            "install",
            "-g",
            "--node",
            "22",
            "--force",
            "--silent",
            "--concurrency",
            "2",
            "tsx",
        ])
        .unwrap();
        let Some(ManagedGlobalCommand::Install { packages, node, force, concurrency, .. }) =
            install.managed_global_command()
        else {
            panic!("expected managed install command");
        };
        assert_eq!(packages, &["tsx"]);
        assert_eq!(node, Some("22"));
        assert!(force);
        assert_eq!(concurrency, Some(2));

        let add = parse(&["add", "-g", "tsx"]).unwrap();
        assert!(matches!(
            add.managed_global_command(),
            Some(ManagedGlobalCommand::Install { force: false, .. })
        ));

        let remove = parse(&["remove", "-g", "--dry-run", "tsx"]).unwrap();
        assert!(matches!(
            remove.managed_global_command(),
            Some(ManagedGlobalCommand::Remove { packages, dry_run: true })
                if packages == ["tsx"]
        ));

        let update =
            parse(&["update", "-g", "--latest", "--reinstall-node-mismatch", "tsx"]).unwrap();
        assert!(matches!(
            update.managed_global_command(),
            Some(ManagedGlobalCommand::Update {
                packages,
                latest: true,
                reinstall_node_mismatch: true,
                ignore_node_mismatch: false,
                ..
            }) if packages == ["tsx"]
        ));

        let outdated = parse(&["outdated", "-g", "--format", "json", "tsx"]).unwrap();
        assert!(matches!(
            outdated.managed_global_command(),
            Some(ManagedGlobalCommand::Outdated {
                packages,
                format: Some(OutdatedFormat::Json),
                ..
            }) if packages == ["tsx"]
        ));

        let list = parse(&["pm", "list", "-g", "--json", "tsx"]).unwrap();
        assert!(matches!(
            list.managed_global_command(),
            Some(ManagedGlobalCommand::List { json: true, pattern: Some("tsx") })
        ));

        assert!(parse(&["install"]).unwrap().managed_global_command().is_none());
    }

    // For an argument, clap skips `requires` if another option conflicts with it. It does not
    // skip it for a group.
    #[test]
    fn global_only_options_always_require_global() {
        for (command, options) in [
            ("install", &["--node=22", "--concurrency=2"][..]),
            ("add", &["--node=22", "--concurrency=2"]),
            ("remove", &["--dry-run"]),
            ("update", &["--concurrency=2", "--reinstall-node-mismatch", "--ignore-node-mismatch"]),
            ("outdated", &["--concurrency=2"]),
        ] {
            for option in options {
                for project_args in [&["-D"][..], &["--", "--no-audit"]] {
                    let args = [&[command, option, "react"], project_args].concat();
                    let error = parse(&args).expect_err(&args.join(" "));
                    assert_eq!(error.kind(), clap::error::ErrorKind::MissingRequiredArgument);
                }
            }
        }
    }

    #[test]
    fn save_dependency_targets_are_exclusive() {
        assert!(parse(&["add", "-D", "-O", "react"]).is_err());
    }

    #[test]
    fn classifies_quiet_and_machine_readable_commands() {
        for args in [
            &["install", "--silent"][..],
            &["add", "react", "--silent"][..],
            &["dedupe", "--silent"][..],
            &["dlx", "--silent", "tsx"][..],
            &["outdated", "--format", "json"][..],
            &["why", "react", "--parseable"][..],
            &["why", "react", "--", "--json"][..],
            &["why", "react", "--", "--json=true"][..],
            &["why", "react", "--", "--json=0"][..],
            &["info", "react", "--json"][..],
            &["pm", "list", "--json"][..],
            &["pm", "version", "patch", "--json"][..],
            &["pm", "config", "list", "--json"][..],
            &["pm", "token", "create", "--json"][..],
            &["pm", "stage", "list", "--json"][..],
        ] {
            assert!(parse(args).unwrap().is_quiet_or_machine_readable(), "{args:?}");
        }
        for args in [
            &["why", "react", "--", "--json=false"][..],
            &["why", "react", "--", "--parseable=false"][..],
        ] {
            assert!(!parse(args).unwrap().is_quiet_or_machine_readable(), "{args:?}");
        }
        assert!(!parse(&["install"]).unwrap().is_quiet_or_machine_readable());
        assert!(!parse(&["add", "react"]).unwrap().is_quiet_or_machine_readable());
    }

    #[test]
    fn why_hint_packages_excludes_json_and_parseable_output() {
        let readable = parse(&["why", "vite", "vitest"]).unwrap();
        assert_eq!(
            readable.why_hint_packages(PackageManagerType::Pnpm),
            Some(["vite".to_string(), "vitest".to_string()].as_slice())
        );
        assert_eq!(
            readable.why_hint_packages(PackageManagerType::Yarn),
            Some(["vite".to_string()].as_slice())
        );

        assert_eq!(
            parse(&["why", "vite", "--json"]).unwrap().why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--parseable"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--json"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--parseable"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--json=true"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--json=0"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Npm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--parseable=true"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            None
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--json=false"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            Some(["vite".to_string()].as_slice())
        );
        assert_eq!(
            parse(&["why", "vite", "--", "--parseable=false"])
                .unwrap()
                .why_hint_packages(PackageManagerType::Pnpm),
            Some(["vite".to_string()].as_slice())
        );
    }

    #[test]
    fn suppresses_diagnostics_only_for_explicit_silent_modes() {
        for args in [
            &["add", "react"][..],
            &["outdated", "--format", "json"][..],
            &["why", "react", "--parseable"][..],
            &["info", "react", "--json"][..],
            &["pm", "list", "--json"][..],
        ] {
            assert!(parse(args).unwrap().should_render_diagnostics(), "{args:?}");
        }

        for args in [
            &["install", "--silent"][..],
            &["add", "react", "--silent"][..],
            &["dedupe", "--silent"][..],
            &["dlx", "--silent", "tsx"][..],
        ] {
            assert!(!parse(args).unwrap().should_render_diagnostics(), "{args:?}");
        }
    }

    #[test]
    fn version_forwards_native_args_and_detects_json() {
        let command =
            parse(&["pm", "version", "prerelease", "--json", "--", "--preid", "beta"]).unwrap();

        assert!(command.is_quiet_or_machine_readable());
        let PackageManagerCommand::Pm(PmCommand::Version(args)) = command else {
            panic!("expected version command");
        };
        assert_eq!(args.new_version.as_deref(), Some("prerelease"));
        assert!(args.json);
        assert_eq!(args.pass_through_args, ["--preid", "beta"]);
    }
}
