//! Runs in its own test binary because `tracing` caches callsite interest
//! process-wide; a parallel test without this subscriber could disable the
//! spawn callsites before this test captures them.

// `run_command` takes its environment as `HashMap<String, String>`.
#![allow(clippy::disallowed_types)]

use std::{
    collections::HashMap,
    io,
    sync::{Arc, Mutex},
};

use vp_command::{run_command, run_command_with_fspy};
use vp_shared::EnvConfig;
use vt_path::AbsolutePathBuf;

const SECRET: &str = "synthetic-otp-424242";

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl io::Write for Captured {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn spawn_logs_omit_argument_values_but_forward_them() {
    let logs = Captured::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    tracing::subscriber::set_global_default(subscriber).unwrap();

    let temp_dir = tempfile::tempdir().unwrap();
    let cwd = AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap()).unwrap();
    let envs = HashMap::from([(
        "PATH".to_string(),
        std::env::var_os("PATH").unwrap_or_default().into_string().unwrap(),
    )]);
    // `node -e` exposes trailing args as `process.argv[1..]`.
    let script = "require('fs').writeFileSync(process.argv[2], process.argv[1])";

    let (status, result) = EnvConfig::with_path_tools_async(|| async {
        let status = run_command("node", ["-e", script, SECRET, "plain.txt"], &envs, &cwd).await;
        let result =
            run_command_with_fspy("node", ["-e", script, SECRET, "fspy.txt"], &envs, &cwd).await;
        (status.unwrap(), result.unwrap())
    })
    .await;
    assert!(status.success());
    assert!(result.status.success());

    for file in ["plain.txt", "fspy.txt"] {
        let forwarded = std::fs::read_to_string(cwd.join(file)).unwrap();
        assert_eq!(forwarded, SECRET, "{file} should receive the original argument");
    }
    let logs = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert_eq!(logs.matches("arg_count=4").count(), 2, "{logs}");
    assert!(!logs.contains(SECRET), "argument values leaked into logs:\n{logs}");
}
