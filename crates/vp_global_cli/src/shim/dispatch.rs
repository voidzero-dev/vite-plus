//! Main dispatch logic for shim operations.
//!
//! This module handles the core shim functionality:
//! 1. Version resolution (with caching)
//! 2. Node.js installation (if needed)
//! 3. Tool execution (core shims and package binaries)

use vp_command::FirstPathMatch;
use vp_js_runtime::NodeProvider;
use vp_pm_cli::{PackageManagerType, ensure_package_manager_bin};
use vp_shared::{PrependOptions, ToolPathEnv, env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

use super::{
    cache::{self, ResolveCache, ResolveCacheEntry},
    exec, global_install_tip, is_core_shim_tool, npm_launcher,
};
use crate::{
    commands::{
        env::{
            bin_config::{BinConfig, BinSource, validate_bin_name},
            config::{self, ShimMode},
            package_manager,
            package_metadata::PackageMetadata,
        },
        global::{
            bin_lock,
            install::{extract_binaries, is_executable_file, is_protected_shim},
        },
        shell::abbreviate_home_path,
    },
    error::Error,
};

/// Parsed npm global command (install or uninstall).
struct NpmGlobalCommand {
    /// Package names/specs extracted from args (e.g., ["codex", "typescript@5"])
    packages: Vec<String>,
    /// Explicit `--prefix <dir>` or `-C <dir>` from the CLI args, if present.
    explicit_prefix: Option<String>,
}

/// Value-bearing npm flags whose next arg should be skipped during package extraction.
/// Note: `--prefix` and `-C` are handled separately to capture their values.
const NPM_VALUE_FLAGS: &[&str] = &["--registry", "--tag", "--cache", "--tmp"];

/// Install subcommands recognized by npm.
pub(super) const NPM_INSTALL_SUBCOMMANDS: &[&str] = &["install", "i", "add"];

/// Uninstall subcommands recognized by npm.
const NPM_UNINSTALL_SUBCOMMANDS: &[&str] = &["uninstall", "un", "remove", "rm"];

/// Parse npm args to detect a global command (`npm <subcommand> -g <packages>`).
/// Returns None if the args don't match the expected pattern.
fn parse_npm_global_command(args: &[String], subcommands: &[&str]) -> Option<NpmGlobalCommand> {
    let mut has_global = false;
    let mut has_subcommand = false;
    let mut packages = Vec::new();
    let mut skip_next = false;
    let mut prefix_next = false;
    let mut explicit_prefix = None;
    // The npm subcommand must be the first positional (non-flag) arg.
    // Once we see a positional that isn't a recognized subcommand, no later
    // positional can be the subcommand (e.g. `npm run install -g` → not install).
    let mut seen_positional = false;

    for arg in args {
        // Capture the value after --prefix or -C
        if prefix_next {
            prefix_next = false;
            explicit_prefix = Some(arg.clone());
            continue;
        }

        if skip_next {
            skip_next = false;
            continue;
        }

        if arg == "-g" || arg == "--global" {
            has_global = true;
            continue;
        }

        // Capture prefix options specially (their values are needed for prefix resolution)
        if arg == "--prefix" || arg == "-C" {
            prefix_next = true;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--prefix=").or_else(|| arg.strip_prefix("-C=")) {
            explicit_prefix = Some(value.to_string());
            continue;
        }

        // Check for value-bearing flags (skip their values)
        if NPM_VALUE_FLAGS.contains(&arg.as_str()) {
            skip_next = true;
            continue;
        }

        // Skip flags
        if arg.starts_with('-') {
            continue;
        }

        // Subcommand must be the first positional arg
        if !seen_positional && subcommands.contains(&arg.as_str()) && !has_subcommand {
            has_subcommand = true;
            seen_positional = true;
            continue;
        }
        seen_positional = true;

        // This is a positional arg (package spec)
        packages.push(arg.clone());
    }

    if !has_global || !has_subcommand || packages.is_empty() {
        return None;
    }

    Some(NpmGlobalCommand { packages, explicit_prefix })
}

/// Parse npm args to detect `npm install -g <packages>`.
fn parse_npm_global_install(args: &[String]) -> Option<NpmGlobalCommand> {
    let mut parsed = parse_npm_global_command(args, NPM_INSTALL_SUBCOMMANDS)?;
    // Filter out URLs and git+ prefixes (too complex to resolve package names)
    parsed.packages.retain(|pkg| !pkg.contains("://") && !pkg.starts_with("git+"));
    if parsed.packages.is_empty() { None } else { Some(parsed) }
}

/// Parse npm args to detect `npm uninstall -g <packages>`.
fn parse_npm_global_uninstall(args: &[String]) -> Option<NpmGlobalCommand> {
    parse_npm_global_command(args, NPM_UNINSTALL_SUBCOMMANDS)
}

/// Resolve package name from a spec string.
///
/// Handles:
/// - Regular specs: "codex" → "codex", "typescript@5" → "typescript"
/// - Scoped specs: "@scope/pkg" → "@scope/pkg", "@scope/pkg@1.0" → "@scope/pkg"
/// - Local paths: "./foo" → reads foo/package.json → name field
fn is_local_path(spec: &str) -> bool {
    spec == "."
        || spec == ".."
        || spec.starts_with("./")
        || spec.starts_with("../")
        || spec.starts_with('/')
        || (cfg!(windows)
            && spec.len() >= 3
            && spec.as_bytes()[1] == b':'
            && (spec.as_bytes()[2] == b'\\' || spec.as_bytes()[2] == b'/'))
}

pub(super) fn resolve_package_name(spec: &str) -> Option<String> {
    // Local path — read package.json to get the actual name
    if is_local_path(spec) {
        let pkg_json_path = current_dir().ok()?.join(spec).join("package.json");
        let content = std::fs::read_to_string(pkg_json_path.as_path()).ok()?;
        let json: serde_json::Value = serde_json::from_str(&content).ok()?;
        return json.get("name").and_then(|n| n.as_str()).map(str::to_string);
    }

    // Scoped package: @scope/name or @scope/name@version
    if let Some(rest) = spec.strip_prefix('@') {
        if let Some(idx) = rest.find('@') {
            return Some(spec[..=idx].to_string());
        }
        return Some(spec.to_string());
    }

    // Regular package: name or name@version
    if let Some(idx) = spec.find('@') {
        return Some(spec[..idx].to_string());
    }

    Some(spec.to_string())
}

/// Get the actual npm global prefix directory.
///
/// Runs `npm config get prefix` to determine the global prefix, which respects
/// `NPM_CONFIG_PREFIX` env var and `.npmrc` settings. Falls back to `node_dir`.
fn get_npm_global_prefix(
    npm_path: &AbsolutePath,
    node_dir: &AbsolutePathBuf,
    env: &ToolPathEnv,
) -> AbsolutePathBuf {
    // `npm config get prefix` respects NPM_CONFIG_PREFIX, .npmrc, and other
    // npm config mechanisms.
    if let Ok(output) = std::process::Command::new(npm_path.as_path())
        .args(["config", "get", "prefix"])
        .envs(env.clone().into_envs())
        .output()
    {
        if output.status.success() {
            if let Ok(prefix) = std::str::from_utf8(&output.stdout) {
                let prefix = prefix.trim();
                if let Some(prefix_path) = AbsolutePathBuf::new(prefix.into()) {
                    return prefix_path;
                }
            }
        }
    }

    // Fallback: default npm prefix is the Node install dir
    node_dir.clone()
}

/// The settings that npm used for an install.
#[derive(Debug, PartialEq, Eq)]
struct NpmInstallSettings {
    dry_run: bool,
    /// npm prints less than usual, or prints data for a program.
    quiet: bool,
}

impl NpmInstallSettings {
    /// Ask npm for the settings of an install with `args`, or return `None` when npm
    /// cannot report them.
    ///
    /// The probe receives the install's own arguments, so npm applies the same
    /// global mode, config files (`--userconfig`, global-only npmrc lookup), and
    /// flag parsing (`--dry-run false`, `--no-dry-run`, abbreviations) as it did
    /// for the install. The subcommand and package specs become extra keys, so
    /// npm prints one `key=value` line per key, starting with the keys below.
    fn read(args: &[String], npm_path: &AbsolutePath, env: &ToolPathEnv) -> Option<Self> {
        let output = std::process::Command::new(npm_path.as_path())
            .args(["config", "get", "dry-run", "loglevel", "json", "parseable"])
            .args(args)
            .envs(env.clone().into_envs())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        Self::from_config_output(std::str::from_utf8(&output.stdout).ok()?)
    }

    /// Read the `<key>=<value>` lines that `npm config get <keys...>` prints.
    fn from_config_output(stdout: &str) -> Option<Self> {
        let value =
            |key: &str| stdout.lines().find_map(|line| line.strip_prefix(key)?.strip_prefix('='));
        let enabled = |key| value(key).is_some_and(npm_config_bool);
        Some(Self {
            dry_run: npm_config_bool(value("dry-run")?),
            quiet: matches!(value("loglevel"), Some("silent" | "error" | "warn"))
                || enabled("json")
                || enabled("parseable"),
        })
    }
}

/// Parse a boolean npm config value the way npm does. `npm config get` prints
/// environment and npmrc values before npm converts them to booleans, such as
/// `1` for `NPM_CONFIG_DRY_RUN=1`. npm first reads `undefined` (case-sensitive)
/// as no value. Its option parser (nopt) then makes numbers true when nonzero,
/// `false` and `null` false, and any other string true.
fn npm_config_bool(value: &str) -> bool {
    let value = value.trim();
    if let Ok(number) = value.parse::<f64>() {
        return number != 0.0;
    }
    !matches!(value, "" | "false" | "null" | "undefined")
}

/// After npm install -g completes, check if installed binaries are on PATH.
///
/// First determines the actual npm global bin directory (which may differ from the
/// default if the user has set a custom prefix). If that directory is already on the
/// user's original PATH, binaries are reachable and no action is needed.
///
/// Otherwise, in interactive mode, prompt user to create bin links.
/// In non-interactive mode, create links automatically.
fn check_npm_global_install_result(
    packages: &[String],
    original_path: Option<&std::ffi::OsStr>,
    npm_prefix: &AbsolutePath,
    node_dir: &AbsolutePath,
    node_version: &str,
) {
    let Ok(bin_dir) = config::get_bin_dir() else { return };

    // Derive bin dir from prefix (Unix: prefix/bin, Windows: prefix itself)
    #[cfg(unix)]
    let npm_bin_dir = npm_prefix.join("bin");
    #[cfg(windows)]
    let npm_bin_dir = npm_prefix.to_absolute_path_buf();

    // If the npm global bin dir is already on the user's original PATH,
    // binaries are reachable without shims — no action needed.
    if let Some(orig) = original_path {
        if std::env::split_paths(orig).any(|p| p == npm_bin_dir.as_path()) {
            return;
        }
    }

    let is_interactive = vp_shared::is_stdin_terminal();
    let lock = match bin_lock::acquire_sync() {
        Ok(lock) => lock,
        Err(error) => {
            output::error(&error.to_string());
            return;
        }
    };
    // (bin_name, source_path, package_name)
    let mut missing_bins: Vec<(String, AbsolutePathBuf, String)> = Vec::new();
    let mut managed_conflicts: Vec<(String, String)> = Vec::new();

    for spec in packages {
        let Some(package_name) = resolve_package_name(spec) else { continue };
        let Some((package_dir, content)) =
            read_npm_package_json(npm_prefix, node_dir, &package_name)
        else {
            continue;
        };
        let Ok(package_json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        for bin in extract_binaries(&package_json, &package_dir) {
            let bin_name = bin.name;
            // Skip protected shims (core shims and default env shims). Tell
            // the user for non-core names: npm installed the package, but the
            // binary stays unlinked.
            if is_protected_shim(&bin_name, false) {
                if bin_name != "vp" && !crate::shim::is_core_shim_tool(&bin_name) {
                    output::note(&vt_str::format!(
                        "'{bin_name}' is a Vite+ default shim; the npm-installed copy is not \
                         linked."
                    ));
                }
                continue;
            }

            // Check if binary already exists in bin_dir (vite-plus bin)
            // On Unix: symlinks (bin/tsc)
            // On Windows: trampoline .exe (bin/tsc.exe) or legacy .cmd (bin/tsc.cmd)
            let shim_path = bin_dir.join(&bin_name);
            let shim_exists = std::fs::symlink_metadata(shim_path.as_path()).is_ok() || {
                #[cfg(windows)]
                {
                    let exe_path = bin_dir.join(vt_str::format!("{bin_name}.exe"));
                    std::fs::symlink_metadata(exe_path.as_path()).is_ok()
                }
                #[cfg(not(windows))]
                false
            };
            if shim_exists {
                if let Ok(Some(config)) = BinConfig::load_sync(&bin_name) {
                    if config.source == BinSource::Vp {
                        // Managed by vp install -g — warn about the conflict
                        managed_conflicts.push((bin_name, config.package.clone()));
                    } else if config.source == BinSource::Npm {
                        // Recreate the link when a different npm package now owns the binary,
                        // or when a reinstall under another Node.js version put the binary
                        // in a different npm bin dir. Otherwise the link keeps launching the
                        // previous binary.
                        #[cfg(unix)]
                        let source_path = npm_bin_dir.join(&bin_name);
                        #[cfg(windows)]
                        let source_path = npm_bin_dir.join(vt_str::format!("{bin_name}.cmd"));

                        let same_owner = config.package == package_name;
                        if source_path.as_path().exists()
                            && !(same_owner
                                && npm_bin_link_targets(&bin_dir, &bin_name, &source_path))
                        {
                            if same_owner && config.node_version != node_version {
                                output::note(&vt_str::format!(
                                    "Moving '{bin_name}' from Node.js {} to {node_version}",
                                    config.node_version
                                ));
                            }
                            let _ = std::fs::remove_file(shim_path.as_path());
                            create_bin_link(
                                &bin_dir,
                                &bin_name,
                                &source_path,
                                &package_name,
                                node_version,
                            );
                        }
                    }
                }
                continue;
            }

            // Also check .cmd on Windows
            #[cfg(windows)]
            {
                let cmd_path = bin_dir.join(format!("{bin_name}.cmd"));
                if cmd_path.as_path().exists() {
                    continue;
                }
            }

            // Binary source in actual npm global bin dir
            #[cfg(unix)]
            let source_path = npm_bin_dir.join(&bin_name);
            #[cfg(windows)]
            let source_path = npm_bin_dir.join(format!("{bin_name}.cmd"));

            if source_path.as_path().exists() {
                missing_bins.push((bin_name, source_path, package_name.clone()));
            }
        }
    }

    // Never hold the lock while waiting for a user to answer the prompt.
    drop(lock);

    // Deduplicate by bin_name so that when two packages declare the same binary,
    // only the last one is linked (matching npm's "last writer wins" behavior).
    let missing_bins = dedup_missing_bins(missing_bins);

    if !managed_conflicts.is_empty() {
        for (bin_name, pkg) in &managed_conflicts {
            output::raw(&vt_str::format!(
                "Skipped '{bin_name}': managed by `vp install -g {pkg}`. Run `vp uninstall -g {pkg}` to remove it first."
            ));
        }
    }

    if missing_bins.is_empty() {
        return;
    }

    let should_link = if is_interactive {
        // Prompt user
        let bin_list: Vec<&str> = missing_bins.iter().map(|(name, _, _)| name.as_str()).collect();
        let bin_display = bin_list.join(", ");

        output::raw(&vt_str::format!("'{bin_display}' is not available on your PATH."));
        output::raw_inline(&vt_str::format!(
            "Create a link in {} to make it available? [Y/n] ",
            abbreviate_home_path(&bin_dir, &vp_shared::EnvConfig::get().user_home)
        ));
        let _ = std::io::Write::flush(&mut std::io::stdout());
        if std::env::var(env_vars::VP_EMIT_MILESTONES).as_deref() == Ok("1") {
            vt_pty_terminal_test_client::mark_milestone("confirm:npm-link:ready");
        }

        let mut input = String::new();
        let confirmed = std::io::stdin().read_line(&mut input).is_ok();
        let trimmed = input.trim();
        confirmed
            && (trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("y")
                || trimmed.eq_ignore_ascii_case("yes"))
    } else {
        // Non-interactive: auto-link
        true
    };

    if should_link {
        link_missing_npm_bins(&bin_dir, &missing_bins, node_version);
    }
}

fn link_missing_npm_bins(
    bin_dir: &AbsolutePath,
    missing_bins: &[(String, AbsolutePathBuf, String)],
    node_version: &str,
) {
    let _lock = match bin_lock::acquire_sync() {
        Ok(lock) => lock,
        Err(error) => {
            output::error(&error.to_string());
            return;
        }
    };
    for (bin_name, source_path, package_name) in missing_bins {
        // A different operation may have claimed this name while the prompt was open.
        match BinConfig::load_sync(bin_name) {
            Ok(Some(config)) if config.source == BinSource::Vp => {
                output::warn(&vt_str::format!(
                    "Skipped '{bin_name}': managed by `vp install -g {}`.",
                    config.package
                ));
                continue;
            }
            Err(error) => {
                output::error(&error.to_string());
                continue;
            }
            _ => {}
        }
        if std::fs::symlink_metadata(bin_dir.join(bin_name)).is_ok() {
            continue;
        }
        #[cfg(windows)]
        if ["exe", "cmd"].iter().any(|extension| {
            std::fs::symlink_metadata(bin_dir.join(format!("{bin_name}.{extension}"))).is_ok()
        }) {
            continue;
        }
        if source_path.as_path().exists() {
            create_bin_link(bin_dir, bin_name, source_path, package_name, node_version);
        }
    }
}

/// Whether the existing npm bin link in `bin_dir` launches `source_path`.
fn npm_bin_link_targets(
    bin_dir: &AbsolutePath,
    bin_name: &str,
    source_path: &AbsolutePath,
) -> bool {
    #[cfg(unix)]
    {
        std::fs::read_link(bin_dir.join(bin_name).as_path())
            .is_ok_and(|target| target == source_path.as_path())
    }

    #[cfg(windows)]
    {
        // `create_bin_link` writes the quoted source path into the `.cmd` wrapper.
        let quoted_source = vt_str::format!("\"{}\"", source_path.as_path().display());
        std::fs::read_to_string(bin_dir.join(vt_str::format!("{bin_name}.cmd")).as_path())
            .is_ok_and(|content| content.contains(quoted_source.as_str()))
    }
}

/// The target of a regular npm link or a repaired script wrapper.
#[cfg(windows)]
pub(crate) fn npm_wrapper_source(content: &str) -> Option<String> {
    let mut lines = content.lines();
    if lines.next()? != "@echo off" || lines.next_back()? != "exit /b %ERRORLEVEL%" {
        return None;
    }
    let command = lines.next_back()?.strip_suffix("\" %*")?;
    match lines.next() {
        None => command.strip_prefix('"').map(str::to_owned),
        Some("setlocal DisableDelayedExpansion") => {
            // The script follows the interpreter arguments. Older repaired
            // wrappers used _node for the program.
            let argv = command
                .strip_prefix("\"%_prog%\" ")
                .or_else(|| command.strip_prefix("\"%_node%\" "))?;
            let (_, source) = argv.rsplit_once('"')?;
            Some(source.replace("%%", "%"))
        }
        _ => None,
    }
}

/// The command in an npm bin directory that the npm bin link in `bin_dir` launches.
fn npm_bin_link_command(bin_dir: &AbsolutePath, bin_name: &str) -> Option<AbsolutePathBuf> {
    #[cfg(unix)]
    {
        std::fs::read_link(bin_dir.join(bin_name).as_path())
            .ok()
            .map(|command| bin_dir.join(command))
    }

    #[cfg(windows)]
    {
        let wrapper = bin_dir.join(vt_str::format!("{bin_name}.cmd"));
        let content = std::fs::read_to_string(wrapper.as_path()).ok()?;
        AbsolutePathBuf::new(npm_wrapper_source(&content)?.into())
    }
}

/// Whether the npm bin link in `bin_dir` launches an installed command of `package_name`.
fn npm_bin_link_launches(bin_dir: &AbsolutePath, bin_name: &str, package_name: &str) -> bool {
    npm_bin_link_command(bin_dir, bin_name)
        .and_then(|command| config::npm_command_target(command.as_path()))
        .is_some_and(|(package, file)| {
            package == package_name
                && AbsolutePathBuf::new(file).is_some_and(|file| is_executable_file(&file))
        })
}

/// Create a bin link for a binary and record it via BinConfig.
pub(crate) fn create_bin_link(
    bin_dir: &AbsolutePath,
    bin_name: &str,
    source_path: &AbsolutePath,
    package_name: &str,
    node_version: &str,
) {
    if let Err(error) = validate_bin_name(bin_name) {
        output::error(&error.to_string());
        return;
    }

    #[cfg(unix)]
    let linked = {
        let link_path = bin_dir.join(bin_name);
        if std::os::unix::fs::symlink(source_path.as_path(), link_path.as_path()).is_ok() {
            output::raw(&vt_str::format!(
                "Linked '{bin_name}' to {}",
                link_path.as_path().display()
            ));
            true
        } else {
            output::error(&vt_str::format!("Failed to create link for '{bin_name}'"));
            false
        }
    };

    #[cfg(windows)]
    let linked = write_npm_bin_wrappers(bin_dir, bin_name, source_path, None);

    // Record the link in BinConfig so we can identify it during uninstall
    if linked {
        let _ = BinConfig::new_npm(
            bin_name.to_string(),
            package_name.to_string(),
            node_version.to_string(),
        )
        .save_sync();
    }
}

#[cfg(windows)]
struct NpmInterpreter {
    assignments: Vec<String>,
    program: String,
    args: Vec<String>,
}

/// Parse the program and arguments without evaluating the shebang as shell
/// code. Only JavaScript entry points can reach here with no shebang.
#[cfg(windows)]
fn npm_interpreter(shebang: &str) -> Option<NpmInterpreter> {
    let mut assignments = Vec::new();
    if shebang.is_empty() {
        return Some(NpmInterpreter { assignments, program: "node".into(), args: Vec::new() });
    }
    if shebang.contains(['\0', '\r', '\n']) {
        return None;
    }
    let words = shell_words::split(shebang.strip_prefix("#!")?).ok()?;
    let mut words = words.into_iter().peekable();
    let mut program = words.next()?;
    if program.rsplit('/').next()? == "env" {
        words.next_if(|word| word == "-S");
        program = words.next()?;
        // env [-S] [NAME=value ...] program [args ...]. Only consume
        // assignments before the program, never flags like --import=file.
        while let Some((name, _)) = program.split_once('=') {
            let mut bytes = name.bytes();
            if !matches!(bytes.next()?, b'a'..=b'z' | b'A'..=b'Z' | b'_')
                || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                return None;
            }
            assignments.push(program);
            program = words.next()?;
        }
    }
    // A POSIX path such as /bin/sh names sh.exe on Windows. Only a plain
    // executable name may be interpolated into the batch file.
    let name = program.rsplit('/').next()?;
    let name = match name.rsplit_once('.') {
        Some((stem, ext)) if ext.eq_ignore_ascii_case("exe") => stem,
        _ => name,
    };
    if name.contains('*') || validate_bin_name(name).is_err() {
        return None;
    }
    Some(NpmInterpreter { assignments, program: name.to_owned(), args: words.collect() })
}

/// SET takes a raw string, not a Windows argv argument. Escape cmd.exe
/// metacharacters even inside values containing literal double quotes.
#[cfg(windows)]
fn npm_cmd_set(assignment: &str) -> String {
    let mut line = String::from("set ");
    for c in assignment.chars() {
        match c {
            '%' => line.push('%'),
            '^' | '"' | '&' | '|' | '<' | '>' | '(' | ')' => line.push('^'),
            _ => {}
        }
        line.push(c);
    }
    line.push_str("\r\n");
    line
}

/// Quote a literal argument for cmd.exe (delayed expansion disabled) and
/// the Windows argv parser. Double percent signs and embedded quotes,
/// and double runs of backslashes immediately before a quote.
#[cfg(windows)]
fn npm_cmd_arg(arg: &str) -> String {
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '%' => quoted.push('%'),
            '"' => {
                quoted.extend(std::iter::repeat_n('\\', backslashes));
                quoted.push('"');
            }
            _ => {}
        }
        quoted.push(c);
        backslashes = if c == '\\' { backslashes + 1 } else { 0 };
    }
    quoted.extend(std::iter::repeat_n('\\', backslashes));
    quoted.push('"');
    quoted
}

