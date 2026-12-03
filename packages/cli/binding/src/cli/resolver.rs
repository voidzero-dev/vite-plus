use std::{
    env,
    ffi::OsStr,
    future::Future,
    iter,
    path::{Path, PathBuf},
    sync::Arc,
};

use vp_shared::env_vars;
use vp_static_config::FieldMap;
use vt::{
    ScriptCommand,
    config::user::{
        AutoTracking, EnabledCacheConfig, GlobWithBase, InputBase, UserCacheConfig, UserInputEntry,
    },
    plan_request::SyntheticPlanRequest,
};
use vt_casefold::EnvName;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use super::{
    help::should_prepend_vitest_run,
    types::{
        CliOptions, EnvMap, ResolvedSubcommand, ResolvedUniversalViteConfig,
        SynthesizableSubcommand,
    },
};

/// Resolves synthesizable subcommands to concrete programs and arguments.
/// Used by both direct CLI execution and CommandHandler.
pub struct SubcommandResolver {
    cli_options: Option<CliOptions>,
    workspace_path: Arc<AbsolutePath>,
}

impl std::fmt::Debug for SubcommandResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SubcommandResolver")
            .field("has_cli_options", &self.cli_options.is_some())
            .field("workspace_path", &self.workspace_path)
            .finish()
    }
}

impl SubcommandResolver {
    pub fn new(workspace_path: Arc<AbsolutePath>) -> Self {
        Self { cli_options: None, workspace_path }
    }

    pub fn with_cli_options(mut self, cli_options: CliOptions) -> Self {
        self.cli_options = Some(cli_options);
        self
    }

    pub(crate) fn workspace_path(&self) -> &AbsolutePath {
        &self.workspace_path
    }

