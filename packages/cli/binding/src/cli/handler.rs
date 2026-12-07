use std::{ffi::OsStr, iter, path::Path};

use clap::{Parser, error::ErrorKind};
use vp_shared::env_vars;
use vt::{
    CommandHandler, HandledCommand, ScriptCommand,
    config::user::{InputBase, UserCacheConfig, UserInputEntry, UserRunConfig},
    loader::UserConfigLoader,
};
use vt_casefold::EnvName;
use vt_path::AbsolutePath;
use vt_str::Str;

use super::{
    resolver::{PackageCli, SubcommandResolver, cache_config_for, resolve_vite_config_fields},
    types::{CLIArgs, SynthesizableSubcommand, ViteConfigResolverFn},
};

/// CommandHandler implementation for vite-plus.
/// Handles `vp` commands in task scripts.
pub(super) struct VitePlusCommandHandler {
    resolver: SubcommandResolver,
}

impl std::fmt::Debug for VitePlusCommandHandler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VitePlusCommandHandler").finish()
    }
}

impl VitePlusCommandHandler {
    pub(super) fn new(resolver: SubcommandResolver) -> Self {
        Self { resolver }
    }
}

#[async_trait::async_trait(?Send)]
impl CommandHandler for VitePlusCommandHandler {
    async fn handle_command(
        &mut self,
        command: &mut ScriptCommand,
    ) -> anyhow::Result<HandledCommand> {
        // Intercept "vp" and "vpr" commands in task scripts so that `vp test`, `vp build`,
        // `vpr build`, etc. are synthesized in-session rather than spawning a new CLI process.
        let program = command.program.as_str();
        if program != "vp" && program != "vpr" {
            #[cfg(windows)]
            rewrite_managed_script_command(command);
            return Ok(HandledCommand::Verbatim);
        }

        // Help must pass through the local JS entrypoint, which owns the prepared documents.
        if command
            .args
            .iter()
            .take_while(|arg| arg.as_str() != "--")
            .any(|arg| matches!(arg.as_str(), "-h" | "--help"))
        {
            return Ok(HandledCommand::Verbatim);
        }

        // "vpr <args>" is shorthand for "vp run <args>", so prepend "run" for parsing.
        let is_vpr = program == "vpr";

        // A leading global `-C <dir>` keeps running in a child vp, which applies the
        // directory in the `vite-plus` that `<dir>` resolves (see `child_vp`). A built-in
        // subcommand only adds its cache config, so its tracked envs and inputs apply
        // (#3503).
        if command.args.first().is_some_and(|arg| arg.starts_with("-C")) {
            // `vpr` always means `vp run`, which has no built-in cache config to attach.
            if is_vpr {
                return Ok(HandledCommand::Verbatim);
            }
            let parsed = split_leading_chdir(&command.args).and_then(|(dir, rest)| {
                let args = iter::once("vp").chain(rest.iter().map(Str::as_str));
                match CLIArgs::try_parse_from(args).ok()? {
                    CLIArgs::Synthesizable(subcmd) => Some((dir, subcmd)),
                    _ => None,
                }
            });
            let Some((dir, subcmd)) = parsed else {
                return Ok(HandledCommand::Verbatim);
            };
            let mut cache_config = cache_config_for(&subcmd);
            let target_dir = command.cwd.join(dir).clean();
            let target = target_dir.strip_prefix(self.resolver.workspace_path()).ok().flatten();
            rebase_package_inputs(&mut cache_config, target.as_ref().map(|path| path.as_str()));
            // The target's `vite-plus` applies the directory, as the global CLI's would.
            let package_cli = self.resolver.package_cli(&target_dir);
            return Ok(child_vp(command, package_cli, cache_config));
        }
        let cli_args = match CLIArgs::try_parse_from(
            iter::once("vp")
                .chain(is_vpr.then_some("run"))
                .chain(command.args.iter().map(Str::as_str)),
        ) {
            Ok(args) => args,
            Err(err) if err.kind() == ErrorKind::InvalidSubcommand => {
                return Ok(HandledCommand::Synthesized(
                    command.to_synthetic_plan_request(UserCacheConfig::disabled()),
                ));
            }
            Err(err) => return Err(err.into()),
        };
        match cli_args {
            CLIArgs::Synthesizable(subcmd) => {
                // Bare app commands in scripts get the same workspace-root
                // target elicitation as direct invocations: spawn the real
                // binary, which elicits (defaultPackage note, listing +
                // exit 1) identically instead of silently running the root.
                if subcmd.bare_app_command().is_some_and(|app_command| {
                    vp_app_target::needs_elicitation(app_command, &command.cwd)
                }) {
                    return Ok(HandledCommand::Verbatim);
                }
                // A package with its own `vite-plus` runs every built-in in a child
                // `vp` of that installation, which resolves the built-in's tools.
                // Check is a composite command (fmt + lint), so it always runs in a
                // child `vp`.
                let package_cli = self.resolver.package_cli(&command.cwd);
                if matches!(subcmd, SynthesizableSubcommand::Check { .. })
                    || package_cli.as_ref().is_some_and(|cli| !cli.is_running())
                {
                    return Ok(child_vp(command, package_cli, cache_config_for(&subcmd)));
                }
                let resolved = self.resolver.resolve(subcmd, &command.envs, &command.cwd).await?;
                Ok(HandledCommand::Synthesized(resolved.into_synthetic_plan_request()))
            }
            CLIArgs::ViteTask(cmd) => Ok(HandledCommand::ViteTaskCommand(cmd)),
            CLIArgs::PackageManager(_) | CLIArgs::Exec(_) | CLIArgs::Toolchain(_) => {
                // PM commands and exec in task scripts run as subprocesses
                // — no caching, no synthesis through the resolver.
                Ok(HandledCommand::Synthesized(
                    command.to_synthetic_plan_request(UserCacheConfig::disabled()),
                ))
            }
        }
    }
}

