//! PTY-based snapshot test suite for the vp CLI.
//!
//! Fixtures live in `tests/cli_snapshots/fixtures/<name>/`; each declares
//! cases in `snapshots.toml` (see `rfcs/interactive-snapshot-tests.md`).
//! Every step runs in a real pseudo-terminal backed by a vt100 emulator;
//! interactive steps synchronize on window-title milestones emitted by the child.
//! Snapshots are Markdown files compared with real pass/fail semantics
//! (`UPDATE_SNAPSHOTS=1` accepts changes).
//!
//! The runner deliberately uses std types: it is a dev-only test binary,
//! matching the conventions of vite-task's `e2e_snapshots` runner it is
//! ported from.
#![expect(clippy::disallowed_types, reason = "standalone test runner uses std types")]
#![expect(clippy::disallowed_macros, reason = "standalone test runner uses std macros")]
#![expect(clippy::disallowed_methods, reason = "standalone test runner uses std methods")]

#[path = "../../src/bin/vpt/exit_code.rs"]
mod exit_code;
mod fixture;
mod flavor;
mod prewarm;
mod redact;
mod registry_pack;
mod report;
mod schedule;
mod shard;

use std::{
    collections::{BTreeMap, BTreeSet, hash_map::DefaultHasher},
    ffi::OsString,
    fs::{File, OpenOptions},
    hash::{Hash, Hasher},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::Duration,
};

use flavor::{Flavor, FlavorRuntime};
use redact::redact_output;
use sha2::{Digest, Sha256};
use vt_pty_terminal_test::{CommandBuilder, PtyWriter, ScreenSize, TestTerminal};

/// Cases have isolated package-manager installs. Downloading a native Bun or
/// pnpm binary can exceed a minute on CI, before the command itself starts.
/// Keep the same allowance as registry-backed installs on every platform.
/// Individual steps override this via `timeout` (ms).
const STEP_TIMEOUT: Duration = Duration::from_secs(120);

/// Screen size for the PTY terminal. Large enough to avoid line wrapping.
const SCREEN_SIZE: ScreenSize = ScreenSize { rows: 500, cols: 500 };

const VP_BINARY_NAME: &str = if cfg!(windows) { "vp.exe" } else { "vp" };

/// Raw serde shape for a step: bare argv array or full table.
#[derive(serde::Deserialize, Debug)]
#[serde(untagged)]
enum StepDe {
    /// Shorthand: `["vp", "check"]`
    Simple(Vec<String>),
    /// Detailed: `{ argv = ["vp", "create"], interactions = [...], ... }`
    Detailed(StepTable),
}

fn default_true() -> bool {
    true
}

#[derive(serde::Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct StepTable {
    argv: Vec<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    comment: Option<String>,
    #[serde(default)]
    envs: Vec<(String, String)>,
    #[serde(default)]
    interactions: Vec<Interaction>,
    #[serde(default, rename = "formatted-snapshot")]
    formatted_snapshot: bool,
    #[serde(default)]
    timeout: Option<u64>,
    #[serde(default = "default_true")]
    snapshot: bool,
    #[serde(default = "default_true")]
    tty: bool,
    #[serde(default, rename = "continue-on-failure")]
    continue_on_failure: bool,
}

/// One executable step, normalized at deserialization: the argv shorthand
/// is a table with every option at its default, so the runner body deals
/// with exactly one shape. Field semantics:
/// - `cwd`: per-step working dir relative to the staged fixture root,
///   defaulting to the case-level `cwd`.
/// - `comment`: rendered under the step heading in the snapshot.
/// - `formatted_snapshot`: render the screen with inline ANSI escapes made
///   visible (`\x1b[…m`) so colour/style attributes are asserted.
/// - `timeout`: per-step override in ms (default `STEP_TIMEOUT`).
/// - `snapshot = false`: omit the screen while the step succeeds; failures
///   always keep their output.
/// - `tty = false`: piped stdio instead of a PTY, for non-TTY assertions;
///   interactions require a PTY.
/// - `continue_on_failure`: on failure, execution skips past the next step
///   marked true (the line boundary in migrated fixtures) and resumes;
///   without one ahead, the case stops (shell-like `&&`).
#[derive(serde::Deserialize, Debug)]
#[serde(from = "StepDe")]
struct Step {
    argv: Vec<String>,
    cwd: Option<String>,
    comment: Option<String>,
    envs: Vec<(String, String)>,
    interactions: Vec<Interaction>,
    formatted_snapshot: bool,
    timeout: Option<u64>,
    snapshot: bool,
    tty: bool,
    continue_on_failure: bool,
}

impl From<StepDe> for Step {
    fn from(de: StepDe) -> Self {
        let table = match de {
            StepDe::Simple(argv) => StepTable {
                argv,
                cwd: None,
                comment: None,
                envs: Vec::new(),
                interactions: Vec::new(),
                formatted_snapshot: false,
                timeout: None,
                snapshot: true,
                tty: true,
                continue_on_failure: false,
            },
            StepDe::Detailed(table) => table,
        };
        Self {
            argv: table.argv,
            cwd: table.cwd,
            comment: table.comment,
            envs: table.envs,
            interactions: table.interactions,
            formatted_snapshot: table.formatted_snapshot,
            timeout: table.timeout,
            snapshot: table.snapshot,
            tty: table.tty,
            continue_on_failure: table.continue_on_failure,
        }
    }
}

