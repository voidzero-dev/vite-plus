//! `vpx` command implementation.
//!
//! Executes a command from a local or remote npm package (like `npx`).
//! Resolution order:
//! 1. Local `node_modules/.bin` (walk up from cwd)
//! 2. Global vp packages (installed via `vp install -g`)
//! 3. System PATH (excluding vite-plus bin directory)
//! 4. A command of the project itself, or an installed package whose command has another
//!    name (`tsc` of `typescript`)
//! 5. Remote download via `vp dlx`, if the user allows it (see [`super::vpx_download`])
//!
//! A version (`vpx eslint@9`), `--package`, or `--shell-mode` asks for a download, so it
//! goes to `vp dlx` directly. `--yes` still prefers an installed binary.
//!
//! An explicit path (`vpx ./tools/deploy.sh`) names its own program, so it skips the
//! lookups by name: a file runs, and a package directory goes to `vp dlx`.
//!
//! A script file (`vpx ./seed.ts`) or leading Node.js options run Node.js with
//! the script loader instead; see [`super::vpx_script`].

use vp_shared::{PrependOptions, ToolPathEnv, exit_code_from_status, output};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{vpx_download, vpx_script};
use crate::{
    commands::{
        env::{config, package_metadata::validate_package_name},
        global::install::{extract_binaries, is_javascript_binary},
    },
    shim::dispatch,
};

/// Parsed vpx flags.
#[derive(Debug, Default)]
pub struct VpxFlags {
    /// Packages to install (from --package/-p)
    pub packages: Vec<String>,
    /// Execute within a shell environment (-c/--shell-mode)
    pub shell_mode: bool,
    /// Suppress output (-s/--silent)
    pub silent: bool,
    /// Download a package that is not installed without asking (-y/--yes)
    pub yes: bool,
    /// tsconfig for script mode (--tsconfig)
    pub tsconfig: Option<String>,
    /// Show help (-h/--help)
    pub help: bool,
    /// Show the Vite+ version (-v/--version)
    pub version: bool,
}

/// Help text for vpx.
const VPX_HELP: &str = "\
Execute a command from a local or remote npm package, or run a script file

Usage: vpx [OPTIONS] <pkg[@version]> [args...]
       vpx [OPTIONS] [NODE_OPTIONS] <script> [args...]

Arguments:
  <pkg[@version]>  Package binary to execute
  <script>         Script file to run (.ts, .mts, .cts, .tsx, .js, .mjs, .cjs, .jsx)
  [args...]        Arguments to pass to the command or script

Options:
  -p, --package <NAME>  Package(s) to download
  -c, --shell-mode      Execute the command within a shell environment
  -s, --silent          Suppress all output except the command's output
  -y, --yes             Download a package that is not installed without asking
      --tsconfig <PATH> tsconfig.json to use when running a script
  -v, --version         Print the Vite+ version
  -h, --help            Print help

Before a script, --watch reruns it when a file it uses changes (see `vpx --watch --help`).

If a package is not installed, vpx asks before it downloads it. --yes, a version, --package,
or --shell-mode downloads without asking.

Examples:
  vpx eslint .                           # Run local eslint (or ask to download it)
  vpx create-vue@latest my-app           # Download and run create-vue
  vpx oxlint@1.85.0 --version            # Run specific version
  vpx -p cowsay -c 'echo \"hi\" | cowsay'  # Shell mode with package
  vpx ./scripts/seed.ts --dry-run        # Run a TypeScript script
  vpx --inspect ./server.ts              # Pass Node.js options before the script
  vpx --watch ./server.ts                # Rerun the script when a file it uses changes";

/// A globally installed binary found via `vp install -g`.
struct GlobalBinary {
    path: AbsolutePathBuf,
    is_js: bool,
    node_version: String,
}