/// Run the task command in a child `vp` with `cache_config`. The `vp` on `PATH`
/// runs it unless it would start another installation than `package_cli`, the one
/// that the command's target directory resolves; then that installation's CLI runs it.
/// Through the `vp` on `PATH`, the global CLI also selects the target's Node.js.
fn child_vp(
    command: &ScriptCommand,
    package_cli: Option<PackageCli>,
    cache_config: UserCacheConfig,
) -> HandledCommand {
    HandledCommand::Synthesized(match package_cli {
        Some(package_cli) if !path_vp_runs(command, &package_cli) => package_cli
            .resolve(&command.args, cache_config, &command.envs, &command.cwd)
            .into_synthetic_plan_request(),
        _ => command.to_synthetic_plan_request(cache_config),
    })
}

/// Whether the `vp` on the task's `PATH` runs `package_cli`'s installation. A
/// package manager's `node_modules/.bin/vp` starts the `vite-plus` beside it. The
/// global CLI resolves the installation from the directory it runs in, and selects
/// the Node.js runtime there. Any other `vp`, such as a JavaScript bin installed
/// globally, may start yet another installation.
fn path_vp_runs(command: &ScriptCommand, package_cli: &PackageCli) -> bool {
    let Some(path_env) = vt::get_path_env(&command.envs) else { return false };
    let Ok(bin) = vp_command::resolve_bin("vp", Some(path_env.as_ref()), &command.cwd) else {
        return false;
    };
    let bin = bin.as_path();
    let is_named = |path: Option<&Path>, name: &str| {
        path.and_then(Path::file_name).is_some_and(|file| file.eq_ignore_ascii_case(name))
    };
    let bin_dir = bin.parent();
    let node_modules = bin_dir.and_then(Path::parent);
    if is_named(bin_dir, ".bin") && is_named(node_modules, "node_modules") {
        return node_modules.is_some_and(|node_modules| {
            package_cli.is_installed_at(&node_modules.join("vite-plus"))
        });
    }
    is_global_cli(command, bin)
}