/// npm-installed packages have no PackageMetadata for the trampoline to dispatch.
/// Normally we forward to npm's launcher. If it was removed, look for the
/// script's interpreter in the original npm prefix before falling back to PATH.
#[cfg(windows)]
fn write_npm_bin_wrappers(
    bin_dir: &AbsolutePath,
    bin_name: &str,
    source_path: &AbsolutePath,
    script: Option<(&AbsolutePath, &str)>,
) -> bool {
    use crate::commands::env::setup::escape_posix_double_quoted_string;

    let cmd_path = bin_dir.join(vt_str::format!("{bin_name}.cmd"));
    let source = source_path.as_path().to_string_lossy();
    let direct_sh = || vt_str::format!("#!/bin/sh\nexec {} \"$@\"\n", shell_words::quote(&source));
    let (cmd, sh) = if let Some((prefix, shebang)) = script {
        let Some(NpmInterpreter { assignments, program, args }) = npm_interpreter(shebang) else {
            output::error(&vt_str::format!("Invalid interpreter for '{bin_name}'"));
            return false;
        };
        let exe = prefix.join(vt_str::format!("{program}.exe"));
        let exe = exe.as_path().to_string_lossy();
        let cmd_env: String = assignments.iter().map(|var| npm_cmd_set(var)).collect();
        let argv = args.iter().map(String::as_str).chain([source.as_ref()]);
        let cmd_args = argv.clone().map(npm_cmd_arg).collect::<Vec<_>>().join(" ");
        // Git Bash can execute a script via its own shebang. Don't give a
        // .js file directly to cmd.exe, which would use its file association.
        let sh = if program.eq_ignore_ascii_case("node") {
            let mut sh_env = String::new();
            if !assignments.is_empty() {
                sh_env.push_str("export ");
                sh_env.push_str(&shell_words::join(&assignments));
                sh_env.push('\n');
            }
            let sh_args = shell_words::join(argv);
            vt_str::format!(
                "#!/bin/sh\n\
                 {sh_env}if [ -x \"{node}\" ]; then exec \"{node}\" {sh_args} \"$@\"; fi\n\
                 exec node {sh_args} \"$@\"\n",
                node = escape_posix_double_quoted_string(&exe),
            )
        } else {
            direct_sh()
        };
        (
            vt_str::format!(
                "@echo off\r\n\
                 setlocal DisableDelayedExpansion\r\n\
                 {cmd_env}set \"_prog={exe}\"\r\n\
                 if not exist \"%_prog%\" set \"_prog={program}\"\r\n\
                 if \"%_prog%\"==\"{program}\" set \"PATHEXT=%PATHEXT:;.JS;=;%\"\r\n\
                 \"%_prog%\" {cmd_args} %*\r\n\
                 exit /b %ERRORLEVEL%\r\n",
                exe = exe.replace('%', "%%"),
            ),
            sh,
        )
    } else {
        (vt_str::format!("@echo off\r\n\"{source}\" %*\r\nexit /b %ERRORLEVEL%\r\n"), direct_sh())
    };
    if std::fs::write(&cmd_path, &*cmd).is_err() {
        output::error(&vt_str::format!("Failed to create link for '{bin_name}'"));
        return false;
    }
    let _ = std::fs::write(bin_dir.join(bin_name), &*sh);
    output::raw(&vt_str::format!("Linked '{bin_name}' to {}", cmd_path.as_path().display()));
    true
}

/// Deduplicate missing_bins by bin_name, keeping the last entry (npm's "last writer wins").
///
/// When `npm install -g pkg-a pkg-b` and both declare the same binary name, we get
/// duplicate entries. Without dedup, `create_bin_link` would fail on the second entry
/// because the symlink already exists, leaving stale BinConfig for the first package.
fn dedup_missing_bins(
    missing_bins: Vec<(String, AbsolutePathBuf, String)>,
) -> Vec<(String, AbsolutePathBuf, String)> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut deduped = Vec::new();
    for entry in missing_bins.into_iter().rev() {
        if seen.insert(entry.0.clone()) {
            deduped.push(entry);
        }
    }
    deduped.reverse();
    deduped
}

/// After npm uninstall -g completes, remove bin links that were created during install.
///
/// Each entry is `(bin_name, package_name)`. We only remove a link if its BinConfig
/// has `source: Npm` AND `package` matches the package being uninstalled. This prevents
/// removing a link that was overwritten by a later install of a different package.
///
/// When a bin is owned by a **different** npm package (not being uninstalled), npm may
/// still delete its binary from `npm_bin_dir`, leaving our symlink dangling. In that
/// case we repair the link by pointing directly at the surviving package's binary.
fn remove_npm_global_uninstall_links(
    bin_entries: &[(String, String, AbsolutePathBuf)],
    npm_prefix: &AbsolutePath,
) {
    let Ok(bin_dir) = config::get_bin_dir() else { return };
    let _lock = match bin_lock::acquire_sync() {
        Ok(lock) => lock,
        Err(error) => {
            output::error(&error.to_string());
            return;
        }
    };

    for (bin_name, package_name, package_dir) in bin_entries {
        // Skip protected shims: a stale Npm BinConfig must not let
        // `npm uninstall -g` delete a default shim that `vp env setup` owns.
        if is_protected_shim(bin_name, false) {
            continue;
        }

        // A successful npm command may be a dry-run configured through flags, env, or npmrc.
        if package_dir.as_path().try_exists().unwrap_or(true) {
            continue;
        }

        let config = match BinConfig::load_sync(bin_name) {
            Ok(Some(c)) if c.source == BinSource::Npm => c,
            _ => continue,
        };

        if config.package == *package_name {
            if npm_bin_link_launches(&bin_dir, bin_name, package_name) {
                continue;
            }

            // Owned by the package being uninstalled — remove the link
            let link_path = bin_dir.join(bin_name);
            if std::fs::symlink_metadata(link_path.as_path()).is_ok() {
                if std::fs::remove_file(link_path.as_path()).is_ok() {
                    output::raw(&vt_str::format!(
                        "Removed link '{bin_name}' from {}",
                        link_path.as_path().display()
                    ));
                }
            }

            // Clean up the BinConfig
            let _ = BinConfig::delete_sync(bin_name);

            // Also remove .cmd and .exe on Windows
            #[cfg(windows)]
            {
                let cmd_path = bin_dir.join(vt_str::format!("{bin_name}.cmd"));
                let _ = std::fs::remove_file(cmd_path.as_path());
                let exe_path = bin_dir.join(vt_str::format!("{bin_name}.exe"));
                let _ = std::fs::remove_file(exe_path.as_path());
            }
        } else {
            // Owned by a different npm package — check if our link target is now broken
            // (npm may have deleted the binary from npm_bin_dir when uninstalling)
            let link_path = bin_dir.join(bin_name);

            // On Unix, exists() follows the symlink — if target is gone, it returns false.
            #[cfg(unix)]
            if link_path.as_path().exists() {
                // Target still accessible — nothing to repair
                continue;
            }
            // Windows wrappers are regular files. Check the target they invoke.
            #[cfg(windows)]
            if npm_bin_link_command(&bin_dir, bin_name).is_some_and(|path| path.as_path().is_file())
            {
                continue;
            }

            // Target is broken — repair by pointing to the surviving package's binary
            let surviving_pkg = &config.package;
            let node_modules_dir = config::get_node_modules_dir(npm_prefix, surviving_pkg);
            let pkg_json_path = node_modules_dir.join("package.json");
            let content = match std::fs::read_to_string(pkg_json_path.as_path()) {
                Ok(c) => c,
                Err(_) => continue,
            };
            let package_json = match serde_json::from_str::<serde_json::Value>(&content) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let Some(bin) = extract_binaries(&package_json, &node_modules_dir)
                .into_iter()
                .find(|bin| bin.name == *bin_name)
            else {
                continue;
            };
            let source_path = node_modules_dir.join(&bin.path);
            if !source_path.as_path().exists() {
                continue;
            }
            #[cfg(windows)]
            let mut header = [0; 8192];
            #[cfg(windows)]
            let Ok((is_js, shebang)) =
                crate::commands::global::install::inspect_binary(&source_path, &mut header)
            else {
                continue;
            };
            let _ = std::fs::remove_file(link_path.as_path());
            #[cfg(unix)]
            create_bin_link(&bin_dir, bin_name, &source_path, surviving_pkg, &config.node_version);
            #[cfg(windows)]
            {
                let cmd_path = bin_dir.join(vt_str::format!("{bin_name}.cmd"));
                let _ = std::fs::remove_file(cmd_path.as_path());
                let script = (is_js || !shebang.is_empty()).then_some((npm_prefix, shebang));
                write_npm_bin_wrappers(&bin_dir, bin_name, &source_path, script);
            }
        }
    }
}

/// Read the installed package.json and return its installation directory with the contents.
/// Tries the npm prefix first (handles custom prefix), then falls back to node_dir.
fn read_npm_package_json(
    npm_prefix: &AbsolutePath,
    node_dir: &AbsolutePath,
    package_name: &str,
) -> Option<(AbsolutePathBuf, String)> {
    [npm_prefix, node_dir].into_iter().find_map(|prefix| {
        let dir = config::get_node_modules_dir(prefix, package_name);
        std::fs::read_to_string(dir.join("package.json").as_path())
            .ok()
            .map(|content| (dir, content))
    })
}

/// Collect bin names, package names, and their pre-uninstall installation paths.
fn collect_bin_names_from_npm(
    packages: &[String],
    npm_prefix: &AbsolutePath,
    node_dir: &AbsolutePath,
) -> Vec<(String, String, AbsolutePathBuf)> {
    let mut all_bins = Vec::new();

    for spec in packages {
        let Some(package_name) = resolve_package_name(spec) else { continue };
        let Some((package_dir, content)) =
            read_npm_package_json(npm_prefix, node_dir, &package_name)
        else {
            continue;
        };
        let Ok(package_json) = serde_json::from_str::<serde_json::Value>(&content) else {
            continue;
        };
        for bin in extract_binaries(&package_json, &package_dir) {
            all_bins.push((bin.name, package_name.clone(), package_dir.clone()));
        }
    }

    all_bins
}

/// Resolve the npm prefix, preferring an explicit `--prefix` from CLI args.
///
/// Handles both absolute and relative `--prefix` values by resolving against cwd.
/// `AbsolutePathBuf::join` replaces the base when the argument is absolute (like
/// `PathBuf::join`), so `cwd.join("/abs")` → `/abs` and `cwd.join("./rel")` → `/cwd/./rel`.
fn resolve_npm_prefix(
    parsed: &NpmGlobalCommand,
    npm_path: &AbsolutePath,
    node_dir: &AbsolutePathBuf,
    env: &ToolPathEnv,
) -> AbsolutePathBuf {
    if let Some(ref prefix) = parsed.explicit_prefix {
        if let Ok(cwd) = current_dir() {
            return cwd.join(prefix);
        }
    }
    get_npm_global_prefix(npm_path, node_dir, env)
}

/// Resolve the package-manager binary for a core shim.
///
/// A project pin applies only to its matching manager. npm otherwise comes
/// from the selected Node.js installation; standalone managers use their
/// latest release when no matching pin exists.
async fn resolve_package_manager_tool(
    cwd: &AbsolutePath,
    tool: &str,
) -> Result<Option<AbsolutePathBuf>, Error> {
    let Some(expected_type) = PackageManagerType::from_tool(tool) else {
        return Ok(None);
    };

    let resolution = package_manager::resolve_shim_for(cwd, expected_type).await?;
    let (version, hash) = match resolution {
        Some(resolution) => (resolution.version, resolution.hash),
        None if expected_type == PackageManagerType::Npm => return Ok(None),
        None => ("latest".into(), None),
    };

    let bin_name = expected_type.bin_name_for_tool(tool);
    let bin_path =
        ensure_package_manager_bin(cwd, expected_type, &version, hash.as_deref(), bin_name).await?;
    Ok(Some(bin_path))
}

