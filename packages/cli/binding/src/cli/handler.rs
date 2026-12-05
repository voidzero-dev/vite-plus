use std::iter;

use clap::{Parser, error::ErrorKind};
use vt::{
    CommandHandler, HandledCommand, ScriptCommand,
    config::user::{InputBase, UserCacheConfig, UserInputEntry, UserRunConfig},
    loader::UserConfigLoader,
};
use vt_path::AbsolutePath;
use vt_str::Str;

use super::{
    resolver::{SubcommandResolver, cache_config_for, resolve_vite_config_fields},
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
        // directory, runtime, and toolchain like a direct invocation. A built-in subcommand
        // only adds its cache config, so its tracked envs and inputs apply (#3503).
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
            // The target's own `vite-plus` applies the directory, as the global CLI's would.
            if let Some(package_cli) = self.resolver.package_cli(&target_dir) {
                return Ok(HandledCommand::Synthesized(
                    package_cli
                        .resolve(&command.args, cache_config, &command.envs)
                        .into_synthetic_plan_request(),
                ));
            }
            return Ok(HandledCommand::Synthesized(
                command.to_synthetic_plan_request(cache_config),
            ));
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
                // A package with its own `vite-plus` runs every built-in in that installation.
                if let Some(package_cli) = self.resolver.package_cli(&command.cwd) {
                    let cache_config = cache_config_for(&subcmd);
                    return Ok(HandledCommand::Synthesized(
                        package_cli
                            .resolve(&command.args, cache_config, &command.envs)
                            .into_synthetic_plan_request(),
                    ));
                }
                if matches!(subcmd, SynthesizableSubcommand::Check { .. }) {
                    // Check is a composite command (fmt + lint) — run as a subprocess in task scripts
                    return Ok(HandledCommand::Synthesized(
                        command.to_synthetic_plan_request(cache_config_for(&subcmd)),
                    ));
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

    async fn plan(
        handler: &mut VitePlusCommandHandler,
        cwd: &AbsolutePathBuf,
        args: &[&str],
    ) -> SyntheticPlanRequest {
        let mut command = ScriptCommand {
            program: Str::from("vp"),
            args: args.iter().map(|arg| Str::from(*arg)).collect(),
            envs: Arc::new(EnvMap::default()),
            cwd: cwd.clone().into(),
        };
        match handler.handle_command(&mut command).await.unwrap() {
            HandledCommand::Synthesized(plan) => plan,
            other => panic!("`vp {}` was not synthesized: {other:?}", args.join(" ")),
        }
    }

    fn plan_args(plan: &SyntheticPlanRequest) -> Vec<&str> {
        plan.args.iter().map(Str::as_str).collect()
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
        fs::create_dir_all(app.as_path()).unwrap();
        let mut handler = VitePlusCommandHandler::new(resolver);

        // A package that resolves this installation resolves its built-ins here.
        let in_process = plan(&mut handler, &app, &["build"]).await;
        assert_eq!(plan_args(&in_process), ["tool.js", "build"]);
        let check = plan(&mut handler, &app, &["check"]).await;
        assert_eq!(check.program.as_ref(), OsStr::new("vp"));

        let entry = install_vite_plus(&app).join("dist").join("bin.js");
        for args in [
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
        ] {
            let plan = plan(&mut handler, &app, args).await;
            assert_eq!(plan.program, runtime, "`vp {}`", args.join(" "));
            let (plan_entry, vp_args) = plan.args.split_first().unwrap();
            assert!(same_file::is_same_file(plan_entry.as_str(), &entry).unwrap());
            assert_eq!(vp_args.iter().map(Str::as_str).collect::<Vec<_>>(), args);
            assert_eq!(
                plan.cache_config,
                cache_config_for(&parse(args)),
                "`vp {}`",
                args.join(" ")
            );
        }
    }

    #[tokio::test]
    async fn chdir_runs_in_the_target_installation() {
        let runtime: Arc<OsStr> = Arc::from(OsStr::new("node"));
        let (_temp, root, resolver) = resolver_in_workspace(&runtime);
        let app = root.join("packages").join("app");
        fs::create_dir_all(app.as_path()).unwrap();
        let mut handler = VitePlusCommandHandler::new(resolver);
        let args = ["-C", "packages/app", "pack"];
        let rebased = |plan: &SyntheticPlanRequest| {
            let UserCacheConfig::Config(config) = &plan.cache_config else { panic!("pack caches") };
            config.input.clone().expect("pack declares its inputs")
        };
        let auto = UserInputEntry::Auto(vt::config::user::AutoTracking { auto: true });
        let inputs = [auto, glob("!packages/app/dist/**", InputBase::Workspace)];

        let in_path = plan(&mut handler, &root, &args).await;
        assert_eq!(in_path.program.as_ref(), OsStr::new("vp"));
        assert_eq!(plan_args(&in_path), args);
        assert_eq!(rebased(&in_path), inputs);

        let entry = install_vite_plus(&app).join("dist").join("bin.js");
        let in_target = plan(&mut handler, &root, &args).await;
        assert_eq!(in_target.program, runtime);
        let (plan_entry, vp_args) = in_target.args.split_first().unwrap();
        assert!(same_file::is_same_file(plan_entry.as_str(), &entry).unwrap());
        assert_eq!(vp_args.iter().map(Str::as_str).collect::<Vec<_>>(), args);
        assert_eq!(rebased(&in_target), inputs);
    }
}