    fn cli_options(&self) -> anyhow::Result<&CliOptions> {
        self.cli_options
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("CLI options not available (running without NAPI?)"))
    }

    /// Read the workspace root's check settings without applying Vite plugins.
    pub(crate) async fn resolve_check_config(
        &self,
        no_fmt: bool,
    ) -> anyhow::Result<ResolvedUniversalViteConfig> {
        let resolve_fn = &self.cli_options()?.resolve_check_config;
        resolve_vite_config_fields(
            &self.workspace_path,
            |config| {
                // Even with --no-lint, lint options and extends can enable type checking.
                let mut fields = config.select(&["check", "lint"])?;
                if !no_fmt && crate::check::fmt_enabled(fields.get("check")) {
                    fields.extend(config.select(&["fmt"])?);
                }
                Some(fields)
            },
            |cwd| resolve_fn(crate::JsCheckConfigContext { cwd, no_fmt }),
        )
        .await
    }

    /// The `vp` of the `vite-plus` that `dir` resolves. `None` when `dir` resolves
    /// no installation with a CLI entry, or when this process has no CLI options to
    /// compare with. See [`PackageCli`].
    pub(super) fn package_cli(&self, dir: &AbsolutePath) -> Option<PackageCli> {
        let cli_options = self.cli_options.as_ref()?;
        let package_dir = vp_shared::resolve_local_vite_plus_package_dir(dir)?;
        // pnpm hard-links package files into every instance, so compare the
        // directories. If the comparison fails, keep using this installation.
        let running =
            same_file::is_same_file(package_dir.as_path(), &cli_options.vite_plus_package_path)
                .unwrap_or(true);
        let package_dir = if running {
            AbsolutePathBuf::new(PathBuf::from(&cli_options.vite_plus_package_path))?
        } else {
            tracing::debug!("{dir:?} resolves another vite-plus installation at {package_dir:?}");
            package_dir
        };
        let entry = vp_shared::vite_plus_cli_entry(&package_dir)?;
        Some(PackageCli {
            node: Arc::clone(&cli_options.node_exec_path),
            entry: Str::from(entry.as_path().to_str()?),
            package_dir,
            workspace_path: Arc::clone(&self.workspace_path),
            running,
        })
    }

    /// Resolve a synthesizable subcommand to a concrete program, args, cache config, and envs.
    pub(super) async fn resolve(
        &self,
        subcommand: SynthesizableSubcommand,
        envs: &Arc<EnvMap>,
        cwd: &AbsolutePath,
    ) -> anyhow::Result<ResolvedSubcommand> {
        let cache_config = cache_config_for(&subcommand);
        match subcommand {
            SynthesizableSubcommand::Lint { args } => {
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.lint)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("lint JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: [
                        Str::from("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"),
                        Str::from(js_path_str),
                    ]
                    .into_iter()
                    .chain(args.into_iter().map(Str::from))
                    .collect(),
                    cache_config,
                    envs: merge_resolved_envs_with_version(envs, resolved.envs),
                })
            }
            SynthesizableSubcommand::Fmt { args } => {
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.fmt)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("fmt JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: merge_resolved_envs_with_version(envs, resolved.envs),
                })
            }
            SynthesizableSubcommand::Build { args } => {
                let mode = vite_mode(&args, "production", true).to_owned();
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.vite)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("vite JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(iter::once(Str::from("build")))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: with_vite_mode(
                        merge_resolved_envs_with_version(envs, resolved.envs),
                        &mode,
                    ),
                })
            }
            SynthesizableSubcommand::Test { args } => {
                let mode = vite_mode(&args, "test", false).to_owned();
                let cli_options = self.cli_options()?;
                let prepend_run = should_prepend_vitest_run(&args);
                let resolved =
                    (cli_options.test)(cwd, if prepend_run { &args } else { &[] }, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("test JS path is not valid UTF-8"))?;
                let vitest_args: Vec<Str> = if prepend_run && !resolved.skip_vitest_run_prefix {
                    iter::once(Str::from("run")).chain(args.into_iter().map(Str::from)).collect()
                } else {
                    args.into_iter().map(Str::from).collect()
                };

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str)).chain(vitest_args).collect(),
                    cache_config,
                    envs: with_vite_mode(
                        merge_resolved_envs_with_version(envs, resolved.envs),
                        &mode,
                    ),
                })
            }
            SynthesizableSubcommand::Pack { args } => {
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.pack)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("pack JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: merge_resolved_envs(envs, resolved.envs),
                })
            }
            SynthesizableSubcommand::Dev { args } => {
                let mode = vite_mode(&args, "development", true).to_owned();
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.vite)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("vite JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(iter::once(Str::from("dev")))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: with_vite_mode(
                        merge_resolved_envs_with_version(envs, resolved.envs),
                        &mode,
                    ),
                })
            }
            SynthesizableSubcommand::Preview { args } => {
                let mode = vite_mode(&args, "production", true).to_owned();
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.vite)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("vite JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(iter::once(Str::from("preview")))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: with_vite_mode(
                        merge_resolved_envs_with_version(envs, resolved.envs),
                        &mode,
                    ),
                })
            }
            SynthesizableSubcommand::Doc { args } => {
                let cli_options = self.cli_options()?;
                let resolved = (cli_options.doc)(cwd, &args, envs).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("doc JS path is not valid UTF-8"))?;

                Ok(ResolvedSubcommand {
                    program: Arc::clone(&cli_options.node_exec_path),
                    args: iter::once(Str::from(js_path_str))
                        .chain(args.into_iter().map(Str::from))
                        .collect(),
                    cache_config,
                    envs: merge_resolved_envs(envs, resolved.envs),
                })
            }
            SynthesizableSubcommand::Check { .. } => {
                anyhow::bail!(
                    "Check is a composite command and cannot be resolved to a single subcommand"
                );
            }
        }
    }
}

/// The `vp` CLI of the `vite-plus` installation that a package resolves.
///
/// pnpm installs one `vite-plus` for each set of peer versions, so a package
/// that declares another `typescript` than the workspace root resolves its own
/// copy, with its own Vite, Vitest, and compiler. A built-in resolved here would
/// start this installation's tools while the package's config imports the
/// package's copies: plugins would see two Vite instances, and `vp pack` would
/// load the root's compiler. A task's built-in therefore runs in the package's
/// `vp`, as it does when run directly in the package or through `pnpm run`.
///
/// A task command that runs in a child `vp` names this CLI when the `vp` on
/// `PATH` would start another installation, even when this one runs this
/// process: the task's `PATH` starts with its package's `node_modules/.bin`, and
/// that package may have its own copy while the command targets another directory.
pub(super) struct PackageCli {
    node: Arc<OsStr>,
    entry: Str,
    package_dir: AbsolutePathBuf,
    workspace_path: Arc<AbsolutePath>,
    running: bool,
}

