use std::{env, ffi::OsStr, iter, sync::Arc};

use vp_shared::env_vars;
use vp_static_config::FieldValue;
use vt::config::user::{
    AutoTracking, EnabledCacheConfig, GlobWithBase, InputBase, UserCacheConfig, UserInputEntry,
};
use vt_casefold::EnvName;
use vt_path::AbsolutePath;
use vt_str::Str;

use super::{
    help::should_prepend_vitest_run,
    types::{
        CliOptions, EnvMap, ResolvedSubcommand, ResolvedUniversalViteConfig,
        SynthesizableSubcommand, ViteConfigResolverFn,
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

    /// Resolve `fields` of the workspace root's Vite config.
    pub(crate) async fn resolve_universal_vite_config(
        &self,
        fields: &[&str],
    ) -> anyhow::Result<ResolvedUniversalViteConfig> {
        let resolve_fn = &self.cli_options()?.resolve_universal_vite_config;
        resolve_vite_config_fields(&self.workspace_path, fields, resolve_fn).await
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
                let resolved = (cli_options.lint)(cwd, &args).await?;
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
                let resolved = (cli_options.fmt)(cwd, &args).await?;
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
                let resolved = (cli_options.vite)(cwd, &args).await?;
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
                let resolved = (cli_options.test)(cwd, &args).await?;
                let js_path = resolved.bin_path;
                let js_path_str = js_path
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("test JS path is not valid UTF-8"))?;
                let prepend_run = should_prepend_vitest_run(&args);
                let vitest_args: Vec<Str> = if prepend_run {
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
                let resolved = (cli_options.pack)(cwd, &args).await?;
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
                let resolved = (cli_options.vite)(cwd, &args).await?;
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
                let resolved = (cli_options.vite)(cwd, &args).await?;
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
                let resolved = (cli_options.doc)(cwd, &args).await?;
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

/// Resolve `fields` of the Vite config in `dir`. Static extraction answers when
/// it accounts for every field, and `resolve_fn` loads the config through Vite
/// otherwise or when `VP_SKIP_STATIC_CONFIG=1`. Fields not listed may be absent
/// from the result.
pub(super) async fn resolve_vite_config_fields(
    dir: &AbsolutePath,
    fields: &[&str],
    resolve_fn: &ViteConfigResolverFn,
) -> anyhow::Result<ResolvedUniversalViteConfig> {
    if !vp_shared::EnvConfig::get().skip_static_config
        && let Some(config) = static_vite_config_fields(dir, fields)
    {
        tracing::debug!("Using statically extracted {fields:?} for {}", dir.as_path().display());
        return Ok(config);
    }
    tracing::debug!(
        "{fields:?} not statically read for {}, falling back to NAPI",
        dir.as_path().display()
    );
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
    fields: &[&str],
) -> Option<ResolvedUniversalViteConfig> {
    let config = vp_static_config::resolve_static_config(dir);
    let mut object = serde_json::Map::new();
    for &field in fields {
        match config.get(field) {
            Some(FieldValue::Json(value)) => {
                object.insert(field.to_owned(), value);
            }
            Some(FieldValue::NonStatic) => return None,
            None => {}
        }
    }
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
        SynthesizableSubcommand::Lint { .. } => enabled(Some(&["OXLINT_TSGOLINT_PATH"]), None),
        SynthesizableSubcommand::Test { .. } => enabled(
            None,
            Some(vec![
                UserInputEntry::Auto(AutoTracking { auto: true }),
                exclude_glob("!node_modules/.vite/vitest/**/results.json", InputBase::Package),
            ]),
        ),
        SynthesizableSubcommand::Pack { .. } => enabled(None, Some(build_pack_cache_inputs())),
        SynthesizableSubcommand::Dev { .. } | SynthesizableSubcommand::Preview { .. } => {
            UserCacheConfig::disabled()
        }
        // Vite reports its inputs, outputs, and envs to the runner through
        // `@voidzero-dev/vite-task-client`, so build keeps automatic tracking.
        SynthesizableSubcommand::Fmt { .. }
        | SynthesizableSubcommand::Build { .. }
        | SynthesizableSubcommand::Doc { .. } => enabled(None, None),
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
/// The vp check subprocess is a full vp CLI process (not resolved to a binary like
/// build/lint/fmt), so it accesses additional directories that must be excluded:
/// - `.vite/task-cache`: task runner state files that change after each run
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
mod tests {
    use vt_path::AbsolutePathBuf;

    use super::*;
    use crate::cli::types::{BoxedResolverFn, ResolveCommandResult};

    fn tool_resolver() -> BoxedResolverFn {
        Box::new(|_, _| {
            Box::pin(async {
                Ok(ResolveCommandResult {
                    bin_path: Arc::from(OsStr::new("tool.js")),
                    envs: Vec::new(),
                })
            })
        })
    }

    fn cli_options(runtime: Arc<OsStr>) -> CliOptions {
        CliOptions {
            in_process_dev: false,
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
    async fn vite_config_skips_javascript_only_when_static() {
        use crate::check::CHECK_CONFIG_FIELDS as CHECK_FIELDS;
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let mut options = cli_options(Arc::from(OsStr::new("node")));
        options.resolve_universal_vite_config = Arc::new(|_| {
            Box::pin(async {
                Ok(r#"{"configFile":"from-vite","check":{"fromVite":true}}"#.to_owned())
            })
        });
        let resolver = SubcommandResolver::new(root.clone().into()).with_cli_options(options);
        let from_vite = |config: ResolvedUniversalViteConfig| {
            config.config_file.as_deref() == Some("from-vite")
                && config.check == Some(serde_json::json!({ "fromVite": true }))
        };

        // No config file: every block is absent, and JavaScript is not needed.
        let config = resolver.resolve_universal_vite_config(CHECK_FIELDS).await.unwrap();
        assert!(config.config_file.is_none() && config.lint.is_none() && config.fmt.is_none());

        let config_path = temp.path().join("vite.config.ts");
        std::fs::write(
            &config_path,
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ lint: { options: { typeAware: true } }, fmt: null, check: { fmt: false } });",
        )
        .unwrap();
        let config = resolver.resolve_universal_vite_config(CHECK_FIELDS).await.unwrap();
        assert_eq!(config.config_file.as_deref(), config_path.to_str());
        assert_eq!(config.lint, Some(serde_json::json!({ "options": { "typeAware": true } })));
        assert_eq!(config.fmt, None);
        assert_eq!(config.check, Some(serde_json::json!({ "fmt": false })));

        // `VP_SKIP_STATIC_CONFIG=1` loads even a static config through Vite.
        let config = vp_shared::EnvConfig::with_vars_async(
            [(vp_shared::env_vars::VP_SKIP_STATIC_CONFIG, "1")],
            |_| resolver.resolve_universal_vite_config(CHECK_FIELDS),
        )
        .await
        .unwrap();
        assert!(from_vite(config));

        // A spread may hide any block, so the JavaScript resolver must run.
        std::fs::write(&config_path, "const base = {}; export default { ...base };").unwrap();
        assert!(from_vite(resolver.resolve_universal_vite_config(CHECK_FIELDS).await.unwrap()));

        // A plugin's `config` hook may add `lint` or `check`, so the JavaScript resolver must run.
        std::fs::write(
            &config_path,
            "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ plugins: [typeCheck()], fmt: {} });",
        )
        .unwrap();
        assert!(from_vite(resolver.resolve_universal_vite_config(CHECK_FIELDS).await.unwrap()));

        // Code after `module.exports = ...` may change `check`, so the JavaScript resolver must run.
        std::fs::remove_file(&config_path).unwrap();
        std::fs::write(
            temp.path().join("vite.config.cjs"),
            "module.exports = { check: { lint: false } };\nif (process.env.CI) module.exports.check.lint = true;",
        )
        .unwrap();
        assert!(from_vite(resolver.resolve_universal_vite_config(CHECK_FIELDS).await.unwrap()));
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
}