/// Main entry point for vpx execution.
///
/// Called from shim dispatch when `argv[0]` is `vpx`.
pub async fn execute_vpx(args: &[String], cwd: &AbsolutePath) -> i32 {
    let (flags, positional) = parse_vpx_args(args);

    // Show help
    if flags.help {
        vp_shared::output::print_stdout_line(format_args!("{VPX_HELP}"));
        return 0;
    }

    // Same report as `vp --version`; `vp node --version` prints the Node.js version.
    if flags.version {
        return match super::version::execute(cwd.to_absolute_path_buf()).await {
            Ok(status) => exit_code_from_status(status),
            Err(e) => {
                output::error(&e.to_string());
                1
            }
        };
    }

    // No command specified
    if positional.is_empty() {
        output::error("vpx requires a command to run");
        eprintln!();
        eprintln!("Usage: vpx <pkg[@version]> [args...]");
        eprintln!("       vpx <script> [args...]");
        eprintln!();
        eprintln!("Examples:");
        eprintln!("  vpx eslint .");
        eprintln!("  vpx create-vue my-app");
        eprintln!("  vpx ./scripts/seed.ts");
        return 1;
    }

    let cmd_spec = &positional[0];

    // Script mode is decided before package-spec parsing: script paths can contain `@`.
    let package_flags = !flags.packages.is_empty() || flags.shell_mode;
    if !package_flags || !cmd_spec.starts_with('-') {
        match vpx_script::detect(&positional, cwd) {
            Ok(Some(_)) if package_flags => {
                let flag = if flags.shell_mode { "--shell-mode" } else { "--package" };
                output::error(&format!("vpx: {flag} cannot be used when running a script"));
                return 1;
            }
            Ok(Some(invocation)) => {
                return vpx_script::execute(invocation, flags.tsconfig, cwd).await;
            }
            // A missing script never falls through to `dlx`, `--package` or not. With
            // `--shell-mode` the token is a shell command, not a path.
            Err(error) if !flags.shell_mode => {
                output::error(&format!("vpx: {error}"));
                return 1;
            }
            _ => {}
        }
    }
    if flags.tsconfig.is_some() {
        output::error("vpx: --tsconfig can only be used when running a script");
        return 1;
    }

    // Extract the command name (binary to look for in node_modules/.bin)
    let cmd_name = extract_command_name(cmd_spec);

    // If no version spec and no --package flag, try local → global → PATH lookup
    if !has_version_spec(cmd_spec) && !package_flags {
        // An explicit path runs as a program; fail clearly here rather than in `dlx`.
        if let Err(error) = vpx_script::check_explicit_program(cmd_spec, cwd) {
            output::error(&format!("vpx: {}", error.error));
            if let Some(note) = &error.note {
                output::note(note);
            }
            return 1;
        }

        // A path joined to `node_modules/.bin` can reach another program, so steps 1 and
        // 2 are only for names.
        let is_path = vpx_script::is_explicit_path(cmd_spec);

        // 1. Try local node_modules/.bin
        if !is_path && let Some(local_bin) = find_local_binary(cwd, &cmd_name) {
            tracing::debug!("vpx: found local binary at {}", local_bin.as_path().display());
            return execute_binary(&local_bin, &positional[1..], cwd);
        }

        // 2. Try global vp packages
        if !is_path && let Some(global_bin) = find_global_binary(&cmd_name).await {
            tracing::debug!("vpx: found global binary at {}", global_bin.path.as_path().display());
            return execute_global_binary(global_bin, &positional[1..], cwd).await;
        }

        // 3. Try system PATH. Under VP_ENV_FORBIDDEN=1 a core tool is the first
        //    PATH match, shims included, and fails instead of falling back to
        //    `dlx`, which would download it. Other tools skip the vite-plus bin dir;
        //    under VP_ENV_FORBIDDEN=1 one in a managed install fails too.
        //    As in step 1, `tool_env` checks the Node.js the tool would run on.
        let path_bin = match dispatch::resolve_env_forbidden_tool(&cmd_name) {
            Some(Ok(path)) => Some(path),
            Some(Err(e)) => {
                output::error(&format!("vpx: {e}"));
                return 1;
            }
            None if is_path => find_explicit_program(cmd_spec, cwd),
            None => find_on_path(&cmd_name),
        };
        if let Some(path_bin) = &path_bin
            && let Err(e) = dispatch::ensure_env_forbidden_not_managed(&cmd_name, path_bin)
        {
            output::error(&format!("vpx: {e}"));
            return 1;
        }
        if let Some(path_bin) = path_bin {
            tracing::debug!("vpx: found on PATH at {}", path_bin.as_path().display());
            return execute_binary(&path_bin, &positional[1..], cwd);
        }

        // 4. Try the project itself and an installed package whose command has another name
        match find_installed_package(cwd, cmd_spec) {
            Some(InstalledPackage::Binary(file)) => {
                tracing::debug!("vpx: found package binary at {}", file.as_path().display());
                return execute_package_file(&file, &positional[1..], cwd).await;
            }
            Some(InstalledPackage::NoSingleBinary(names)) if !flags.yes => {
                output::error(&format!(
                    "vpx: '{cmd_spec}' is installed, but it has no binary with that name"
                ));
                if !names.is_empty() {
                    output::note(&format!("Run one of its binaries: {}", names.join(", ")));
                }
                return 1;
            }
            _ => {}
        }

        // A path to a package directory names its source, as a version does.
        if !is_path {
            match vpx_download::allow(cwd, cmd_spec, flags.yes).await {
                Ok(true) => {}
                Ok(false) => return 1,
                Err(e) => {
                    output::error(&format!("vpx: {e}"));
                    return 1;
                }
            }
        }
    }

    // 5. Fall back to dlx (remote download)
    let dlx = vp_pm_cli::PackageManagerCommand::dlx(
        flags.packages,
        flags.shell_mode,
        flags.silent,
        positional,
    );
    // pnpm keeps its version for dlx, so the PATH setup and the dispatch select
    // the package manager for that command.
    vp_pm_cli::with_pnpm_command_line(dlx.pnpm_command_line(cwd), async {
        if let Err(e) = super::prepend_js_runtime_to_path_env(cwd).await {
            output::error(&format!("vpx: {e}"));
            return 1;
        }
        match vp_pm_cli::dispatch(cwd, dlx).await {
            Ok(status) => exit_code_from_status(status),
            Err(e) => {
                output::error(&format!("vpx: {e}"));
                1
            }
        }
    })
    .await
}

/// Find a binary in globally installed vp packages.
///
/// Uses the dispatch helpers to look up BinConfig and PackageMetadata.
async fn find_global_binary(cmd: &str) -> Option<GlobalBinary> {
    let metadata = match dispatch::find_package_for_binary(cmd).await {
        Ok(Some(m)) => m,
        _ => return None,
    };

    let path = match dispatch::locate_package_binary(&metadata, cmd) {
        Ok(p) => p,
        Err(_) => return None,
    };

    Some(GlobalBinary {
        is_js: metadata.is_js_binary(cmd),
        node_version: metadata.platform.node.clone(),
        path,
    })
}