impl Step {
    /// Shell-escaped command line including any env-var prefix and non-default
    /// cwd, without the comment (e.g. `cd packages/a && MY_ENV=1 vp check`).
    fn display_command_line(&self, default_cwd: &str) -> String {
        // Headings are display-only: keep them identical across platforms and
        // shells instead of letting shell_escape::escape inspect MSYSTEM.
        let argv_str = self
            .argv
            .iter()
            .map(|s| {
                if s.contains(|c: char| c.is_whitespace() || c == '"') {
                    shell_escape::unix::escape(s.as_str().into()).into_owned()
                } else {
                    s.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");

        let mut command = String::new();
        for (k, v) in &self.envs {
            command.push_str(&format!("{k}={v} "));
        }
        command.push_str(&argv_str);

        let cwd = self.cwd.as_deref().unwrap_or(default_cwd);
        if cwd == default_cwd {
            command
        } else {
            let cwd = if cwd.is_empty() { "." } else { cwd };
            format!("cd {} && {command}", shell_escape::unix::escape(cwd.into()))
        }
    }

    fn timeout(&self, default: Duration) -> Duration {
        self.timeout.map_or(default, Duration::from_millis)
    }
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(untagged)]
enum Interaction {
    ExpectMilestone(ExpectMilestoneInteraction),
    Write(WriteInteraction),
    WriteLine(WriteLineInteraction),
    WriteKey(WriteKeyInteraction),
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct ExpectMilestoneInteraction {
    #[serde(rename = "expect-milestone")]
    expect_milestone: String,
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct WriteInteraction {
    write: String,
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct WriteLineInteraction {
    #[serde(rename = "write-line")]
    write_line: String,
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct WriteKeyInteraction {
    #[serde(rename = "write-key")]
    write_key: WriteKey,
}

#[derive(serde::Deserialize, Debug, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
enum WriteKey {
    Up,
    Down,
    Left,
    Right,
    Enter,
    Escape,
    Space,
    Tab,
    Backspace,
    CtrlC,
}

impl WriteKey {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
            Self::Left => "left",
            Self::Right => "right",
            Self::Enter => "enter",
            Self::Escape => "escape",
            Self::Space => "space",
            Self::Tab => "tab",
            Self::Backspace => "backspace",
            Self::CtrlC => "ctrl-c",
        }
    }

    const fn bytes(self) -> &'static [u8] {
        match self {
            Self::Up => b"\x1b[A",
            Self::Down => b"\x1b[B",
            Self::Left => b"\x1b[D",
            Self::Right => b"\x1b[C",
            Self::Enter => b"\r",
            Self::Escape => b"\x1b",
            Self::Space => b" ",
            Self::Tab => b"\t",
            Self::Backspace => b"\x7f",
            Self::CtrlC => b"\x03",
        }
    }
}

#[derive(serde::Deserialize, Debug, Clone)]
#[serde(untagged)]
enum FlavorSpec {
    One(Flavor),
    Many(Vec<Flavor>),
}

impl FlavorSpec {
    fn flavors(&self) -> Vec<Flavor> {
        match self {
            Self::One(flavor) => vec![*flavor],
            Self::Many(flavors) => {
                assert!(!flavors.is_empty(), "`vp` must name at least one flavor");
                flavors.clone()
            }
        }
    }

    const fn is_multi(&self) -> bool {
        matches!(self, Self::Many(_))
    }
}

#[derive(serde::Deserialize, Debug)]
#[serde(untagged)]
enum PlatformFilter {
    Os(String),
    Detailed { os: String, libc: Option<String> },
}

impl PlatformFilter {
    fn matches_current(&self) -> bool {
        let (os, libc) = match self {
            Self::Os(os) => (os.as_str(), None),
            Self::Detailed { os, libc } => (os.as_str(), libc.as_deref()),
        };
        let os_matches = match os {
            "windows" => cfg!(windows),
            "linux" => cfg!(target_os = "linux"),
            "macos" => cfg!(target_os = "macos"),
            other => panic!("unknown skip-platforms os '{other}'"),
        };
        let libc_matches = match libc {
            None => true,
            Some("musl") => cfg!(target_env = "musl"),
            Some("glibc") => cfg!(target_os = "linux") && !cfg!(target_env = "musl"),
            Some(other) => panic!("unknown skip-platforms libc '{other}'"),
        };
        os_matches && libc_matches
    }
}

#[derive(Clone, Copy, serde::Deserialize, Debug)]
#[serde(rename_all = "lowercase")]
enum RequiredTool {
    Sh,
    Bash,
    Zsh,
    Cmd,
    Fish,
    Nu,
    Pwsh,
}

impl RequiredTool {
    /// A configuration error counts as available here so the trial runs and
    /// reports that error instead of silently hiding a bad override.
    fn is_missing(self) -> bool {
        match self {
            Self::Sh => matches!(flavor::sh_path(), Ok(None)),
            Self::Bash => matches!(flavor::bash_path(), Ok(None)),
            Self::Zsh => matches!(flavor::zsh_path(), Ok(None)),
            Self::Cmd => matches!(flavor::cmd_path(), Ok(None)),
            Self::Fish => matches!(flavor::fish_path(), Ok(None)),
            Self::Nu => matches!(flavor::nushell_path(), Ok(None)),
            Self::Pwsh => matches!(flavor::powershell_path(), Ok(None)),
        }
    }
}

#[derive(serde::Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    /// Which vp flavor(s) run this case: `"local"`, `"global"`, or a list for
    /// parity cases. The list form registers one trial and one snapshot per
    /// flavor.
    vp: FlavorSpec,
    /// Free-form description rendered under the H1 heading of the snapshot.
    #[serde(default)]
    comment: Option<String>,
    #[serde(default)]
    cwd: String,
    /// Exclude-list of platforms this case does not run on.
    #[serde(default, rename = "skip-platforms")]
    skip_platforms: Vec<PlatformFilter>,
    /// Optional runner-owned tools needed by this case. The trial is ignored
    /// when a tool is unavailable, while invalid explicit overrides still fail.
    #[serde(default)]
    requires: Vec<RequiredTool>,
    /// Ignore this case when `packages/cli/dist` is not built. Set for a
    /// global case that runs the JS CLI.
    #[serde(default, rename = "requires-js-build")]
    requires_js_build: bool,
    /// Marks the trial `#[ignore]` (runnable with `cargo test -- --ignored`).
    #[serde(default)]
    ignore: bool,
    /// Run this case in isolation: nothing else runs while it does (the suite
    /// otherwise runs cases in parallel). Set for signal-sensitive flows (e.g.
    /// watch modes) that concurrent PTY activity would perturb; ctrl-c cases
    /// are detected automatically (see `case_needs_isolation`) and need not
    /// set this.
    #[serde(default)]
    serial: bool,
    /// Serve the packed checkout packages through the local npm registry.
    #[serde(default, rename = "local-registry")]
    local_registry: bool,
    /// Keep registry request counters private for tests of metadata caching.
    #[serde(default, rename = "isolated-registry")]
    isolated_registry: bool,
    /// Disable archive preparation for fake installations and configuration-only cases.
    #[serde(default = "default_true", rename = "prewarm-package-managers")]
    prewarm_package_managers: bool,
    /// Seed the case's `VP_HOME` with an already-provisioned managed JS
    /// runtime (see `flavor::js_runtime_seed_dir`). Default true; runtime
    /// provisioning tests set false to start from a genuinely empty home.
    #[serde(default = "default_true", rename = "seed-runtime")]
    seed_runtime: bool,
    /// Expose the run-root node_modules as the workspace's parent-dir
    /// node_modules for fixtures that address the linked checkout packages by path (`node
    /// ../node_modules/vite-plus/bin/vp`) rather than by specifier
    /// through Node's upward walk.
    #[serde(default, rename = "link-node-modules")]
    link_node_modules: bool,
    /// Case-wide environment additions on top of the runner baseline.
    #[serde(default)]
    env: BTreeMap<String, String>,
    /// Baseline environment variables to remove for this case.
    #[serde(default, rename = "unset-env")]
    unset_env: Vec<String>,
    steps: Vec<Step>,
    /// Cleanup steps: executed after the case, never snapshotted.
    #[serde(default)]
    after: Vec<Step>,
}

#[derive(serde::Deserialize, Default)]
struct SnapshotsFile {
    #[serde(rename = "case", default)]
    cases: Vec<Case>,
}

/// Fixture folder names and `[[case]].name` values must be made of
/// `[A-Za-z0-9_]` only so trial names round-trip through shell filters
/// and snapshot filenames don't carry whitespace or special characters.
fn assert_identifier_like(kind: &str, value: &str) {
    assert!(
        !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        "{kind} '{value}' must contain only ASCII letters, digits, and '_'"
    );
}

fn load_snapshots_file(fixture_path: &Path) -> SnapshotsFile {
    let cases_toml_path = fixture_path.join("snapshots.toml");
    match std::fs::read_to_string(&cases_toml_path) {
        Ok(content) => toml::from_str(&content)
            .unwrap_or_else(|err| panic!("failed to parse {}: {err}", cases_toml_path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => SnapshotsFile::default(),
        Err(err) => {
            panic!("failed to read {}: {err}", cases_toml_path.display());
        }
    }
}

enum TerminationState {
    Exited(i64),
    TimedOut,
}

/// Render the byte stream produced by `screen_contents_formatted` into a
/// snapshot-friendly string: newlines stay literal, SGR escapes and other
/// bytes outside printable ASCII come out as `\xNN`, `\t`, etc.
fn render_formatted_screen(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        match b {
            b'\n' => out.push('\n'),
            _ => out.extend(std::ascii::escape_default(b).map(char::from)),
        }
    }
    out
}

/// Append a fenced markdown block containing `body`.
fn push_fenced_block(out: &mut String, body: &str) {
    let trimmed = body.trim_end_matches(['\n', ' ', '\t']);
    out.push_str("```\n");
    if !trimmed.is_empty() {
        out.push_str(trimmed);
        out.push('\n');
    }
    out.push_str("```\n");
}

/// Per-case isolated state directories: `HOME`, `VP_HOME`, and the npm global
/// prefix all live under one disposable root so nothing leaks between cases
/// or into the developer's real environment.
struct CaseHome {
    home: PathBuf,
}

struct CaseInstall {
    path_env: OsString,
    tool_dirs: Vec<PathBuf>,
    vpt: PathBuf,
    sh: Option<PathBuf>,
    bash: Option<PathBuf>,
    zsh: Option<PathBuf>,
    cmd: Option<PathBuf>,
    fish: Option<PathBuf>,
    nu: Option<PathBuf>,
    pwsh: Option<PathBuf>,
}

impl CaseInstall {
    /// Resolve a step program from the case-owned Vite+ installation. `vpt`
    /// stays runner-owned so a fixture cannot shadow the assertion helper.
    fn resolve_program(
        &self,
        program: &str,
        case_path: &std::ffi::OsStr,
        cwd: &Path,
    ) -> Result<PathBuf, String> {
        if program == "vpt" {
            return Ok(self.vpt.clone());
        }
        if program == "sh" {
            return self.sh.clone().ok_or_else(|| {
                "`sh` is required by this snapshot case; install it or set VP_SNAP_SH_BIN"
                    .to_owned()
            });
        }
        if program == "bash" {
            return self.bash.clone().ok_or_else(|| {
                "`bash` is required by this snapshot case; install Bash or set VP_SNAP_BASH_BIN"
                    .to_owned()
            });
        }
        if program == "zsh" {
            return self.zsh.clone().ok_or_else(|| {
                "`zsh` is required by this snapshot case; install Zsh or set VP_SNAP_ZSH_BIN"
                    .to_owned()
            });
        }
        if program == "cmd" {
            return self.cmd.clone().ok_or_else(|| {
                "`cmd` is required by this snapshot case; set VP_SNAP_CMD_BIN to cmd.exe".to_owned()
            });
        }
        if program == "fish" {
            return self.fish.clone().ok_or_else(|| {
                "`fish` is required by this snapshot case; install Fish or set VP_SNAP_FISH_BIN"
                    .to_owned()
            });
        }
        if program == "nu" {
            return self.nu.clone().ok_or_else(|| {
                "`nu` is required by this snapshot case; install Nushell or set VP_SNAP_NU_BIN"
                    .to_owned()
            });
        }
        if program == "pwsh" {
            return self.pwsh.clone().ok_or_else(|| {
                "`pwsh` is required by this snapshot case; install PowerShell or set \
                 VP_SNAP_PWSH_BIN"
                    .to_owned()
            });
        }

        // An explicit `./`-prefixed program runs a file the case itself
        // produced inside the staged workspace (a packed executable); the
        // prefix keeps bare names on the PATH rule below. The prefix is
        // dropped from the joined path: a `/./` component would survive into
        // output that records the executable's own path (`vp env setup`
        // writes shim targets from it).
        if let Some(rel) = program.strip_prefix("./") {
            let candidate = cwd.join(rel);
            if candidate.is_file() {
                return Ok(candidate);
            }
            return Err(format!("`{program}` does not exist relative to the step cwd"));
        }

        let found = which::which_in(program, Some(case_path), cwd)
            .map_err(|e| format!("`{program}` not found on the case PATH: {e}"))?;
        // Git is a fixture dependency in real create/migrate flows, so steps may
        // invoke the system installation directly as the sole PATH exception.
        if program == "git" || self.tool_dirs.iter().any(|dir| found.starts_with(dir)) {
            return Ok(found);
        }
        Err(format!("`{program}` resolved outside the case-owned tool dirs: {}", found.display()))
    }
}

impl CaseHome {
    fn provision(root: &Path, seed_runtime: bool) -> Self {
        let this = Self { home: root.join("home") };
        let vp_home = this.vp_home();
        std::fs::create_dir_all(&vp_home).unwrap();
        // Provisioning emulates a fresh install into this case-owned directory.
        std::fs::write(vp_home.join(".vp-owned"), b"vite-plus-owned-directory\n").unwrap();
        std::fs::create_dir_all(root.join("npm-global/lib")).unwrap();
        // Best-effort: if linking fails, the case downloads the runtime.
        if seed_runtime && let Some(seed) = flavor::js_runtime_seed_dir() {
            flavor::link_dir(&seed, &vp_home.join(flavor::JS_RUNTIME_DIR));
        }
        // Yarn 4 unpacks packages with a WebAssembly module in worker threads.
        // On arm64, V8 in Node.js 26 can publish a wrapper for the imports of
        // that module before it flushes the instruction cache. Another worker
        // then stops the process with SIGILL, and Yarn prints no error. The
        // `async` mode unpacks in the main thread. Yarn 2 and 3 reject the
        // setting in the environment but ignore it in the home directory.
        // Remove this file when the Node.js releases of the suite contain the
        // fix: <https://github.com/nodejs/node/issues/67467>
        if cfg!(target_arch = "aarch64") {
            std::fs::write(this.home.join(".yarnrc.yml"), "taskPoolMode: async\n").unwrap();
        }
        this
    }

    fn provision_vite_plus(
        &self,
        flavor: Flavor,
        runtime: &FlavorRuntime,
        report: &report::Report,
    ) -> Result<CaseInstall, String> {
        let binaries_phase = report.phase("case-setup/install-binaries");
        let current_bin = self.vp_home().join("current").join("bin");
        std::fs::create_dir_all(&current_bin)
            .map_err(|e| format!("failed to create current/bin dir: {e}"))?;

        let vp = current_bin.join(VP_BINARY_NAME);
        flavor::install_file(&vp, &runtime.global_vp, "global vp")?;

        #[cfg(windows)]
        {
            let shim = runtime
                .global_vp
                .parent()
                .ok_or("global vp source has no parent dir")?
                .join("vp-shim.exe");
            if !shim.is_file() {
                return Err(format!(
                    "The global vp trampoline template does not exist at {}. Run `cargo build -p vp_trampoline`.",
                    shim.display()
                ));
            }
            flavor::install_file(&current_bin.join("vp-shim.exe"), &shim, "global vp-shim.exe")?;
        }

        drop(binaries_phase);
        let package_phase = report.phase("case-setup/install-package");
        let package_dir = self.vp_home().join("current").join("node_modules").join("vite-plus");
        Self::install_case_package(&runtime.cli_package_dir, &package_dir)?;
        let local_bin_dir = local_package_bin_dir(&package_dir);
        #[cfg(windows)]
        if flavor == Flavor::Local {
            self.write_local_package_cmd_shims(&package_dir, &local_bin_dir)?;
        }
        drop(package_phase);
        self.run_initial_setup(&vp, report)?;

        let vp_bin_dir = self.vp_home().join("bin");
        let mut tool_dirs = match flavor {
            Flavor::Global => vec![vp_bin_dir],
            Flavor::Local => vec![local_bin_dir, vp_bin_dir],
        };
        let mut path_dirs = vec![runtime.runner_bin_dir.clone()];
        path_dirs.extend(tool_dirs.iter().cloned());
        // The whole case root is case-owned for resolution (not PATH): a
        // fixture that runs `vp env setup` against an isolated
        // `VP_HOME=${workspace}/home` then invokes the shims it created
        // through a per-step PATH prefix.
        if let Some(case_root) = self.home.parent() {
            tool_dirs.push(case_root.to_path_buf());
        }

        let path_env = compose_path_env(&path_dirs);
        let mut entries: Vec<_> = std::env::split_paths(&path_env).collect();
        let fallback_bin = self.vp_home().join("fallback-bin");
        entries.push(fallback_bin.clone());
        tool_dirs.push(fallback_bin);
        Ok(CaseInstall {
            path_env: std::env::join_paths(entries).unwrap(),
            tool_dirs,
            vpt: runtime.vpt.clone(),
            sh: runtime.sh.clone(),
            bash: runtime.bash.clone(),
            zsh: runtime.zsh.clone(),
            cmd: runtime.cmd.clone(),
            fish: runtime.fish.clone(),
            nu: runtime.nu.clone(),
            pwsh: runtime.pwsh.clone(),
        })
    }

    fn install_case_package(source: &Path, package_dir: &Path) -> Result<(), String> {
        let parent = package_dir.parent().ok_or("case package dir has no parent")?;
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create case package parent: {e}"))?;

        #[cfg(windows)]
        {
            junction::create(source, package_dir)
                .map_err(|e| format!("failed to junction case vite-plus package: {e}"))?;
        }

        #[cfg(not(windows))]
        {
            flavor::link_dir(source, package_dir);
            if package_dir.join("package.json").is_file() {
                return Ok(());
            }
            cp_r::CopyOptions::new()
                .copy_tree(source, package_dir)
                .map_err(|e| format!("failed to copy case vite-plus package: {e}"))?;
        }
        Ok(())
    }

    #[cfg(windows)]
    fn write_local_package_cmd_shims(
        &self,
        package_dir: &Path,
        shim_dir: &Path,
    ) -> Result<(), String> {
        let bin_dir = package_dir.join("bin");
        std::fs::create_dir_all(shim_dir)
            .map_err(|e| format!("failed to create local package shim dir: {e}"))?;
        // One shim per file in `bin/`, as Unix flavors put the whole directory on PATH.
        let entries = std::fs::read_dir(&bin_dir)
            .map_err(|e| format!("failed to read local package bin dir: {e}"))?;
        for entry in entries {
            let script =
                entry.map_err(|e| format!("failed to read local package bin dir: {e}"))?.path();
            let Some(name) = script.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !script.is_file() {
                continue;
            }
            let content = format!(
                "@echo off\r\nnode \"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n",
                script.display()
            );
            std::fs::write(shim_dir.join(format!("{name}.cmd")), content)
                .map_err(|e| format!("failed to write local package {name}.cmd: {e}"))?;
        }
        Ok(())
    }

    fn run_initial_setup(&self, vp: &Path, report: &report::Report) -> Result<(), String> {
        // Every case starts with managed package-manager shims. Set these
        // preferences before setup so it creates each shim once, without a
        // second process that moves inferred system-first shims afterward.
        let preferences_phase = report.phase("case-setup/preferences");
        let preferences = serde_json::json!({
            "packageManagerShimModes": {
                "bun": "managed",
                "npm": "managed",
                "pnpm": "managed",
                "yarn": "managed",
            },
        });
        std::fs::write(
            self.vp_home().join("config.json"),
            serde_json::to_vec_pretty(&preferences).unwrap(),
        )
        .map_err(|e| format!("failed to write case package-manager preferences: {e}"))?;
        drop(preferences_phase);
        let env = self.base_env(compose_path_env(&[]));
        let _setup_phase = report.phase("case-setup/first-start");
        // This fresh installation has no setup marker. Its first invocation
        // creates the environment files and shims, then exits with no args.
        // Passing `env setup --refresh` would run setup a second time.
        let mut command = std::process::Command::new(vp);
        command
            .env_clear()
            .envs(&env)
            // The unmarked case binary runs self-setup first. Its Windows
            // handoff must not start PowerShell to add this temporary home
            // to the real user's persistent PATH. Case commands do not
            // inherit this override, so self-setup fixtures retain coverage.
            .env("VP_SELF_SETUP_NO_MODIFY_PATH", "1")
            // The checkout package is already installed in this home. Without
            // this, a build with no `vp-install-lock.yaml` beside it looks up
            // its own version's platform package on npm, which does not exist
            // on a release branch before publishing. Case commands do not
            // inherit this override either.
            .env("VP_SKIP_DEPS_INSTALL", "1");
        // This case's `vp` was just copied into its home. A case on another thread that forks
        // during the copy holds the copy's write descriptor until it calls exec, and Linux
        // refuses to execute a file that is open for writing (ETXTBSY). The window closes
        // within milliseconds, so retry.
        let mut attempts = 0;
        let output = loop {
            match command.output() {
                Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 100 => {
                    attempts += 1;
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                result => break result,
            }
        }
        .map_err(|e| format!("failed to run first-start setup: {e}"))?;
        if output.status.success() {
            return Ok(());
        }
        Err(format!(
            "first-start setup failed with status {}\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ))
    }

    fn base_env(&self, path_env: OsString) -> BTreeMap<String, OsString> {
        let mut env = BTreeMap::new();
        if let Some(mirror) = std::env::var_os("VP_NODE_DIST_MIRROR") {
            env.insert("VP_NODE_DIST_MIRROR".into(), mirror);
        }
        env.insert("PATH".into(), path_env);
        // xterm-256color keeps anstream from stripping the OSC 8 milestone
        // sequences used by test steps. It is harmless during env setup.
        env.insert("TERM".into(), "xterm-256color".into());
        env.insert("VP_CLI_TEST".into(), "1".into());
        env.insert("NODE_NO_WARNINGS".into(), "1".into());
        env.insert("VP_HOME".into(), self.vp_home().into_os_string());
        if cfg!(windows) {
            env.insert("USERPROFILE".into(), self.home.clone().into_os_string());
            env.insert(
                "PATHEXT".into(),
                ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC".into(),
            );
            for name in [
                "ComSpec",
                "TMP",
                "TEMP",
                "APPDATA",
                "LOCALAPPDATA",
                "PROGRAMDATA",
                "HOMEDRIVE",
                "HOMEPATH",
                "WINDIR",
                "SYSTEMROOT",
                "SYSTEMDRIVE",
                "ProgramFiles",
                "ProgramFiles(x86)",
            ] {
                if let Some(value) = std::env::var_os(name) {
                    env.insert(name.into(), value);
                }
            }
        } else {
            env.insert("HOME".into(), self.home.clone().into_os_string());
        }
        env
    }

    fn vp_home(&self) -> PathBuf {
        self.home.join(flavor::VP_HOME_DIR)
    }

    fn npm_prefix(&self) -> PathBuf {
        self.home.parent().unwrap().join("npm-global")
    }

    /// The machine-specific directories this case owns, paired with their
    /// snapshot labels. Owned by the type that creates the directories so a
    /// new case-owned dir cannot be added without deciding its redaction:
    /// the npm prefix is a sibling of `home`, which the `<home>` pair never
    /// matches, and it leaked raw temp paths into snapshots until it was
    /// paired here.
    fn redaction_paths(&self) -> [(String, &'static str); 3] {
        let root = self.home.parent().unwrap();
        [
            (self.home.to_str().unwrap().to_owned(), "<home>"),
            (self.npm_prefix().to_str().unwrap().to_owned(), "<npm-prefix>"),
            // Last, so the specific dirs above win: fixtures may create
            // siblings of the workspace (`vpt mkdir -p ../test-lib`), whose
            // paths tools then echo back (a yarn portal resolution).
            (root.to_str().unwrap().to_owned(), "<case>"),
        ]
    }
}

fn local_package_bin_dir(package_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        return package_dir.parent().unwrap().join(".vite-plus-bin");
    }
    package_dir.join("bin")
}

fn compose_path_env(tool_dirs: &[PathBuf]) -> OsString {
    let mut entries = tool_dirs.to_vec();
    if cfg!(windows) {
        if let Some(path) = std::env::var_os("PATH") {
            entries.extend(std::env::split_paths(&path));
        }
    } else {
        for dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            entries.push(PathBuf::from(dir));
        }
    }
    std::env::join_paths(entries).unwrap()
}

/// The environment every step starts from. Deliberately small and fully
/// controlled: only the configured Node mirror and the composed PATH survive.
/// Notably absent: `CI` and `NO_COLOR`; the PTY makes real interactive
/// behaviour the default, and grid rendering strips styling from snapshots.
fn baseline_env(case_home: &CaseHome, install: &CaseInstall) -> BTreeMap<String, OsString> {
    let mut env = case_home.base_env(install.path_env.clone());
    env.insert("VP_EMIT_MILESTONES".into(), "1".into());
    // Legacy-runner parity: `vp migrate` fixtures skip real dependency
    // installs (slow, network-bound). Cases that want real installs unset
    // this via `unset-env`.
    env.insert("VP_SKIP_INSTALL".into(), "1".into());
    env.insert("NPM_CONFIG_PREFIX".into(), case_home.npm_prefix().into_os_string());
    // pnpm >= 11 defaults `minimumReleaseAge` to 24 hours. Real-install fixtures
    // pull the just-published Vite+ toolchain (oxlint, oxfmt, vitest, the oxc
    // family), so on the day of an upstream bump pnpm quarantines them and
    // records exact-version `minimumReleaseAgeExclude` entries in the generated
    // `pnpm-workspace.yaml` — output that churns with the publish calendar
    // rather than with vp behaviour. Opt out so snapshots stay deterministic
    // whatever the age of the bundled versions. pnpm >= 10.6 only reads the
    // PNPM_CONFIG_* spelling; older pnpm reads the lowercase form.
    env.insert("PNPM_CONFIG_MINIMUM_RELEASE_AGE".into(), "0".into());
    env.insert("pnpm_config_minimum_release_age".into(), "0".into());
    for (key, value) in [
        ("GIT_AUTHOR_NAME", "vite-plus-test"),
        ("GIT_AUTHOR_EMAIL", "test@vite-plus.invalid"),
        ("GIT_COMMITTER_NAME", "vite-plus-test"),
        ("GIT_COMMITTER_EMAIL", "test@vite-plus.invalid"),
    ] {
        env.insert(key.into(), value.into());
    }
    env
}

/// Wakes line-mode console reads that missed their input, until the child exits.
///
/// In the conhost of Windows Server 2022 and 2025, `ReadConsoleW` finds no
/// input, releases the console lock, and only then registers itself as a
/// waiter. Input that arrives between those two actions wakes nobody. The read
/// sleeps while the line is in the buffer, and the step times out.
/// <https://github.com/microsoft/terminal/pull/18816> fixed this in Windows
/// Terminal. No released Windows build had the fix in December 2026.
///
/// Each new input event wakes the read, which then finds the line. This thread
/// sends the release of the Shift key, which programs ignore, in the
/// win32-input-mode encoding: `ESC [ Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`.
fn spawn_console_read_waker(writer: Arc<Mutex<PtyWriter>>) {
    const INTERVAL: Duration = Duration::from_millis(500);
    const SHIFT_RELEASE: &[u8] = b"\x1b[16;42;0;0;0;1_";

    std::thread::spawn(move || {
        loop {
            std::thread::sleep(INTERVAL);
            let Ok(mut writer) = writer.lock() else { return };
            // The writer returns an error after the child exits.
            if writer.write_all(SHIFT_RELEASE).and_then(|()| writer.flush()).is_err() {
                return;
            }
        }
    });
}

/// Runs a step with piped stdio (no PTY) for `tty = false` cases. Output is
/// stdout followed by stderr; interleaving is intentionally not modelled.
fn run_step_piped(
    program: &Path,
    args: &[String],
    envs: &BTreeMap<String, OsString>,
    cwd: &Path,
    timeout: Duration,
) -> (TerminationState, String) {
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(program);
    cmd.args(args)
        .env_clear()
        .envs(envs)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    group_leader(&mut cmd);
    let mut child =
        cmd.spawn().unwrap_or_else(|e| panic!("failed to spawn {}: {e}", program.display()));

    let mut stdout_pipe = child.stdout.take().unwrap();
    let mut stderr_pipe = child.stderr.take().unwrap();
    let stdout_thread = std::thread::spawn(move || {
        use std::io::Read as _;
        let mut buf = String::new();
        let _ = stdout_pipe.read_to_string(&mut buf);
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        use std::io::Read as _;
        let mut buf = String::new();
        let _ = stderr_pipe.read_to_string(&mut buf);
        buf
    });

    let status = wait_with_deadline(&mut child, timeout);

    let mut output = stdout_thread.join().unwrap();
    output.push_str(&stderr_thread.join().unwrap());
    match status {
        Some(status) => {
            (TerminationState::Exited(i64::from(exit_code::exit_code_from_status(status))), output)
        }
        None => (TerminationState::TimedOut, output),
    }
}

/// Marks the command a process-group leader on Unix so a timeout can kill
/// descendants too (Windows relies on taskkill's tree flag instead).
fn group_leader(cmd: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = cmd;
}

/// Polls the child until exit or deadline; on deadline the whole tree is
/// killed so pipe-holding descendants die too. `None` means timed out.
fn wait_with_deadline(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Err(_) => return None,
            Ok(None) if std::time::Instant::now() >= deadline => {
                kill_step_tree(child);
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// Effective env, cwd, and resolved program for one step; shared by the
/// main and cleanup loops so their semantics cannot drift.
/// Expands `${NAME}` references in a step env value. `${workspace}` resolves
/// to the step's working directory and any other name to the case env, so a
/// fixture can express the shell forms `VP_HOME="$(pwd)/home"` and
/// `PATH="$(pwd)/home/bin:$PATH"` without a shell. `${PATH_SEPARATOR}`
/// expands to the platform's PATH-list separator. Unknown names stay
/// verbatim, like vpt's argument expansion.
fn expand_env_value(value: &str, cwd: &Path, case_env: &BTreeMap<String, OsString>) -> OsString {
    let mut out = OsString::new();
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        let (before, from_ref) = rest.split_at(start);
        out.push(before);
        let Some(end) = from_ref.find('}') else {
            rest = from_ref;
            break;
        };
        let name = &from_ref[2..end];
        if name == "workspace" {
            out.push(cwd.as_os_str());
        } else if name == "PATH_SEPARATOR" {
            out.push(if cfg!(windows) { ";" } else { ":" });
        } else if let Some(resolved) = case_env.get(name) {
            out.push(resolved);
        } else {
            out.push(&from_ref[..=end]);
        }
        rest = &from_ref[end + 1..];
    }
    out.push(rest);
    out
}

fn registry_env_alias(key: &str) -> Option<&'static str> {
    match key {
        "npm_config_registry" => Some("NPM_CONFIG_REGISTRY"),
        "NPM_CONFIG_REGISTRY" => Some("npm_config_registry"),
        "pnpm_config_registry" => Some("PNPM_CONFIG_REGISTRY"),
        "PNPM_CONFIG_REGISTRY" => Some("pnpm_config_registry"),
        _ => None,
    }
}

// Fake managed installs must use the same registry as the CLI. The local
// registry runs on a different port each time, so fixtures cannot pin its key.
fn set_registry_key(env: &mut BTreeMap<String, OsString>) {
    let registry = env
        .get("VP_PM_REGISTRY")
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("https://registry.npmjs.org");
    let digest = Sha256::digest(registry.trim_end_matches('/').as_bytes());
    env.insert("VPT_REGISTRY_KEY".into(), format!("r-{}", hex::encode(&digest[..16])).into());
}

fn step_context<'a>(
    step: &Step,
    case_env: &'a BTreeMap<String, OsString>,
    case_path: &OsString,
    stage: &Path,
    case_cwd: &str,
    install: &CaseInstall,
) -> Result<(std::borrow::Cow<'a, BTreeMap<String, OsString>>, PathBuf, PathBuf), String> {
    use std::borrow::Cow;
    assert!(!step.argv.is_empty(), "step argv must not be empty");
    // The empty relative dir maps to the stage itself rather than through
    // `join("")`, whose trailing separator would leak into `${workspace}`
    // expansions (`<stage>//home`).
    let rel_cwd = step.cwd.as_deref().unwrap_or(case_cwd);
    let cwd = if rel_cwd.is_empty() { stage.to_path_buf() } else { stage.join(rel_cwd) };
    // Most steps add no env of their own; borrow the case env then.
    let env: Cow<'a, BTreeMap<String, OsString>> = if step.envs.is_empty() {
        Cow::Borrowed(case_env)
    } else {
        let mut env = case_env.clone();
        for (k, v) in &step.envs {
            // Do not let a runner-provided lowercase alias mask an explicit
            // uppercase registry override (or vice versa).
            if let Some(alias) = registry_env_alias(k)
                && !step.envs.iter().any(|(key, _)| key == alias)
            {
                env.remove(alias);
            }
            // References resolve against the case env, never a sibling step
            // env, so the entries stay order-independent.
            env.insert(k.clone(), expand_env_value(v, &cwd, case_env));
        }
        set_registry_key(&mut env);
        Cow::Owned(env)
    };
    // Resolution honors a per-step PATH override and runs from the step cwd
    // (relative PATH entries resolve as the child would see them), so shim
    // and custom-prefix steps run exactly the child's tool.
    let path = env.get("PATH").cloned().unwrap_or_else(|| case_path.clone());
    let program = install.resolve_program(&step.argv[0], &path, &cwd)?;
    Ok((env, cwd, program))
}

/// Kills a piped step and every descendant so pipe readers unblock. The
/// child was spawned as a process-group leader on Unix; Windows uses
/// taskkill's tree flag.
fn kill_step_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    let _ =
        std::process::Command::new("kill").args(["-KILL", &format!("-{}", child.id())]).output();
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &child.id().to_string(), "/T", "/F"])
        .output();
    let _ = child.kill();
}

/// A per-case local npm registry (`local-npm-registry.ts --serve`). Held for
/// the case's lifetime; dropping it tears the server down and removes the
/// throwaway yarn/bun caches it created.
struct RegistryHandle {
    child: std::process::Child,
    /// The per-run `YARN_GLOBAL_FOLDER` / `BUN_INSTALL_CACHE_DIR` the server
    /// created. Its own SIGTERM handler removes them on Unix, but the Windows
    /// teardown force-kills the process so that handler never runs; removing
    /// them here keeps yarn/bun install cases from leaking caches on every
    /// platform.
    cache_dirs: Vec<PathBuf>,
}

struct SharedRegistry {
    env: BTreeMap<String, OsString>,
    _handle: Option<RegistryHandle>,
}

impl Drop for RegistryHandle {
    fn drop(&mut self) {
        // Graceful first: SIGTERM the server so its handler removes the
        // throwaway yarn/bun caches. Keep this scoped to the direct child:
        // process-group SIGTERM can leak past the case boundary on
        // ubuntu-latest PTY runs and interrupt the Actions runner itself.
        #[cfg(unix)]
        {
            let pid = self.child.id();
            let _ = std::process::Command::new("kill").args(["-TERM", &pid.to_string()]).output();
        }
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &self.child.id().to_string(), "/T", "/F"])
                .output();
        }
        // Drop must never block indefinitely: if the graceful signal did not
        // land (group-kill semantics vary across platforms), force-kill the
        // child directly (guaranteed via the child handle) after a short grace
        // period, then reap. Without this fallback a server that ignored the
        // group SIGTERM would wedge the whole suite on `wait()`.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) if std::time::Instant::now() >= deadline => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        // Reclaim the caches the server made (a no-op on Unix, where its own
        // handler already removed them; the only cleanup on Windows).
        for dir in &self.cache_dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Starts `local-npm-registry.ts --serve` for a local-registry case. The server