/// Prepare the child PATH for a JS tool running on the selected Node.js.
///
/// `managed_version` is the version of a managed Node.js, or `None` when
/// `node_bin_dir` belongs to the system.
///
/// A system-first npm on PATH keeps its position, as in the shell. Neither the
/// npm bundled with a managed Node.js nor the npm that the project pins goes
/// before it.
///
/// `VP_ENV_FORBIDDEN=1` adds no directories: a resolved system directory may
/// be a canonical path missing from PATH, and adding it would reorder the
/// user's PATH. Children reach the system tools through the PATH entries
/// before the shims, where the shims fail under `VP_ENV_FORBIDDEN=1`.
/// Directories inherited from a parent stay as they are.
async fn prepare_js_child_path(
    cwd: &AbsolutePath,
    node_bin_dir: &AbsolutePath,
    managed_version: Option<&str>,
    mut env: ToolPathEnv,
) -> Result<ToolPathEnv, Error> {
    if vp_shared::EnvConfig::get().env_forbidden {
        return Ok(env);
    }
    // Look npm up before the bin directory of Node.js, and its bundled npm, is added.
    let system_npm = find_system_first_npm(&config::load_config().await?, env.path(), cwd);
    if system_npm.is_some()
        && let Some(version) = managed_version
    {
        let runtime =
            vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, version);
        keep_selected_node_first(&mut env, &runtime, system_npm.as_deref(), cwd)?;
        return Ok(env);
    }
    // System Node is already reachable; promoting its directory also promotes unrelated tools.
    let node_options = PrependOptions { dedupe_anywhere: managed_version.is_none() };
    env.prepend(node_bin_dir, &["node"], node_options)?;
    if system_npm.is_some() {
        return Ok(env);
    }
    if let Some(npm_path) = resolve_package_manager_tool(cwd, "npm").await? {
        if let Some(bin_dir) = npm_path.parent() {
            env.prepend(bin_dir, PackageManagerType::Npm.bin_names(), PrependOptions::default())?;
        }
    } else {
        // Bundled npm belongs to the selected runtime, not an ancestor's runtime.
        let tools: Vec<_> = PackageManagerType::Npm
            .bin_names()
            .iter()
            .copied()
            .filter(|tool| {
                let name = if cfg!(windows) { format!("{tool}.cmd") } else { (*tool).to_owned() };
                node_bin_dir.join(name).as_path().is_file()
            })
            .collect();
        env.prepend(node_bin_dir, &tools, node_options)?;
    }
    Ok(env)
}

/// Find the npm on `path` that keeps its position there: npm is system-first,
/// and the first npm on `path` is from outside Vite+.
///
/// It wins over the npm bundled with a managed Node.js and over the npm that
/// the project pins, whichever package manager the project selects. Call this
/// before the bin directory of a managed Node.js is added to `path`.
pub(crate) fn find_system_first_npm(
    config: &config::Config,
    path: &std::ffi::OsStr,
    cwd: &AbsolutePath,
) -> Option<AbsolutePathBuf> {
    if config.package_manager_shim_mode_for(PackageManagerType::Npm) != ShimMode::SystemFirst {
        return None;
    }
    find_system_tool_on_path_in("npm", path, cwd).filter(|path| is_outside_vite_plus(path))
}

/// Keep the `node` of `runtime` first on the child PATH.
///
/// The directory of a system package manager can also contain `node`. The bin
/// directory of `runtime` before it would replace the system npm too, so only
/// `node` goes first. The bin directory goes last, where its other tools, such
/// as Corepack and packages that npm installed there, stay available.
///
/// A `system_npm` that starts a fixed Node.js gets a launcher on PATH that runs
/// it on the selected `node`. Returns the directory of that launcher, for a
/// caller that starts npm by path.
pub(crate) fn keep_selected_node_first(
    child_env: &mut ToolPathEnv,
    runtime: &vp_js_runtime::JsRuntime,
    system_npm: Option<&AbsolutePath>,
    cwd: &AbsolutePath,
) -> Result<Option<AbsolutePathBuf>, Error> {
    let launcher_dir = system_npm.and_then(|npm| {
        npm_launcher::create(npm).unwrap_or_else(|error| {
            tracing::debug!("Failed to write a launcher for {npm:?}: {error}");
            None
        })
    });
    if let Some(dir) = &launcher_dir {
        // The launcher runs the system npm, so do not record npm as an injected tool.
        child_env.prepend(dir, &[], PrependOptions::default())?;
    }
    let bin_dir = runtime.get_bin_prefix();
    if vp_command::resolve_bin("node", Some(child_env.path()), cwd)
        .is_ok_and(|node| node.parent() == Some(bin_dir.as_absolute_path()))
    {
        // PATH stays the same; record `node` for the children.
        child_env.prepend(bin_dir, &["node"], PrependOptions { dedupe_anywhere: true })?;
        return Ok(launcher_dir);
    }
    let node_dir = runtime.create_binary_only_dir().unwrap_or_else(|error| {
        tracing::debug!("Failed to link the selected Node.js: {error}");
        bin_dir.clone()
    });
    child_env.prepend(node_dir, &["node"], PrependOptions::default())?;
    child_env.append(bin_dir)?;
    Ok(launcher_dir)
}

/// Whether `VP_ENV_FORBIDDEN=1` restricts `tool` to the system.
///
/// It restricts every core tool: Node.js and every package-manager family.
/// Package binaries are not restricted.
pub(crate) fn is_env_forbidden_tool(tool: &str) -> bool {
    vp_shared::EnvConfig::get().env_forbidden && is_core_shim_tool(tool)
}

/// Whether a managed executable selected by a parent process may be reused.
/// Nothing managed is reused under `VP_ENV_FORBIDDEN=1`.
fn reuses_inherited_tool(path: &AbsolutePath) -> bool {
    vp_command::is_managed_install(path.as_path()) && !vp_shared::EnvConfig::get().env_forbidden
}

/// Node.js, the tool, and the child PATH selected for a core shim.
struct CoreToolSelection {
    node_path: AbsolutePathBuf,
    tool_path: AbsolutePathBuf,
    /// Managed version resolution; `None` when Node.js comes from the system.
    resolution: Option<ResolveCacheEntry>,
    child_env: ToolPathEnv,
}

/// Select Node.js and `tool` for a core shim and prepare the child PATH.
///
/// The project in `project_dir` selects the package manager.
///
/// On failure, returns the user-facing messages, each printed with a `vp: `
/// prefix. This function never executes the tool, so it can be tested directly.
async fn select_core_tool(
    tool: &str,
    cwd: &AbsolutePathBuf,
    project_dir: &AbsolutePath,
    env: ToolPathEnv,
) -> Result<CoreToolSelection, Vec<String>> {
    // Ensure Node.js is installed and locate its binary for PATH preparation.
    // Package-manager shims can use their own declared version, but JS-based
    // package managers still need the Node.js runtime selected by its mode.
    // Under VP_ENV_FORBIDDEN=1, dispatch fails before reaching this function.
    let inherited_node = (PackageManagerType::from_tool(tool).is_some() && env.contains("node"))
        .then(|| find_system_tool("node"))
        .flatten();
    let node_is_inherited = inherited_node.is_some();
    // For `node`, dispatch already ran the system Node.js of the default `system`.
    let mut default_system_node = None;
    let system_node = if node_is_inherited {
        inherited_node
    } else if PackageManagerType::from_tool(tool).is_some() {
        let config = config::load_config()
            .await
            .map_err(|error| vec![format!("Failed to load Node.js shim mode: {error}")])?;
        if config.node_shim_mode == ShimMode::SystemFirst {
            find_system_tool("node")
        } else {
            default_system_node = config::find_default_system_node(&config, cwd)
                .await
                .map_err(|error| vec![error.to_string()])?;
            if default_system_node.is_some() {
                warn_ignored_version(cwd).await;
            }
            default_system_node.clone()
        }
    } else {
        None
    };
    let resolution = if system_node.is_none() {
        Some(resolve_with_cache(cwd).await.map_err(|error| {
            vec![
                format!("Failed to resolve Node version: {error}"),
                "Run 'vp env doctor' for diagnostics".to_string(),
            ]
        })?)
    } else {
        None
    };
    let mut node_path = if let Some(system_node) = system_node {
        system_node
    } else {
        let resolution = resolution.as_ref().expect("managed Node.js has no resolution");
        ensure_installed(&resolution.version).await.map_err(|error| {
            vec![format!("Failed to install Node {}: {error}", resolution.version)]
        })?
    };

    let uses_default_system_node = default_system_node.is_some()
        || (node_is_inherited && super::system_node::is_linked_on_path(env.path()));

    // Package managers use a matching project pin or their family-specific
    // fallback. Node and bundled npm tools come from the selected Node.js runtime.
    let mut uses_bundled_tool = false;
    let tool_path = match resolve_package_manager_tool(project_dir, tool).await {
        Ok(Some(path)) => path,
        Ok(None) => {
            // The path of a default system Node.js is an executable, not the shim of a
            // manager. A nested call finds the link to it.
            let external_node = resolution.is_none()
                && default_system_node.is_none()
                && !super::system_node::is_link(&node_path);
            let (runtime_path, tool_path) = resolve_bundled_tool(node_path, tool, external_node)
                .map_err(|error| {
                    let mut lines = vec![format!("Tool '{tool}' not found: {error}")];
                    if uses_default_system_node {
                        lines.push(
                            "The system Node.js has no npm. Run 'vp env default npm@latest' to use a managed npm"
                                .to_string(),
                        );
                    }
                    lines
                })?;
            node_path = runtime_path;
            uses_bundled_tool = true;
            tool_path
        }
        Err(e) => return Err(vec![format!("Failed to resolve package manager for '{tool}': {e}")]),
    };

    // Prepare environment for recursive invocations. Keep the project Node.js
    // bin dir available for JS package-manager shims, and put a separately
    // installed PM bin dir first so nested invocations see the same PM version.
    let node_bin_dir = node_path.parent().expect("Node has no parent directory");
    let mut child_env = if node_is_inherited {
        // Adding a missing tool must retain the parent's Node and npm precedence.
        env
    } else if let Some(node) = &default_system_node {
        let mut env = env;
        super::system_node::prepend(&mut env, node)
            .map_err(|error| vec![format!("Failed to prepare child process PATH: {error}")])?;
        env
    } else {
        let managed_version = resolution.as_ref().map(|resolution| resolution.version.as_str());
        prepare_js_child_path(cwd, node_bin_dir, managed_version, env)
            .await
            .map_err(|error| vec![format!("Failed to prepare child process PATH: {error}")])?
    };
    // The npm of a system Node.js can be in a directory with unrelated tools, such as
    // `/usr/bin`. A nested npm goes through the shim, which finds it again.
    if !(uses_bundled_tool && uses_default_system_node)
        && let Some(kind) = PackageManagerType::from_tool(tool)
        && let Some(bin_dir) = tool_path.parent()
    {
        child_env
            .prepend(bin_dir, kind.bin_names(), PrependOptions::default())
            .map_err(|error| vec![format!("Failed to prepare package manager PATH: {error}")])?;
    }

    Ok(CoreToolSelection { node_path, tool_path, resolution, child_env })
}

/// Main shim dispatch entry point.
///
/// Called when the binary is invoked as a core shim or package binary.
/// The caller supplies the tool selections eligible for inheritance.
/// Returns an exit code to be used with std::process::exit.
pub async fn dispatch(tool: &str, args: &[String], env: ToolPathEnv) -> i32 {
    // Args can carry tokens or one-time passwords, so log only their count.
    tracing::debug!(tool, arg_count = args.len(), "dispatch");

    // Handle vpx — standalone command, doesn't need recursion/bypass/shim-mode checks
    if tool == "vpx" {
        let cwd = match current_dir() {
            Ok(path) => path,
            Err(e) => {
                eprintln!("vp: Failed to get current directory: {e}");
                return 1;
            }
        };
        return crate::commands::vpx::execute_vpx(args, &cwd).await;
    }

    // Handle vpr — standalone shorthand for `vp run`
    if tool == "vpr" {
        let cwd = match current_dir() {
            Ok(path) => path,
            Err(e) => {
                eprintln!("vp: Failed to get current directory: {e}");
                return 1;
            }
        };
        return crate::commands::vpr::execute_vpr(args, &cwd).await;
    }

    // Under VP_ENV_FORBIDDEN=1, a core shim neither searches PATH nor forwards,
    // even under VP_BYPASS, so a system tool that forwards back to it cannot loop.
    if let Some(error) = env_forbidden_shim_error(tool).await {
        eprintln!("vp: {error}");
        return 1;
    }

    if let Some(exit_code) = super::bypass::answer_query(tool, args) {
        return exit_code;
    }

    // Preserve an already selected managed executable, including direct calls to a shim from its children.
    // External manager shims must not be re-entered here: they may have fallen back to us.
    let inherited_tool =
        PackageManagerType::from_tool(tool).map_or(tool, |kind| kind.bin_name_for_tool(tool));
    if env.contains(inherited_tool)
        && let Some(path) = find_system_tool(inherited_tool)
        && reuses_inherited_tool(&path)
    {
        return exec::exec_tool(&path, args, env);
    }

    // Check bypass mode (explicit environment variable)
    if std::env::var(env_vars::VP_BYPASS).is_ok() {
        tracing::debug!("bypass mode enabled");
        return super::bypass::bypass_to_system(tool, args, env);
    }

    // Package binaries use their install-time Node.js version; core shims use
    // the project-resolved runtime below.
    if !is_core_shim_tool(tool) {
        return dispatch_package_binary(tool, args, env).await;
    }

    // Get current working directory
    let cwd = match current_dir() {
        Ok(path) => path,
        Err(e) => {
            eprintln!("vp: Failed to get current directory: {e}");
            return 1;
        }
    };

    // The selection below reports a config or a project file that is not valid.
    if tool == "node"
        && let Ok(config) = config::load_config().await
        && let Ok(true) = config::uses_system_default(&config, &cwd).await
        && let Some(exit_code) = super::system_node::run(args, &cwd, env.clone()).await
    {
        return exit_code;
    }

    // The flags of a pnpm command decide which pnpm version runs it, and
    // `--dir` names the project that declares the version. The child keeps the
    // directory and the arguments, so pnpm applies `--dir` itself.
    let line = vp_pm_cli::PnpmCommandLine::for_tool(tool, &cwd, args);
    let project_dir = line.target_dir().unwrap_or_else(|| cwd.clone());
    let selection =
        vp_pm_cli::with_pnpm_command_line(line, select_core_tool(tool, &cwd, &project_dir, env));
    let CoreToolSelection { node_path, tool_path, resolution, child_env } = match selection.await {
        Ok(selection) => selection,
        Err(messages) => {
            for message in messages {
                eprintln!("vp: {message}");
            }
            return 1;
        }
    };

    // Save original PATH before we modify it - needed for npm global install check.
    // Only captured for npm to avoid unnecessary work on node/npx hot path.
    let original_path = if tool == "npm" { std::env::var_os("PATH") } else { None };

    // Optional debug env vars
    if std::env::var(env_vars::VP_DEBUG_SHIM).is_ok() {
        if let Some(resolution) = resolution.as_ref() {
            set_active_node(&resolution.version, &resolution.source);
        } else if let Some(version) = read_node_version(&node_path) {
            set_active_node(&version, "system PATH");
        }
    }

    let tip = global_install_tip::find(tool, args);

    // For npm install/uninstall -g, use spawn+wait so we can post-check/cleanup binaries
    if tool == "npm" {
        if let Some(parsed) = parse_npm_global_install(args) {
            let exit_code = exec::spawn_tool(&tool_path, args, child_env.clone());
            if exit_code != 0 {
                return exit_code;
            }
            // A dry run changes no files in the npm prefix, so the links stay as they are.
            // When npm cannot report the setting, do not guess that the install was real.
            let Some(settings) = NpmInstallSettings::read(args, &tool_path, &child_env) else {
                let config = vp_shared::EnvConfig::get();
                output::note(&vt_str::format!(
                    "Could not read npm's dry-run setting, so links in {} were not changed.",
                    abbreviate_home_path(&config.dirs.bin, &config.user_home)
                ));
                return exit_code;
            };
            if !settings.dry_run {
                let node_dir = node_prefix_from_binary(&node_path);
                let node_version = resolution.as_ref().map_or_else(
                    || read_node_version(&node_path).unwrap_or_else(|| "unknown".into()),
                    |resolution| resolution.version.clone(),
                );
                let npm_prefix = resolve_npm_prefix(&parsed, &tool_path, &node_dir, &child_env);
                check_npm_global_install_result(
                    &parsed.packages,
                    original_path.as_deref(),
                    &npm_prefix,
                    &node_dir,
                    &node_version,
                );
                if let Some(tip) = tip
                    && !settings.quiet
                {
                    tip.print();
                }
            }
            return exit_code;
        }

        if let Some(parsed) = parse_npm_global_uninstall(args) {
            // Collect bin names before uninstall (package.json will be gone after)
            let node_dir = node_prefix_from_binary(&node_path);
            let npm_prefix = resolve_npm_prefix(&parsed, &tool_path, &node_dir, &child_env);
            let bin_names = collect_bin_names_from_npm(&parsed.packages, &npm_prefix, &node_dir);
            let exit_code = exec::spawn_tool(&tool_path, args, child_env);
            if exit_code == 0 {
                remove_npm_global_uninstall_links(&bin_names, &npm_prefix);
            }
            return exit_code;
        }
    }

    // Only a command that a user typed has a tip. All others use the exec below.
    if let Some(tip) = tip {
        let exit_code = exec::spawn_tool(&tool_path, args, child_env.clone());
        // npm gets here without link checks, for example to install from a URL.
        if exit_code == 0
            && (tool != "npm"
                || NpmInstallSettings::read(args, &tool_path, &child_env)
                    .is_some_and(|settings| !settings.dry_run && !settings.quiet))
        {
            tip.print();
        }
        return exit_code;
    }

    // Execute the tool (normal path — exec replaces process on Unix)
    exec::exec_tool(&tool_path, args, child_env)
}

fn node_prefix_from_binary(node_path: &AbsolutePath) -> AbsolutePathBuf {
    #[cfg(windows)]
    let prefix = node_path.parent();
    #[cfg(not(windows))]
    let prefix = node_path.parent().and_then(AbsolutePath::parent);
    prefix.expect("Node.js has no installation prefix").to_absolute_path_buf()
}

/// Tell the tool which Node.js it runs on. Call it only before the shim runs the tool.
pub(super) fn set_active_node(version: &str, source: &str) {
    // SAFETY: Setting env vars at this point before exec is safe
    unsafe {
        std::env::set_var(env_vars::VP_ACTIVE_NODE, version);
        std::env::set_var(env_vars::VP_RESOLVE_SOURCE, source);
    }
}

fn read_node_version(node_path: &AbsolutePath) -> Option<String> {
    let output = std::process::Command::new(node_path.as_path()).arg("--version").output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().trim_start_matches('v').to_string())
}

/// Dispatch a package binary shim.
///
/// Finds the package that provides this binary and executes it with the
/// Node.js version that was used to install the package.
async fn dispatch_package_binary(tool: &str, args: &[String], env: ToolPathEnv) -> i32 {
    // Find which package provides this binary
    let package_metadata = match find_package_for_binary(tool).await {
        Ok(Some(metadata)) => metadata,
        Ok(None) => {
            eprintln!("vp: Binary '{tool}' not found in any installed package");
            eprintln!("vp: Run 'vp install -g <package>' to install");
            return 1;
        }
        Err(e) => {
            eprintln!("vp: Failed to find package for '{tool}': {e}");
            return 1;
        }
    };

    let (program, mut full_args, child_env) = match package_binary_invocation(
        &package_metadata,
        tool,
        &package_metadata.platform.node,
        env,
    )
    .await
    {
        Ok(invocation) => invocation,
        Err(e) => {
            eprintln!("vp: {e}");
            return 1;
        }
    };
    // Native binaries have no leading args; exec with the caller's slice
    // instead of cloning every argument.
    if full_args.is_empty() {
        return exec::exec_tool(&program, args, child_env);
    }
    full_args.extend(args.iter().cloned());
    exec::exec_tool(&program, &full_args, child_env)
}