impl PackageCli {
    /// Whether this is the installation that runs this process.
    pub(super) fn is_running(&self) -> bool {
        self.running
    }

    /// Whether `package_dir` is this installation, through any links.
    pub(super) fn is_installed_at(&self, package_dir: &Path) -> bool {
        same_file::is_same_file(package_dir, &self.package_dir).unwrap_or(false)
    }

    /// Run the task's `vp` command through this CLI, keeping the built-in's cache
    /// config.
    pub(super) fn plan(
        &self,
        command: &ScriptCommand,
        cache_config: UserCacheConfig,
    ) -> SyntheticPlanRequest {
        ResolvedSubcommand {
            program: Arc::clone(&self.node),
            args: iter::once(self.entry_from(&command.cwd))
                .chain(command.args.iter().cloned())
                .collect(),
            cache_config,
            envs: Arc::clone(&command.envs),
        }
        .into_synthetic_plan_request()
    }

    /// The CLI entry as Node.js started in `cwd` loads it. Vite Task keys the cache
    /// by the command line, so an entry inside the workspace is relative to `cwd`,
    /// and a cache entry stays valid in another checkout of the workspace.
    fn entry_from(&self, cwd: &AbsolutePath) -> Str {
        let entry = Path::new(self.entry.as_str());
        let workspace = self.workspace_path.as_path();
        // A `cd ../..` leaves `..` in `cwd`, which the OS resolves through links, so
        // count the steps up from the directory that Node.js starts in.
        if let Ok(in_workspace) = entry.strip_prefix(workspace)
            && let (Ok(real_workspace), Ok(real_cwd)) =
                (dunce::canonicalize(workspace), dunce::canonicalize(cwd.as_path()))
            && real_cwd.starts_with(&real_workspace)
            && let Some(relative) =
                pathdiff::diff_paths(real_workspace.join(in_workspace), &real_cwd)
            && same_file::is_same_file(cwd.as_path().join(&relative), entry).unwrap_or(false)
            && let Some(relative) = relative.to_str()
        {
            return Str::from(relative);
        }
        self.entry.clone()
    }
}

/// Fall back to JavaScript when a required field is dynamic or static reads are disabled.
pub(super) async fn resolve_vite_config_fields<F: Future<Output = anyhow::Result<String>>>(
    dir: &AbsolutePath,
    select: impl FnOnce(&FieldMap) -> Option<serde_json::Map<String, serde_json::Value>>,
    resolve_fn: impl FnOnce(String) -> F,
) -> anyhow::Result<ResolvedUniversalViteConfig> {
    if !vp_shared::EnvConfig::get().skip_static_config
        && let Some(config) = static_vite_config_fields(dir, select)
    {
        tracing::debug!("Using statically extracted config for {}", dir.as_path().display());
        return Ok(config);
    }
    tracing::debug!("Falling back to NAPI for {}", dir.as_path().display());
    let dir = dir
        .as_path()
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("config directory is not valid UTF-8"))?;
    let config_json = resolve_fn(dir.to_string()).await?;
    Ok(serde_json::from_str(&config_json).inspect_err(|_| {
        tracing::error!("Failed to parse vite config: {config_json}");
    })?)
}

/// The listed fields as the JS resolver would report them, or `None` when any
/// of them needs JavaScript.
fn static_vite_config_fields(
    dir: &AbsolutePath,
    select: impl FnOnce(&FieldMap) -> Option<serde_json::Map<String, serde_json::Value>>,
) -> Option<ResolvedUniversalViteConfig> {
    let config = vp_static_config::resolve_static_config(dir);
    let mut object = select(&config)?;
    if let Some(path) = config.config_path() {
        object.insert("configFile".to_owned(), path.as_path().display().to_string().into());
    }
    // The JS result goes through the same deserialization, so `null` reads as `None` in both.
    serde_json::from_value(serde_json::Value::Object(object)).ok()
}

/// Create a negative glob entry to exclude a pattern from cache fingerprinting.
fn exclude_glob(pattern: &str, base: InputBase) -> UserInputEntry {
    UserInputEntry::GlobWithBase(GlobWithBase { pattern: Str::from(pattern), base })
}