/// reads the fixture's `mock-manifest.json` / `tarballs/` from `stage` and the
/// packed checkout packages from `pack_dir`, then prints a one-line JSON
/// handshake (`{registry, env}`). The returned `env` (per-package-manager
/// registry settings) is injected into every step so plain `vp`/`npm`/`pnpm`/
/// `yarn`/`bun` commands resolve through it instead of the public registry.
fn start_local_registry(
    node: &Path,
    stage: &Path,
    pack_dir: Option<&Path>,
    cache_dir: &Path,
    request_log: Option<&Path>,
    case_env: &BTreeMap<String, OsString>,
) -> Result<(BTreeMap<String, OsString>, RegistryHandle), String> {
    use std::io::{BufRead as _, Read as _};

    let script = flavor::repo_root().join("packages/tools/src/local-npm-registry.ts");
    let mut cmd = std::process::Command::new(node);
    cmd.arg(&script)
        .arg("--serve")
        // The server discovers the fixture's own packages relative to the
        // staged workspace, so it must run from there.
        .current_dir(stage)
        .env_clear()
        .envs(case_env)
        // Fixture preloads are inputs to the CLI under test, not this helper.
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("SNAP_LOCAL_VP_PACKAGES_DIR")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(pack_dir) = pack_dir {
        cmd.env("SNAP_LOCAL_VP_PACKAGES_DIR", pack_dir);
    }
    cmd.arg("--snapshot-fixtures").arg(flavor::manifest_dir().join("tests/cli_snapshots/registry"));
    if std::env::var("VP_SNAP_REGISTRY_MODE").as_deref() != Ok("direct") {
        cmd.arg("--snapshot-cache").arg(cache_dir);
        if std::env::var("VP_SNAP_REGISTRY_MODE").as_deref() == Ok("live") {
            cmd.arg("--live");
        }
        if let Some(log) = request_log {
            cmd.arg("--request-log").arg(log);
        }
    } else {
        // Direct routing still needs locally authored packages, which have no
        // public-registry counterpart. Do not enable published recordings.
        cmd.arg("--live");
    }
    // The server proxies to the developer's configured upstream (an internal
    // npm mirror in `~/.npmrc`); it must read the REAL user home to find it,
    // not the isolated case HOME from `baseline_env`, or mirror-only
    // environments fall back to registry.npmjs.org and real-dependency installs
    // fail. The case's own steps keep their isolated HOME — only this
    // upstream-resolving helper sees the real one.
    if let Some(home) = std::env::var_os("HOME") {
        cmd.env("HOME", home);
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        cmd.env("USERPROFILE", profile);
    }
    // The registry uses CI to keep Bun's cache off the Windows Dev Drive.
    // Preserve it only for this helper; fixture commands stay isolated.
    if let Some(ci) = std::env::var_os("CI") {
        cmd.env("CI", ci);
    }
    group_leader(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn local registry (`{}`): {e}", node.display()))?;

    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();

    // Read the handshake on a thread (so a server that never prints it can't
    // wedge the trial), then keep draining stdout for the case's lifetime so a
    // full pipe never blocks the long-lived server.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stdout);
        let mut line = String::new();
        let _ = tx.send(reader.read_line(&mut line).map(|_| line));
        let mut sink = String::new();
        let _ = reader.read_to_string(&mut sink);
    });

    let line = match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(Ok(line)) if !line.trim().is_empty() => line,
        other => {
            drop(RegistryHandle { child, cache_dirs: Vec::new() });
            let mut err = String::new();
            let _ = stderr.read_to_string(&mut err);
            return Err(format!(
                "local registry did not start (handshake: {other:?}); stderr:\n{err}"
            ));
        }
    };

    // Wrap the child now so a handshake that parses/validates wrong tears the
    // server down too (an early `?` below would otherwise leak the process and
    // its caches into later trials).
    let mut handle = RegistryHandle { child, cache_dirs: Vec::new() };

    // Drain stderr for the case's lifetime.
    std::thread::spawn(move || {
        let mut sink = String::new();
        let _ = stderr.read_to_string(&mut sink);
    });

    let parsed: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|e| format!("could not parse local registry handshake `{}`: {e}", line.trim()))?;
    let env_obj = parsed
        .get("env")
        .and_then(serde_json::Value::as_object)
        .ok_or("local registry handshake is missing an `env` object")?;
    let mut registry_env = BTreeMap::new();
    for (key, value) in env_obj {
        if let Some(value) = value.as_str() {
            registry_env.insert(key.clone(), OsString::from(value));
        }
    }

    // Remove these per-run caches on teardown (see RegistryHandle).
    handle.cache_dirs = ["YARN_GLOBAL_FOLDER", "BUN_INSTALL_CACHE_DIR"]
        .into_iter()
        .filter_map(|key| registry_env.get(key).map(PathBuf::from))
        .collect();

    Ok((registry_env, handle))
}

