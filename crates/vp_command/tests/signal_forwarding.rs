//! In its own process, because the test sends a signal to itself.
#![cfg(unix)]

use std::time::Duration;

use nix::{
    sys::signal::{Signal, kill},
    unistd::getpid,
};
use tokio::process::Command;

#[tokio::test]
async fn forwards_a_signal_that_only_this_process_received() {
    let temp_dir = tempfile::tempdir().unwrap();
    let ready = temp_dir.path().join("ready");
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg("trap 'exit 7' INT; touch \"$0\"; while :; do sleep 0.05; done")
        .arg(&ready)
        .kill_on_drop(true);
    let signal_when_ready = async {
        while !ready.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // The child exists, so this process already handles SIGINT.
        kill(getpid(), Signal::SIGINT).unwrap();
    };
    let (status, ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(vp_command::run_forwarding_signals(cmd), signal_when_ready)
    })
    .await
    .expect("the child must end on the forwarded SIGINT");
    assert_eq!(vp_shared::exit_code_from_status(status.unwrap()), 7);
}