/// Whether `bin` is the global `vp` CLI: the one that started this `vp run`, as
/// `VP_CLI_BIN` names it, the external binary that ran that one after first-start
/// setup, as `VP_CLI_LAUNCHER` names it, or a shim in the Vite+ bin directory.
fn is_global_cli(command: &ScriptCommand, bin: &Path) -> bool {
    let started = |name: &str| {
        command
            .envs
            .get(EnvName::from_ref(OsStr::new(name)))
            .is_some_and(|cli| same_file::is_same_file(bin, cli.as_ref()).unwrap_or(false))
    };
    started(env_vars::VP_CLI_BIN)
        || started(env_vars::VP_CLI_LAUNCHER)
        || bin.starts_with(vp_shared::EnvConfig::get().dirs.bin.as_path())
}

fn split_leading_chdir(args: &[Str]) -> Option<(&str, &[Str])> {
    let rest = args.first()?.as_str().strip_prefix("-C")?;
    let (dir, remaining) = if rest.is_empty() {
        (args.get(1)?.as_str(), &args[2..])
    } else {
        (rest.strip_prefix('=').unwrap_or(rest), &args[1..])
    };
    (!dir.is_empty()).then_some((dir, remaining))
}

/// The plan keeps the task's package as the base of package-relative globs, while the
/// child runs in the `-C` target, so point those globs at the target from the workspace
/// root. A target outside the workspace cannot be expressed that way, so its
/// package-relative globs are dropped.
fn rebase_package_inputs(cache_config: &mut UserCacheConfig, target: Option<&str>) {
    let UserCacheConfig::Config(config) = cache_config else { return };
    let Some(inputs) = &mut config.input else { return };
    inputs.retain_mut(|entry| {
        let UserInputEntry::GlobWithBase(glob) = entry else { return true };
        if glob.base != InputBase::Package {
            return true;
        }
        let Some(target) = target else { return false };
        if !target.is_empty() {
            let (negation, pattern) =
                glob.pattern.strip_prefix('!').map_or(("", glob.pattern.as_str()), |p| ("!", p));
            let target = wax::escape(target);
            glob.pattern = Str::from(format!("{negation}{target}/{pattern}").as_str());
        }
        glob.base = InputBase::Workspace;
        true
    });
}

/// Vite Task rewrites workspace `.bin` shims. Managed package managers live
/// outside the workspace, so apply Vite+'s launcher policy before the plan is
/// fingerprinted. This also preserves the normal non-TTY and missing-.ps1
/// fallbacks and leaves system tools to the task runner.
#[cfg(windows)]
fn rewrite_managed_script_command(command: &mut ScriptCommand) {
    let path_env = vt::get_path_env(&command.envs).map(|path| path.as_ref());
    let Ok(resolved) = vp_command::resolve_bin(&command.program, path_env, &command.cwd) else {
        return;
    };
    if !resolved.as_path().starts_with(&vp_shared::EnvConfig::get().dirs.data) {
        return;
    }
    let Some((host, prefix_args)) = vp_command::rewrite_cmd_to_powershell(&resolved) else {
        return;
    };
    let Some(program) = host.as_path().to_str() else { return };
    let Some(mut args) =
        prefix_args.iter().map(|arg| arg.to_str().map(Str::from)).collect::<Option<Vec<_>>>()
    else {
        return;
    };
    args.extend(command.args.iter().cloned());
    command.program = program.into();
    command.args = args.into();
}

/// User config loader that resolves vite.config.ts via JavaScript callback
pub(super) struct VitePlusConfigLoader {
    resolve_fn: ViteConfigResolverFn,
}

impl VitePlusConfigLoader {
    pub(super) fn new(resolve_fn: ViteConfigResolverFn) -> Self {
        Self { resolve_fn }
    }
}

impl std::fmt::Debug for VitePlusConfigLoader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VitePlusConfigLoader").finish()
    }
}