/// Cache config for each synthesizable subcommand, shared by the resolver and by task
/// commands that keep running in a child `vp`.
pub(super) fn cache_config_for(subcommand: &SynthesizableSubcommand) -> UserCacheConfig {
    const CONFIG_ENV: &[&str] = &["NODE_ENV", vp_shared::env_vars::VP_SKIP_STATIC_CONFIG];

    let enabled = |env: Option<&[&str]>, input: Option<Vec<UserInputEntry>>| {
        UserCacheConfig::with_config(EnabledCacheConfig {
            env: env.map(|names| names.iter().copied().map(Str::from).collect()),
            input,
            ..EnabledCacheConfig::default()
        })
    };
    match subcommand {
        SynthesizableSubcommand::Check { .. } => enabled(
            Some(&["OXLINT_TSGOLINT_PATH", vp_shared::env_vars::VP_SKIP_STATIC_CONFIG]),
            Some(check_cache_inputs()),
        ),
        // Cached tasks run the tool directly. Its config function needs the
        // same NODE_ENV as a standalone invocation, including on a cache miss.
        SynthesizableSubcommand::Lint { .. } => enabled(
            Some(&["NODE_ENV", "OXLINT_TSGOLINT_PATH", vp_shared::env_vars::VP_SKIP_STATIC_CONFIG]),
            None,
        ),
        SynthesizableSubcommand::Fmt { .. } => enabled(Some(CONFIG_ENV), None),
        SynthesizableSubcommand::Test { .. } => enabled(
            None,
            Some(vec![
                UserInputEntry::Auto(AutoTracking { auto: true }),
                exclude_glob("!node_modules/.vite/vitest/**/results.json", InputBase::Package),
            ]),
        ),
        SynthesizableSubcommand::Pack { .. } => {
            enabled(Some(CONFIG_ENV), Some(build_pack_cache_inputs()))
        }
        SynthesizableSubcommand::Dev { .. } | SynthesizableSubcommand::Preview { .. } => {
            UserCacheConfig::disabled()
        }
        // Vite reports its inputs, outputs, and envs to the runner through
        // `@voidzero-dev/vite-task-client`, so build keeps automatic tracking.
        SynthesizableSubcommand::Build { .. } | SynthesizableSubcommand::Doc { .. } => {
            enabled(None, None)
        }
    }
}

/// Common cache input entries for the pack command.
/// Excludes dist output files that are both read and written.
/// TODO: The hardcoded `!dist/**` exclusion is a temporary workaround. It will be replaced
/// by a runner-aware approach that automatically excludes task output directories.
fn build_pack_cache_inputs() -> Vec<UserInputEntry> {
    vec![
        UserInputEntry::Auto(AutoTracking { auto: true }),
        exclude_glob("!dist/**", InputBase::Package),
    ]
}

/// Cache input entries for the check command.
/// Check always runs in a child `vp` process instead of a resolved tool binary, so it
/// excludes the task runner's state in `node_modules/.vite/task-cache`, which changes
/// after each run. Built-ins that run in a package's own `vp` (see [`PackageCli`])
/// keep their own inputs; the `command_run_package_vite_plus` CLI snapshot checks
/// that their cached runs replay.
fn check_cache_inputs() -> Vec<UserInputEntry> {
    vec![
        UserInputEntry::Auto(AutoTracking { auto: true }),
        exclude_glob("!node_modules/.vite/task-cache/**", InputBase::Workspace),
        exclude_glob("!node_modules/.vite/task-cache/**", InputBase::Package),
    ]
}

fn merge_resolved_envs(envs: &Arc<EnvMap>, resolved_envs: Vec<(String, String)>) -> Arc<EnvMap> {
    let mut envs = EnvMap::clone(envs);
    for (k, v) in resolved_envs {
        envs.entry(EnvName::new(Arc::from(OsStr::new(&k))))
            .or_insert_with(|| Arc::from(OsStr::new(&v)));
    }
    Arc::new(envs)
}

/// Merge resolved envs and inject VP_VERSION for rolldown-vite branding.
fn merge_resolved_envs_with_version(
    envs: &Arc<EnvMap>,
    resolved_envs: Vec<(String, String)>,
) -> Arc<EnvMap> {
    let mut merged = merge_resolved_envs(envs, resolved_envs);
    let map = Arc::make_mut(&mut merged);
    map.entry(EnvName::new(Arc::from(OsStr::new("VP_VERSION"))))
        .or_insert_with(|| Arc::from(OsStr::new(env!("CARGO_PKG_VERSION"))));
    merged
}