/// Execute a binary that is not managed by vp, with the tools of the project on `PATH`.
fn execute_binary(bin: &AbsolutePath, args: &[String], cwd: &AbsolutePath) -> i32 {
    match tool_env(cwd) {
        Ok(env) => crate::shim::exec::exec_tool(bin, args, env),
        Err(error) => {
            output::error(&format!("vpx: {error}"));
            1
        }
    }
}

/// Execute the file that a package declares as its binary, without a launcher.
async fn execute_package_file(file: &AbsolutePath, args: &[String], cwd: &AbsolutePath) -> i32 {
    // A `#!` line can have Node.js options, so let the system read it if it can.
    if vpx_script::has_usable_shebang(file) || !is_javascript_binary(file).unwrap_or(false) {
        return execute_binary(file, args, cwd);
    }
    let mut node_args = vec![file.as_path().display().to_string()];
    node_args.extend_from_slice(args);
    vpx_script::run_node(node_args, cwd).await
}

/// Execute a globally installed binary.
///
/// Ensures the required Node.js version is installed, prepends its bin dir
/// and local node_modules/.bin dirs to PATH, then executes. The Node.js
/// directory is not added under `VP_ENV_FORBIDDEN=1`, where Node.js comes from PATH.
async fn execute_global_binary(bin: GlobalBinary, args: &[String], cwd: &AbsolutePath) -> i32 {
    // Ensure Node.js is installed and locate its binary
    let node_path = match dispatch::resolve_env_forbidden_tool("node") {
        Some(Ok(path)) => path,
        Some(Err(e)) => {
            output::error(&format!("vpx: {e}"));
            return 1;
        }
        None => match dispatch::ensure_installed(&bin.node_version).await {
            Ok(p) => p,
            Err(e) => {
                output::error(&format!("vpx: Failed to install Node {}: {e}", bin.node_version));
                return 1;
            }
        },
    };

    // Prepend Node.js bin dir to PATH
    let mut child_env = ToolPathEnv::from_env();
    if !vp_shared::EnvConfig::get().env_forbidden {
        let node_bin_dir = node_path.parent().expect("Node has no parent directory");
        if let Err(error) = child_env.prepend(node_bin_dir, &["node"], PrependOptions::default()) {
            output::error(&format!("vpx: {error}"));
            return 1;
        }
    }

    if let Err(error) = prepend_node_modules_bin_to_path(cwd, &mut child_env) {
        output::error(&format!("vpx: {error}"));
        return 1;
    }

    if bin.is_js {
        // Execute: node <binary_path> <args>
        let mut full_args = vec![bin.path.as_path().display().to_string()];
        full_args.extend(args.iter().cloned());
        crate::shim::exec::exec_tool(&node_path, &full_args, child_env)
    } else {
        crate::shim::exec::exec_tool(&bin.path, args, child_env)
    }
}

/// Find the program that an explicit path names, relative to `cwd`.
///
/// A package directory names no program: `vp dlx` runs it. It is checked first because
/// on Windows the `PATHEXT` lookup, which finds `tool.cmd` for `./tool`, would also find
/// a `tool.cmd` next to a `tool` directory.
fn find_explicit_program(path: &str, cwd: &AbsolutePath) -> Option<AbsolutePathBuf> {
    if cwd.join(path).as_path().is_dir() {
        return None;
    }
    vp_command::resolve_bin(path, None, cwd).ok()
}

/// Find a command on system PATH, excluding the vite-plus bin directory.
///
/// This prevents vpx from finding itself (or other vite-plus shims) on PATH.
fn find_on_path(cmd: &str) -> Option<AbsolutePathBuf> {
    let bin_dir = config::get_bin_dir().ok();
    let path_var = std::env::var_os("PATH")?;

    // Filter PATH to exclude vite-plus bin directory
    let filtered_paths: Vec<_> = std::env::split_paths(&path_var)
        .filter(|p| {
            if let Some(ref bin) = bin_dir {
                if p == bin.as_path() {
                    return false;
                }
            }
            true
        })
        .collect();

    let filtered_path = std::env::join_paths(filtered_paths).ok()?;
    let cwd = vt_path::current_dir().ok()?;
    vp_command::resolve_bin(cmd, Some(&filtered_path), &cwd).ok()
}

/// The child environment for a tool that vpx found locally or on PATH.
///
/// Under `VP_ENV_FORBIDDEN=1` it fails when a managed Node.js comes first on
/// the child PATH, where the tool's shebang and scripts would find it.
fn tool_env(cwd: &AbsolutePath) -> Result<ToolPathEnv, String> {
    let env = local_bin_env(cwd).map_err(|error| error.to_string())?;
    dispatch::ensure_env_forbidden_child_node(&env).map_err(|error| error.to_string())?;
    Ok(env)
}

/// Prepend all `node_modules/.bin` directories from cwd upward to PATH.
///
/// Walks up from cwd and prepends each existing `node_modules/.bin` directory
/// to PATH so that sub-processes also resolve local binaries first.
/// This process's environment with every `node_modules/.bin` from `cwd` up first on
/// `PATH`, nearest first.
pub(crate) fn local_bin_env(cwd: &AbsolutePath) -> std::io::Result<ToolPathEnv> {
    let mut env = ToolPathEnv::from_env();
    prepend_node_modules_bin_to_path(cwd, &mut env)?;
    Ok(env)
}

fn prepend_node_modules_bin_to_path(
    cwd: &AbsolutePath,
    env: &mut ToolPathEnv,
) -> std::io::Result<()> {
    // Collect dirs bottom-up, then prepend in reverse so nearest is first
    let mut bin_dirs = Vec::new();
    let mut current = cwd;
    loop {
        let bin_dir = current.join("node_modules").join(".bin");
        if bin_dir.as_path().is_dir() {
            bin_dirs.push(bin_dir);
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => break,
        }
    }

    // Prepend in reverse order so the nearest (deepest) directory ends up first
    for dir in bin_dirs.iter().rev() {
        env.prepend(dir, &[], PrependOptions { dedupe_anywhere: true })?;
    }
    Ok(())
}