#[expect(
    clippy::too_many_lines,
    reason = "test runner with process management necessarily has many lines"
)]
fn run_case<'a>(
    tmpdir: &Path,
    case_root: &Path,
    fixture: &fixture::Fixture,
    case: &Case,
    flavor: Flavor,
    runtime: &FlavorRuntime,
    snapshot_name: &str,
    local_registry_pack: Option<&Path>,
    shared_registry: impl FnOnce() -> Result<&'a BTreeMap<String, OsString>, String>,
    report: &report::Report,
) -> Result<(), String> {
    let snapshots = vt_snapshot_test::Snapshots::new(fixture.root.join("snapshots"));

    // Copy the fixture to a per-case staging directory so the test runs in
    // isolation and workspace-root discovery doesn't walk past the fixture.
    let staging_phase = report.phase("fixture-staging");
    let stage = case_root.join("workspace");
    std::fs::create_dir_all(&stage).unwrap();
    if case.link_node_modules {
        flavor::link_dir(&tmpdir.join("node_modules"), &case_root.join("node_modules"));
    }
    fixture.stage(&stage).map_err(|e| format!("failed to stage fixture: {e}"))?;

    drop(staging_phase);
    let shared_registry_phase = report.phase("shared-registry-startup");
    let shared_registry_env = if !case.isolated_registry
        && !stage.join("mock-manifest.json").exists()
        && !stage.join("tarballs").exists()
        && !stage.join(".npmrc").exists()
        && std::env::var("VP_SNAP_REGISTRY_MODE").as_deref() != Ok("direct")
    {
        Some(shared_registry()?)
    } else {
        None
    };
    drop(shared_registry_phase);

    let setup_phase = report.phase("case-setup");
    let home_phase = report.phase("case-setup/home");
    let case_home = CaseHome::provision(case_root, case.seed_runtime);
    drop(home_phase);
    let case_install = case_home.provision_vite_plus(flavor, runtime, report)?;
    drop(setup_phase);

    let mut case_env = baseline_env(&case_home, &case_install);
    for key in &case.unset_env {
        case_env.remove(key);
    }
    for (key, value) in &case.env {
        case_env.insert(key.clone(), value.into());
    }

    // Real tools resolve through the case's PATH (may be overridden by the
    // case's own env table).
    let case_path: OsString =
        case_env.get("PATH").cloned().unwrap_or_else(|| case_install.path_env.clone());

    // Cases without overlays share the HTTP server, but keep package-manager
    // caches isolated. Fixture overlays retain a per-case server in every
    // mode, including direct mode. Neither registry environment changes PATH.
    let registry_phase = report.phase("registry-startup");
    let mut shared_bun_cache = None;
    let (registry_env, registry) = if let Some(env) = shared_registry_env {
        let mut env = env.clone();
        // Bun cache/temp renames cannot cross filesystems. Windows CI places
        // the run tree on ReFS, so retain the standalone helper's NTFS choice.
        // Keep Unix temp paths outside the case tree: long fixture names can
        // exceed the socket path limit used by the task runner and Chromium.
        let cache_root = if cfg!(windows) && std::env::var_os("CI").is_some() {
            std::env::var_os("USERPROFILE").map_or_else(std::env::temp_dir, PathBuf::from)
        } else {
            std::env::temp_dir()
        };
        let cache = tempfile::Builder::new()
            .prefix("vp-local-registry-bun-")
            .tempdir_in(cache_root)
            .map_err(|error| format!("failed to create Bun cache: {error}"))?;
        let temporary = cache.path().join(".tmp");
        std::fs::create_dir(&temporary).map_err(|error| error.to_string())?;
        env.insert("YARN_GLOBAL_FOLDER".into(), case_root.join("yarn-cache").into_os_string());
        env.insert("BUN_INSTALL_CACHE_DIR".into(), cache.path().as_os_str().into());
        env.insert("BUN_TMPDIR".into(), temporary.clone().into_os_string());
        env.insert("TMPDIR".into(), temporary.into_os_string());
        shared_bun_cache = Some(cache);
        (env, None)
    } else if case.local_registry
        || stage.join("mock-manifest.json").exists()
        || stage.join("tarballs").exists()
        || std::env::var("VP_SNAP_REGISTRY_MODE").as_deref() != Ok("direct")
    {
        let cache_dir = std::env::var_os("VP_SNAP_REGISTRY_CACHE_DIR")
            .map_or_else(|| tmpdir.join("registry-cache"), PathBuf::from);
        let request_log = report.artifact_path("registry.jsonl")?;
        // Prefer the seed runtime's real node binary over the case's node
        // shim: the shim resolves the project's pinned runtime from its cwd,
        // and a fixture pinning an older Node (a `.node-version` under test)
        // must not pick the runtime executing this TypeScript helper.
        let registry_node = flavor::seed_runtime_node()
            .map_or_else(|| case_install.resolve_program("node", &case_path, &stage), Ok)?;
        let (registry_env, handle) = start_local_registry(
            &registry_node,
            &stage,
            local_registry_pack,
            &cache_dir,
            request_log.as_deref(),
            &case_env,
        )?;
        (registry_env, Some(handle))
    } else {
        (BTreeMap::new(), None)
    };
    for (key, value) in registry_env {
        // Explicit fixture settings (including intentionally unreachable
        // registries) still win over the runner's defaults.
        let overridden = |key: &str| {
            case.env.contains_key(key) || case.unset_env.iter().any(|unset| unset == key)
        };
        if !overridden(&key) && !registry_env_alias(&key).is_some_and(overridden) {
            case_env.insert(key, value);
        }
    }

    set_registry_key(&mut case_env);
    drop(registry_phase);

    let stage_str = stage.to_str().unwrap().to_owned();
    let case_dirs = case_home.redaction_paths();
    let repo_root = flavor::repo_root();
    let repo_str = repo_root.to_str().unwrap().to_owned();
    let mut redactions = vec![(stage_str.as_str(), "<workspace>")];
    redactions.extend(case_dirs.iter().map(|(path, label)| (path.as_str(), *label)));
    redactions.push((repo_str.as_str(), "<repo>"));

    let mut doc = String::new();
    doc.push_str(&format!("# {}\n", case.name));
    if let Some(comment) = case.comment.as_deref() {
        // Normalize CRLF → LF: on Windows, git checkouts with autocrlf embed
        // `\r\n` inside TOML multi-line strings.
        let normalized = {
            use cow_utils::CowUtils as _;
            comment.cow_replace("\r\n", "\n").into_owned()
        };
        let trimmed = normalized.trim_matches('\n');
        if !trimmed.is_empty() {
            doc.push('\n');
            doc.push_str(trimmed);
            doc.push('\n');
        }
    }

    let mut timeout_error: Option<String> = None;
    let mut step_index = 0;
    while step_index < case.steps.len() {
        let step = &case.steps[step_index];
        let argv = &step.argv;
        let (step_env, step_cwd, program) =
            step_context(step, &case_env, &case_path, &stage, &case.cwd, &case_install)?;
        let step_env: &BTreeMap<String, OsString> = &step_env;
        let timeout = step.timeout(STEP_TIMEOUT);

        let command_line = step.display_command_line(&case.cwd);
        let execution_phase = report.phase(format!("step-{}: {command_line}", step_index + 1));
        let (termination_state, raw_output) = if step.tty {
            'tty: {
                let mut cmd = CommandBuilder::new(&program);
                for arg in &argv[1..] {
                    cmd.arg(arg);
                }
                cmd.env_clear();
                for (k, v) in step_env {
                    cmd.env(k, v);
                }
                cmd.cwd(&step_cwd);

                // Bound the PTY spawn itself. `TestTerminal::spawn` (openpty plus
                // fork/exec of the child into the PTY) can block indefinitely on
                // some CI runners, and it runs before the interaction-phase
                // `recv_timeout` below could catch it. Run it on a helper thread so
                // a wedged spawn becomes a per-step timeout, not a suite-wide hang:
                // the helper thread is abandoned, this case fails, and the rest of
                // the suite proceeds.
                let (spawn_tx, spawn_rx) = mpsc::channel();
                std::thread::spawn(move || {
                    // If the main thread already timed out and dropped the
                    // receiver, the spawn may still complete afterwards: kill
                    // the child so a slow-but-live command can't keep running
                    // (holding a port, mutating the staged workspace) after the
                    // case has already failed.
                    if let Err(mpsc::SendError(Ok(terminal))) =
                        spawn_tx.send(TestTerminal::spawn(SCREEN_SIZE, cmd))
                    {
                        let _ = terminal.child_handle.clone().kill();
                    }
                });
                let terminal = match spawn_rx.recv_timeout(timeout) {
                    Ok(Ok(terminal)) => terminal,
                    Ok(Err(err)) => panic!("failed to spawn PTY terminal: {err}"),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        break 'tty (
                            TerminationState::TimedOut,
                            "(PTY spawn did not complete)".to_string(),
                        );
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        panic!("PTY spawn thread panicked");
                    }
                };
                let mut killer = terminal.child_handle.clone();
                let interactions = step.interactions.clone();
                let formatted_snapshot = step.formatted_snapshot;
                let output = Arc::new(Mutex::new(String::new()));
                let output_for_thread = Arc::clone(&output);
                let (tx, rx) = mpsc::channel();
                std::thread::spawn(move || {
                    let mut terminal = terminal;
                    let writer = Arc::new(Mutex::new(terminal.writer));
                    let mut read_waker_started = false;

                    // Killing a timed-out child can make a milestone wait panic.
                    // Capture its final screen before propagating that panic.
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        for interaction in interactions {
                            match interaction {
                                Interaction::ExpectMilestone(expect) => {
                                    output_for_thread.lock().unwrap().push_str(&format!(
                                        "**→ expect-milestone:** `{}`\n\n",
                                        expect.expect_milestone
                                    ));
                                    let milestone_screen =
                                        terminal.reader.expect_milestone(&expect.expect_milestone);
                                    let mut output = output_for_thread.lock().unwrap();
                                    push_fenced_block(&mut output, &milestone_screen);
                                    output.push('\n');
                                }
                                Interaction::Write(write) => {
                                    output_for_thread
                                        .lock()
                                        .unwrap()
                                        .push_str(&format!("**← write:** `{}`\n\n", write.write));
                                    let mut writer = writer.lock().unwrap();
                                    writer.write_all(write.write.as_bytes()).unwrap();
                                    writer.flush().unwrap();
                                }
                                Interaction::WriteLine(write_line) => {
                                    output_for_thread.lock().unwrap().push_str(&format!(
                                        "**← write-line:** `{}`\n\n",
                                        write_line.write_line
                                    ));
                                    writer
                                        .lock()
                                        .unwrap()
                                        .write_line(write_line.write_line.as_bytes())
                                        .unwrap();
                                    if cfg!(windows) && !read_waker_started {
                                        read_waker_started = true;
                                        spawn_console_read_waker(Arc::clone(&writer));
                                    }
                                }
                                Interaction::WriteKey(write_key) => {
                                    let key_name = write_key.write_key.as_str();
                                    output_for_thread
                                        .lock()
                                        .unwrap()
                                        .push_str(&format!("**← write-key:** `{key_name}`\n\n"));
                                    let mut writer = writer.lock().unwrap();
                                    writer.write_all(write_key.write_key.bytes()).unwrap();
                                    writer.flush().unwrap();
                                }
                            }
                        }

                        terminal.reader.wait_for_exit().unwrap()
                    }));
                    let screen = if formatted_snapshot {
                        render_formatted_screen(&terminal.reader.screen_contents_formatted())
                    } else {
                        terminal.reader.screen_contents()
                    };

                    {
                        let mut output = output_for_thread.lock().unwrap();
                        push_fenced_block(&mut output, &screen);
                    }

                    let _ = tx.send(result);
                });

                match rx.recv_timeout(timeout) {
                    Ok(result) => {
                        let status =
                            result.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
                        let output = output.lock().unwrap().clone();
                        // The PTY library reports 1 for every signal. Report
                        // Ctrl+C as a shell does.
                        let exit_code = match status.signal() {
                            Some(signal) if signal.starts_with("Interrupt") => 130,
                            _ => status.exit_code(),
                        };
                        (TerminationState::Exited(i64::from(exit_code)), output)
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        let _ = killer.kill();
                        // Let the reader drain the PTY and save its screen. Bound
                        // this wait because descendants may still hold the PTY.
                        let _ = rx.recv_timeout(Duration::from_secs(2));
                        let output = output.lock().unwrap().clone();
                        (TerminationState::TimedOut, output)
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        panic!("terminal thread panicked");
                    }
                }
            }
        } else {
            assert!(
                step.interactions.is_empty(),
                "interactions require a PTY; remove `tty = false` or the interactions"
            );
            let (state, raw) = run_step_piped(&program, &argv[1..], step_env, &step_cwd, timeout);
            let mut block = String::new();
            push_fenced_block(&mut block, &raw);
            (state, block)
        };

        drop(execution_phase);
        let rendering_phase = report.phase(format!("render-step-{}", step_index + 1));
        report.capture(&command_line, &raw_output);

        // Blank line separator before every `##`.
        doc.push('\n');
        doc.push_str("## `");
        doc.push_str(&command_line);
        doc.push_str("`\n\n");

        if let Some(comment) = step.comment.as_deref() {
            doc.push_str(comment);
            doc.push_str("\n\n");
        }

        // A hung command must fail the trial in both modes: a timeout can
        // never be recorded or blessed as a baseline, not even with
        // UPDATE_SNAPSHOTS=1. The error is deferred (not returned here) so
        // the case's `after` cleanup still runs first.
        if matches!(termination_state, TerminationState::TimedOut) {
            let redacted = redact_output(raw_output, &redactions, !step.formatted_snapshot);
            timeout_error = Some(format!(
                "step `{command_line}` timed out after {timeout:?}; partial output:\n{redacted}",
            ));
            break;
        }

        if let TerminationState::Exited(exit_code) = &termination_state {
            if *exit_code != 0 {
                doc.push_str(&format!("**Exit code:** {exit_code}\n\n"));
            }
        }

        // `snapshot = false` suppresses the screen only on success; failures
        // always keep their output for diagnosis.
        let succeeded = matches!(termination_state, TerminationState::Exited(0));
        if step.snapshot || !succeeded {
            let mut redacted = redact_output(raw_output, &redactions, !step.formatted_snapshot);
            // A version-probe step's output is a bare semver that varies by
            // environment (the managed Node's bundled npm or a package
            // manager pin); mask it. Scoped by argv so
            // fixture-controlled bare versions elsewhere (a printed
            // `.node-version` file) stay assertable.
            let version_probe = matches!(argv.first().map(String::as_str), Some("npm" | "npx"))
                && argv[1..] == ["--version"];
            if version_probe {
                redacted = redact::redact_version_probe_output(redacted);
            }
            doc.push_str(&redacted);
        }

        drop(rendering_phase);

        // Shell-like `&&` semantics with line boundaries: a failing step
        // skips the rest of its line, up to and including the next
        // continue-on-failure step, then the following line resumes.
        // Cases without markers stop here entirely.
        if !succeeded && !step.continue_on_failure {
            match case.steps[step_index + 1..].iter().position(|s| s.continue_on_failure) {
                Some(offset) => {
                    let skipped = offset + 1;
                    doc.push_str(&format!(
                        "\n*(skipped {skipped} step(s) to the next line boundary: step failed)*\n"
                    ));
                    step_index += skipped + 1;
                    continue;
                }
                None => {
                    if step_index + 1 < case.steps.len() {
                        doc.push_str("\n*(remaining steps skipped: step failed)*\n");
                    }
                    break;
                }
            }
        }

        step_index += 1;
    }

    report.actual(&doc);
    let cleanup_phase = report.phase("case-cleanup");
    // Cleanup steps: best-effort, never snapshotted. Per-step envs apply
    // here too: cleanup often depends on the same PATH/prefix overrides as
    // the step it tears down.
    for step in &case.after {
        let Ok((after_env, after_cwd, program)) =
            step_context(step, &case_env, &case_path, &stage, &case.cwd, &case_install)
        else {
            continue;
        };
        let mut cmd = std::process::Command::new(program);
        cmd.args(&step.argv[1..])
            .env_clear()
            .envs(after_env.as_ref())
            .current_dir(&after_cwd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        group_leader(&mut cmd);
        // Cleanup honors the step timeout (output is discarded either way),
        // so a hung teardown can never wedge the whole suite.
        if let Ok(mut child) = cmd.spawn() {
            let _ = wait_with_deadline(&mut child, step.timeout(STEP_TIMEOUT));
        }
    }

    drop(registry);
    drop(shared_bun_cache);
    drop(cleanup_phase);

    // Deferred so the cleanup above always runs, even for hung steps.
    if let Some(error) = timeout_error {
        return Err(error);
    }

    let _comparison_phase = report.phase("snapshot-comparison");
    snapshots.check_snapshot(snapshot_name, &doc)
}