/// The Vite mode that a Vite or Vitest command runs with: the last `--mode`
/// value (also `-m` when `short_flag` is set, as in Vite), or else `default`.
/// Arguments after `--` are not options.
fn vite_mode<'a>(args: &'a [String], default: &'a str, short_flag: bool) -> &'a str {
    let mut mode = default;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            break;
        }
        if arg == "--mode" || (short_flag && arg == "-m") {
            if let Some(value) = args.next() {
                mode = value;
            }
        } else if let Some(value) = arg.strip_prefix("--mode=") {
            mode = value;
        }
    }
    mode
}

/// Set `VP_VITE_MODE` for a Vite or Vitest command. It replaces an inherited
/// value, which belongs to the command that started this one.
fn with_vite_mode(mut envs: Arc<EnvMap>, mode: &str) -> Arc<EnvMap> {
    Arc::make_mut(&mut envs).insert(
        EnvName::new(Arc::from(OsStr::new(env_vars::VP_VITE_MODE))),
        Arc::from(OsStr::new(mode)),
    );
    envs
}

#[cfg(test)]
pub(super) mod tests {
    use std::fs;

    use super::*;
    use crate::cli::types::{BoxedResolverFn, ResolveCommandResult};

    #[test]
    fn tool_cache_keys_include_config_environment() {
        for command in [
            SynthesizableSubcommand::Lint { args: vec![] },
            SynthesizableSubcommand::Fmt { args: vec![] },
            SynthesizableSubcommand::Pack { args: vec![] },
        ] {
            let UserCacheConfig::Config(config) = cache_config_for(&command) else {
                panic!("expected a cached tool");
            };
            let env = config.env.unwrap();
            for name in ["NODE_ENV", vp_shared::env_vars::VP_SKIP_STATIC_CONFIG] {
                assert!(env.iter().any(|key| key.as_str() == name), "missing {name}");
            }
        }
    }

    fn tool_resolver() -> BoxedResolverFn {
        Box::new(|_, _, _| {
            Box::pin(async {
                Ok(ResolveCommandResult {
                    bin_path: Arc::from(OsStr::new("tool.js")),
                    envs: Vec::new(),
                    skip_vitest_run_prefix: false,
                })
            })
        })
    }

    fn cli_options(runtime: Arc<OsStr>) -> CliOptions {
        CliOptions {
            in_process: false,
            invocation_dir: None,
            node_exec_path: runtime,
            node_version: None,
            lint: tool_resolver(),
            fmt: tool_resolver(),
            vite: tool_resolver(),
            test: tool_resolver(),
            pack: tool_resolver(),
            doc: tool_resolver(),
            toolchain_manifest_path: String::new(),
            vite_plus_package_path: String::new(),
            resolve_check_config: Arc::new(|_| {
                Box::pin(async { anyhow::bail!("check config loading is not expected") })
            }),
            resolve_universal_vite_config: Arc::new(|_| {
                Box::pin(async { anyhow::bail!("config loading is not expected for this command") })
            }),
        }
    }

    #[tokio::test]
    async fn builtins_reuse_the_calling_node_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let runtime: Arc<OsStr> = Arc::from(cwd.join("custom runtime").as_path().as_os_str());
        let resolver = SubcommandResolver::new(cwd.clone().into())
            .with_cli_options(cli_options(Arc::clone(&runtime)));
        let envs = Arc::new(EnvMap::default());
        for command in [
            SynthesizableSubcommand::Lint { args: vec![] },
            SynthesizableSubcommand::Fmt { args: vec![] },
            SynthesizableSubcommand::Build { args: vec![] },
            SynthesizableSubcommand::Test { args: vec![] },
            SynthesizableSubcommand::Pack { args: vec![] },
            SynthesizableSubcommand::Dev { args: vec![] },
            SynthesizableSubcommand::Preview { args: vec![] },
            SynthesizableSubcommand::Doc { args: vec![] },
        ] {
            let resolved = resolver.resolve(command, &envs, &cwd).await.unwrap();
            assert_eq!(resolved.program, runtime);
        }
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn vite_mode_reads_the_mode_option() {
        assert_eq!(vite_mode(&strings(&[]), "production", true), "production");
        assert_eq!(vite_mode(&strings(&["--mode", "staging"]), "production", true), "staging");
        assert_eq!(vite_mode(&strings(&["app", "--mode=staging"]), "production", true), "staging");
        assert_eq!(vite_mode(&strings(&["-m", "staging"]), "production", true), "staging");
        assert_eq!(vite_mode(&strings(&["--mode", "a", "--mode", "b"]), "test", false), "b");
        // Vitest has no `-m`, and arguments after `--` are not options.
        assert_eq!(vite_mode(&strings(&["-m", "staging"]), "test", false), "test");
        assert_eq!(
            vite_mode(&strings(&["--", "--mode", "staging"]), "production", true),
            "production"
        );
    }