#[async_trait::async_trait(?Send)]
impl UserConfigLoader for VitePlusConfigLoader {
    async fn load_user_config_file(
        &self,
        package_path: &AbsolutePath,
    ) -> anyhow::Result<Option<UserRunConfig>> {
        // The task graph reads an absent config as the default, so `None` covers both.
        let config = resolve_vite_config_fields(package_path, &["run"], &self.resolve_fn).await?;
        Ok(config.run.map(serde_json::from_value).transpose()?)
    }
}

#[cfg(test)]
mod tests {
    use std::{ffi::OsStr, fs, sync::Arc};

    use vp_shared::EnvConfig;
    use vt::plan_request::SyntheticPlanRequest;
    use vt_path::AbsolutePathBuf;

    use super::*;
    use crate::cli::{
        resolver::tests::{install_vite_plus, resolver_in_workspace},
        types::EnvMap,
    };

    fn split(args: &[&str]) -> Option<(String, Vec<String>)> {
        let args: Vec<Str> = args.iter().map(|arg| Str::from(*arg)).collect();
        split_leading_chdir(&args)
            .map(|(dir, rest)| (dir.to_owned(), rest.iter().map(ToString::to_string).collect()))
    }

    #[test]
    fn splits_every_leading_chdir_form() {
        let expected = Some(("apps/web".to_owned(), vec!["lint".to_owned()]));
        assert_eq!(split(&["-C", "apps/web", "lint"]), expected);
        assert_eq!(split(&["-C=apps/web", "lint"]), expected);
        assert_eq!(split(&["-Capps/web", "lint"]), expected);
        assert_eq!(split(&["-C"]), None);
        assert_eq!(split(&["-C=", "lint"]), None);
        assert_eq!(split(&["lint", "-C", "apps/web"]), None);
    }

    fn rebased_inputs(target: Option<&str>) -> Vec<UserInputEntry> {
        let mut config = cache_config_for(&SynthesizableSubcommand::Pack { args: vec![] });
        rebase_package_inputs(&mut config, target);
        let UserCacheConfig::Config(config) = config else { panic!("pack caches") };
        config.input.expect("pack declares its inputs")
    }

    fn glob(pattern: &str, base: InputBase) -> UserInputEntry {
        UserInputEntry::GlobWithBase(vt::config::user::GlobWithBase {
            pattern: Str::from(pattern),
            base,
        })
    }

    #[test]
    fn rebases_package_inputs_onto_the_chdir_target() {
        let auto = UserInputEntry::Auto(vt::config::user::AutoTracking { auto: true });
        assert_eq!(
            rebased_inputs(Some("packages/app")),
            [auto.clone(), glob("!packages/app/dist/**", InputBase::Workspace)]
        );
        assert_eq!(
            rebased_inputs(Some("packages/(app)")),
            [auto.clone(), glob(r"!packages/\(app\)/dist/**", InputBase::Workspace)]
        );
        assert_eq!(
            rebased_inputs(Some("")),
            [auto.clone(), glob("!dist/**", InputBase::Workspace)]
        );
        assert_eq!(rebased_inputs(None), [auto]);
    }

    /// A task command's directory and environment. Vite Task puts the task's package
    /// `node_modules/.bin` and the workspace's first on `PATH`.
    struct Task {
        cwd: AbsolutePathBuf,
        envs: Arc<EnvMap>,
    }

    impl Task {
        fn new(cwd: &AbsolutePath, path: &[&AbsolutePath]) -> Self {
            let path = std::env::join_paths(path.iter().map(|dir| dir.as_path())).unwrap();
            let mut envs = EnvMap::default();
            for (name, value) in
                [(OsStr::new("PATH"), path.as_os_str()), ("VP_RUN".as_ref(), "1".as_ref())]
            {
                envs.insert(EnvName::new(Arc::from(name)), Arc::from(value));
            }
            Self { cwd: cwd.to_absolute_path_buf(), envs: Arc::new(envs) }
        }