/// Walk up from `cwd` looking for `node_modules/.bin/<cmd>`.
///
/// On Windows, also checks for `.cmd` extension.
/// Returns the absolute path to the binary if found.
pub fn find_local_binary(cwd: &AbsolutePath, cmd: &str) -> Option<AbsolutePathBuf> {
    let mut current = cwd;
    loop {
        let bin_dir = current.join("node_modules").join(".bin");

        #[cfg(not(windows))]
        {
            let bin_path = bin_dir.join(cmd);
            if bin_path.as_path().exists() {
                return Some(bin_path);
            }
        }

        #[cfg(windows)]
        {
            let cmd_path = bin_dir.join(format!("{cmd}.cmd"));
            if cmd_path.as_path().exists() {
                return Some(cmd_path);
            }
        }

        // Move to parent directory
        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => return None, // Reached filesystem root
        }
    }
}

/// What the package that `vpx <name>` names can run.
#[derive(Debug, PartialEq, Eq)]
enum InstalledPackage {
    /// The file that its manifest declares
    Binary(AbsolutePathBuf),
    /// Its binaries, if it does not have exactly one
    NoSingleBinary(Vec<String>),
}

/// Find what `name` runs without a download, from `cwd` up. Like `npm exec`, look for a
/// command of the project itself, then for an installed package of that name or an alias of it
/// (`"typescript-next": "npm:typescript@7"`).
///
/// Use the binary of a package only if there is no choice: it has one, several names for the
/// same file, or one with the name of the package without its scope. Two packages can declare
/// the same command, and `node_modules/.bin` has only one of them, so return the file of this
/// package. Mirrors `findInstalledPackage` in `packages/cli/src/vpx-script.ts`.
fn find_installed_package(cwd: &AbsolutePath, name: &str) -> Option<InstalledPackage> {
    validate_package_name(name).ok()?;
    let mut current = cwd;
    loop {
        if let Some(manifest) = read_manifest(current)
            && let Some((_, file)) = package_binaries(&manifest, current)
                .into_iter()
                .find(|(bin, file)| bin == name && file.as_path().is_file())
        {
            return Some(InstalledPackage::Binary(file));
        }

        let node_modules = current.join("node_modules");
        let package_dir = node_modules.join(name);
        let package = read_manifest(&package_dir)
            .map(|manifest| (manifest, package_dir))
            .or_else(|| find_alias(&node_modules, name));
        if let Some((manifest, package_dir)) = package {
            let mut bins = package_binaries(&manifest, &package_dir);
            let unscoped = name.rsplit('/').next().unwrap_or(name);
            let index = match bins.as_slice() {
                [(_, first), rest @ ..] if rest.iter().all(|(_, file)| file == first) => Some(0),
                _ => bins.iter().position(|(bin, _)| bin == unscoped),
            };
            let Some(index) = index else {
                let names = bins.into_iter().map(|(bin, _)| bin).collect();
                return Some(InstalledPackage::NoSingleBinary(names));
            };
            let (_, file) = bins.swap_remove(index);
            return file.as_path().is_file().then_some(InstalledPackage::Binary(file));
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => return None,
        }
    }
}

fn read_manifest(package_dir: &AbsolutePath) -> Option<serde_json::Value> {
    let manifest = std::fs::read(package_dir.join("package.json").as_path()).ok()?;
    serde_json::from_slice(&manifest).ok()
}

/// Each binary of a package with its file, which can be missing.
fn package_binaries(
    manifest: &serde_json::Value,
    package_dir: &AbsolutePath,
) -> Vec<(String, AbsolutePathBuf)> {
    extract_binaries(manifest, package_dir)
        .into_iter()
        .filter_map(|bin| Some((bin.name, package_dir.join(bin.path).clean()?)))
        .collect()
}

/// Find the package `name` in a `node_modules` directory under another name. With several
/// aliases, such as one for each major version, none of them is the right one.
fn find_alias(
    node_modules: &AbsolutePath,
    name: &str,
) -> Option<(serde_json::Value, AbsolutePathBuf)> {
    let entries = |dir: &AbsolutePath| {
        std::fs::read_dir(dir.as_path())
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| AbsolutePathBuf::new(entry.path()))
            .collect::<Vec<_>>()
    };
    let starts_with = |dir: &AbsolutePathBuf, char: u8| {
        dir.as_path().file_name().is_some_and(|name| name.as_encoded_bytes()[0] == char)
    };
    let mut aliases = entries(node_modules)
        .into_iter()
        .filter(|dir| !starts_with(dir, b'.'))
        .flat_map(|dir| if starts_with(&dir, b'@') { entries(&dir) } else { vec![dir] })
        .filter_map(|dir| Some((read_manifest(&dir)?, dir)))
        .filter(|(manifest, _)| manifest["name"] == name);
    aliases.next().filter(|_| aliases.next().is_none())
}