/// Resolve how to invoke a package binary installed via `vp install -g` with
/// the given Node.js version: ensures the runtime is present, prepends its bin
/// directory to PATH for child processes, and returns the program plus leading
/// arguments (JS binaries run through node).
pub(crate) async fn package_binary_invocation(
    metadata: &PackageMetadata,
    tool: &str,
    node_version: &str,
    mut env: ToolPathEnv,
) -> Result<(AbsolutePathBuf, Vec<String>, ToolPathEnv), String> {
    let node_path = match resolve_env_forbidden_tool("node") {
        Some(node) => node.map_err(|e| e.to_string())?,
        None => ensure_installed(node_version)
            .await
            .map_err(|e| format!("Failed to install Node {node_version}: {e}"))?,
    };

    // Locate the actual binary in the package directory
    let binary_path = locate_package_binary(metadata, tool)
        .map_err(|e| format!("Binary '{tool}' not found: {e}"))?;

    // Prepare environment for recursive invocations
    let node_bin_dir =
        node_path.parent().ok_or_else(|| "Node has no parent directory".to_string())?;
    let child_env = if let Ok(cwd) = current_dir() {
        prepare_js_child_path(&cwd, node_bin_dir, Some(node_version), env)
            .await
            .map_err(|error| error.to_string())?
    } else {
        // As in `prepare_js_child_path`, VP_ENV_FORBIDDEN adds no directories.
        if !vp_shared::EnvConfig::get().env_forbidden {
            env.prepend(node_bin_dir, &["node"], PrependOptions::default())
                .map_err(|error| error.to_string())?;
        }
        env
    };

    // JS binaries (determined at install time and stored in metadata) run
    // through node; native executables run directly.
    if metadata.is_js_binary(tool) {
        let pre_args = vec![binary_path.as_path().display().to_string()];
        Ok((node_path, pre_args, child_env))
    } else {
        Ok((binary_path, Vec::new(), child_env))
    }
}

/// Find the package that provides a given binary.
///
/// Uses BinConfig for deterministic O(1) lookup instead of scanning all packages.
pub(crate) async fn find_package_for_binary(
    binary_name: &str,
) -> Result<Option<PackageMetadata>, String> {
    // Use BinConfig for deterministic lookup
    if let Some(bin_config) = BinConfig::load(binary_name).await.map_err(|e| format!("{e}"))? {
        return PackageMetadata::load(&bin_config.package).await.map_err(|e| format!("{e}"));
    }

    // Binary not installed
    Ok(None)
}

/// Locate a binary within a package's installation directory.
pub(crate) fn locate_package_binary(
    metadata: &PackageMetadata,
    binary_name: &str,
) -> Result<AbsolutePathBuf, String> {
    let package_dir = metadata.installation_dir().map_err(|e| format!("{e}"))?;
    let package_name = &metadata.name;

    // The binary is referenced in package.json's bin field
    // npm uses different layouts: Unix=lib/node_modules, Windows=node_modules
    let node_modules_dir = config::get_node_modules_dir(&package_dir, package_name);
    let package_json_path = node_modules_dir.join("package.json");

    if !package_json_path.as_path().exists() {
        return Err(format!("Package {} not found", package_name));
    }

    // Read package.json to find the binary path
    let content = std::fs::read_to_string(package_json_path.as_path())
        .map_err(|e| format!("Failed to read package.json: {e}"))?;
    let package_json: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("Failed to parse package.json: {e}"))?;

    let bin = extract_binaries(&package_json, &node_modules_dir)
        .into_iter()
        .find(|bin| bin.name == binary_name)
        .ok_or_else(|| format!("Binary {} not found in package", binary_name))?;
    let binary_path = node_modules_dir.join(&bin.path);

    if !binary_path.as_path().exists() {
        return Err(format!(
            "Binary {} not found at {}",
            binary_name,
            binary_path.as_path().display()
        ));
    }

    Ok(binary_path)
}

/// The error for the shim of `tool` under `VP_ENV_FORBIDDEN=1`, which never
/// searches PATH.
///
/// The shell's PATH lookup reached the shim, so no system tool comes before
/// it. Managed `config.json` places the shims first on PATH, so `vp env off`
/// moves them after the system tools. An unrestricted tool gets `None`.
async fn env_forbidden_shim_error(tool: &str) -> Option<Error> {
    if !is_env_forbidden_tool(tool) {
        return None;
    }
    let kind = PackageManagerType::from_tool(tool);
    let bin = kind.map_or(tool, |kind| kind.bin_name_for_tool(tool));
    // An unreadable config.json cannot show that the shims come first.
    let shims_first = config::load_config()
        .await
        .is_ok_and(|config| config.shim_mode_for_tool(tool) == config::ShimMode::Managed);
    Some(if shims_first {
        system_tool_behind_shim(bin)
    } else {
        Error::SystemToolNotFound { tool: bin.into() }
    })
}

/// Resolve version with caching.
pub(crate) async fn resolve_with_cache(cwd: &AbsolutePathBuf) -> Result<ResolveCacheEntry, String> {
    // Fast-path: a session override from `vp env use` skips the cache entirely.
    if let Some(session) = config::resolve_session_version().await.map_err(|e| e.to_string())? {
        return Ok(ResolveCacheEntry {
            version: session.version,
            project_version_spec: None,
            source: session.source.to_string(),
            project_root: None,
            resolved_at: cache::now_timestamp(),
            version_file_mtime: 0,
            source_path: session.source_path.map(|path| path.as_path().display().to_string()),
            is_range: false,
        });
    }

    // Load cache
    let cache_path = cache::get_cache_path();
    let mut cache = cache_path.as_ref().map(|p| ResolveCache::load(p)).unwrap_or_default();

    // Check cache hit
    if let Some(entry) = cache.get(cwd).cloned()
        && cached_project_source_still_current(cwd, &entry).await?
    {
        tracing::debug!(
            "Cache hit for {}: {} (from {})",
            cwd.as_path().display(),
            entry.version,
            entry.source
        );
        return Ok(entry);
    }

    // Cache miss - resolve version
    let resolution = config::resolve_version_from_files(cwd).await.map_err(|e| format!("{e}"))?;

    // Create cache entry
    let mtime = resolution.source_path.as_ref().and_then(|p| cache::get_file_mtime(p)).unwrap_or(0);

    let entry = ResolveCacheEntry {
        version: resolution.version.clone(),
        project_version_spec: resolution.project_version_spec,
        source: resolution.source.clone(),
        project_root: resolution
            .project_root
            .as_ref()
            .map(|p: &AbsolutePathBuf| p.as_path().display().to_string()),
        resolved_at: cache::now_timestamp(),
        version_file_mtime: mtime,
        source_path: resolution
            .source_path
            .as_ref()
            .map(|p: &AbsolutePathBuf| p.as_path().display().to_string()),
        is_range: resolution.is_range,
    };

    // Save to cache
    cache.insert(cwd, entry.clone());
    if let Some(ref path) = cache_path {
        cache.save(path);
    }

    Ok(entry)
}

/// Warn about an invalid version in the project files, which the default `system`
/// ignores.
///
/// The output of a tool must stay as it is, so the shims warn at most once an hour,
/// as [`resolve_with_cache`] does for a managed version.
pub(super) async fn warn_ignored_version(cwd: &AbsolutePath) {
    // The shim that asks the question warns. It does not show the output of this run.
    if super::bypass::is_question() {
        return;
    }
    let project = super::system_node::project_directory(cwd);
    let Ok(Some(ignored)) = vp_js_runtime::resolve_node_version(project, true).await else {
        return;
    };
    let (Some(file), Some(cache_path)) = (ignored.source_path, cache::get_cache_path()) else {
        return;
    };
    // The other keys are directories, so no version resolution finds this entry.
    let mut cache = ResolveCache::load(&cache_path);
    if cache.get(&file).is_some()
        || config::resolve_project_version_source(project, true).await.is_err()
    {
        return;
    }
    let entry = ResolveCacheEntry {
        version: ignored.version.to_string(),
        project_version_spec: None,
        source: ignored.source.to_string(),
        project_root: None,
        resolved_at: cache::now_timestamp(),
        version_file_mtime: cache::get_file_mtime(&file).unwrap_or(0),
        source_path: Some(file.as_path().display().to_string()),
        // The entry expires after an hour.
        is_range: true,
    };
    cache.insert(&file, entry);
    cache.save(&cache_path);
}

async fn cached_project_source_still_current(
    cwd: &AbsolutePathBuf,
    entry: &ResolveCacheEntry,
) -> Result<bool, String> {
    let Some(current) =
        config::resolve_project_version_source(config::pin_directory(cwd).await, false)
            .await
            .map_err(|e| format!("{e}"))?
    else {
        return Ok(!matches!(
            entry.source.as_str(),
            ".node-version" | "devEngines.runtime" | "engines.node" | ".nvmrc"
        ));
    };

    let current_source_path = current.source_path.as_path().display().to_string();
    let same_source = entry.source == current.source.as_str()
        && entry.source_path.as_deref() == Some(current_source_path.as_str())
        && entry.project_version_spec.as_deref() == Some(current.version.as_str());
    if same_source && entry.is_range && !NodeProvider::is_version_alias(&current.version) {
        let installed = NodeProvider::new().find_cached_version_offline(&current.version).await;
        return Ok(installed.as_deref() == Some(entry.version.as_str()));
    }
    Ok(same_source)
}

/// Ensure Node.js is installed.
///
/// Fails under `VP_ENV_FORBIDDEN=1`, even for a cached version. Callers that
/// support it select the system Node.js before reaching this function.
pub(crate) async fn ensure_installed(version: &str) -> Result<AbsolutePathBuf, String> {
    vp_js_runtime::ensure_managed_node_allowed().map_err(|error| error.to_string())?;
    let binary_path =
        vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, version)
            .get_binary_path();

    // Check if already installed
    if binary_path.as_path().exists() {
        return Ok(binary_path);
    }

    // Download the runtime
    vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, version)
        .await
        .map_err(|e| format!("{e}"))?;

    if !binary_path.as_path().exists() {
        return Err(format!("Node not found at {}", binary_path.as_path().display()));
    }
    Ok(binary_path)
}

/// Resolve the runtime and its bundled tool, including Node launched through external shims.
pub(crate) fn resolve_bundled_tool(
    mut node_path: AbsolutePathBuf,
    tool: &str,
    external_node: bool,
) -> Result<(AbsolutePathBuf, AbsolutePathBuf), String> {
    if tool == "node" {
        return Ok((node_path.clone(), node_path));
    }
    if external_node {
        node_path = resolve_external_node_executable(node_path)?;
    }
    // The resolved directory enters PATH and must also work with Windows .cmd scripts.
    let node_path = dunce::canonicalize(node_path).map_err(|error| error.to_string())?;
    let node_path = AbsolutePathBuf::new(node_path).expect("canonical Node path must be absolute");
    let bin_dir = node_path.parent().ok_or_else(|| "Node has no bin directory".to_string())?;

    #[cfg(windows)]
    let tool_path = bin_dir.join(format!("{tool}.cmd"));

    #[cfg(not(windows))]
    let tool_path = bin_dir.join(tool);

    if !tool_path.as_path().exists() {
        return Err(format!("Tool '{}' not found at {}", tool, tool_path.as_path().display()));
    }

    Ok((node_path, tool_path))
}

/// Query external shims for the Node executable they actually select.
pub(crate) fn resolve_external_node_executable(
    node_path: AbsolutePathBuf,
) -> Result<AbsolutePathBuf, String> {
    // A version-manager shim may resolve to the manager binary rather than Node.
    let output = std::process::Command::new(node_path.as_path())
        .args(["-p", "process.execPath"])
        // User preloads belong to the actual command, not this runtime probe.
        .env_remove("NODE_OPTIONS")
        .output()
        .map_err(|error| format!("Failed to query Node executable: {error}"))?;
    if !output.status.success() {
        return Err(format!("Failed to query Node executable: {}", output.status));
    }
    let executable = String::from_utf8(output.stdout).map_err(|error| error.to_string())?;
    let executable = AbsolutePathBuf::new(executable.trim().into())
        .ok_or_else(|| format!("Invalid Node executable path: {}", executable.trim()))?;
    // Callers look for bundled tools beside the executable.
    Ok(vp_js_runtime::resolve_binary_only_link(vp_js_runtime::JsRuntimeType::Node, executable))
}

/// Locate `tool` among the system tools on PATH, or return `None` to select
/// managed resolution.
///
/// - Under `VP_ENV_FORBIDDEN=1`, a core tool is returned only when the first
///   PATH match is a system tool, even under `VP_BYPASS`.
/// - Otherwise `VP_BYPASS` searches past the Vite+ shims.
/// - Otherwise the first PATH match is returned unless it is a Vite+ shim; a
///   managed install there is a parent's selection, which system-first reuses.
pub(crate) fn find_system_tool(tool: &str) -> Option<AbsolutePathBuf> {
    let cwd = current_dir().ok()?;
    find_system_tool_in(tool, &cwd)
}

/// Like [`find_system_tool`], but only for a tool outside Vite+.
///
/// Call it before Vite+ adds a Node.js bin directory to PATH. A managed install
/// first on PATH can belong to another managed Node.js, and reusing it would
/// move that runtime ahead of the selected one. Look such a tool up again after
/// the change, as before.
pub(crate) fn find_tool_outside_vite_plus(tool: &str) -> Option<AbsolutePathBuf> {
    find_system_tool(tool).filter(|path| is_outside_vite_plus(path))
}

pub(super) fn is_outside_vite_plus(path: &AbsolutePath) -> bool {
    !vp_command::is_managed_install(path.as_path())
        && !vp_command::is_global_package(path.as_path())
}

/// Like [`find_system_tool`], but searches `path` instead of the process PATH.
///
/// Use it to select a tool as a child PATH would, without changing the process PATH.
pub(crate) fn find_system_tool_on_path(
    tool: &str,
    path: &std::ffi::OsStr,
) -> Option<AbsolutePathBuf> {
    let cwd = current_dir().ok()?;
    find_system_tool_on_path_in(tool, path, &cwd)
}

/// `cwd` only resolves relative PATH entries; it is a parameter so tests can
/// exercise them without mutating the process-wide working directory.
fn find_system_tool_in(tool: &str, cwd: &AbsolutePath) -> Option<AbsolutePathBuf> {
    find_system_tool_on_path_in(tool, &std::env::var_os("PATH")?, cwd)
}

fn find_system_tool_on_path_in(
    tool: &str,
    path: &std::ffi::OsStr,
    cwd: &AbsolutePath,
) -> Option<AbsolutePathBuf> {
    // Restricted tools must use the first system match. Bypass cannot skip a shim.
    let forbidden = is_env_forbidden_tool(tool);
    if !forbidden && std::env::var_os(env_vars::VP_BYPASS).is_some() {
        return find_external_tool_on_path_in(tool, path, cwd);
    }
    match first_path_match_in(tool, path, cwd) {
        FirstPathMatch::System(path) => Some(path),
        FirstPathMatch::VpOwned(path) if !forbidden => Some(path),
        FirstPathMatch::VpOwned(_) | FirstPathMatch::ViteShim(_) | FirstPathMatch::NotFound => None,
    }
}

/// Classify the first match of `tool` on the process PATH.
fn first_path_match(tool: &str, cwd: &AbsolutePath) -> FirstPathMatch {
    let Some(path) = std::env::var_os("PATH") else {
        return FirstPathMatch::NotFound;
    };
    first_path_match_in(tool, &path, cwd)
}

/// Classify the first match of `tool` on `path`.
fn first_path_match_in(tool: &str, path: &std::ffi::OsStr, cwd: &AbsolutePath) -> FirstPathMatch {
    let self_real = std::env::current_exe().ok().and_then(|exe| exe.canonicalize().ok());
    vp_command::classify_first_path_match(tool, path, self_real.as_deref(), cwd)
}

/// Under `VP_ENV_FORBIDDEN=1`, fail when the first `node` on the child PATH is
/// a Vite+ managed install.
///
/// Checking the selected executable is not enough: a `#!/usr/bin/env node`
/// shebang and the scripts a tool runs resolve `node` from the child PATH, so a
/// system tool would still run on a managed runtime that a parent left first
/// there. The check applies to native tools too, since their scripts can run
/// `node`. PATH is not reordered. The shim of this installation there fails on
/// its own under `VP_ENV_FORBIDDEN=1`, and without `node` nothing managed runs.
/// Shims and managed installs of other installations are outside this guarantee.
pub(crate) fn ensure_env_forbidden_child_node(env: &ToolPathEnv) -> Result<(), Error> {
    if !vp_shared::EnvConfig::get().env_forbidden {
        return Ok(());
    }
    let cwd = current_dir()?;
    match first_path_match_in("node", env.path(), &cwd) {
        FirstPathMatch::VpOwned(path) => Err(Error::SystemToolManagedInstall {
            tool: "node".into(),
            path: path.as_path().display().to_string().into(),
        }),
        FirstPathMatch::System(_) | FirstPathMatch::ViteShim(_) | FirstPathMatch::NotFound => {
            Ok(())
        }
    }
}

/// Under `VP_ENV_FORBIDDEN=1`, fail when `path`, a tool found on PATH, lies in
/// a Vite+ managed runtime or package manager, such as the `corepack` bundled
/// with a managed Node.js that a parent left on PATH.
pub(crate) fn ensure_env_forbidden_not_managed(
    tool: &str,
    path: &AbsolutePath,
) -> Result<(), Error> {
    if vp_shared::EnvConfig::get().env_forbidden && vp_command::is_managed_install(path.as_path()) {
        return Err(Error::SystemToolManagedInstall {
            tool: tool.into(),
            path: path.as_path().display().to_string().into(),
        });
    }
    Ok(())
}

/// Locate `tool` when `VP_ENV_FORBIDDEN=1` restricts it to the system, or
/// return `None` when it is not restricted.
///
/// The tool is the first PATH match, which must be a system tool. A Vite+
/// shim or managed install there fails instead of searching further. Short
/// aliases (`pn`, `pnx`) map to the binaries the family installs.
pub(crate) fn resolve_env_forbidden_tool(tool: &str) -> Option<Result<AbsolutePathBuf, Error>> {
    if !is_env_forbidden_tool(tool) {
        return None;
    }
    let tool =
        PackageManagerType::from_tool(tool).map_or(tool, |kind| kind.bin_name_for_tool(tool));
    let cwd = match current_dir() {
        Ok(cwd) => cwd,
        Err(error) => return Some(Err(error.into())),
    };
    Some(match first_path_match(tool, &cwd) {
        FirstPathMatch::System(path) => Ok(path),
        // The shims of this installation come first; `vp env off` moves them.
        FirstPathMatch::ViteShim(shim)
            if shim.parent().is_some_and(|dir| {
                dir.as_path() == vp_shared::EnvConfig::get().dirs.bin.as_path()
            }) =>
        {
            Err(system_tool_behind_shim(tool))
        }
        FirstPathMatch::ViteShim(_) | FirstPathMatch::NotFound => {
            Err(Error::SystemToolNotFound { tool: tool.into() })
        }
        FirstPathMatch::VpOwned(path) => Err(Error::SystemToolManagedInstall {
            tool: tool.into(),
            path: path.as_path().display().to_string().into(),
        }),
    })
}