        /// The task after the global CLI at `cli` started `vp run`.
        fn started_by(self, cli: &AbsolutePath) -> Self {
            self.with_env(env_vars::VP_CLI_BIN, cli)
        }

        /// The task after the external `vp` at `launcher` ran the global CLI that it set up.
        fn launched_by(self, launcher: &AbsolutePath) -> Self {
            self.with_env(env_vars::VP_CLI_LAUNCHER, launcher)
        }

        fn with_env(mut self, name: &str, path: &AbsolutePath) -> Self {
            Arc::make_mut(&mut self.envs).insert(
                EnvName::new(Arc::from(OsStr::new(name))),
                Arc::from(path.as_path().as_os_str()),
            );
            self
        }

        async fn plan(
            &self,
            handler: &mut VitePlusCommandHandler,
            args: &[&str],
        ) -> SyntheticPlanRequest {
            let mut command = ScriptCommand {
                program: Str::from("vp"),
                args: args.iter().map(|arg| Str::from(*arg)).collect(),
                envs: Arc::clone(&self.envs),
                cwd: self.cwd.clone().into(),
            };
            match handler.handle_command(&mut command).await.unwrap() {
                HandledCommand::Synthesized(plan) => plan,
                other => panic!("`vp {}` was not synthesized: {other:?}", args.join(" ")),
            }
        }
    }

    /// The `vp` executable in a bin directory. Windows finds `vp.cmd` through `PATHEXT`.
    const VP_FILE: &str = if cfg!(windows) { "vp.cmd" } else { "vp" };