/// Check if a package spec includes a version (e.g., `eslint@9`).
///
/// Scoped packages like `@vue/cli` are not version specs, but
/// `@vue/cli@5.0.0` is. An `@` in an explicit path, as in `./@scope/deploy.sh`, is part
/// of the path. A `file:` spec names its source, as a version does.
pub fn has_version_spec(spec: &str) -> bool {
    if vpx_script::is_explicit_path(spec) {
        return false;
    }
    if spec.starts_with("file:") {
        return true;
    }
    if spec.starts_with('@') {
        // Scoped package: @scope/pkg@version
        if let Some(slash_pos) = spec.find('/') {
            return spec[slash_pos + 1..].contains('@');
        }
        // Just "@scope" with no slash — not a valid spec, no version
        return false;
    }
    spec.contains('@')
}

/// Extract the command/binary name from a package spec.
///
/// Examples:
/// - `eslint` → `eslint`
/// - `eslint@9` → `eslint`
/// - `@vue/cli` → `cli`
/// - `@vue/cli@5.0.0` → `cli`
/// - `./@scope/deploy.sh` → `./@scope/deploy.sh`
fn extract_command_name(spec: &str) -> String {
    if vpx_script::is_explicit_path(spec) {
        return spec.to_string();
    }
    if spec.starts_with('@') {
        // Scoped package: @scope/pkg or @scope/pkg@version
        if let Some(slash_pos) = spec.find('/') {
            let after_slash = &spec[slash_pos + 1..];
            // Strip version if present
            if let Some(at_pos) = after_slash.find('@') {
                return after_slash[..at_pos].to_string();
            }
            return after_slash.to_string();
        }
        // Just "@scope" — use as-is (unusual case)
        return spec.to_string();
    }
    // Unscoped: pkg or pkg@version
    if let Some(at_pos) = spec.find('@') { spec[..at_pos].to_string() } else { spec.to_string() }
}

/// Parse vpx flags from the argument slice.
///
/// All flags must come before the first positional argument (npx-style).
/// Returns the parsed flags and remaining positional arguments.
pub fn parse_vpx_args(args: &[String]) -> (VpxFlags, Vec<String>) {
    let mut flags = VpxFlags::default();
    let mut positional = Vec::new();
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];

        // Once we see a non-flag argument, everything else is positional
        if !arg.starts_with('-') {
            positional.extend_from_slice(&args[i..]);
            break;
        }

        match arg.as_str() {
            "-p" | "--package" => {
                i += 1;
                if i < args.len() {
                    flags.packages.push(args[i].clone());
                }
            }
            "-c" | "--shell-mode" => {
                flags.shell_mode = true;
            }
            "-s" | "--silent" => {
                flags.silent = true;
            }
            "-y" | "--yes" => {
                flags.yes = true;
            }
            // Without a value, `--tsconfig` stays positional, where script detection
            // reports the missing path as it does after Node.js options.
            "--tsconfig" if i + 1 == args.len() => {
                positional.extend_from_slice(&args[i..]);
                break;
            }
            "--tsconfig" => {
                i += 1;
                flags.tsconfig = Some(args[i].clone());
            }
            "-h" | "--help" => {
                flags.help = true;
            }
            "-v" | "--version" => {
                flags.version = true;
            }
            other => {
                // Handle --package=VALUE
                if let Some(value) = other.strip_prefix("--package=") {
                    flags.packages.push(value.to_string());
                } else if let Some(value) = other.strip_prefix("-p=") {
                    flags.packages.push(value.to_string());
                } else if let Some(value) = other.strip_prefix("--tsconfig=") {
                    flags.tsconfig = Some(value.to_string());
                } else {
                    // Unknown flag — treat as start of positional args
                    positional.extend_from_slice(&args[i..]);
                    break;
                }
            }
        }

        i += 1;
    }

    (flags, positional)
}

#[cfg(test)]
mod tests {
    use vp_shared::env_vars;

    use super::*;

    /// `packageSpecs` in `vpx_script_cases.json`, which
    /// `packages/cli/src/__tests__/vpx-script.spec.ts` checks against the project-local
    /// bin's port of these two functions.
    #[test]
    fn shared_package_specs() {
        let table = super::vpx_script::shared_table();
        let specs = table["packageSpecs"].as_array().unwrap();
        assert!(!specs.is_empty());
        for case in specs {
            let spec = case["spec"].as_str().unwrap();
            assert_eq!(has_version_spec(spec), case["versioned"].as_bool().unwrap(), "{spec}");
            assert_eq!(extract_command_name(spec), case["command"].as_str().unwrap(), "{spec}");
        }
    }

    // =========================================================================
    // has_version_spec tests
    // =========================================================================

    #[test]
    fn test_has_version_spec_simple_package() {
        assert!(!has_version_spec("eslint"));
    }

    #[test]
    fn test_has_version_spec_with_version() {
        assert!(has_version_spec("eslint@9"));
    }

    #[test]
    fn test_has_version_spec_with_full_version() {
        assert!(has_version_spec("typescript@5.5.4"));
    }

    #[test]
    fn test_has_version_spec_scoped_package_no_version() {
        assert!(!has_version_spec("@vue/cli"));
    }

    #[test]
    fn test_has_version_spec_scoped_package_with_version() {
        assert!(has_version_spec("@vue/cli@5.0.0"));
    }

    #[test]
    fn test_has_version_spec_scoped_no_slash() {
        assert!(!has_version_spec("@vue"));
    }

    #[test]
    fn test_has_version_spec_with_tag() {
        assert!(has_version_spec("eslint@latest"));
    }

    // =========================================================================
    // extract_command_name tests
    // =========================================================================

    #[test]
    fn test_extract_command_name_simple() {
        assert_eq!(extract_command_name("eslint"), "eslint");
    }

    #[test]
    fn test_extract_command_name_with_version() {
        assert_eq!(extract_command_name("eslint@9"), "eslint");
    }