/// Global execution gate. Ordinary cases hold a shared (read) lease and run
/// concurrently; isolated cases hold the exclusive (write) lease, so nothing
/// else runs while they do. This replaces the old blanket `--test-threads=1`
/// on Linux: only the few signal-sensitive cases pay for serialization, while
/// the rest parallelize as they already do on macOS and Windows.
///
/// The in-process lock coordinates the threads used by `cargo test`. A matching
/// file lock coordinates the separate trial processes used by `cargo nextest`
/// on Windows. The lock file name includes the checkout path so independent
/// worktrees do not block each other.
static EXECUTION_GATE: std::sync::RwLock<()> = std::sync::RwLock::new(());

/// Held for a case's whole run: either a shared read lease (parallel) or the
/// exclusive write lease (isolated). Poisoning is ignored — a case that
/// panicked already failed, and its neighbours should still run.
enum GateLease {
    Shared {
        #[expect(dead_code, reason = "held for its Drop")]
        thread: std::sync::RwLockReadGuard<'static, ()>,
        #[expect(dead_code, reason = "held for its Drop")]
        process: File,
    },
    Exclusive {
        #[expect(dead_code, reason = "held for its Drop")]
        thread: std::sync::RwLockWriteGuard<'static, ()>,
        #[expect(dead_code, reason = "held for its Drop")]
        process: File,
    },
}