    /// Put a `vp` executable in `bin_dir` and return the directory.
    fn add_vp(bin_dir: AbsolutePathBuf) -> AbsolutePathBuf {
        fs::create_dir_all(bin_dir.as_path()).unwrap();
        // Unix finds only executable files.
        let vp = bin_dir.join(VP_FILE);
        fs::write(&vp, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&vp, fs::Permissions::from_mode(0o755)).unwrap();
        }
        bin_dir
    }

    /// The `node_modules/.bin` with the `vp` that a package manager links for `dir`.
    fn package_bin(dir: &AbsolutePath) -> AbsolutePathBuf {
        add_vp(dir.join("node_modules").join(".bin"))
    }

    fn plan_args(plan: &SyntheticPlanRequest) -> Vec<&str> {
        plan.args.iter().map(Str::as_str).collect()
    }

    /// Assert that `plan` runs `vp <args>` through the `vp` on the task's `PATH`.
    fn assert_runs_path_vp(plan: &SyntheticPlanRequest, task: &Task, args: &[&str]) {
        let command = format!("`vp {}`", args.join(" "));
        assert_eq!(plan.program.as_ref(), OsStr::new("vp"), "{command}");
        assert_eq!(plan_args(plan), args, "{command}");
        assert_eq!(*plan.envs, *task.envs, "{command}");
    }

    /// Assert that `plan` runs `vp <args>` with the CLI entry of the package at
    /// `package_dir`, started with `runtime`, in the task's environment. The entry
    /// is relative to the task's directory, so the cache key holds no checkout path.
    fn assert_runs_cli(
        plan: &SyntheticPlanRequest,
        task: &Task,
        runtime: &Arc<OsStr>,
        package_dir: &AbsolutePath,
        args: &[&str],
    ) {
        let command = format!("`vp {}`", args.join(" "));
        assert_eq!(&plan.program, runtime, "{command}");
        let (entry, vp_args) = plan.args.split_first().unwrap();
        assert!(Path::new(entry.as_str()).is_relative(), "{command}: {entry}");
        let expected_entry = package_dir.join("dist").join("bin.js");
        let entry = task.cwd.as_path().join(entry.as_str());
        assert!(same_file::is_same_file(entry, expected_entry).unwrap(), "{command}");
        assert_eq!(vp_args.iter().map(Str::as_str).collect::<Vec<_>>(), args, "{command}");
        assert_eq!(*plan.envs, *task.envs, "{command}");
    }

    fn parse(args: &[&str]) -> SynthesizableSubcommand {
        match CLIArgs::try_parse_from(iter::once("vp").chain(args.iter().copied())).unwrap() {
            CLIArgs::Synthesizable(subcmd) => subcmd,
            _ => panic!("`vp {}` is not a built-in", args.join(" ")),
        }
    }

    #[tokio::test]
    async fn builtins_run_in_the_package_installation() {
        let runtime: Arc<OsStr> = Arc::from(OsStr::new("node"));
        let (_temp, root, resolver) = resolver_in_workspace(&runtime);
        let app = root.join("packages").join("app");
        let task = Task::new(&app, &[&package_bin(&root)]);
        let mut handler = VitePlusCommandHandler::new(resolver);

        // A package that resolves this installation resolves its built-ins here, and
        // its check runs in the `vp` on `PATH`, which starts this installation.
        let in_process = task.plan(&mut handler, &["build"]).await;
        assert_eq!(plan_args(&in_process), ["tool.js", "build"]);
        assert_runs_path_vp(&task.plan(&mut handler, &["check"]).await, &task, &["check"]);

        let package_dir = install_vite_plus(&app);
        let builtins = [
            &["build"][..],
            &["build", "--mode", "staging"],
            &["test", "run"],
            &["lint", "--type-aware", "src"],
            &["fmt", "--check"],
            &["check", "--fix"],
            &["pack"],
            &["dev"],
            &["preview"],
            &["doc"],
        ];
        // `cd packages/app && vp <cmd>` in a root script keeps the root's `PATH`.
        for args in builtins {
            let plan = task.plan(&mut handler, args).await;
            assert_runs_cli(&plan, &task, &runtime, &package_dir, args);
            assert_eq!(
                plan.cache_config,
                cache_config_for(&parse(args)),
                "`vp {}`",
                args.join(" ")
            );
        }

        // The package's own task finds its `vp` first on `PATH`, and the global CLI
        // selects the package's installation and Node.js after `cd`.
        let in_package = Task::new(&app, &[&package_bin(&app), &package_bin(&root)]);
        let global_bin = add_vp(root.join("global-bin"));
        let global = Task::new(&app, &[&global_bin]).started_by(&global_bin.join(VP_FILE));
        for task in [&in_package, &global] {
            for args in builtins {
                let plan = task.plan(&mut handler, args).await;
                assert_runs_path_vp(&plan, task, args);
                assert_eq!(plan.cache_config, cache_config_for(&parse(args)));
            }
        }
    }

    #[tokio::test]
    async fn chdir_runs_in_the_target_installation() {
        let runtime: Arc<OsStr> = Arc::from(OsStr::new("node"));
        let (_temp, root, resolver) = resolver_in_workspace(&runtime);
        let app = root.join("packages").join("app");
        let task = Task::new(&root, &[&package_bin(&root)]);
        let mut handler = VitePlusCommandHandler::new(resolver);
        let args = ["-C", "packages/app", "pack"];
        let rebased = |plan: &SyntheticPlanRequest| {
            let UserCacheConfig::Config(config) = &plan.cache_config else { panic!("pack caches") };
            config.input.clone().expect("pack declares its inputs")
        };
        let auto = UserInputEntry::Auto(vt::config::user::AutoTracking { auto: true });
        let inputs = [auto, glob("!packages/app/dist/**", InputBase::Workspace)];

        // The `vp` on `PATH` starts the installation that the target resolves.
        let in_running = task.plan(&mut handler, &args).await;
        assert_runs_path_vp(&in_running, &task, &args);
        assert_eq!(rebased(&in_running), inputs);

        let package_dir = install_vite_plus(&app);
        let in_target = task.plan(&mut handler, &args).await;
        assert_runs_cli(&in_target, &task, &runtime, &package_dir, &args);
        assert_eq!(rebased(&in_target), inputs);

        // The global CLI selects the target's installation and runtime itself, also
        // from a `.bin` directory outside `node_modules`.
        for dir in [root.join("global-bin"), root.join(".bin")] {
            let bin_dir = add_vp(dir);
            let global = Task::new(&root, &[&bin_dir]).started_by(&bin_dir.join(VP_FILE));
            assert_runs_path_vp(&global.plan(&mut handler, &args).await, &global, &args);
        }
        // An external `vp` on `PATH` runs the installation it set up, which started
        // this `vp run`.
        let (launcher_dir, installed_dir) = (add_vp(root.join("ci")), add_vp(root.join("home")));
        let launched = Task::new(&root, &[&launcher_dir])
            .started_by(&installed_dir.join(VP_FILE))
            .launched_by(&launcher_dir.join(VP_FILE));
        assert_runs_path_vp(&launched.plan(&mut handler, &args).await, &launched, &args);
        let vp_home = root.join("vp-home");
        let (plan, shim) =
            EnvConfig::with_vars_async([(env_vars::VP_HOME, vp_home.as_path())], |config| {
                let shim = Task::new(&root, &[&add_vp(config.dirs.bin.clone())]);
                let handler = &mut handler;
                async move { (shim.plan(handler, &args).await, shim) }
            })
            .await;
        assert_runs_path_vp(&plan, &shim, &args);

        // Any other `vp`, such as a JavaScript bin installed globally, may start yet
        // another installation, as may a `.bin/vp` without a `vite-plus` beside it.
        let other_vps = [
            vec![add_vp(root.join("npm-global"))],
            vec![add_vp(root.join("tools").join("node_modules").join(".bin"))],
            vec![],
        ];
        for path in &other_vps {
            let path: Vec<&AbsolutePath> = path.iter().map(AsRef::as_ref).collect();
            let other = Task::new(&root, &path);
            let plan = other.plan(&mut handler, &args).await;
            assert_runs_cli(&plan, &other, &runtime, &package_dir, &args);
        }
        let mut no_path = Task::new(&root, &[&package_bin(&root)]);
        Arc::make_mut(&mut no_path.envs).remove(EnvName::from_ref(OsStr::new("PATH")));
        let plan = no_path.plan(&mut handler, &args).await;
        assert_runs_cli(&plan, &no_path, &runtime, &package_dir, &args);
    }

    #[tokio::test]
    async fn leaving_a_package_runs_the_target_installation() {
        let runtime: Arc<OsStr> = Arc::from(OsStr::new("node"));
        let (_temp, root, resolver) = resolver_in_workspace(&runtime);
        let running = root.join("node_modules").join("vite-plus");
        let app = root.join("packages").join("app");
        install_vite_plus(&app);
        let (app_bin, root_bin) = (package_bin(&app), package_bin(&root));
        let path: [&AbsolutePath; 2] = [&app_bin, &root_bin];
        let mut handler = VitePlusCommandHandler::new(resolver);

        // The `vp` on `PATH` is the package's own, so the root's must be named.
        let task = Task::new(&app, &path);
        for args in [&["-C", "../..", "fmt", "--check"][..], &["-C../..", "check"]] {
            let plan = task.plan(&mut handler, args).await;
            assert_runs_cli(&plan, &task, &runtime, &running, args);
        }
        // `cd ../.. && vp check` keeps the package's `PATH`, and Vite Task keeps `..`
        // in its directory.
        let after_cd = Task::new(&app.join("..").join(".."), &path);
        let plan = after_cd.plan(&mut handler, &["check"]).await;
        assert_runs_cli(&plan, &after_cd, &runtime, &running, &["check"]);

        // A target that resolves no `vite-plus` keeps the `vp` on `PATH`.
        let outside = tempfile::tempdir().unwrap();
        let args = ["-C", outside.path().to_str().unwrap(), "fmt"];
        assert_runs_path_vp(&task.plan(&mut handler, &args).await, &task, &args);
    }
}