    #[test]
    fn test_extract_command_name_scoped() {
        assert_eq!(extract_command_name("@vue/cli"), "cli");
    }

    #[test]
    fn test_extract_command_name_scoped_with_version() {
        assert_eq!(extract_command_name("@vue/cli@5.0.0"), "cli");
    }

    #[test]
    fn test_extract_command_name_create_vue() {
        assert_eq!(extract_command_name("create-vue"), "create-vue");
    }

    // =========================================================================
    // parse_vpx_args tests
    // =========================================================================

    #[test]
    fn test_parse_vpx_args_simple_command() {
        let args: Vec<String> = vec!["eslint".into(), ".".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(flags.packages.is_empty());
        assert!(!flags.shell_mode);
        assert!(!flags.silent);
        assert!(!flags.help);
        assert_eq!(positional, vec!["eslint", "."]);
    }

    #[test]
    fn test_parse_vpx_args_with_package_flag() {
        let args: Vec<String> =
            vec!["-p".into(), "cowsay".into(), "-c".into(), "echo hi | cowsay".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert_eq!(flags.packages, vec!["cowsay"]);
        assert!(flags.shell_mode);
        assert_eq!(positional, vec!["echo hi | cowsay"]);
    }

    #[test]
    fn test_parse_vpx_args_with_long_package_flag() {
        let args: Vec<String> = vec!["--package".into(), "yo".into(), "yo".into(), "webapp".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert_eq!(flags.packages, vec!["yo"]);
        assert_eq!(positional, vec!["yo", "webapp"]);
    }

    #[test]
    fn test_parse_vpx_args_with_package_equals() {
        let args: Vec<String> = vec!["--package=cowsay".into(), "cowsay".into(), "hello".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert_eq!(flags.packages, vec!["cowsay"]);
        assert_eq!(positional, vec!["cowsay", "hello"]);
    }

    #[test]
    fn test_parse_vpx_args_multiple_packages() {
        let args: Vec<String> = vec![
            "-p".into(),
            "cowsay".into(),
            "-p".into(),
            "lolcatjs".into(),
            "-c".into(),
            "echo hi | cowsay | lolcatjs".into(),
        ];
        let (flags, positional) = parse_vpx_args(&args);
        assert_eq!(flags.packages, vec!["cowsay", "lolcatjs"]);
        assert!(flags.shell_mode);
        assert_eq!(positional, vec!["echo hi | cowsay | lolcatjs"]);
    }

    #[test]
    fn test_parse_vpx_args_silent() {
        let args: Vec<String> = vec!["-s".into(), "create-vue".into(), "my-app".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(flags.silent);
        assert_eq!(positional, vec!["create-vue", "my-app"]);
    }

    #[test]
    fn test_parse_vpx_args_yes() {
        for flag in ["-y", "--yes"] {
            let args: Vec<String> =
                [flag, "cowsay", "-y"].iter().map(ToString::to_string).collect();
            let (flags, positional) = parse_vpx_args(&args);
            assert!(flags.yes);
            assert_eq!(positional, vec!["cowsay", "-y"]);
        }
        assert!(!parse_vpx_args(&["cowsay".to_string(), "--yes".to_string()]).0.yes);
    }

    #[test]
    fn test_parse_vpx_args_help() {
        let args: Vec<String> = vec!["--help".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(flags.help);
        assert!(positional.is_empty());
    }

    #[test]
    fn test_parse_vpx_args_version() {
        for flag in ["-v", "--version"] {
            let args: Vec<String> = vec![flag.into()];
            let (flags, positional) = parse_vpx_args(&args);
            assert!(flags.version, "{flag}");
            assert!(positional.is_empty());
        }
        // After the script, `--version` belongs to the script.
        let args: Vec<String> = vec!["./a.ts".into(), "--version".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(!flags.version);
        assert_eq!(positional, args);
    }

    #[test]
    fn test_parse_vpx_args_tsconfig() {
        let args: Vec<String> =
            vec!["--tsconfig".into(), "a.json".into(), "--tsconfig=b.json".into(), "./a.ts".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert_eq!(flags.tsconfig.as_deref(), Some("b.json"));
        assert_eq!(positional, vec!["./a.ts".to_string()]);

        let (flags, positional) = parse_vpx_args(&["--tsconfig".to_string()]);
        assert_eq!(flags.tsconfig, None);
        assert_eq!(positional, vec!["--tsconfig".to_string()]);
    }

    #[test]
    fn test_parse_vpx_args_no_args() {
        let args: Vec<String> = vec![];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(flags.packages.is_empty());
        assert!(!flags.shell_mode);
        assert!(!flags.silent);
        assert!(!flags.help);
        assert!(positional.is_empty());
    }

    #[test]
    fn test_parse_vpx_args_unknown_flag_becomes_positional() {
        let args: Vec<String> = vec!["--inspect".into()];
        let (flags, positional) = parse_vpx_args(&args);
        assert!(!flags.help);
        assert_eq!(positional, vec!["--inspect"]);
    }

    // =========================================================================
    // find_local_binary tests
    // =========================================================================

    #[test]
    fn test_find_local_binary_in_cwd() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create node_modules/.bin/eslint and eslint.cmd
        let bin_dir = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        // Unix script
        std::fs::write(bin_dir.join("eslint"), "#!/bin/sh\n").unwrap();
        #[cfg(windows)]
        std::fs::write(bin_dir.join("eslint.cmd"), "@eslint %*\r\n").unwrap();

        #[cfg(not(windows))]
        let eslint_path = bin_dir.join("eslint");
        #[cfg(windows)]
        let eslint_path = bin_dir.join("eslint.cmd");

        let result = find_local_binary(&temp_path, "eslint");
        assert!(result.is_some());
        assert_eq!(result.unwrap().as_path(), eslint_path.as_path());
    }

    #[test]
    fn test_find_local_binary_walks_up() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create node_modules/.bin/eslint and eslint.cmd at root
        let bin_dir = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::write(bin_dir.join("eslint"), "#!/bin/sh\n").unwrap();
        #[cfg(windows)]
        std::fs::write(bin_dir.join("eslint.cmd"), "@eslint %*\r\n").unwrap();

        #[cfg(not(windows))]
        let eslint_path = bin_dir.join("eslint");
        #[cfg(windows)]
        let eslint_path = bin_dir.join("eslint.cmd");

        // Create nested directory
        let nested_dir = temp_path.join("packages").join("app");
        std::fs::create_dir_all(&nested_dir).unwrap();

        let nested_abs = AbsolutePathBuf::new(nested_dir.as_path().to_path_buf()).unwrap();
        let result = find_local_binary(&nested_abs, "eslint");
        assert!(result.is_some());
        assert_eq!(result.unwrap().as_path(), eslint_path.as_path());
    }

    #[test]
    fn test_find_local_binary_not_found() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let result = find_local_binary(&temp_path, "nonexistent-tool");
        assert!(result.is_none());
    }

    #[test]
    fn test_find_local_binary_prefers_nearest() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create eslint at root
        let root_bin = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&root_bin).unwrap();
        std::fs::write(root_bin.join("eslint"), "root").unwrap();
        #[cfg(windows)]
        std::fs::write(root_bin.join("eslint.cmd"), "@eslint %*\r\n").unwrap();

        // Create eslint in nested package
        let nested = temp_path.join("packages").join("app");
        let nested_bin = nested.join("node_modules").join(".bin");
        std::fs::create_dir_all(&nested_bin).unwrap();
        std::fs::write(nested_bin.join("eslint"), "nested").unwrap();
        #[cfg(windows)]
        std::fs::write(nested_bin.join("eslint.cmd"), "@eslint %*\r\n").unwrap();

        #[cfg(not(windows))]
        let nested_bin = nested_bin.join("eslint");
        #[cfg(windows)]
        let nested_bin = nested_bin.join("eslint.cmd");

        let nested_abs = AbsolutePathBuf::new(nested.as_path().to_path_buf()).unwrap();
        let result = find_local_binary(&nested_abs, "eslint");
        assert!(result.is_some());
        // Should find the nested one first
        let found = result.unwrap();
        assert_eq!(found.as_path(), nested_bin.as_path());
    }

    #[cfg(windows)]
    #[test]
    fn test_find_local_binary_windows_prefers_cmd_over_extensionless() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let bin_dir = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::write(bin_dir.join("playwright"), "#!/bin/sh\n").unwrap();
        std::fs::write(bin_dir.join("playwright.cmd"), "@playwright %*\r\n").unwrap();

        let result = find_local_binary(&temp_path, "playwright");
        assert!(result.is_some());
        assert_eq!(result.unwrap().as_path(), bin_dir.join("playwright.cmd").as_path());
    }

    #[cfg(windows)]
    #[test]
    fn test_find_local_binary_windows_ignores_extensionless_only() {
        let temp_dir = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let bin_dir = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::write(bin_dir.join("playwright"), "#!/bin/sh\n").unwrap();

        let result = find_local_binary(&temp_path, "playwright");
        assert!(result.is_none());
    }

    // =========================================================================
    // find_installed_package tests
    // =========================================================================

    #[test]
    fn finds_the_file_of_an_installed_package() {
        #[derive(serde::Deserialize)]
        struct Cases {
            #[serde(rename = "installedPackages")]
            installed_packages: InstalledPackages,
        }
        #[derive(serde::Deserialize)]
        struct InstalledPackages {
            cwd: String,
            manifests: std::collections::BTreeMap<String, serde_json::Value>,
            files: Vec<String>,
            cases: std::collections::BTreeMap<String, serde_json::Value>,
        }
        let Cases { installed_packages: table } =
            serde_json::from_str(include_str!("vpx_script_cases.json")).unwrap();

        let temp_dir = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let write = |path: &str, content: &str| {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path.as_path(), content).unwrap();
        };
        for (dir, manifest) in &table.manifests {
            write(&format!("{dir}/package.json"), &manifest.to_string());
        }
        for file in &table.files {
            write(file, "");
        }

        let cwd = root.join(&table.cwd);
        for (name, expected) in table.cases {
            let actual = match find_installed_package(&cwd, &name) {
                Some(InstalledPackage::Binary(file)) => {
                    let file = file.as_path().strip_prefix(root.as_path()).unwrap();
                    serde_json::json!(
                        file.to_str().unwrap().split('\\').collect::<Vec<_>>().join("/")
                    )
                }
                Some(InstalledPackage::NoSingleBinary(names)) => serde_json::json!(names),
                None => serde_json::Value::Null,
            };
            assert_eq!(actual, expected, "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_system_reads_the_shebang_of_an_executable_file() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir = tempfile::tempdir().unwrap();
        let file = AbsolutePathBuf::new(temp_dir.path().join("cli.js")).unwrap();
        for (content, mode, expected) in [
            ("#!/usr/bin/env -S node --no-warnings\n", 0o755, true),
            ("#!/usr/bin/env node\n", 0o644, false),
            ("#!/usr/bin/env node\r\n", 0o755, false),
            ("console.log(1)\n", 0o755, false),
        ] {
            std::fs::write(file.as_path(), content).unwrap();
            std::fs::set_permissions(file.as_path(), std::fs::Permissions::from_mode(mode))
                .unwrap();
            assert_eq!(vpx_script::has_usable_shebang(&file), expected, "{content:?} {mode:o}");
        }
    }

    // =========================================================================
    // find_explicit_program tests
    // =========================================================================

    /// Write a program at `path`; on Windows, the `.cmd` that `PATHEXT` finds for it.
    fn write_program(path: &AbsolutePath) -> AbsolutePathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        #[cfg(windows)]
        let path = AbsolutePathBuf::new(path.as_path().with_extension("cmd")).unwrap();
        std::fs::write(path.as_path(), "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path.as_path(), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        path.to_absolute_path_buf()
    }

    #[test]
    fn test_find_explicit_program_runs_the_named_version() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let app = root.join("apps").join("web");
        let root_tool = write_program(&root.join("node_modules/@acme/tool/bin/tool"));
        let app_tool = write_program(&app.join("node_modules/@acme/tool/bin/tool"));

        let find = |path: &str| {
            let found = find_explicit_program(path, &app).unwrap();
            std::fs::canonicalize(found.as_path()).unwrap()
        };
        let canonical = |path: &AbsolutePath| std::fs::canonicalize(path.as_path()).unwrap();
        assert_eq!(find("../../node_modules/@acme/tool/bin/tool"), canonical(&root_tool));
        assert_eq!(find("./node_modules/@acme/tool/bin/tool"), canonical(&app_tool));
    }

    #[test]
    fn test_find_explicit_program_ignores_package_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_dir = root.join("tool");
        std::fs::create_dir_all(&package_dir).unwrap();
        std::fs::write(package_dir.join("package.json"), "{}").unwrap();
        // The sibling that the `PATHEXT` lookup finds for `./tool`.
        #[cfg(windows)]
        write_program(&package_dir);

        assert!(find_explicit_program("./tool", &root).is_none());
        assert!(find_explicit_program(package_dir.as_path().to_str().unwrap(), &root).is_none());
    }

    // =========================================================================
    // find_global_binary tests
    // =========================================================================

    #[tokio::test]
    async fn test_find_global_binary_not_installed() {
        // A binary that doesn't exist in any global package should return None
        let result = find_global_binary("nonexistent-vpx-test-binary-xyz").await;
        assert!(result.is_none());
    }

    // =========================================================================
    // find_on_path tests
    // =========================================================================

    #[cfg(unix)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(path.as_path(), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path.as_path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(windows)]
    fn create_fake_executable(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
        let path = dir.join(format!("{name}.exe"));
        std::fs::write(&path, "fake").unwrap();
        path
    }

    #[test]
    fn test_find_on_path_finds_tool() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("bin_test");
        std::fs::create_dir_all(&dir).unwrap();
        create_fake_executable(&dir, "vpx-test-tool-abc");

        temp_env::with_var("PATH", Some(dir.as_os_str()), || {
            let result = find_on_path("vpx-test-tool-abc");
            assert!(result.is_some());
        });
    }

