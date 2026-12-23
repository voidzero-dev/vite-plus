#![allow(clippy::allow_attributes, clippy::disallowed_types)]

use std::{hint::black_box, path::PathBuf, sync::Arc};

use criterion::{BenchmarkId, Criterion, criterion_group, criterion_main};
use rustc_hash::FxHashMap;
use tokio::runtime::Runtime;
use vt::{CommandHandler, HandledCommand, Session, SessionConfig, plan_request::ScriptCommand};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

/// A no-op command handler for benchmarking purposes.
#[derive(Debug, Default)]
struct NoOpCommandHandler;

#[async_trait::async_trait(?Send)]
impl CommandHandler for NoOpCommandHandler {
    async fn handle_command(
        &mut self,
        _command: &mut ScriptCommand,
    ) -> anyhow::Result<HandledCommand> {
        Ok(HandledCommand::Verbatim)
    }
}

/// A no-op user config loader for benchmarking.
#[derive(Debug, Default)]
struct NoOpUserConfigLoader;

#[async_trait::async_trait(?Send)]
impl vt::loader::UserConfigLoader for NoOpUserConfigLoader {
    async fn load_user_config_file(
        &self,
        _package_path: &AbsolutePath,
    ) -> anyhow::Result<Option<vt::config::UserRunConfig>> {
        Ok(None)
    }
}

/// Owned session callbacks for benchmarking.
#[derive(Default)]
struct BenchSessionConfig {
    command_handler: NoOpCommandHandler,
    user_config_loader: NoOpUserConfigLoader,
}

impl BenchSessionConfig {
    fn as_callbacks(&mut self) -> SessionConfig<'_> {
        SessionConfig {
            command_handler: &mut self.command_handler,
            user_config_loader: &mut self.user_config_loader,
            program_name: Str::from("vp"),
            extra_untracked_env: Vec::new(),
            remote_cache_tls: Arc::new(vt::remote_cache::TlsConfig::default),
        }
    }
}

fn bench_workspace_load(c: &mut Criterion) {
    let fixture_path = AbsolutePathBuf::new(PathBuf::from(env!("CARGO_MANIFEST_DIR")))
        .unwrap()
        .join("fixtures")
        .join("monorepo");

    let runtime = Runtime::new().unwrap();

    // Session::task_graph loads the package list and root config; reading
    // every task loads the other packages' configs, as listing tasks does.
    let mut session_group = c.benchmark_group("session_task_graph_load");
    session_group.measurement_time(std::time::Duration::from_secs(10));

    session_group.bench_function("ensure_task_graph_loaded", |b| {
        b.iter(|| {
            runtime.block_on(async {
                let mut owned_callbacks = BenchSessionConfig::default();
                let session = Session::init_with(
                    FxHashMap::default(),
                    fixture_path.clone().into(),
                    owned_callbacks.as_callbacks(),
                )
                .expect("Failed to create session");
                let task_graph = session.task_graph().await.expect("Failed to load task graph");
                black_box(task_graph.tasks().await.expect("Failed to load tasks"));
            });
        });
    });

    session_group.bench_with_input(BenchmarkId::new("packages", 100), &fixture_path, |b, path| {
        b.iter(|| {
            runtime.block_on(async {
                let mut owned_callbacks = BenchSessionConfig::default();
                let session = Session::init_with(
                    FxHashMap::default(),
                    path.clone().into(),
                    owned_callbacks.as_callbacks(),
                )
                .expect("Failed to create session");
                let task_graph = session.task_graph().await.expect("Failed to load task graph");
                black_box(task_graph.tasks().await.expect("Failed to load tasks"));
            });
        });
    });

    session_group.finish();
}

criterion_group!(benches, bench_workspace_load);
criterion_main!(benches);