/// The error for restricted `tool` behind the shims of this installation;
/// `tool` is the binary name, not an alias.
fn system_tool_behind_shim(tool: &str) -> Error {
    let component = PackageManagerType::from_tool(tool)
        .map_or_else(|| "node".into(), |kind| kind.to_string().into());
    Error::SystemToolBehindShim { tool: tool.into(), component }
}

/// Explicit bypass skips Vite+ installations and the directories listed by the caller.
#[cfg(test)]
fn find_external_tool_in(tool: &str, cwd: &AbsolutePath) -> Option<AbsolutePathBuf> {
    find_external_tool_on_path_in(tool, &std::env::var_os("PATH")?, cwd)
}

/// Like `find_external_tool_in`, but searches `path` instead of the process PATH.
fn find_external_tool_on_path_in(
    tool: &str,
    path: &std::ffi::OsStr,
    cwd: &AbsolutePath,
) -> Option<AbsolutePathBuf> {
    external_tool_finder(tool, cwd)(path)
}

/// Create a function that searches a PATH for `find_external_tool_on_path_in`. It
/// reads the environment once, so one function can search many paths.
pub(super) fn external_tool_finder(
    tool: &str,
    cwd: &AbsolutePath,
) -> impl Fn(&std::ffi::OsStr) -> Option<AbsolutePathBuf> {
    // Bypass requires a process PATH even when inspecting a simulated child PATH.
    let has_path = std::env::var_os("PATH").is_some();
    let bypass: Vec<_> = std::env::var_os(env_vars::VP_BYPASS)
        .map(|value| std::env::split_paths(&value).collect())
        .unwrap_or_default();
    let self_exe = std::env::current_exe().ok().and_then(|exe| exe.canonicalize().ok());
    move |path| {
        if !has_path {
            return None;
        }
        let query =
            vp_command::ExternalToolQuery { path, bypass: &bypass, self_exe: self_exe.as_deref() };
        vp_command::find_external_tool(tool, &query, cwd)
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, io::Write};

    use tempfile::TempDir;
    use vp_shared::EnvConfig;

    use super::*;

    /// Create a fake executable file in the given directory.
    #[cfg(unix)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(windows)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        let path = dir.join(format!("{name}.exe"));
        std::fs::write(&path, "fake").unwrap();
        path
    }

    fn cache_entry(source: &str, source_path: Option<&AbsolutePathBuf>) -> ResolveCacheEntry {
        ResolveCacheEntry {
            version: "24.18.0".to_string(),
            project_version_spec: None,
            source: source.to_string(),
            project_root: None,
            resolved_at: cache::now_timestamp(),
            version_file_mtime: 0,
            source_path: source_path.map(|p| p.as_path().display().to_string()),
            is_range: false,
        }
    }

    #[tokio::test]
    async fn test_hash_pinned_modern_yarn_rejects_mismatched_download() {
        use httpmock::prelude::*;

        let temp = TempDir::new().unwrap();
        let vp_home = AbsolutePathBuf::new(temp.path().join("vp-home")).unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().join("project")).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();

        let expected_hash = format!("sha512.{}", "0".repeat(128));
        std::fs::write(
            cwd.join("package.json"),
            format!(r#"{{"packageManager":"yarn@4.17.1+{expected_hash}"}}"#),
        )
        .unwrap();

        // A Yarn 2+ pin covers the CLI binary, verified when it is downloaded. Serve
        // the `@yarnpkg/cli-dist` tarball from a local registry so the check runs
        // offline; its CLI bytes cannot match the all-zeros pin, so the download must
        // be rejected and the error must reach the shim caller.
        let server = MockServer::start();
        let tarball = cli_dist_tgz(b"console.log('yarn');\n");
        server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/-/cli-dist-4.17.1.tgz");
            then.status(200).body(tarball);
        });
        let registry = server.base_url();

        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.as_path().as_os_str()),
                (env_vars::VP_PM_REGISTRY, std::ffi::OsStr::new(&registry)),
            ],
            |_| async {
                let result = resolve_package_manager_tool(&cwd, "yarn").await;
                assert!(
                    matches!(
                        result,
                        Err(Error::Install(vp_error::Error::PackageManagerHashMismatch { .. }))
                    ),
                    "the global Yarn shim must reject a pinned download whose CLI fails the pin: {result:?}"
                );
            },
        )
        .await;
    }

    /// Build an `@yarnpkg/cli-dist` style gzip tarball holding `package/bin/yarn.js`.
    fn cli_dist_tgz(yarn_js: &[u8]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(yarn_js.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append_data(&mut header, "package/bin/yarn.js", std::io::Cursor::new(yarn_js))
            .unwrap();
        let tar_data = builder.into_inner().unwrap();
        let mut gz = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz, flate2::Compression::default());
            std::io::Write::write_all(&mut encoder, &tar_data).unwrap();
            encoder.finish().unwrap();
        }
        gz
    }

    #[tokio::test]
    async fn test_resolve_with_cache_bypasses_stale_lts_after_dev_engines_is_added() {
        let temp = TempDir::new().unwrap();
        let vp_home = AbsolutePathBuf::new(temp.path().join("vp-home")).unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().join("project")).unwrap();
        std::fs::create_dir(&cwd).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, vp_home.as_path())],
            |_| async {
                let mut cache = ResolveCache::default();
                cache.insert(&cwd, cache_entry("lts", None));
                cache.save(&cache::get_cache_path().unwrap());

                std::fs::write(
                    cwd.join("package.json"),
                    r#"{"devEngines":{"runtime":{"name":"node","version":"22.22.0"}}}"#,
                )
                .unwrap();

                let resolved = resolve_with_cache(&cwd).await.unwrap();

                assert_eq!(resolved.version, "22.22.0");
                assert_eq!(resolved.source, "devEngines.runtime");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_cache_after_same_mtime_exact_spec_change() {
        EnvConfig::scoped_async(|_| {
            assert_cache_refreshes_after_version_file_rewrite(
                "22.23.0", "24.23.0", "22.23.0", "24.23.0",
            )
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_cache_after_same_mtime_range_spec_change() {
        let vp_home = TempDir::new().unwrap();
        config::with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || {
            assert_cache_refreshes_after_version_file_rewrite(
                "^22.0.0", "^24.0.0", "22.21.0", "24.11.0",
            )
        })
        .await;
    }

    async fn assert_cache_refreshes_after_version_file_rewrite(
        initial_spec: &str,
        updated_spec: &str,
        initial_version: &str,
        updated_version: &str,
    ) {
        // `vp env use` exports `VP_NODE_VERSION`, and a session version skips the project cache.
        EnvConfig::with_vars_async([(env_vars::VP_NODE_VERSION, None::<&str>)], |_| async move {
            let temp = TempDir::new().unwrap();
            let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
            let version_file = cwd.join(".node-version");
            fs::write(&version_file, initial_spec).unwrap();
            let mtime = fs::metadata(&version_file).unwrap().modified().unwrap();
            assert_eq!(resolve_with_cache(&cwd).await.unwrap().version, initial_version);

            let mut file = fs::File::create(&version_file).unwrap();
            file.write_all(updated_spec.as_bytes()).unwrap();
            file.set_times(fs::FileTimes::new().set_modified(mtime)).unwrap();
            drop(file);

            let cache = ResolveCache::load(&cache::get_cache_path().unwrap());
            assert_eq!(cache.get(&cwd).unwrap().version, initial_version);
            assert_eq!(resolve_with_cache(&cwd).await.unwrap().version, updated_version);
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_with_cache_resolves_partial_env_version() {
        let temp = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().join("project")).unwrap();
        std::fs::create_dir(&cwd).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp.path().join("vp-home").as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22")),
            ],
            |_| async {
                let resolved = resolve_with_cache(&cwd).await.unwrap();

                assert!(resolved.version.starts_with("22."));
                assert!(vp_js_runtime::NodeProvider::is_exact_version(&resolved.version));
                assert_eq!(resolved.source, config::VERSION_ENV_VAR);
            },
        )
        .await;
    }

    #[test]
    fn test_find_external_tool_works_without_bypass() {
        let temp = TempDir::new().unwrap();
        let dir = temp.path().join("bin_a");
        std::fs::create_dir_all(&dir).unwrap();
        create_fake_executable(&dir, "mytesttool");
        temp_env::with_vars([("PATH", Some(dir.as_os_str())), (env_vars::VP_BYPASS, None)], || {
            let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
            assert!(result.is_some(), "Should find tool when no bypass is set");
            assert!(result.unwrap().as_path().starts_with(&dir));
        });
    }

    #[test]
    fn test_find_external_tool_skips_other_installation_trampolines() {
        let temp = TempDir::new().unwrap();
        let dirs = ["install_a", "install_b", "real"].map(|name| temp.path().join(name));
        for (index, dir) in dirs.iter().enumerate() {
            std::fs::create_dir_all(dir).unwrap();
            let exe = create_fake_executable(dir, "node");
            if index < 2 {
                std::fs::write(
                    exe.with_extension(vp_shared::SHIM_POINTER_EXTENSION),
                    format!(
                        "{}\nlayout=single-root\ndata={}\n",
                        vp_shared::SHIM_POINTER_HEADER,
                        dir.display()
                    ),
                )
                .unwrap();
            }
        }
        let path = std::env::join_paths(&dirs).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || {
                assert!(
                    find_external_tool_in("node", &current_dir().unwrap())
                        .unwrap()
                        .as_path()
                        .starts_with(&dirs[2])
                );
            },
        );
        let path = std::env::join_paths(&dirs[..2]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || assert!(find_external_tool_in("node", &current_dir().unwrap()).is_none()),
        );
    }

    #[test]
    #[cfg(unix)]
    fn test_find_external_tool_distinguishes_vp_from_shared_manager_shims() {
        let temp = TempDir::new().unwrap();
        let dirs = ["install", "aliases", "real"].map(|name| temp.path().join(name));
        for dir in &dirs {
            std::fs::create_dir_all(dir).unwrap();
        }
        let vp = create_fake_executable(&dirs[0], "vp");
        std::os::unix::fs::symlink(&vp, dirs[1].join("node")).unwrap();
        create_fake_executable(&dirs[2], "node");
        let path = std::env::join_paths([&dirs[1], &dirs[2]]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || {
                assert!(
                    find_external_tool_in("node", &current_dir().unwrap())
                        .unwrap()
                        .as_path()
                        .starts_with(&dirs[2])
                )
            },
        );

        let manager = create_fake_executable(&dirs[0], "tool-manager");
        std::fs::remove_file(&vp).unwrap();
        std::os::unix::fs::symlink(&manager, &vp).unwrap();
        std::os::unix::fs::symlink(&manager, dirs[0].join("node")).unwrap();
        let path = std::env::join_paths([&dirs[0], &dirs[2]]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || {
                assert_eq!(
                    find_external_tool_in("node", &current_dir().unwrap()).unwrap().as_path(),
                    dirs[0].join("node")
                )
            },
        );
    }

    #[test]
    fn test_find_external_tool_skips_single_bypass_path() {
        let temp = TempDir::new().unwrap();
        let dir_a = temp.path().join("bin_a");
        let dir_b = temp.path().join("bin_b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        create_fake_executable(&dir_a, "mytesttool");
        create_fake_executable(&dir_b, "mytesttool");

        let path = std::env::join_paths([dir_a.as_path(), dir_b.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, Some(dir_a.as_os_str()))],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(result.is_some(), "Should find tool in non-bypassed directory");
                assert!(
                    result.unwrap().as_path().starts_with(&dir_b),
                    "Should find tool in dir_b, not dir_a"
                );
            },
        );
    }

    /// Set up `bin_a` holding a symlink to the running test binary (a
    /// stand-in for a vp shim) and `bin_b` holding a real fake executable,
    /// both providing `mytesttool`.
    #[cfg(unix)]
    fn setup_self_symlink_dirs(temp: &TempDir) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir_a = temp.path().join("bin_a");
        let dir_b = temp.path().join("bin_b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::os::unix::fs::symlink(std::env::current_exe().unwrap(), dir_a.join("mytesttool"))
            .unwrap();
        create_fake_executable(&dir_b, "mytesttool");
        (dir_a, dir_b)
    }

    /// A symlink to the running executable evades the directory filters (its
    /// directory differs from `current_exe().parent()`), exercising the
    /// canonicalize backstop: the self candidate must be skipped while the
    /// search continues to the real tool later in PATH.
    #[cfg(unix)]
    #[test]
    fn test_find_external_tool_skips_self_symlink_and_keeps_searching() {
        let temp = TempDir::new().unwrap();
        let (dir_a, dir_b) = setup_self_symlink_dirs(&temp);

        let path = std::env::join_paths([dir_a.as_path(), dir_b.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(result.is_some(), "Should skip the self symlink and keep searching");
                assert!(
                    result.unwrap().as_path().starts_with(&dir_b),
                    "Should find the real tool in dir_b, not the self symlink in dir_a"
                );
            },
        );
    }

    /// Same as above but with the self-symlink directory listed as a relative
    /// PATH entry (resolved against the injected cwd): dropping it requires
    /// comparing canonicalized directories, otherwise the retry loop gives up
    /// instead of reaching dir_b.
    #[cfg(unix)]
    #[test]
    fn test_find_external_tool_skips_self_symlink_in_relative_path_entry() {
        let temp = TempDir::new().unwrap();
        let (_dir_a, dir_b) = setup_self_symlink_dirs(&temp);

        let path = std::env::join_paths([std::path::Path::new("bin_a"), dir_b.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, None)],
            || {
                let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
                let result = find_external_tool_in("mytesttool", &cwd);
                assert!(
                    result.is_some(),
                    "Should skip the relative self-symlink entry and keep searching"
                );
                assert!(
                    result.unwrap().as_path().starts_with(&dir_b),
                    "Should find the real tool in dir_b, not the self symlink in relative bin_a"
                );
            },
        );
    }

    #[test]
    fn test_find_external_tool_filters_multiple_bypass_paths() {
        let temp = TempDir::new().unwrap();
        let dir_a = temp.path().join("bin_a");
        let dir_b = temp.path().join("bin_b");
        let dir_c = temp.path().join("bin_c");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::create_dir_all(&dir_c).unwrap();
        create_fake_executable(&dir_a, "mytesttool");
        create_fake_executable(&dir_b, "mytesttool");
        create_fake_executable(&dir_c, "mytesttool");

        let path =
            std::env::join_paths([dir_a.as_path(), dir_b.as_path(), dir_c.as_path()]).unwrap();
        let bypass = std::env::join_paths([dir_a.as_path(), dir_b.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, Some(bypass.as_os_str()))],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(result.is_some(), "Should find tool in dir_c");
                assert!(
                    result.unwrap().as_path().starts_with(&dir_c),
                    "Should find tool in dir_c since dir_a and dir_b are bypassed"
                );
            },
        );
    }

    #[test]
    fn test_find_external_tool_returns_none_when_all_paths_bypassed() {
        let temp = TempDir::new().unwrap();
        let dir_a = temp.path().join("bin_a");
        std::fs::create_dir_all(&dir_a).unwrap();
        create_fake_executable(&dir_a, "mytesttool");
        temp_env::with_vars(
            [("PATH", Some(dir_a.as_os_str())), (env_vars::VP_BYPASS, Some(dir_a.as_os_str()))],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(result.is_none(), "Should return None when all paths are bypassed");
            },
        );
    }

    /// Simulates the SystemFirst loop prevention: Installation A sets VP_BYPASS
    /// with its own bin dir, then Installation B (seeing VP_BYPASS) should filter
    /// both A's dir (from bypass) and its own dir (from get_bin_dir), finding the real tool
    /// in a third directory or returning None.
    #[test]
    fn test_find_external_tool_cumulative_bypass_prevents_loop() {
        let temp = TempDir::new().unwrap();
        let install_a_bin = temp.path().join("install_a_bin");
        let install_b_bin = temp.path().join("install_b_bin");
        let real_system_bin = temp.path().join("real_system");
        std::fs::create_dir_all(&install_a_bin).unwrap();
        std::fs::create_dir_all(&install_b_bin).unwrap();
        std::fs::create_dir_all(&real_system_bin).unwrap();
        create_fake_executable(&install_a_bin, "mytesttool");
        create_fake_executable(&install_b_bin, "mytesttool");
        create_fake_executable(&real_system_bin, "mytesttool");

        // PATH has all three dirs: install_a, install_b, real_system
        let path = std::env::join_paths([
            install_a_bin.as_path(),
            install_b_bin.as_path(),
            real_system_bin.as_path(),
        ])
        .unwrap();

        // Simulate: Installation A already set VP_BYPASS=<install_a_bin>
        // Installation B also needs to filter install_b_bin (via get_bin_dir),
        // but get_bin_dir returns the real vite-plus home. So we test by putting
        // install_b_bin in the bypass as well (simulating cumulative append).
        let bypass =
            std::env::join_paths([install_a_bin.as_path(), install_b_bin.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, Some(bypass.as_os_str()))],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(result.is_some(), "Should find tool in real_system directory");
                assert!(
                    result.unwrap().as_path().starts_with(&real_system_bin),
                    "Should find the real system tool, not any vite-plus installation"
                );
            },
        );
    }

    /// When both installations are bypassed and no real system tool exists, should return None.
    #[test]
    fn test_find_external_tool_returns_none_with_no_real_system_tool() {
        let temp = TempDir::new().unwrap();
        let install_a_bin = temp.path().join("install_a_bin");
        let install_b_bin = temp.path().join("install_b_bin");
        std::fs::create_dir_all(&install_a_bin).unwrap();
        std::fs::create_dir_all(&install_b_bin).unwrap();
        create_fake_executable(&install_a_bin, "mytesttool");
        create_fake_executable(&install_b_bin, "mytesttool");

        let path =
            std::env::join_paths([install_a_bin.as_path(), install_b_bin.as_path()]).unwrap();
        let bypass =
            std::env::join_paths([install_a_bin.as_path(), install_b_bin.as_path()]).unwrap();
        temp_env::with_vars(
            [("PATH", Some(path.as_os_str())), (env_vars::VP_BYPASS, Some(bypass.as_os_str()))],
            || {
                let result = find_external_tool_in("mytesttool", &current_dir().unwrap());
                assert!(
                    result.is_none(),
                    "Should return None when all dirs are bypassed and no real system tool exists"
                );
            },
        );
    }

    // --- parse_npm_global_install tests ---

    fn s(strs: &[&str]) -> Vec<String> {
        strs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn test_parse_npm_global_install_basic() {
        let result = parse_npm_global_install(&s(&["install", "-g", "typescript"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["typescript"]);
    }

    #[test]
    fn test_parse_npm_global_install_shorthand() {
        let result = parse_npm_global_install(&s(&["i", "-g", "typescript@5.0.0"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["typescript@5.0.0"]);
    }

    #[test]
    fn test_parse_npm_global_install_global_first() {
        let result = parse_npm_global_install(&s(&["-g", "install", "pkg1", "pkg2"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["pkg1", "pkg2"]);
    }

    #[test]
    fn test_parse_npm_global_install_long_global() {
        let result = parse_npm_global_install(&s(&["install", "--global", "@scope/pkg"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["@scope/pkg"]);
    }

    #[test]
    fn test_parse_npm_global_install_not_uninstall() {
        let result = parse_npm_global_install(&s(&["uninstall", "-g", "typescript"]));
        assert!(result.is_none(), "uninstall should not be detected");
    }

    #[test]
    fn test_parse_npm_global_install_no_global_flag() {
        let result = parse_npm_global_install(&s(&["install", "typescript"]));
        assert!(result.is_none(), "no -g flag should return None");
    }

    #[test]
    fn test_parse_npm_global_install_no_packages() {
        let result = parse_npm_global_install(&s(&["install", "-g"]));
        assert!(result.is_none(), "no packages should return None");
    }

    #[test]
    fn test_parse_npm_global_install_local_path() {
        // Local paths are supported (read package.json to resolve name)
        let result = parse_npm_global_install(&s(&["install", "-g", "./local"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["./local"]);
    }

    #[test]
    fn test_parse_npm_global_install_skip_registry() {
        let result =
            parse_npm_global_install(&s(&["install", "-g", "--registry", "https://x", "pkg"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["pkg"]);
    }

    #[test]
    fn test_parse_npm_global_install_not_run_subcommand() {
        let result = parse_npm_global_install(&s(&["run", "build", "-g"]));
        assert!(result.is_none(), "run is not an install subcommand");
    }

    #[test]
    fn test_parse_npm_global_install_git_url() {
        let result = parse_npm_global_install(&s(&["install", "-g", "git+https://repo"]));
        assert!(result.is_none(), "git+ URLs should be filtered");
    }

    #[test]
    fn test_parse_npm_global_install_url() {
        let result =
            parse_npm_global_install(&s(&["install", "-g", "https://example.com/pkg.tgz"]));
        assert!(result.is_none(), "URLs should be filtered");
    }

    #[test]
    fn test_create_bin_link_rejects_invalid_binary_name() {
        let temp = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let source = bin_dir.join("source.js");
            std::fs::write(&source, "console.log('test');").unwrap();
            create_bin_link(&bin_dir, "../outside", &source, "test-package", "22.18.0");
            for name in ["outside", "outside.cmd", "outside.json"] {
                assert!(std::fs::symlink_metadata(temp.path().join(name)).is_err());
            }
        });
    }

    #[test]
    fn test_npm_link_rechecks_owner_after_prompt() {
        let temp = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let source = bin_dir.join("source.js");
            std::fs::write(&source, "console.log('test');").unwrap();
            let candidates = vec![("test-cli".into(), source, "npm-package".into())];

            // Another activation claims the name while npm's link prompt is open.
            BinConfig::new(
                "test-cli".into(),
                "managed-package".into(),
                "1.0.0".into(),
                "22.18.0".into(),
            )
            .save_sync()
            .unwrap();
            link_missing_npm_bins(&bin_dir, &candidates, "22.18.0");
            assert_eq!(
                BinConfig::load_sync("test-cli").unwrap().unwrap().package,
                "managed-package"
            );
            for name in ["test-cli", "test-cli.cmd", "test-cli.exe"] {
                assert!(std::fs::symlink_metadata(bin_dir.join(name)).is_err());
            }

            BinConfig::delete_sync("test-cli").unwrap();
            link_missing_npm_bins(&bin_dir, &candidates, "22.18.0");
            assert_eq!(BinConfig::load_sync("test-cli").unwrap().unwrap().package, "npm-package");
            assert!(bin_dir.join("test-cli").as_path().exists());
        });
    }

    #[test]
    fn test_npm_install_settings_from_config_output() {
        let read = |output: &str| {
            NpmInstallSettings::from_config_output(output)
                .map(|settings| (settings.dry_run, settings.quiet))
        };
        assert_eq!(read("dry-run=true\nloglevel=notice\ninstall=undefined\n"), Some((true, false)));
        // `npm config get` prints environment values unparsed.
        assert_eq!(read("dry-run=1\nloglevel=notice\njson=1\n"), Some((true, true)));
        // A package spec that looks like the key does not hide the real value.
        let output = "dry-run=false\ninstall=undefined\ndry-run=true=undefined\n";
        assert_eq!(read(output), Some((false, false)));
        for (settings, quiet) in [
            ("loglevel=silent", true),
            ("loglevel=warn", true),
            ("loglevel=info", false),
            ("loglevel=notice\njson=false\nparseable=true", true),
            ("loglevel=notice\njson=false\nparseable=false", false),
        ] {
            let output = vt_str::format!("dry-run=false\n{settings}\n");
            assert_eq!(read(output.as_str()), Some((false, quiet)), "{settings}");
        }
        // `--help` and `--version` replace the key lines with other output.
        assert_eq!(read("10.9.9\n"), None);
        assert_eq!(read(""), None);
    }

    #[test]
    fn test_npm_config_bool() {
        for value in ["true", "1", "yes", "true\n", "UNDEFINED"] {
            assert!(npm_config_bool(value), "{value:?} should be true");
        }
        for value in ["false", "0", "null", "undefined", "", "false\n"] {
            assert!(!npm_config_bool(value), "{value:?} should be false");
        }
    }

    #[test]
    fn test_npm_reinstall_under_new_node_version_moves_link() {
        let temp = TempDir::new().unwrap();
        // One npm prefix per Node.js version, as with Vite+-managed runtimes.
        let install = |version: &str| {
            let prefix = AbsolutePathBuf::new(temp.path().join("node").join(version)).unwrap();
            let package_dir = prefix.join("lib").join("node_modules").join("test-package");
            std::fs::create_dir_all(&package_dir).unwrap();
            std::fs::write(
                package_dir.join("package.json"),
                r#"{"name":"test-package","bin":{"test-cli":"cli.js"}}"#,
            )
            .unwrap();
            #[cfg(unix)]
            let source = prefix.join("bin").join("test-cli");
            #[cfg(windows)]
            let source = prefix.join("test-cli.cmd");
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            std::fs::write(&source, "").unwrap();
            (prefix, source)
        };
        let (_, old_source) = install("22.18.0");
        let (new_prefix, new_source) = install("24.11.0");

        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            create_bin_link(&bin_dir, "test-cli", &old_source, "test-package", "22.18.0");
            assert!(npm_bin_link_targets(&bin_dir, "test-cli", &old_source));

            let packages = s(&["test-package"]);
            check_npm_global_install_result(&packages, None, &new_prefix, &new_prefix, "24.11.0");
            assert!(npm_bin_link_targets(&bin_dir, "test-cli", &new_source));
            assert!(!npm_bin_link_targets(&bin_dir, "test-cli", &old_source));
            let config = BinConfig::load_sync("test-cli").unwrap().unwrap();
            assert_eq!(config.package, "test-package");
            assert_eq!(config.node_version, "24.11.0");

            // A repeat install under the same Node.js version keeps the link as is.
            let metadata = std::fs::read(BinConfig::path("test-cli").unwrap()).unwrap();
            check_npm_global_install_result(&packages, None, &new_prefix, &new_prefix, "24.11.0");
            assert!(npm_bin_link_targets(&bin_dir, "test-cli", &new_source));
            assert_eq!(std::fs::read(BinConfig::path("test-cli").unwrap()).unwrap(), metadata);
        });
    }

    #[cfg(windows)]
    #[test]
    fn test_npm_interpreter() {
        for (shebang, program, args) in [
            ("", "node", vec![]),
            ("#!/usr/bin/env node", "node", vec![]),
            ("#!/usr/bin/node --no-warnings", "node", vec!["--no-warnings"]),
            ("#!/usr/bin/env -S node --import './a b.mjs'", "node", vec!["--import", "./a b.mjs"]),
            ("#!/usr/bin/env bun", "bun", vec![]),
            ("#!/bin/sh -e", "sh", vec!["-e"]),
            ("#!/usr/bin/env deno.EXE run ./node", "deno", vec!["run", "./node"]),
        ] {
            let parsed = npm_interpreter(shebang).unwrap();
            assert!(parsed.assignments.is_empty(), "{shebang}");
            assert_eq!(parsed.program, program, "{shebang}");
            assert_eq!(parsed.args, args, "{shebang}");
        }
        assert!(npm_interpreter("#!/usr/bin/env node --import 'unfinished").is_none());
        assert!(npm_interpreter("#!/usr/bin/env %PATH%").is_none());
        assert!(npm_interpreter("#!/usr/bin/env *").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn test_npm_interpreter_env_assignments() {
        let parsed = npm_interpreter("#!/usr/bin/env -S NODE_NO_WARNINGS=1 node").unwrap();
        assert_eq!(parsed.assignments, ["NODE_NO_WARNINGS=1"]);
        assert_eq!(parsed.program, "node");
        assert!(parsed.args.is_empty());

        let parsed = npm_interpreter("#!/usr/bin/env A=1 _B2='a b=c' bun --preload=hook").unwrap();
        assert_eq!(parsed.assignments, ["A=1", "_B2=a b=c"]);
        assert_eq!(parsed.program, "bun");
        assert_eq!(parsed.args, ["--preload=hook"]);

        assert!(npm_interpreter("#!/usr/bin/env -S A=1").is_none());
        assert!(npm_interpreter("#!/usr/bin/env -S =1 node").is_none());
        assert!(npm_interpreter("#!/usr/bin/env -S A&B=1 node").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn test_npm_wrapper_source_with_legacy_node_variable() {
        let wrapper = "@echo off\r\nsetlocal DisableDelayedExpansion\r\n\
                       set \"_node=node\"\r\n\
                       \"%_node%\" \"--no-warnings\" \"C:\\tools\\cli.js\" %*\r\n\
                       exit /b %ERRORLEVEL%\r\n";
        assert_eq!(npm_wrapper_source(wrapper).as_deref(), Some(r"C:\tools\cli.js"));
    }

    #[cfg(windows)]
    #[test]
    fn test_npm_cmd_arg() {
        assert_eq!(npm_cmd_arg(""), "\"\"");
        assert_eq!(npm_cmd_arg("a\"b %PATH% & c\\"), "\"a\"\"b %%PATH%% & c\\\\\"");
    }

    #[test]
    fn test_npm_uninstall_preserves_link_to_another_prefix() {
        let temp = TempDir::new().unwrap();
        let prefix_a = AbsolutePathBuf::new(temp.path().join("prefix-a")).unwrap();
        let prefix_b = AbsolutePathBuf::new(temp.path().join("prefix-b")).unwrap();
        let package_a = config::get_node_modules_dir(&prefix_a, "test-package");
        std::fs::create_dir_all(&package_a).unwrap();
        std::fs::write(
            package_a.join("package.json"),
            r#"{"name":"test-package","bin":{"test-cli":"cli.js"}}"#,
        )
        .unwrap();

        #[cfg(unix)]
        let source_b = prefix_b.join("bin/test-cli");
        #[cfg(windows)]
        let source_b = prefix_b.join("test-cli.cmd");
        std::fs::create_dir_all(source_b.parent().unwrap()).unwrap();
        // Links the command in prefix B as npm does.
        let link_b = |package: &str| {
            let package_dir = config::get_node_modules_dir(&prefix_b, package);
            std::fs::create_dir_all(&package_dir).unwrap();
            #[cfg(unix)]
            create_fake_executable(package_dir.as_path(), "cli.js");
            #[cfg(windows)]
            std::fs::write(package_dir.join("cli.js"), "").unwrap();
            let _ = std::fs::remove_file(&source_b);
            #[cfg(unix)]
            std::os::unix::fs::symlink(
                std::path::Path::new("../lib/node_modules").join(package).join("cli.js"),
                &source_b,
            )
            .unwrap();
            #[cfg(windows)]
            std::fs::write(
                &source_b,
                vt_str::format!("@ECHO off\r\n\"%dp0%\\node_modules\\{package}\\cli.js\" %*\r\n")
                    .as_str(),
            )
            .unwrap();
        };
        link_b("test-package");

        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            create_bin_link(&bin_dir, "test-cli", &source_b, "test-package", "24.24.0");

            let bins = collect_bin_names_from_npm(&s(&["test-package"]), &prefix_a, &prefix_a);
            assert_eq!(bins.len(), 1);
            std::fs::remove_dir_all(&package_a).unwrap();
            remove_npm_global_uninstall_links(&bins, &prefix_a);

            assert!(npm_bin_link_targets(&bin_dir, "test-cli", &source_b));
            assert!(BinConfig::load_sync("test-cli").unwrap().is_some());

            link_b("other-package");
            remove_npm_global_uninstall_links(&bins, &prefix_a);

            assert!(!npm_bin_link_targets(&bin_dir, "test-cli", &source_b));
            assert!(BinConfig::load_sync("test-cli").unwrap().is_none());
        });
    }

    #[test]
    fn test_npm_uninstall_preserves_links_until_package_is_removed() {
        let temp = TempDir::new().unwrap();
        let npm_prefix = AbsolutePathBuf::new(temp.path().join("npm-prefix")).unwrap();
        let package_dir = config::get_node_modules_dir(&npm_prefix, "test-package");
        std::fs::create_dir_all(&package_dir).unwrap();
        let source = package_dir.join("cli.js");
        std::fs::write(&source, "console.log('test');").unwrap();
        std::fs::write(
            package_dir.join("package.json"),
            r#"{"name":"test-package","bin":{"test-cli":"cli.js"}}"#,
        )
        .unwrap();

        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            create_bin_link(&bin_dir, "test-cli", &source, "test-package", "22.18.0");
            let link = bin_dir.join("test-cli");
            let metadata_path = BinConfig::path("test-cli").unwrap();
            let metadata = std::fs::read(&metadata_path).unwrap();
            assert!(link.as_path().exists());

            let bins = collect_bin_names_from_npm(&s(&["test-package"]), &npm_prefix, &npm_prefix);
            assert_eq!(bins.len(), 1);
            #[cfg(unix)]
            let local_dir = npm_prefix.join("node_modules").join("test-package");
            #[cfg(unix)]
            std::fs::create_dir_all(&local_dir).unwrap();
            remove_npm_global_uninstall_links(&bins, &npm_prefix);

            assert!(link.as_path().exists(), "dry-run must preserve the installed command");
            assert_eq!(std::fs::read(&metadata_path).unwrap(), metadata);
            #[cfg(windows)]
            assert!(bin_dir.join("test-cli.cmd").as_path().exists());

            std::fs::remove_dir_all(&package_dir).unwrap();
            remove_npm_global_uninstall_links(&bins, &npm_prefix);

            assert!(std::fs::symlink_metadata(&link).is_err());
            assert!(!metadata_path.as_path().exists());
            #[cfg(unix)]
            assert!(local_dir.as_path().exists());
            #[cfg(windows)]
            assert!(!bin_dir.join("test-cli.cmd").as_path().exists());
        });
    }

    #[test]
    fn test_npm_uninstall_prefers_configured_prefix() {
        let temp = TempDir::new().unwrap();
        let npm_prefix = AbsolutePathBuf::new(temp.path().join("npm-prefix")).unwrap();
        let node_dir = AbsolutePathBuf::new(temp.path().join("node")).unwrap();
        for prefix in [&npm_prefix, &node_dir] {
            let package_dir = config::get_node_modules_dir(prefix, "test-package");
            std::fs::create_dir_all(&package_dir).unwrap();
            std::fs::write(
                package_dir.join("package.json"),
                r#"{"name":"test-package","bin":{"test-cli":"cli.js"}}"#,
            )
            .unwrap();
        }
        assert_eq!(
            collect_bin_names_from_npm(&s(&["test-package"]), &npm_prefix, &node_dir),
            vec![(
                "test-cli".to_string(),
                "test-package".to_string(),
                config::get_node_modules_dir(&npm_prefix, "test-package"),
            )]
        );
    }

    #[test]
    fn test_npm_uninstall_preserves_fallback_links_until_package_is_removed() {
        let temp = TempDir::new().unwrap();
        let npm_prefix = AbsolutePathBuf::new(temp.path().join("npm-prefix")).unwrap();
        let node_dir = AbsolutePathBuf::new(temp.path().join("node")).unwrap();
        let package_dir = config::get_node_modules_dir(&node_dir, "test-package");
        std::fs::create_dir_all(&package_dir).unwrap();
        std::fs::write(
            package_dir.join("package.json"),
            r#"{"name":"test-package","bin":{"test-cli":"cli.js"}}"#,
        )
        .unwrap();

        let source = package_dir.join("cli.js");
        std::fs::write(&source, "console.log('test');").unwrap();
        let bins = collect_bin_names_from_npm(&s(&["test-package"]), &npm_prefix, &node_dir);
        assert_eq!(
            bins,
            vec![("test-cli".to_string(), "test-package".to_string(), package_dir.clone())]
        );

        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let bin_dir = config::get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            create_bin_link(&bin_dir, "test-cli", &source, "test-package", "22.18.0");
            let link = bin_dir.join("test-cli");
            let metadata_path = BinConfig::path("test-cli").unwrap();
            let metadata = std::fs::read(&metadata_path).unwrap();

            remove_npm_global_uninstall_links(&bins, &npm_prefix);
            assert!(
                link.as_path().exists(),
                "a surviving fallback installation must keep its link"
            );
            assert_eq!(std::fs::read(&metadata_path).unwrap(), metadata);

            std::fs::remove_dir_all(&package_dir).unwrap();
            remove_npm_global_uninstall_links(&bins, &npm_prefix);
            assert!(std::fs::symlink_metadata(&link).is_err());
            assert!(!metadata_path.as_path().exists());
        });
    }

    // --- parse_npm_global_uninstall tests ---

    #[test]
    fn test_parse_npm_global_uninstall_basic() {
        let result = parse_npm_global_uninstall(&s(&["uninstall", "-g", "typescript"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["typescript"]);
    }

    #[test]
    fn test_parse_npm_global_uninstall_shorthand_un() {
        let result = parse_npm_global_uninstall(&s(&["un", "-g", "typescript"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["typescript"]);
    }

    #[test]
    fn test_parse_npm_global_uninstall_shorthand_rm() {
        let result = parse_npm_global_uninstall(&s(&["rm", "--global", "pkg1", "pkg2"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["pkg1", "pkg2"]);
    }

    #[test]
    fn test_parse_npm_global_uninstall_remove() {
        let result = parse_npm_global_uninstall(&s(&["remove", "-g", "@scope/pkg"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["@scope/pkg"]);
    }

    #[test]
    fn test_parse_npm_global_uninstall_not_install() {
        let result = parse_npm_global_uninstall(&s(&["install", "-g", "typescript"]));
        assert!(result.is_none(), "install should not be detected as uninstall");
    }

    #[test]
    fn test_parse_npm_global_uninstall_no_global_flag() {
        let result = parse_npm_global_uninstall(&s(&["uninstall", "typescript"]));
        assert!(result.is_none(), "no -g flag should return None");
    }

    #[test]
    fn test_parse_npm_global_uninstall_no_packages() {
        let result = parse_npm_global_uninstall(&s(&["uninstall", "-g"]));
        assert!(result.is_none(), "no packages should return None");
    }

    #[test]
    fn test_parse_npm_global_install_run_subcommand_with_install_arg() {
        // `npm run install -g` — "run" is the first positional, so "install" is NOT the subcommand
        let result = parse_npm_global_install(&s(&["run", "install", "-g"]));
        assert!(result.is_none(), "install after run should not be detected as npm install");
    }

    #[test]
    fn test_parse_npm_global_uninstall_run_subcommand_with_uninstall_arg() {
        // `npm run uninstall -g foo` — "run" is first positional, "uninstall" is a script arg
        let result = parse_npm_global_uninstall(&s(&["run", "uninstall", "-g", "foo"]));
        assert!(result.is_none(), "uninstall after run should not be detected as npm uninstall");
    }

    #[test]
    fn test_parse_npm_global_install_flag_before_subcommand() {
        // `npm -g install pkg` — flags don't consume the positional slot
        let result = parse_npm_global_install(&s(&["-g", "install", "pkg"]));
        assert!(result.is_some());
        assert_eq!(result.unwrap().packages, vec!["pkg"]);
    }

    // --- resolve_package_name tests ---

    #[test]
    fn test_resolve_package_name_simple() {
        assert_eq!(resolve_package_name("codex"), Some("codex".to_string()));
    }

    #[test]
    fn test_resolve_package_name_with_version() {
        assert_eq!(resolve_package_name("typescript@5.0.0"), Some("typescript".to_string()));
    }

    #[test]
    fn test_resolve_package_name_scoped() {
        assert_eq!(resolve_package_name("@scope/pkg"), Some("@scope/pkg".to_string()));
    }

    #[test]
    fn test_resolve_package_name_scoped_with_version() {
        assert_eq!(resolve_package_name("@scope/pkg@1.0.0"), Some("@scope/pkg".to_string()));
    }

    #[test]
    fn test_resolve_package_name_local_path_with_package_json() {
        let temp = TempDir::new().unwrap();
        let pkg_dir = temp.path().join("my-pkg");
        std::fs::create_dir_all(&pkg_dir).unwrap();
        std::fs::write(pkg_dir.join("package.json"), r#"{"name": "my-actual-pkg"}"#).unwrap();

        let spec = pkg_dir.to_str().unwrap();
        // Use absolute path starting with /
        assert_eq!(resolve_package_name(spec), Some("my-actual-pkg".to_string()));
    }

    #[test]
    fn test_resolve_package_name_local_path_no_package_json() {
        assert_eq!(resolve_package_name("./nonexistent"), None);
    }

    #[test]
    fn test_locate_package_binary_filters_unsafe_entries() {
        let temp = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |_| {
            let metadata = PackageMetadata::new(
                "my-pkg".to_string(),
                "1.0.0".to_string(),
                "22.18.0".to_string(),
                None,
                vec!["valid".to_string(), "outside".to_string()],
                Default::default(),
                "npm".to_string(),
            );
            let package_dir =
                config::get_node_modules_dir(&metadata.installation_dir().unwrap(), &metadata.name);
            std::fs::create_dir_all(&package_dir).unwrap();
            std::fs::write(package_dir.join("cli.js"), "console.log('valid');").unwrap();
            std::fs::write(package_dir.join("../outside.js"), "console.log('outside');").unwrap();
            std::fs::write(
                package_dir.join("package.json"),
                serde_json::json!({"bin": {
                    "@scope/valid": "cli.js", "outside": "../outside.js",
                }})
                .to_string(),
            )
            .unwrap();
            assert_eq!(
                locate_package_binary(&metadata, "valid").unwrap(),
                package_dir.join("cli.js")
            );
            assert!(locate_package_binary(&metadata, "outside").is_err());
        });
    }

    #[test]
    fn test_npm_bin_collection_filters_unsafe_entries() {
        let temp = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let package_dir = config::get_node_modules_dir(&prefix, "my-pkg");
        std::fs::create_dir_all(&package_dir).unwrap();
        for (manifest, expected) in [
            (serde_json::json!({"name": "my-pkg", "bin": "./cli.js"}), vec!["my-pkg"]),
            (serde_json::json!({"name": "@scope/my-pkg", "bin": "./cli.js"}), vec!["my-pkg"]),
            (
                serde_json::json!({"bin": {
                    "cli-a": "./a.js", "@scope/cli-b": "./b.js",
                    "../victim": "./a.js", "outside": "../outside.js",
                }}),
                vec!["cli-a", "cli-b"],
            ),
            (serde_json::json!({"name": "my-pkg"}), vec![]),
        ] {
            std::fs::write(package_dir.join("package.json"), manifest.to_string()).unwrap();
            let mut names: Vec<_> = collect_bin_names_from_npm(&s(&["my-pkg"]), &prefix, &prefix)
                .into_iter()
                .map(|(name, _, _)| name)
                .collect();
            names.sort();
            assert_eq!(names, expected);
        }
    }

    // --- is_local_path tests ---

    #[test]
    fn test_is_local_path_bare_dot() {
        assert!(is_local_path("."));
    }

    #[test]
    fn test_is_local_path_bare_dotdot() {
        assert!(is_local_path(".."));
    }

    #[test]
    fn test_is_local_path_relative_dot() {
        assert!(is_local_path("./foo"));
        assert!(is_local_path("../bar"));
    }

    #[test]
    fn test_is_local_path_absolute() {
        assert!(is_local_path("/usr/local/pkg"));
    }

    #[test]
    fn test_is_local_path_package_name() {
        assert!(!is_local_path("typescript"));
        assert!(!is_local_path("@scope/pkg"));
        assert!(!is_local_path("pkg@1.0.0"));
    }

    #[cfg(windows)]
    #[test]
    fn test_is_local_path_windows_drive() {
        assert!(is_local_path("C:\\pkg"));
        assert!(is_local_path("D:/projects/my-pkg"));
        assert!(!is_local_path("C")); // too short
    }

    // --- dedup missing_bins tests ---

    #[test]
    fn test_dedup_missing_bins_keeps_last_entry() {
        // Simulates: `npm install -g pkg-a pkg-b` where both declare bin "shared-cli".
        // After dedup, only the last entry (pkg-b) should survive — npm's "last writer wins".
        let temp = TempDir::new().unwrap();
        let source_a =
            AbsolutePathBuf::new(temp.path().join("node_modules/.bin/shared-cli")).unwrap();
        let source_b =
            AbsolutePathBuf::new(temp.path().join("node_modules/.bin/shared-cli")).unwrap();

        let missing_bins: Vec<(String, AbsolutePathBuf, String)> = vec![
            ("shared-cli".to_string(), source_a, "pkg-a".to_string()),
            ("shared-cli".to_string(), source_b, "pkg-b".to_string()),
        ];

        // Apply the same dedup logic used in check_npm_global_install_result
        let deduped = dedup_missing_bins(missing_bins);

        assert_eq!(deduped.len(), 1, "Should have exactly one entry after dedup");
        assert_eq!(deduped[0].0, "shared-cli");
        assert_eq!(deduped[0].2, "pkg-b", "Last writer (pkg-b) should win");
    }

    #[test]
    fn test_dedup_missing_bins_preserves_unique_entries() {
        let temp = TempDir::new().unwrap();
        let source_a = AbsolutePathBuf::new(temp.path().join("bin/cli-a")).unwrap();
        let source_b = AbsolutePathBuf::new(temp.path().join("bin/cli-b")).unwrap();

        let missing_bins: Vec<(String, AbsolutePathBuf, String)> = vec![
            ("cli-a".to_string(), source_a, "pkg-a".to_string()),
            ("cli-b".to_string(), source_b, "pkg-b".to_string()),
        ];

        let deduped = dedup_missing_bins(missing_bins);

        assert_eq!(deduped.len(), 2, "Unique entries should be preserved");
        assert_eq!(deduped[0].0, "cli-a");
        assert_eq!(deduped[1].0, "cli-b");
    }

    #[test]
    fn test_dedup_missing_bins_multiple_dupes() {
        // Three packages all declare "shared" and two packages declare "other"
        let temp = TempDir::new().unwrap();
        let src = |name: &str| AbsolutePathBuf::new(temp.path().join(name)).unwrap();

        let missing_bins: Vec<(String, AbsolutePathBuf, String)> = vec![
            ("shared".to_string(), src("s1"), "pkg-a".to_string()),
            ("other".to_string(), src("o1"), "pkg-a".to_string()),
            ("shared".to_string(), src("s2"), "pkg-b".to_string()),
            ("shared".to_string(), src("s3"), "pkg-c".to_string()),
            ("other".to_string(), src("o2"), "pkg-c".to_string()),
        ];

        let deduped = dedup_missing_bins(missing_bins);

        assert_eq!(deduped.len(), 2);
        // "shared" last writer is pkg-c, "other" last writer is pkg-c
        assert_eq!(deduped[0].0, "shared");
        assert_eq!(deduped[0].2, "pkg-c");
        assert_eq!(deduped[1].0, "other");
        assert_eq!(deduped[1].2, "pkg-c");
    }

    // --- parse_npm_global_command --prefix tests ---

    #[test]
    fn test_parse_npm_global_install_with_prefix() {
        let result =
            parse_npm_global_install(&s(&["install", "-g", "--prefix", "/tmp/test", "pkg"]));
        assert!(result.is_some());
        let parsed = result.unwrap();
        assert_eq!(parsed.packages, vec!["pkg"]);
        assert_eq!(parsed.explicit_prefix.as_deref(), Some("/tmp/test"));
    }

    #[test]
    fn test_parse_npm_global_install_with_prefix_equals() {
        let result = parse_npm_global_install(&s(&["install", "-g", "--prefix=/tmp/test", "pkg"]));
        assert!(result.is_some());
        let parsed = result.unwrap();
        assert_eq!(parsed.packages, vec!["pkg"]);
        assert_eq!(parsed.explicit_prefix.as_deref(), Some("/tmp/test"));
    }

    #[test]
    fn test_parse_npm_global_install_without_prefix() {
        let result = parse_npm_global_install(&s(&["install", "-g", "pkg"]));
        assert!(result.is_some());
        let parsed = result.unwrap();
        assert_eq!(parsed.packages, vec!["pkg"]);
        assert!(parsed.explicit_prefix.is_none());
    }

    #[test]
    fn test_parse_npm_global_uninstall_with_prefix() {
        let result =
            parse_npm_global_uninstall(&s(&["uninstall", "-g", "--prefix", "/custom/dir", "pkg"]));
        assert!(result.is_some());
        let parsed = result.unwrap();
        assert_eq!(parsed.packages, vec!["pkg"]);
        assert_eq!(parsed.explicit_prefix.as_deref(), Some("/custom/dir"));
    }

    #[test]
    fn test_parse_npm_global_command_prefix_shorthand() {
        for command in ["install", "uninstall"] {
            for args in [
                s(&[command, "-g", "-C", "/tmp/test", "pkg"]),
                s(&["-C", "/tmp/test", command, "-g", "pkg"]),
                s(&[command, "-g", "-C=/tmp/test", "pkg"]),
                s(&[command, "-g", "--prefix", "/tmp/other", "-C", "/tmp/test", "pkg"]),
                s(&[command, "-g", "-C", "/tmp/other", "--prefix", "/tmp/test", "pkg"]),
            ] {
                let parsed = parse_npm_global_command(&args, &[command]).unwrap();
                assert_eq!(parsed.explicit_prefix.as_deref(), Some("/tmp/test"), "{args:?}");
                assert_eq!(parsed.packages, vec!["pkg"], "{args:?}");
            }
        }
    }

    // --- resolve_npm_prefix tests ---

    #[test]
    fn test_resolve_npm_prefix_relative() {
        let temp = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();

        temp_env::with_var("PWD", Some(temp_path.as_path().as_os_str()), || {
            let parsed = NpmGlobalCommand {
                packages: vec!["pkg".to_string()],
                explicit_prefix: Some("./custom".to_string()),
            };
            // Use a dummy npm_path and node_dir (should not be reached)
            let dummy_dir = temp_path.join("dummy");
            let result =
                resolve_npm_prefix(&parsed, &dummy_dir, &dummy_dir, &ToolPathEnv::from_env());
            // Should resolve relative to cwd, not fall back to get_npm_global_prefix
            assert!(
                result.as_path().ends_with("custom"),
                "Expected path ending with 'custom', got: {}",
                result.as_path().display()
            );
        });
    }

    #[test]
    fn test_resolve_npm_prefix_absolute() {
        let temp = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let abs_prefix = temp_path.join("abs-prefix");

        let parsed = NpmGlobalCommand {
            packages: vec!["pkg".to_string()],
            explicit_prefix: Some(abs_prefix.as_path().display().to_string()),
        };
        let dummy_dir = temp_path.join("dummy");
        let result = resolve_npm_prefix(&parsed, &dummy_dir, &dummy_dir, &ToolPathEnv::from_env());
        assert_eq!(
            result.as_path(),
            abs_prefix.as_path(),
            "Absolute prefix should be returned as-is"
        );
    }

    #[test]
    fn test_resolve_npm_prefix_none_fallback() {
        // When no explicit prefix, resolve_npm_prefix calls get_npm_global_prefix.
        // We can't easily test that fallback without a real npm, so just verify
        // it doesn't panic and returns some path.
        let temp = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let parsed = NpmGlobalCommand { packages: vec![], explicit_prefix: None };
        let dummy_dir = temp_path.join("dummy");
        // This will fall back to get_npm_global_prefix, which may fail but should
        // ultimately return node_dir as the final fallback
        let result = resolve_npm_prefix(&parsed, &dummy_dir, &dummy_dir, &ToolPathEnv::from_env());
        assert!(!result.as_path().as_os_str().is_empty());
    }

    /// Directories for `VP_ENV_FORBIDDEN` shim tests: a managed Node.js cached
    /// under `VP_HOME` and a separate system directory.
    struct ForbiddenLayout {
        _temp: TempDir,
        home: std::path::PathBuf,
        managed_bin: std::path::PathBuf,
        system_bin: std::path::PathBuf,
        cwd: AbsolutePathBuf,
    }

    impl ForbiddenLayout {
        fn new() -> Self {
            let temp = TempDir::new().unwrap();
            let home = temp.path().join("home");
            let managed_bin = node_install_dir_in(&home, "24.0.0");
            let system_bin = temp.path().join("system-bin");
            let cwd = AbsolutePathBuf::new(temp.path().join("project")).unwrap();
            for dir in [&managed_bin, &system_bin, &cwd.as_path().to_path_buf()] {
                std::fs::create_dir_all(dir).unwrap();
            }
            create_fake_executable(&managed_bin, "node");
            create_fake_executable(&managed_bin, "npm");
            Self { _temp: temp, home, managed_bin, system_bin, cwd }
        }

        /// PATH with the managed runtime first, as a parent shim leaves it.
        fn path(&self) -> std::ffi::OsString {
            std::env::join_paths([&self.managed_bin, &self.system_bin]).unwrap()
        }

        fn managed_pnpm_bin(&self) -> std::path::PathBuf {
            self.home
                .join("package_manager/pnpm/.cache-v1/10.0.0")
                .join("r-0123456789abcdef0123456789abcdef/pnpm/bin")
        }
    }

    fn node_install_dir_in(home: &std::path::Path, version: &str) -> std::path::PathBuf {
        let dir = home.join("js_runtime").join("node").join(version);
        if cfg!(windows) { dir } else { dir.join("bin") }
    }

    /// Pins `VP_HOME`, PATH and `VP_ENV_FORBIDDEN`; everything else in `extra`
    /// is set as given.
    fn forbidden_vars(
        layout: &ForbiddenLayout,
        path: &std::ffi::OsStr,
        forbidden: Option<&'static str>,
        extra: &[(&'static str, std::ffi::OsString)],
    ) -> Vec<(&'static str, Option<std::ffi::OsString>)> {
        let mut vars = vec![
            (env_vars::VP_HOME, Some(layout.home.clone().into_os_string())),
            ("PATH", Some(path.to_os_string())),
            (env_vars::VP_BYPASS, None),
            (env_vars::VP_PATH_INJECTED_TOOLS, None),
            (env_vars::VP_ENV_FORBIDDEN, forbidden.map(Into::into)),
        ];
        for (name, value) in extra {
            vars.retain(|(var, _)| var != name);
            vars.push((name, Some(value.clone())));
        }
        vars
    }

    /// Make `dir/<tool>` a Vite+ shim: a link to `vp` on Unix, a trampoline
    /// with a shim pointer on Windows.
    fn make_shim(
        layout: &ForbiddenLayout,
        dir: &std::path::Path,
        tool: &str,
    ) -> std::path::PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        #[cfg(unix)]
        {
            let vp_dir = layout.home.join("current");
            std::fs::create_dir_all(&vp_dir).unwrap();
            let vp = create_fake_executable(&vp_dir, "vp");
            let shim = dir.join(tool);
            std::os::unix::fs::symlink(&vp, &shim).unwrap();
            shim
        }
        #[cfg(windows)]
        {
            let shim = create_fake_executable(dir, tool);
            EnvConfig::with_vars(forbidden_vars(layout, &layout.path(), None, &[]), |config| {
                config.dirs.write_shim_pointer_beside(&shim).unwrap();
            });
            shim
        }
    }

    fn exe(name: &str) -> String {
        if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
    }

    #[test]
    fn test_find_system_tool_reuses_managed_installs_but_not_shims() {
        let layout = ForbiddenLayout::new();
        let managed_node = layout.managed_bin.join(exe("node"));
        let system_node = create_fake_executable(&layout.system_bin, "node");
        let empty = layout.home.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let shim_dir = layout.home.join("bin");
        make_shim(&layout, &shim_dir, "node");
        let cases = [
            (layout.path(), Some(managed_node)),
            (std::env::join_paths([&layout.system_bin]).unwrap(), Some(system_node)),
            (std::env::join_paths([&empty]).unwrap(), None),
            (std::env::join_paths([&shim_dir, &layout.system_bin]).unwrap(), None),
        ];
        for (path, expected) in cases {
            EnvConfig::with_vars(forbidden_vars(&layout, &path, None, &[]), |_| {
                let found = find_system_tool_in("node", &layout.cwd);
                assert_eq!(
                    found.as_ref().map(|path| path.as_path()),
                    expected.as_deref(),
                    "{path:?}"
                );
            });
        }
    }

    /// Under `VP_ENV_FORBIDDEN=1`, a core shim fails without searching PATH.
    /// The message follows where `config.json` places the shims. Other values
    /// of `VP_ENV_FORBIDDEN` leave the shims to their own mode.
    #[tokio::test(flavor = "current_thread")]
    async fn test_env_forbidden_shim_error_follows_config_without_searching_path() {
        let layout = ForbiddenLayout::new();
        for tool in ["node", "npm", "pnpm"] {
            create_fake_executable(&layout.system_bin, tool);
        }
        let path = std::env::join_paths([&layout.system_bin]).unwrap();
        let shim_error = |forbidden: Option<&'static str>, tool: &'static str| {
            let vars = forbidden_vars(&layout, &path, forbidden, &[]);
            EnvConfig::with_vars_async(vars, move |_| async move {
                env_forbidden_shim_error(tool).await.map(|error| error.to_string())
            })
        };
        let forbidden = Some("1");
        let behind_shim = |tool: &str, component: &str| {
            Error::SystemToolBehindShim { tool: tool.into(), component: component.into() }
                .to_string()
        };

        // Without config.json, the shims are managed and come first on PATH.
        assert_eq!(shim_error(forbidden, "node").await, Some(behind_shim("node", "node")));
        assert_eq!(shim_error(forbidden, "npm").await, Some(behind_shim("npm", "npm")));
        assert_eq!(shim_error(forbidden, "npx").await, Some(behind_shim("npx", "npm")));
        assert_eq!(shim_error(forbidden, "pnx").await, Some(behind_shim("pnpx", "pnpm")));
        // Package binaries are not restricted.
        assert_eq!(shim_error(forbidden, "tsc").await, None);
        // Only the exact value `1` restricts the shims.
        assert_eq!(shim_error(Some("true"), "pnpm").await, None);
        assert_eq!(shim_error(None, "node").await, None);

        // System-first shims come last on PATH, so no system tool came before them.
        let vars = forbidden_vars(&layout, &path, forbidden, &[]);
        EnvConfig::with_vars_async(vars, |_| async {
            let config = config::Config {
                node_shim_mode: config::ShimMode::SystemFirst,
                ..Default::default()
            };
            config::save_config(&config).await.unwrap();
        })
        .await;
        let not_found = Error::SystemToolNotFound { tool: "node".into() };
        assert_eq!(shim_error(forbidden, "node").await, Some(not_found.to_string()));
        // The pnpm shims stay managed.
        assert_eq!(shim_error(forbidden, "pnpm").await, Some(behind_shim("pnpm", "pnpm")));

        // An unreadable config.json cannot show that the shims come first.
        let vars = forbidden_vars(&layout, &path, forbidden, &[]);
        EnvConfig::with_vars_async(vars, |_| async {
            std::fs::write(config::get_config_path().unwrap(), "{").unwrap();
        })
        .await;
        assert_eq!(shim_error(forbidden, "node").await, Some(not_found.to_string()));
    }

    /// A lookup under `VP_ENV_FORBIDDEN=1` takes the first PATH match only: a
    /// Vite+ shim or a managed install there fails instead of searching further.
    #[test]
    fn test_resolve_env_forbidden_tool_classifies_the_first_match() {
        let layout = ForbiddenLayout::new();
        let system_node = create_fake_executable(&layout.system_bin, "node");
        let managed_node = layout.managed_bin.join(exe("node"));
        let bin = layout.home.join("bin");
        let fallback_bin = layout.home.join("fallback-bin");
        make_shim(&layout, &bin, "node");
        make_shim(&layout, &bin, "pnpm");
        make_shim(&layout, &fallback_bin, "node");
        let empty = layout.home.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        let resolve = |dirs: &[&std::path::Path], tool: &str| {
            let path = std::env::join_paths(dirs).unwrap();
            EnvConfig::with_vars(forbidden_vars(&layout, &path, Some("1"), &[]), |_| {
                resolve_env_forbidden_tool(tool)
                    .expect("the tool is restricted")
                    .map_err(|error| error.to_string())
            })
        };
        let not_found =
            |tool: &str| Err(Error::SystemToolNotFound { tool: tool.into() }.to_string());

        let system = resolve(&[&layout.system_bin, &layout.managed_bin], "node");
        assert_eq!(system.unwrap().as_path(), system_node);
        // A managed runtime first on PATH is reported, not skipped.
        assert_eq!(
            resolve(&[&layout.managed_bin, &layout.system_bin], "node"),
            Err(Error::SystemToolManagedInstall {
                tool: "node".into(),
                path: managed_node.display().to_string().into(),
            }
            .to_string())
        );
        // The shims of this installation come first, so `vp env off` moves them.
        let behind_shim = |tool: &str, component: &str| {
            Err(Error::SystemToolBehindShim { tool: tool.into(), component: component.into() }
                .to_string())
        };
        assert_eq!(resolve(&[&bin, &layout.system_bin], "node"), behind_shim("node", "node"));
        assert_eq!(resolve(&[&bin, &layout.system_bin], "pnpm"), behind_shim("pnpm", "pnpm"));
        // A short alias resolves the binary the family installs.
        assert_eq!(resolve(&[&bin, &layout.system_bin], "pn"), behind_shim("pnpm", "pnpm"));
        // Fallback shims come last, so no system tool comes before them.
        assert_eq!(resolve(&[&fallback_bin, &layout.system_bin], "node"), not_found("node"));
        assert_eq!(resolve(&[&empty], "node"), not_found("node"));

        // Package binaries and other values of VP_ENV_FORBIDDEN are not restricted.
        EnvConfig::with_vars(forbidden_vars(&layout, &layout.path(), Some("1"), &[]), |_| {
            assert!(resolve_env_forbidden_tool("tsc").is_none());
        });
        EnvConfig::with_vars(forbidden_vars(&layout, &layout.path(), Some("true"), &[]), |_| {
            assert!(resolve_env_forbidden_tool("node").is_none());
            assert!(resolve_env_forbidden_tool("pnpm").is_none());
        });
    }

    /// Under `VP_ENV_FORBIDDEN=1` a core tool is reused only when the first
    /// PATH match is a system tool, even under `VP_BYPASS`. Package binaries
    /// are not restricted, so `VP_BYPASS` still searches past their shims.
    #[test]
    fn test_find_system_tool_skips_managed_installs_when_env_forbidden() {
        let layout = ForbiddenLayout::new();
        let system_node = create_fake_executable(&layout.system_bin, "node");
        let system_pnpm = create_fake_executable(&layout.system_bin, "pnpm");
        let system_tsc = create_fake_executable(&layout.system_bin, "tsc");
        let managed_pnpm_bin = layout.managed_pnpm_bin();
        std::fs::create_dir_all(&managed_pnpm_bin).unwrap();
        create_fake_executable(&managed_pnpm_bin, "pnpm");
        let shim_dir = layout.home.join("bin");
        make_shim(&layout, &shim_dir, "node");
        make_shim(&layout, &shim_dir, "tsc");
        let find = |dirs: &[&std::path::Path], tool: &str, bypass: bool| {
            let path = std::env::join_paths(dirs).unwrap();
            let extra: &[(&'static str, std::ffi::OsString)] =
                if bypass { &[(env_vars::VP_BYPASS, std::ffi::OsString::new())] } else { &[] };
            EnvConfig::with_vars(forbidden_vars(&layout, &path, Some("1"), extra), |_| {
                find_system_tool_in(tool, &layout.cwd).map(|path| path.as_path().to_path_buf())
            })
        };

        for bypass in [false, true] {
            assert_eq!(find(&[&layout.managed_bin, &layout.system_bin], "node", bypass), None);
            assert_eq!(find(&[&managed_pnpm_bin, &layout.system_bin], "pnpm", bypass), None);
            assert_eq!(find(&[&shim_dir, &layout.system_bin], "node", bypass), None);
            assert_eq!(
                find(&[&layout.system_bin, &layout.managed_bin], "node", bypass),
                Some(system_node.clone())
            );
            assert_eq!(
                find(&[&layout.system_bin, &managed_pnpm_bin], "pnpm", bypass),
                Some(system_pnpm.clone())
            );
        }
        assert_eq!(find(&[&shim_dir, &layout.system_bin], "tsc", true), Some(system_tsc));
    }

    /// Under `VP_ENV_FORBIDDEN=1` a tool does not start when the first `node`
    /// on the child PATH, not the process PATH, is a managed install. A shim
    /// there fails on its own, and no `node` at all runs nothing managed.
    #[test]
    fn test_ensure_env_forbidden_child_node_rejects_a_managed_node_first_on_path() {
        let layout = ForbiddenLayout::new();
        create_fake_executable(&layout.system_bin, "node");
        let managed_node = layout.managed_bin.join(exe("node"));
        let shim_dir = layout.home.join("bin");
        make_shim(&layout, &shim_dir, "node");
        let empty = layout.home.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        // The process PATH has the system Node.js first; only the child PATH varies.
        let process_path = std::env::join_paths([&layout.system_bin, &layout.managed_bin]).unwrap();
        let check = |dirs: &[&std::path::Path], forbidden: &'static str| {
            let child = ToolPathEnv::new(std::env::join_paths(dirs).unwrap(), "");
            EnvConfig::with_vars(
                forbidden_vars(&layout, &process_path, Some(forbidden), &[]),
                |_| ensure_env_forbidden_child_node(&child).map_err(|error| error.to_string()),
            )
        };

        assert_eq!(
            check(&[&layout.managed_bin, &layout.system_bin], "1"),
            Err(Error::SystemToolManagedInstall {
                tool: "node".into(),
                path: managed_node.display().to_string().into(),
            }
            .to_string())
        );
        assert_eq!(check(&[&layout.system_bin, &layout.managed_bin], "1"), Ok(()));
        assert_eq!(check(&[&shim_dir, &layout.managed_bin], "1"), Ok(()));
        assert_eq!(check(&[&empty], "1"), Ok(()));
        // Other values of VP_ENV_FORBIDDEN check nothing.
        assert_eq!(check(&[&layout.managed_bin, &layout.system_bin], "true"), Ok(()));
    }

    /// Under `VP_ENV_FORBIDDEN=1` a tool found on PATH fails when it lies in a
    /// managed runtime, such as the corepack bundled with managed Node.js.
    #[test]
    fn test_ensure_env_forbidden_not_managed_rejects_managed_installs() {
        let layout = ForbiddenLayout::new();
        let managed =
            AbsolutePathBuf::new(create_fake_executable(&layout.managed_bin, "corepack")).unwrap();
        let system =
            AbsolutePathBuf::new(create_fake_executable(&layout.system_bin, "corepack")).unwrap();
        let check = |path: &AbsolutePathBuf, forbidden: &'static str| {
            EnvConfig::with_vars(
                forbidden_vars(&layout, &layout.path(), Some(forbidden), &[]),
                |_| {
                    ensure_env_forbidden_not_managed("corepack", path)
                        .map_err(|error| error.to_string())
                },
            )
        };

        assert_eq!(
            check(&managed, "1"),
            Err(Error::SystemToolManagedInstall {
                tool: "corepack".into(),
                path: managed.as_path().display().to_string().into(),
            }
            .to_string())
        );
        assert_eq!(check(&system, "1"), Ok(()));
        assert_eq!(check(&managed, "true"), Ok(()));
    }

    #[tokio::test]
    async fn test_ensure_installed_rejects_cached_node_when_env_forbidden() {
        let layout = ForbiddenLayout::new();
        let path = layout.path();
        EnvConfig::with_vars_async(forbidden_vars(&layout, &path, None, &[]), |_| async {
            assert!(ensure_installed("24.0.0").await.is_ok());
        })
        .await;
        EnvConfig::with_vars_async(forbidden_vars(&layout, &path, Some("1"), &[]), |_| async {
            let error = ensure_installed("24.0.0").await.unwrap_err();
            assert!(error.contains(&format!("{}=1", env_vars::VP_ENV_FORBIDDEN)), "{error}");
        })
        .await;
    }

    /// A managed executable selected by a parent is reused, but never under
    /// `VP_ENV_FORBIDDEN=1`: neither a managed package manager, nor the managed
    /// runtime and its bundled npm, nor a package binary bundled with it.
    #[test]
    fn test_reuses_inherited_managed_tools_unless_env_forbidden() {
        let layout = ForbiddenLayout::new();
        let pnpm_bin = layout.managed_pnpm_bin();
        std::fs::create_dir_all(&pnpm_bin).unwrap();
        let pnpm = create_fake_executable(&pnpm_bin, "pnpm");
        let npm = layout.managed_bin.join(exe("npm"));
        let node = layout.managed_bin.join(exe("node"));
        let corepack = create_fake_executable(&layout.managed_bin, "corepack");
        let tools = [pnpm, npm, node, corepack].map(|path| AbsolutePathBuf::new(path).unwrap());
        let path = layout.path();

        for forbidden in [None, Some("true")] {
            EnvConfig::with_vars(forbidden_vars(&layout, &path, forbidden, &[]), |_| {
                for tool in &tools {
                    assert!(reuses_inherited_tool(tool), "{forbidden:?} {tool:?}");
                }
            });
        }
        EnvConfig::with_vars(forbidden_vars(&layout, &path, Some("1"), &[]), |_| {
            for tool in &tools {
                assert!(!reuses_inherited_tool(tool), "{tool:?}");
            }
        });
    }

    /// Under `VP_ENV_FORBIDDEN=1` the child PATH gets no directory and records
    /// no tool, so directories inherited from a parent stay in order. Otherwise
    /// the runtime and its npm are added as before.
    #[tokio::test]
    async fn test_prepare_js_child_path_adds_nothing_when_env_forbidden() {
        let layout = ForbiddenLayout::new();
        let node_dir = node_install_dir_in(&layout.home, "22.0.0");
        std::fs::create_dir_all(&node_dir).unwrap();
        create_fake_executable(&node_dir, "node");
        // The bundled npm is a `.cmd` script on Windows.
        if cfg!(windows) {
            std::fs::write(node_dir.join("npm.cmd"), "").unwrap();
        } else {
            create_fake_executable(&node_dir, "npm");
        }
        let node_dir = AbsolutePathBuf::new(node_dir).unwrap();
        let other = layout.cwd.as_path().join("other-bin");
        let path = std::env::join_paths([&layout.managed_bin, &other, &layout.system_bin]).unwrap();
        let prepare = |forbidden: Option<&'static str>| {
            let vars = forbidden_vars(&layout, &path, forbidden, &[]);
            let (cwd, node_dir) = (layout.cwd.clone(), node_dir.clone());
            EnvConfig::with_vars_async(vars, move |_| async move {
                prepare_js_child_path(&cwd, &node_dir, None, ToolPathEnv::from_env())
                    .await
                    .unwrap()
                    .into_envs()
            })
        };

        let [(_, child_path), (_, child_tools)] = prepare(Some("1")).await;
        assert_eq!(child_path, path);
        assert_eq!(child_tools, "");

        // Other values of VP_ENV_FORBIDDEN do not keep the runtime out.
        for forbidden in [None, Some("true")] {
            let [(_, child_path), (_, child_tools)] = prepare(forbidden).await;
            assert_eq!(
                std::env::split_paths(&child_path).collect::<Vec<_>>(),
                [
                    node_dir.as_path().to_path_buf(),
                    layout.managed_bin.clone(),
                    other.clone(),
                    layout.system_bin.clone()
                ],
                "{forbidden:?}"
            );
            assert_eq!(child_tools, "node,npm", "{forbidden:?}");
        }
    }

    /// Only the selected `node` goes before a system-first npm, also when the
    /// project pins npm. The bin directory of the selected Node.js goes last.
    /// A system Node.js changes nothing on the child PATH.
    #[tokio::test]
    async fn test_prepare_js_child_path_keeps_a_system_first_npm() {
        let layout = ForbiddenLayout::new();
        create_fake_executable(&layout.system_bin, "node");
        // npm is a `.cmd` script on Windows.
        if cfg!(windows) {
            std::fs::remove_file(layout.managed_bin.join(exe("npm"))).unwrap();
            std::fs::write(layout.managed_bin.join("npm.cmd"), "").unwrap();
            std::fs::write(layout.system_bin.join("npm.cmd"), "").unwrap();
        } else {
            create_fake_executable(&layout.system_bin, "npm");
        }
        let shims = layout.home.join("bin");
        make_shim(&layout, &shims, "node");
        std::fs::write(
            layout.home.join("config.json"),
            r#"{"packageManagerShimModes":{"npm":"system_first"}}"#,
        )
        .unwrap();
        let path = std::env::join_paths([&shims, &layout.system_bin]).unwrap();
        let prepare = |managed: bool| {
            let vars = forbidden_vars(&layout, &path, None, &[]);
            let cwd = layout.cwd.clone();
            let node_dir = if managed { &layout.managed_bin } else { &layout.system_bin };
            let node_dir = AbsolutePathBuf::new(node_dir.clone()).unwrap();
            EnvConfig::with_vars_async(vars, move |_| async move {
                let version = managed.then_some("24.0.0");
                prepare_js_child_path(&cwd, &node_dir, version, ToolPathEnv::from_env())
                    .await
                    .unwrap()
                    .into_envs()
            })
        };

        for manifest in ["{}", r#"{"packageManager":"npm@10.5.0"}"#] {
            std::fs::write(layout.cwd.join("package.json"), manifest).unwrap();

            let [(_, child_path), (_, child_tools)] = prepare(true).await;
            let mut dirs = std::env::split_paths(&child_path);
            let node_dir = dirs.next().unwrap();
            assert!(node_dir.join(exe("node")).is_file(), "{manifest}");
            let expected = [&shims, &layout.system_bin, &layout.managed_bin];
            assert!(dirs.eq(expected.into_iter().cloned()), "{manifest}: {child_path:?}");
            let npm = vp_command::resolve_bin("npm", Some(&child_path), &layout.cwd).unwrap();
            assert_eq!(npm.parent().unwrap().as_path(), layout.system_bin, "{manifest}");
            assert_eq!(child_tools, "node", "{manifest}");

            let [(_, child_path), (_, child_tools)] = prepare(false).await;
            assert_eq!(child_path, path, "{manifest}");
            assert_eq!(child_tools, "node", "{manifest}");
        }
    }
}