    #[test]
    fn test_find_on_path_excludes_vp_bin_dir() {
        let temp = tempfile::tempdir().unwrap();

        // Set up a fake vite-plus home with bin dir
        let fake_home = temp.path().join("vite-plus-home");
        let fake_bin = fake_home.join("bin");
        std::fs::create_dir_all(&fake_bin).unwrap();
        create_fake_executable(&fake_bin, "vpx-excluded-tool");

        // Set up another directory with the same tool
        let other_dir = temp.path().join("other_bin");
        std::fs::create_dir_all(&other_dir).unwrap();
        create_fake_executable(&other_dir, "vpx-excluded-tool");

        let path = std::env::join_paths([fake_bin.as_path(), other_dir.as_path()]).unwrap();

        vp_shared::EnvConfig::with_vars(
            [("PATH", path.as_os_str()), (env_vars::VP_HOME, fake_home.as_os_str())],
            |_| {
                let result = find_on_path("vpx-excluded-tool");
                assert!(result.is_some());
                // Should find the one in other_dir, not fake_bin
                assert!(
                    result.unwrap().as_path().starts_with(&other_dir),
                    "Should skip vite-plus bin dir and find tool in other directory"
                );
            },
        );
    }

    // =========================================================================
    // prepend_node_modules_bin_to_path tests
    // =========================================================================

    #[test]
    fn test_prepend_node_modules_bin_to_path() {
        let temp = tempfile::tempdir().unwrap();
        let temp_path = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();

        // Create node_modules/.bin at root
        let root_bin = temp_path.join("node_modules").join(".bin");
        std::fs::create_dir_all(&root_bin).unwrap();

        // Create node_modules/.bin in nested package
        let nested = temp_path.join("packages").join("app");
        let nested_bin = nested.join("node_modules").join(".bin");
        std::fs::create_dir_all(&nested_bin).unwrap();

        let mut env = ToolPathEnv::new("/usr/bin".into(), "node");
        prepend_node_modules_bin_to_path(&nested, &mut env).unwrap();
        let envs = env.into_envs();
        let paths: Vec<_> = std::env::split_paths(&envs[0].1).collect();
        assert_eq!(paths[0], nested_bin.as_path().to_path_buf());
        assert_eq!(paths[1], root_bin.as_path().to_path_buf());
        assert_eq!(envs[1].1, "node");
    }
}