fn execution_gate_file() -> File {
    let mut hasher = DefaultHasher::new();
    flavor::repo_root().hash(&mut hasher);
    let path = std::env::temp_dir()
        .join(format!("vp-cli-snapshots-execution-{:016x}.lock", hasher.finish()));
    OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .unwrap_or_else(|error| panic!("failed to open execution gate {}: {error}", path.display()))
}

fn acquire_gate(isolated: bool) -> GateLease {
    use std::sync::PoisonError;
    if isolated {
        let thread = EXECUTION_GATE.write().unwrap_or_else(PoisonError::into_inner);
        let process = execution_gate_file();
        File::lock(&process).expect("failed to lock the cross-process execution gate");
        GateLease::Exclusive { thread, process }
    } else {
        let thread = EXECUTION_GATE.read().unwrap_or_else(PoisonError::into_inner);
        let process = execution_gate_file();
        File::lock_shared(&process).expect("failed to lock the cross-process execution gate");
        GateLease::Shared { thread, process }
    }
}

/// A case needs isolation if it opts in with `serial` or scripts a ctrl-c
/// keystroke. Parallel PTYs on Linux misroute signals, which is the one
/// documented flakiness source the old blanket serialization guarded against;
/// isolating exactly those cases keeps the guarantee while letting the rest
/// run in parallel.
fn case_needs_isolation(case: &Case) -> bool {
    case.serial
        || case.steps.iter().chain(&case.after).any(|step| {
            step.interactions.iter().any(|interaction| {
                matches!(
                    interaction,
                    Interaction::WriteKey(WriteKeyInteraction { write_key: WriteKey::CtrlC })
                )
            })
        })
}