    #[tokio::test]
    async fn vite_commands_receive_their_mode() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let resolver = SubcommandResolver::new(cwd.clone().into())
            .with_cli_options(cli_options(Arc::from(OsStr::new("node"))));
        let key = EnvName::new(Arc::from(OsStr::new(env_vars::VP_VITE_MODE)));
        let mut inherited = EnvMap::default();
        inherited.insert(key.clone(), Arc::from(OsStr::new("development")));
        let inherited = Arc::new(inherited);
        for (command, expected) in [
            (SynthesizableSubcommand::Dev { args: vec![] }, Some("development")),
            (SynthesizableSubcommand::Build { args: vec![] }, Some("production")),
            (
                SynthesizableSubcommand::Build { args: strings(&["--mode", "staging"]) },
                Some("staging"),
            ),
            (SynthesizableSubcommand::Preview { args: vec![] }, Some("production")),
            (SynthesizableSubcommand::Test { args: vec![] }, Some("test")),
            (SynthesizableSubcommand::Lint { args: vec![] }, None),
        ] {
            let envs = if expected.is_some() { &inherited } else { &Arc::new(EnvMap::default()) };
            let resolved = resolver.resolve(command, envs, &cwd).await.unwrap();
            assert_eq!(resolved.envs.get(&key).map(|value| value.to_str().unwrap()), expected);
        }
    }

    #[tokio::test]
    async fn check_loads_javascript_only_for_dynamic_settings_or_opt_out() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let mut options = cli_options(Arc::from(OsStr::new("node")));
        options.resolve_check_config = Arc::new(|_| {
            Box::pin(async { Ok(r#"{"configFile":"dynamic","check":{"lint":false}}"#.to_owned()) })
        });
        let resolver = SubcommandResolver::new(root.clone().into()).with_cli_options(options);
        let from_js = |config: ResolvedUniversalViteConfig| {
            config.config_file.as_deref() == Some("dynamic")
                && config.check == Some(serde_json::json!({ "lint": false }))
        };

        // No config file: every block is absent, and JavaScript is not needed.
        let config = resolver.resolve_check_config(false).await.unwrap();
        assert!(config.config_file.is_none() && config.lint.is_none() && config.fmt.is_none());

        let config_path = temp.path().join("vite.config.ts");
        std::fs::write(
            &config_path,
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ lint: { options: { typeAware: true } }, fmt: null, check: { fmt: false } });",
        )
        .unwrap();
        let config = resolver.resolve_check_config(false).await.unwrap();
        assert_eq!(config.config_file.as_deref(), config_path.to_str());
        assert_eq!(config.lint, Some(serde_json::json!({ "options": { "typeAware": true } })));
        assert_eq!(config.fmt, None);
        assert_eq!(config.check, Some(serde_json::json!({ "fmt": false })));

        // `VP_SKIP_STATIC_CONFIG=1` sends even a static config to the check callback.
        let config = vp_shared::EnvConfig::with_vars_async(
            [(vp_shared::env_vars::VP_SKIP_STATIC_CONFIG, "1")],
            |_| resolver.resolve_check_config(false),
        )
        .await
        .unwrap();
        assert!(from_js(config));

        // A spread may hide any block, so the JavaScript resolver must run.
        std::fs::write(&config_path, "const base = {}; export default { ...base };").unwrap();
        assert!(from_js(resolver.resolve_check_config(false).await.unwrap()));

        // Plugins cannot change check settings, so an unrelated plugin factory
        // does not force JavaScript evaluation.
        std::fs::write(
            &config_path,
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ plugins: [typeCheck()], fmt: {} });",
        )
        .unwrap();
        let config = resolver.resolve_check_config(false).await.unwrap();
        assert_eq!(config.fmt, Some(serde_json::json!({})));
        assert!(config.check.is_none() && config.lint.is_none());

        std::fs::write(&config_path, "export default { lint: getLint(), plugins: [plugin()] };")
            .unwrap();
        assert!(from_js(resolver.resolve_check_config(false).await.unwrap()));

        // Code after `module.exports = ...` may change `check`, so the JavaScript resolver must run.
        std::fs::remove_file(&config_path).unwrap();
        std::fs::write(
            temp.path().join("vite.config.cjs"),
            "module.exports = { check: { lint: false } };\nif (process.env.CI) module.exports.check.lint = true;",
        )
        .unwrap();
        assert!(from_js(resolver.resolve_check_config(false).await.unwrap()));
    }

    #[tokio::test]
    async fn lint_and_fmt_preserve_args_without_loading_config() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let resolver = SubcommandResolver::new(root.clone().into())
            .with_cli_options(cli_options(Arc::from(OsStr::new("node"))));
        let envs = Arc::new(EnvMap::default());

        for cwd in [&root, &root.join("packages/app"), &root.join("packages/app/src")] {
            for args in [
                &[][..],
                &["src"],
                &["-c", "custom.json", "src"],
                &["-c./custom.json", "src"],
                &["-c=custom.json", "src"],
                &["--config", "custom.json", "src"],
                &["--config=custom.json", "src"],
                &["--disable-nested-config", "src"],
                &["--", "--config"],
            ] {
                let tool_args: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
                for (command, prefix) in [
                    (
                        SynthesizableSubcommand::Lint { args: tool_args.clone() },
                        &["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "tool.js"][..],
                    ),
                    (SynthesizableSubcommand::Fmt { args: tool_args }, &["tool.js"]),
                ] {
                    let resolved = resolver.resolve(command, &envs, cwd).await.unwrap();
                    let actual_args: Vec<&str> =
                        resolved.args.iter().map(|arg| arg.as_str()).collect();
                    let expected_args = [prefix, args].concat();
                    assert_eq!(actual_args, expected_args);
                }
            }
        }
    }

    /// Install a `vite-plus` package with a CLI entry under `dir/node_modules`.
    pub(in crate::cli) fn install_vite_plus(dir: &AbsolutePath) -> AbsolutePathBuf {
        let package_dir = dir.join("node_modules").join("vite-plus");
        fs::create_dir_all(package_dir.join("dist")).unwrap();
        fs::write(package_dir.join("package.json"), r#"{"name":"vite-plus"}"#).unwrap();
        fs::write(package_dir.join("dist").join("bin.js"), "").unwrap();
        package_dir
    }

    /// The Node.js runtime of the resolvers that [`resolver_at`] creates.
    pub(in crate::cli) const RUNTIME: &str = "node";

    /// A resolver for `workspace`, running from the `vite-plus` at `running`.
    fn resolver_at(workspace: &AbsolutePath, running: &AbsolutePath) -> SubcommandResolver {
        let mut options = cli_options(Arc::from(OsStr::new(RUNTIME)));
        options.vite_plus_package_path = running.as_path().to_str().unwrap().to_owned();
        SubcommandResolver::new(workspace.to_absolute_path_buf().into()).with_cli_options(options)
    }

    /// A resolver running from the `vite-plus` installed at the root of a new temp dir.
    pub(in crate::cli) fn resolver_in_workspace()
    -> (tempfile::TempDir, AbsolutePathBuf, SubcommandResolver) {
        let temp = tempfile::tempdir().unwrap();
        // Node.js resolution follows links, as on macOS from `/var` to `/private/var`.
        let root = AbsolutePathBuf::new(dunce::canonicalize(temp.path()).unwrap()).unwrap();
        let resolver = resolver_at(&root, &install_vite_plus(&root));
        (temp, root, resolver)
    }

    /// Assert that `package_cli` starts the entry of the package at `package_dir`.
    fn assert_starts(package_cli: &PackageCli, package_dir: &AbsolutePath) {
        assert_eq!(package_cli.node.as_ref(), OsStr::new(RUNTIME));
        let entry = package_dir.join("dist").join("bin.js");
        assert!(same_file::is_same_file(package_cli.entry.as_str(), entry).unwrap());
    }

    #[test]
    fn package_cli_names_the_installation_a_directory_resolves() {
        let (_temp, root, resolver) = resolver_in_workspace();
        let running = root.join("node_modules").join("vite-plus");
        let app = root.join("packages").join("app");
        fs::create_dir_all(app.as_path()).unwrap();

        // The package resolves the running installation from the root.
        for dir in [&root, &app] {
            let package_cli = resolver.package_cli(dir).expect("the root has vite-plus");
            assert!(package_cli.is_running());
            assert_starts(&package_cli, &running);
        }

        // pnpm installs another instance for the package and hard-links its files to
        // the running instance's, so only the directories tell them apart.
        let package_dir = install_vite_plus(&app);
        fs::remove_file(package_dir.join("package.json")).unwrap();
        fs::hard_link(running.join("package.json"), package_dir.join("package.json")).unwrap();
        let package_cli = resolver.package_cli(&app).expect("the package has its own vite-plus");
        assert!(!package_cli.is_running());
        assert_starts(&package_cli, &package_dir);
        assert!(resolver.package_cli(&root).expect("the root has vite-plus").is_running());

        // Without a built entry, the built-in keeps running here.
        fs::remove_file(package_dir.join("dist").join("bin.js")).unwrap();
        assert!(resolver.package_cli(&app).is_none());

        // Without CLI options, as for the Rust-only CLI, nothing is compared.
        assert!(SubcommandResolver::new(root.clone().into()).package_cli(&root).is_none());

        // A directory outside every installation resolves none.
        let outside = tempfile::tempdir().unwrap();
        let outside = AbsolutePathBuf::new(outside.path().to_path_buf()).unwrap();
        assert!(resolver.package_cli(&outside).is_none());
    }

    #[test]
    fn package_cli_starts_an_entry_in_the_workspace_by_a_relative_path() {
        let (_temp, root, resolver) = resolver_in_workspace();
        let app = root.join("packages").join("app");
        fs::create_dir_all(app.as_path()).unwrap();
        let package_cli = resolver.package_cli(&app).expect("the root has vite-plus");
        let entry_from = |cwd: &AbsolutePath| package_cli.entry_from(cwd).as_str().to_owned();
        let entry = Path::new("node_modules").join("vite-plus").join("dist").join("bin.js");
        assert_eq!(Path::new(&entry_from(&root)), entry);
        assert_eq!(Path::new(&entry_from(&app)), Path::new("..").join("..").join(&entry));
        // Vite Task keeps `..` in the directory of a `cd ../..`.
        assert_eq!(Path::new(&entry_from(&app.join("..").join(".."))), entry);
        // `..` leaves a linked directory through its target.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(app.as_path(), root.join("app-link")).unwrap();
            let in_packages = root.join("app-link").join("..");
            assert_eq!(Path::new(&entry_from(&in_packages)), Path::new("..").join(&entry));
        }

        // A relative path that leaves the workspace would name the checkout's location.
        let outside = tempfile::tempdir().unwrap();
        let outside = AbsolutePathBuf::new(dunce::canonicalize(outside.path()).unwrap()).unwrap();
        assert_eq!(Path::new(&entry_from(&outside)), root.join(&entry).as_path());
        let in_app = resolver_at(&app, &root.join("node_modules").join("vite-plus"));
        let package_cli = in_app.package_cli(&app).expect("the root has vite-plus");
        assert_eq!(Path::new(package_cli.entry_from(&app).as_str()), root.join(&entry).as_path());
    }

    #[cfg(unix)]
    #[test]
    fn package_cli_follows_links_to_the_running_installation() {
        let (_temp, root, resolver) = resolver_in_workspace();
        let app = root.join("packages").join("app");
        fs::create_dir_all(app.join("node_modules").as_path()).unwrap();
        // pnpm links each dependency into the package's `node_modules`.
        std::os::unix::fs::symlink(
            root.join("node_modules").join("vite-plus"),
            app.join("node_modules").join("vite-plus"),
        )
        .unwrap();

        let package_cli = resolver.package_cli(&app).expect("the link resolves vite-plus");
        assert!(package_cli.is_running());
        assert_starts(&package_cli, &root.join("node_modules").join("vite-plus"));
    }
}