fn main() {
    let args = libtest_mimic::Arguments::from_args();
    // A unique process directory avoids collisions between nextest workers and
    // repeated trials (for example the two Windows PowerShell versions in CI).
    let artifacts = if args.list {
        None
    } else {
        std::env::var_os("VP_SNAP_ARTIFACTS_DIR").map(|root| {
            std::fs::create_dir_all(&root).expect("failed to create snapshot artifact directory");
            tempfile::Builder::new()
                .prefix("run-")
                .tempdir_in(root)
                .expect("failed to create process artifact directory")
                .keep()
        })
    };
    let run_report =
        report::Report::new(artifacts.as_ref().map(|dir| dir.join("runner")), "runner".into());
    let discovery_phase = run_report.phase("discovery");
    let tmp_dir = tempfile::tempdir().unwrap();
    // dunce, not std: std's canonicalize returns a `\\?\` verbatim path on
    // Windows, and CMD.EXE (which runs the local flavor's .cmd shims)
    // rejects verbatim/UNC working directories outright.
    let tmp_dir_path: Arc<Path> = Arc::from(dunce::canonicalize(tmp_dir.path()).unwrap());

    // Bare `vite-plus` / `@voidzero-dev/vite-plus-core` imports in fixture
    // configs resolve to the checkout packages via Node's upward walk (the
    // staged workspaces have no node_modules of their own); the linked
    // packages' own dependencies then resolve at their real location.
    // Vendor any additional fixture-specific dependencies inside the fixture.
    {
        let repo_root = flavor::repo_root();
        let node_modules = tmp_dir_path.join("node_modules");
        let scoped = node_modules.join("@voidzero-dev");
        std::fs::create_dir_all(&scoped).unwrap();
        flavor::link_dir(&repo_root.join("packages/cli"), &node_modules.join("vite-plus"));
        flavor::link_dir(&repo_root.join("packages/core"), &scoped.join("vite-plus-core"));
        // `vite` resolves to the core package, matching the vite -> core
        // override installed in migrated projects.
        flavor::link_dir(&repo_root.join("packages/core"), &node_modules.join("vite"));
        // Monorepo creation formats the generated config even when fixtures skip installation.
        let cloudflare = node_modules.join("@cloudflare");
        std::fs::create_dir_all(&cloudflare).unwrap();
        flavor::link_dir(
            &repo_root.join("packages/cli/node_modules/@cloudflare/oxlint-config"),
            &cloudflare.join("oxlint-config"),
        );
    }

    let fixtures_dir = flavor::manifest_dir().join("tests/cli_snapshots/fixtures");

    // nextest starts a process with one exact trial. Avoid reading every TOML
    // file in each child. Native sharding still needs the complete trial list
    // because its round-robin assignment precedes libtest filtering.
    let exact_fixture = if args.exact && !args.list && std::env::var_os("VP_SNAP_SHARD").is_none() {
        args.filter.as_deref().and_then(|name| name.split_once("::")).map(|(fixture, _)| fixture)
    } else {
        None
    };
    let mut fixture_paths = std::fs::read_dir(&fixtures_dir)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", fixtures_dir.display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return false;
            };
            !name.starts_with('.')
                && exact_fixture.is_none_or(|fixture| name == fixture)
                && path.is_dir()
        })
        .collect::<Vec<_>>();
    fixture_paths.sort();

    // Cases run in parallel on every platform. Signal-sensitive cases (ctrl-c,
    // or `serial = true`) instead take the exclusive execution lease so they
    // run in isolation; see `EXECUTION_GATE`. This replaces the old
    // Linux-wide `--test-threads=1`, which serialized the entire suite to
    // protect a handful of ctrl-c cases.
    // `VP_SNAP_SKIP_FLAVORS=local` (comma-separated) skips registering trials
    // for a flavor entirely; CI legs that don't build the JS CLI use it.
    let skip_flavors: Vec<String> = std::env::var("VP_SNAP_SKIP_FLAVORS")
        .map(|v| v.split(',').map(|s| s.trim().to_owned()).collect())
        .unwrap_or_default();

    // Provisioning is lazy and per-flavor: list phases and filtered runs
    // provision nothing, and nextest's one-trial-per-process model only pays
    // for the flavor that trial actually uses. Individual trials surface the
    // error message when their flavor is unavailable.
    struct LazyRuntimes {
        run_root: Arc<Path>,
        global: std::sync::OnceLock<Result<FlavorRuntime, String>>,
        local: std::sync::OnceLock<Result<FlavorRuntime, String>>,
        /// Packed checkout packages, prepared once per process by default.
        /// VP_SNAP_PACKAGES_DIR also shares them across nextest processes;
        /// this cell avoids revalidating the directory for each local trial.
        local_registry_pack: std::sync::OnceLock<Result<Arc<Path>, String>>,
        shared_registry: std::sync::OnceLock<Result<SharedRegistry, String>>,
        packed_registry: std::sync::OnceLock<Result<SharedRegistry, String>>,
        registry_log: Option<PathBuf>,
    }
    impl LazyRuntimes {
        fn get(&self, flavor: Flavor) -> &Result<FlavorRuntime, String> {
            let cell = match flavor {
                Flavor::Global => &self.global,
                Flavor::Local => &self.local,
            };
            cell.get_or_init(|| flavor::provision(flavor, &self.run_root))
        }

        fn shared_registry(
            &self,
            pack_dir: Option<&Path>,
        ) -> Result<&BTreeMap<String, OsString>, String> {
            let (cell, name) = if pack_dir.is_some() {
                (&self.packed_registry, "packed-registry")
            } else {
                (&self.shared_registry, "shared-registry")
            };
            cell.get_or_init(|| {
                let external_env = if pack_dir.is_some() {
                    "VP_SNAP_PACKED_REGISTRY_ENV"
                } else {
                    "VP_SNAP_SHARED_REGISTRY_ENV"
                };
                if let Ok(value) = std::env::var(external_env) {
                    let env: BTreeMap<String, String> = serde_json::from_str(&value)
                        .map_err(|error| format!("invalid shared registry environment: {error}"))?;
                    return Ok(SharedRegistry {
                        env: env.into_iter().map(|(key, value)| (key, value.into())).collect(),
                        _handle: None,
                    });
                }
                let stage = self.run_root.join(name);
                std::fs::create_dir_all(&stage).map_err(|error| error.to_string())?;
                let node = flavor::seed_runtime_node()
                    .map_or_else(|| which::which("node").map_err(|error| error.to_string()), Ok)?;
                let cache_dir = std::env::var_os("VP_SNAP_REGISTRY_CACHE_DIR")
                    .map_or_else(|| self.run_root.join("registry-cache"), PathBuf::from);
                let helper_env = ["TEMP", "TMP", "TMPDIR", "SYSTEMROOT", "WINDIR"]
                    .into_iter()
                    .filter_map(|key| std::env::var_os(key).map(|value| (key.to_string(), value)))
                    .collect();
                let (env, handle) = start_local_registry(
                    &node,
                    &stage,
                    pack_dir,
                    &cache_dir,
                    self.registry_log.as_deref(),
                    &helper_env,
                )?;
                Ok(SharedRegistry { env, _handle: Some(handle) })
            })
            .as_ref()
            .map(|registry| &registry.env)
            .map_err(Clone::clone)
        }

        /// Packs the checkout packages once and returns the shared dir. Reuses
        /// `local-npm-registry.ts --pack-to` so the pack logic lives in one
        /// place (the same helper the tool and ecosystem-ci use).
        fn local_registry_pack(&self, report: &report::Report) -> Result<Arc<Path>, String> {
            self.local_registry_pack
                .get_or_init(|| {
                    let node = which::which("node")
                        .map_err(|e| format!("`node` not found on PATH (needed to pack): {e}"))?;
                    let repo_root = flavor::repo_root();
                    let script = repo_root.join("packages/tools/src/local-npm-registry.ts");
                    let root = std::env::var_os("VP_SNAP_PACKAGES_DIR").map_or_else(
                        || self.run_root.join("local-registry-packages"),
                        PathBuf::from,
                    );
                    let dest = registry_pack::get_or_prepare(&root, &repo_root, |dest| {
                        let _packing_phase = report.phase("registry-pack");
                        // Inherit the runner environment so pnpm and node resolve
                        // just as they do for a developer's normal package build.
                        let output = std::process::Command::new(&node)
                            .arg(&script)
                            .arg("--pack-to")
                            .arg(dest)
                            .current_dir(&repo_root)
                            .output()
                            .map_err(|e| format!("failed to run local-registry pack: {e}"))?;
                        if !output.status.success() {
                            return Err(format!(
                                "packing checkout packages failed:\n{}",
                                String::from_utf8_lossy(&output.stderr)
                            ));
                        }
                        Ok(())
                    })?;
                    Ok(Arc::from(dest.as_path()))
                })
                .clone()
        }
    }
    let runtimes = Arc::new(LazyRuntimes {
        run_root: Arc::clone(&tmp_dir_path),
        global: std::sync::OnceLock::new(),
        local: std::sync::OnceLock::new(),
        local_registry_pack: std::sync::OnceLock::new(),
        shared_registry: std::sync::OnceLock::new(),
        packed_registry: std::sync::OnceLock::new(),
        registry_log: artifacts.as_ref().map(|dir| dir.join("registry.jsonl")),
    });

    // Per-case wall times, printed slowest-first after the run. libtest-mimic
    // (0.8) has no `--report-time`, so the runner records timings itself; the
    // summary shows every case's cost and makes a slow or stuck case obvious.
    let timings: Arc<Mutex<Vec<(String, Duration)>>> = Arc::new(Mutex::new(Vec::new()));

    // local-registry cases pack the checkout, which needs the built JS packages
    // (`packages/cli/dist`), and `requires-js-build` cases run the JS CLI. On a
    // Rust-only checkout, such as `snapshot-test-global` without a prior
    // `pnpm build`, that build is absent, so ignore those cases instead of
    // failing the run; the full-build legs cover them.
    let local_build_present = flavor::repo_root().join("packages/cli/dist/bin.js").is_file();

    let mut tests: Vec<libtest_mimic::Trial> = Vec::new();
    let mut isolated_trials = BTreeSet::new();
    let prewarm_manifest =
        args.list.then(|| std::env::var_os("VP_SNAP_PREWARM_MANIFEST")).flatten();
    let mut archives = prewarm::PackageManagerPrewarm::default();
    for fixture_path in fixture_paths {
        let fixture_path: Arc<Path> = Arc::from(fixture_path.as_path());
        let fixture_name: Arc<str> = Arc::from(fixture_path.file_name().unwrap().to_str().unwrap());
        assert_identifier_like("fixture folder", &fixture_name);
        let cases_file = load_snapshots_file(&fixture_path);
        for (case_index, case) in cases_file.cases.into_iter().enumerate() {
            assert_identifier_like("case name", &case.name);
            if case.skip_platforms.iter().any(PlatformFilter::matches_current) {
                continue;
            }
            let required_tool_missing = case.requires.iter().any(|tool| tool.is_missing());
            let fixture = fixture::Fixture::new(Arc::clone(&fixture_path), &case.name);
            let multi = case.vp.is_multi();
            let case = Arc::new(case);
            for flavor in case.vp.flavors() {
                if skip_flavors.iter().any(|s| s == flavor.as_str()) {
                    continue;
                }
                let trial_name = if multi {
                    format!("{fixture_name}::{}::{}", case.name, flavor.as_str())
                } else {
                    format!("{fixture_name}::{}", case.name)
                };
                let snapshot_name = if multi {
                    format!("{}.{}.md", case.name, flavor.as_str())
                } else {
                    format!("{}.md", case.name)
                };
                let runtimes = Arc::clone(&runtimes);
                let fixture = fixture.clone();
                let fixture_name = Arc::clone(&fixture_name);
                let tmp_dir_path = Arc::clone(&tmp_dir_path);
                let case = Arc::clone(&case);
                let ignored = case.ignore
                    || required_tool_missing
                    || ((case.local_registry || case.requires_js_build) && !local_build_present);
                if prewarm_manifest.is_some() && !ignored && case.prewarm_package_managers {
                    archives
                        .env(case.env.iter().map(|(key, value)| (key.as_str(), value.as_str())));
                    let scratch = tmp_dir_path
                        .join(format!("prewarm_{fixture_name}_{case_index}_{}", flavor.as_str()));
                    let prewarm_root = fixture.prewarm_root(scratch).unwrap_or_else(|error| {
                        panic!("failed to stage prewarm inputs for {trial_name}: {error}")
                    });
                    archives.workspace(&prewarm_root, &case.cwd).unwrap_or_else(|error| {
                        panic!("failed to read prewarm inputs for {trial_name}: {error}")
                    });
                    for step in case.steps.iter().chain(&case.after) {
                        archives
                            .workspace(&prewarm_root, step.cwd.as_deref().unwrap_or(&case.cwd))
                            .unwrap_or_else(|error| {
                                panic!("failed to read prewarm inputs for {trial_name}: {error}")
                            });
                        archives.env(
                            step.envs.iter().map(|(key, value)| (key.as_str(), value.as_str())),
                        );
                        archives.step(&step.argv);
                    }
                }
                let isolated = case_needs_isolation(&case);
                if isolated {
                    isolated_trials.insert(trial_name.clone());
                }
                let timings = Arc::clone(&timings);
                let timing_name = trial_name.clone();
                let artifact_dir = artifacts
                    .as_ref()
                    .map(|dir| dir.join("cases").join(&*fixture_name).join(&snapshot_name));
                tests.push(
                    libtest_mimic::Trial::test(trial_name, move || {
                        let report = report::Report::new(artifact_dir, timing_name.clone());
                        let gate_phase = report.phase("gate-wait");
                        // Keep the console's case duration independent of lock
                        // waiting; the artifact records that wait separately.
                        let _gate = acquire_gate(isolated);
                        drop(gate_phase);
                        let started = std::time::Instant::now();
                        let result = (|| -> Result<(), String> {
                            let runtime_phase = report.phase("flavor-setup");
                            let runtime = runtimes.get(flavor).as_ref().map_err(Clone::clone)?;
                            drop(runtime_phase);
                            let pack_phase = report.phase("registry-pack-or-reuse");
                            let local_registry_pack = if case.local_registry {
                                Some(runtimes.local_registry_pack(&report)?)
                            } else {
                                None
                            };
                            drop(pack_phase);
                            let case_root = tmp_dir_path.join(format!(
                                "{fixture_name}_case_{case_index}_{}",
                                flavor.as_str()
                            ));
                            let result = run_case(
                                &tmp_dir_path,
                                &case_root,
                                &fixture,
                                &case,
                                flavor,
                                runtime,
                                &snapshot_name,
                                local_registry_pack.as_deref(),
                                || runtimes.shared_registry(local_registry_pack.as_deref()),
                                &report,
                            );
                            // Reclaim each workspace while other workers can
                            // still make progress, instead of deleting every
                            // installed dependency in one serial tail. The run
                            // TempDir remains a fallback after panics or files
                            // that are still open during this first attempt.
                            let _cleanup_phase = report.phase("workspace-cleanup");
                            let _ = std::fs::remove_dir_all(&case_root);
                            result
                        })();
                        timings.lock().unwrap().push((timing_name, started.elapsed()));
                        let artifact_result = report.finish(
                            result.as_ref().err().map(String::as_str),
                            Some(&fixture.root.join("snapshots").join(&snapshot_name)),
                        );
                        result.and(artifact_result).map_err(Into::into)
                    })
                    .with_ignored_flag(ignored),
                );
            }
        }
    }

    if let Some(path) = prewarm_manifest {
        let urls = archives.urls(&prewarm::platform_package());
        std::fs::write(&path, serde_json::to_vec_pretty(&urls).unwrap()).unwrap_or_else(|error| {
            panic!("failed to write prewarm manifest {}: {error}", Path::new(&path).display())
        });
    }

    if args.list
        && let Some(path) = std::env::var_os("VP_SNAP_NEXTEST_CONFIG")
    {
        std::fs::write(&path, schedule::nextest_config(isolated_trials.iter().map(String::as_str)))
            .unwrap_or_else(|error| {
                panic!("failed to write nextest config {}: {error}", Path::new(&path).display())
            });
    }

    if let Some(shard) = std::env::var_os("VP_SNAP_SHARD") {
        let shard = shard.to_str().expect("VP_SNAP_SHARD must be valid UTF-8");
        tests = shard::select(tests, shard).unwrap_or_else(|error| panic!("{error}"));
    }

    if !args.list {
        // A worker waiting for exclusive access cannot run another ready case.
        // Finish parallel work first, then take the existing exclusive leases.
        // Keep discovery and shard membership independent of execution order.
        tests.sort_by_key(|trial| isolated_trials.contains(trial.name()));
    }

    drop(discovery_phase);
    let execution_phase = run_report.phase("tests");
    let conclusion = libtest_mimic::run(&args, tests);
    drop(execution_phase);

    // Report each case's wall time (slowest first). Skipped for `--list`,
    // which runs nothing.
    if !args.list {
        let mut recorded = std::mem::take(&mut *timings.lock().unwrap());
        if !recorded.is_empty() {
            recorded.sort_by_key(|(_, dur)| std::cmp::Reverse(*dur));
            eprintln!("\nsnapshot case timings (slowest first):");
            for (name, dur) in &recorded {
                eprintln!("  {:>7.2}s  {name}", dur.as_secs_f64());
            }
        }
    }

    // exit() never returns, so the staged run tree must be dropped first or
    // every run would leave its full tempdir behind.
    let cleanup_phase = run_report.phase("run-cleanup");
    drop(runtimes);
    drop(tmp_dir);
    drop(cleanup_phase);
    run_report
        .finish(conclusion.has_failed().then_some("one or more snapshot tests failed"), None)
        .expect("failed to write runner timing artifact");
    conclusion.exit();
}
