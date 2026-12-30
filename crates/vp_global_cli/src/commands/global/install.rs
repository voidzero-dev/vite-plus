//! Global package installation handling.

use std::{
    collections::HashSet,
    fs::{File, OpenOptions, TryLockError},
    io::{Read, Write},
};

use console::style;
use futures::{StreamExt, stream::FuturesUnordered};
use indexmap::IndexMap;
use uuid::Uuid;
use vp_cli_help::error::format_command_args;
use vp_js_runtime::NodeProvider;
use vp_shared::{output, progress::Progress};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::{
    commands::{
        env::{
            bin_config::{BinConfig, validate_bin_name},
            config::{
                get_bin_dir, get_node_modules_dir, resolve_global_version, resolve_version_alias,
            },
            package_metadata::{
                PackageMetadata, RegistryInstall, is_legacy_install_id, is_nested_install_id,
            },
        },
        global::{
            LEGACY_PACKAGE_MANAGER_PACKAGES, NpmRegistry, bin_lock, deprecation_message,
            exact_version_spec, is_local_package_spec, non_registry_spec, parse_package_spec,
            real_folder_path, split_package_spec, unsupported_node_message, update_version_spec,
            version_satisfies,
        },
    },
    error::Error,
};

mod reuse;
pub(crate) use reuse::is_executable_file;

struct Package<'a> {
    target: &'a InstallTarget,
    install: Option<InstallOutcome>,
}

enum InstallOutcome {
    Reused(String),
    Prepared(Box<InstalledPackage>),
}

struct InstalledPackage {
    registry_install: Option<RegistryInstall>,
    installed_version: Option<String>,
    /// The package's `engines.node` constraint.
    node_engine: Option<String>,
    /// Install scripts that npm did not run, see [`blocked_scripts`].
    blocked_scripts: Vec<String>,
    bin_names: Vec<String>,
    js_bins: HashSet<String>,
    install_id: String,
    install_dir: AbsolutePathBuf,
    /// Keep the new prefix alive until activation and cleanup finish.
    lock_file: File,
}

type InstallError = (Option<String>, Box<Error>);

fn package_error(package_name: &str, error: impl Into<Error>) -> InstallError {
    (Some(package_name.to_string()), Box::new(error.into()))
}

/// Absolute `vp` path for package shims. The path is
/// `<DATA>/current/bin/vp`, or `vp.exe` on Windows.
pub(crate) fn package_shim_target() -> AbsolutePathBuf {
    vp_shared::EnvConfig::get()
        .dirs
        .data
        .join("current")
        .join("bin")
        .join(vp_shared::VP_BINARY_NAME)
}

/// Whether `shim_path` is a Vite+ shim for this install's `vp`.
///
/// On Unix, accept a symlink to [`package_shim_target`]. Resolve a relative
/// target from the shim parent. Also accept a working link to a `vp` binary for
/// development and `vp env setup` layouts.
///
/// On Windows, accept a symlink to `vp` or `vp.exe`, or accept `vp-use.cmd`.
/// Also accept a trampoline when its `<name>.shim` records this install's data
/// root. A regular file does not prove ownership. A bin from an explicit
/// override group can contain unrelated executables such as `node.exe` and
/// `npm.exe`.
pub(crate) fn is_vp_shim_target(shim_path: &vt_path::AbsolutePath) -> bool {
    match std::fs::read_link(shim_path.as_path()) {
        Ok(target) => {
            if cfg!(windows) {
                target
                    .file_name()
                    .is_some_and(|name| name == vp_shared::VP_BINARY_NAME || name == "vp")
            } else {
                let expected = package_shim_target();
                let resolved = shim_path.parent().and_then(|parent| parent.join(&target).clean());
                resolved.as_ref().is_some_and(|path| path.as_path() == expected.as_path())
                    || (target.file_name().is_some_and(|name| name == "vp")
                        && std::fs::exists(shim_path.as_path()).unwrap_or(false))
            }
        }
        Err(_) => cfg!(windows) && windows_regular_file_is_vp_shim(shim_path),
    }
}

/// Windows trampoline / `vp-use.cmd` ownership check.
fn windows_regular_file_is_vp_shim(shim_path: &vt_path::AbsolutePath) -> bool {
    if !shim_path.as_path().is_file() {
        return false;
    }
    if shim_path.as_path().file_name().is_some_and(|name| name == "vp-use.cmd") {
        return true;
    }
    vp_shared::EnvConfig::get().dirs.owns_windows_trampoline(shim_path.as_path())
}

/// Check whether a binary name is a shim Vite+ owns unconditionally: core
/// shims plus the default env shims.
/// Protected shims are never removed or created on behalf of packages.
pub(crate) fn is_protected_shim(bin_name: &str, ignore_case: bool) -> bool {
    let bin_name =
        if cfg!(target_os = "linux") || !ignore_case { bin_name } else { &bin_name.to_lowercase() };
    bin_name == "vp" || crate::shim::DEFAULT_SHIM_TOOLS.contains(&bin_name)
}

/// Options for [`install`].
pub struct InstallOptions<'a> {
    /// Node.js version to install with; `None` uses [`resolve_global_version`].
    pub node_version: Option<&'a str>,
    /// Reinstall even if unchanged and auto-uninstall packages whose binaries conflict.
    pub force: bool,
    /// Do not run lifecycle scripts.
    pub ignore_scripts: bool,
    /// Number of packages to install in parallel.
    pub concurrency: usize,
    /// Whether this is a `vp update -g` operation.
    pub update: bool,
}

/// A package to install.
pub struct InstallTarget {
    /// Spec the installed package records for later updates.
    pub spec: String,
    /// Registry version to install. npm's own resolution of a range or bare
    /// name prefers releases whose `engines` fit the current Node.js, so it
    /// can pick another version than the caller resolved.
    pub version: Option<String>,
    /// Registry deprecation message of `version`. npm prints its own warning
    /// only in output that stays hidden on success.
    pub deprecated: Option<String>,
}

impl From<String> for InstallTarget {
    fn from(spec: String) -> Self {
        Self { spec, version: None, deprecated: None }
    }
}

/// Install global packages in parallel.
pub async fn install(
    targets: &[InstallTarget],
    options: InstallOptions<'_>,
) -> Result<(), InstallError> {
    let InstallOptions { node_version, force, update, .. } = options;
    if targets.is_empty() {
        return Ok(());
    }

    let operation_past = if update { "Updated" } else { "Installed" };

    // 1. Parse package specs and skip legacy globals now provided by Vite+.
    let mut packages = IndexMap::<String, Package>::new();
    for target in targets {
        let (package_name, _) =
            parse_package_spec(&target.spec).map_err(|error| package_error(&target.spec, error))?;
        if package_name == "corepack" {
            return Err(package_error(
                &package_name,
                Error::Other("'vp install -g corepack' is no longer supported.".into()),
            ));
        }
        // An update of all packages finds a copy that an older `vp install -g vite-plus` recorded.
        if package_name == "vite-plus" {
            output::warn(
                "Skipped vite-plus, because `vp update -g` cannot update the global CLI. \
                 Run `vp remove -g vite-plus` to remove this copy.",
            );
            continue;
        }
        if LEGACY_PACKAGE_MANAGER_PACKAGES.contains(&package_name.as_str()) {
            output::warn(&format!("Vite+ already includes '{package_name}'; skipping."));
            continue;
        }
        packages.insert(package_name, Package { target, install: None });
    }
    if packages.is_empty() {
        return Ok(());
    }

    // 2. Resolve Node.js version
    let node_version = if let Some(v) = node_version {
        let provider = NodeProvider::new();
        match resolve_version_alias(v, &provider).await {
            Ok(version) => version,
            Err(error) => return Err((None, Box::new(error))),
        }
    } else {
        match resolve_global_version().await {
            Ok(version) => version,
            Err(error) => return Err((None, Box::new(error))),
        }
    };

    // 3. Ensure Node.js is installed
    let runtime =
        match vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, &node_version)
            .await
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let error = Error::RuntimeDownload(error);
                return Err((None, Box::new(error)));
            }
        };

    // 4. Install packages in parallel
    let registry = match NpmRegistry::with_selected_npm(runtime.get_bin_prefix()).await {
        Ok(registry) => registry,
        Err(error) => return Err((None, Box::new(error))),
    };
    let mut first_error = prepare_installs(&mut packages, &registry, &node_version, &options).await;
    let packages_count = packages.len();

    // 5. Finalize installed packages.
    for (index, (package_name, Package { target, install })) in packages.into_iter().enumerate() {
        let Some(install) = install else { continue };
        let InstalledPackage {
            registry_install,
            installed_version,
            node_engine,
            blocked_scripts,
            mut bin_names,
            mut js_bins,
            install_id,
            install_dir,
            lock_file,
        } = match install {
            InstallOutcome::Prepared(install) => *install,
            InstallOutcome::Reused(version) => {
                output::raw(&format!(
                    "Already installed {} {} (use --force to reinstall)",
                    style(&package_name).bold(),
                    style(version).bold()
                ));
                continue;
            }
        };

        // Re-read ownership under the shared lock and hold it through rollback and cleanup.
        let activation_lock = match bin_lock::acquire().await {
            Ok(lock) => lock,
            Err(error) => {
                let _ = cleanup_failed_install(&install_dir).await;
                if first_error.is_none() {
                    first_error = Some(package_error(&package_name, error));
                }
                continue;
            }
        };

        // Load previous metadata once for stale-bin detection below.
        let previous_metadata = match PackageMetadata::load(&package_name).await {
            Ok(metadata) => metadata,
            Err(error) => {
                let _ = cleanup_failed_install(&install_dir).await;
                if first_error.is_none() {
                    first_error = Some(package_error(&package_name, error));
                }
                continue;
            }
        };

        // Drop bin names the package must not own before conflict detection,
        // shim creation, BinConfig ownership, and metadata recording.
        bin_names.retain(|bin| {
            let allowed = !is_protected_shim(bin, true);
            if !allowed {
                output::warn(&format!(
                    "Package '{}' provides '{}' binary, but it conflicts with a built-in shim. \
                     Skipping.",
                    package_name, bin
                ));
            }
            allowed
        });
        js_bins.retain(|bin| !is_protected_shim(bin, true));

        let stale_bin_names = match stale_bin_names_for_package(
            previous_metadata.as_ref(),
            &package_name,
            &bin_names,
        )
        .await
        {
            Ok(bin_names) => bin_names,
            Err(error) => {
                let _ = cleanup_failed_install(&install_dir).await;
                if first_error.is_none() {
                    first_error = Some(package_error(&package_name, error));
                }
                continue;
            }
        };

        let mut conflicts = Vec::<(String, String)>::new();
        let mut finalize_blocked = false;

        // 5.1 Detect binary ownership conflicts and foreign files before changing any installation.
        for bin_name in &bin_names {
            match BinConfig::load(bin_name).await {
                Ok(Some(config)) => {
                    if config.package != package_name {
                        conflicts.push((bin_name.clone(), config.package.clone()));
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = cleanup_failed_install(&install_dir).await;
                    if first_error.is_none() {
                        first_error = Some(package_error(&package_name, error));
                    }
                    finalize_blocked = true;
                    break;
                }
            }
        }
        if finalize_blocked {
            continue;
        }

        let bin_dir = match get_bin_dir().map_err(|error| package_error(&package_name, error)) {
            Ok(bin_dir) => bin_dir,
            Err(error) => {
                let _ = cleanup_failed_install(&install_dir).await;
                if first_error.is_none() {
                    first_error = Some(error);
                }
                continue;
            }
        };
        // Reject foreign files at new shim paths here, because `--force` uninstalls owners in 5.2.
        if let Some(path) = bin_names.iter().find_map(|bin_name| foreign_bin(&bin_dir, bin_name)) {
            let _ = cleanup_failed_install(&install_dir).await;
            if first_error.is_none() {
                first_error = Some(package_error(
                    &package_name,
                    Error::Other(
                        format!(
                            "{} already exists and is not managed by Vite+",
                            path.as_path().display()
                        )
                        .into(),
                    ),
                ));
            }
            continue;
        }

        // 5.2 Resolve conflicts, either by force-uninstalling owners or rolling back this install.
        if !conflicts.is_empty() {
            if force {
                let packages_to_remove: HashSet<_> =
                    conflicts.iter().map(|(_, pkg)| pkg.clone()).collect();
                let mut uninstall_failed = false;
                for pkg in packages_to_remove {
                    output::raw(&format!(
                        "Uninstalling {} (conflicts with {})...",
                        pkg, package_name
                    ));
                    if let Err(error) = uninstall_locked(&pkg, false).await {
                        let _ = cleanup_failed_install(&install_dir).await;
                        if first_error.is_none() {
                            first_error = Some(package_error(&package_name, error));
                        }
                        uninstall_failed = true;
                        break;
                    }
                }
                if uninstall_failed {
                    continue;
                }
            } else {
                let _ = cleanup_failed_install(&install_dir).await;
                if first_error.is_none() {
                    first_error = Some((
                        Some(package_name.clone()),
                        Box::new(Error::BinaryConflict {
                            bin_name: conflicts[0].0.clone(),
                            existing_package: conflicts[0].1.clone(),
                            new_package: package_name.clone(),
                        }),
                    ));
                }
                continue;
            }
        }

        // 5.3 Prepare metadata and remove binaries that the new install no longer provides.
        let mut metadata = PackageMetadata::new(
            package_name.clone(),
            installed_version.as_deref().unwrap_or("unknown").to_owned(),
            node_version.clone(),
            None,
            bin_names.clone(),
            js_bins,
            "npm".to_string(),
        );
        metadata.install_id = install_id.clone();
        metadata.version_spec = update_version_spec(&target.spec);
        metadata.source_spec = non_registry_spec(&target.spec);
        metadata.registry_install = registry_install;
        metadata.blocked_scripts = !blocked_scripts.is_empty();

        let mut rollback = BinRollback::default();
        let result = async {
            for bin_name in &stale_bin_names {
                rollback.capture_bin(&bin_dir, bin_name).await?;
                remove_package_shim(&bin_dir, bin_name).await?;
                BinConfig::delete(bin_name).await?;
            }

            // 5.4 Activate the new installation through metadata.
            metadata.save().await?;

            // 5.5 Expose each binary and record its ownership.
            for bin_name in &bin_names {
                rollback.capture_bin(&bin_dir, bin_name).await?;
                create_package_shim(&bin_dir, bin_name, &package_name).await?;
                metadata.bin_config(bin_name.clone()).save().await?;
            }
            Ok::<(), Error>(())
        }
        .await;

        if let Err(error) = result {
            restore_previous_install_state(&package_name, previous_metadata.as_ref(), rollback)
                .await;
            let _ = cleanup_failed_install(&install_dir).await;
            if first_error.is_none() {
                first_error = Some(package_error(&package_name, error));
            }
            continue;
        }

        // 5.6 Remove stale installations for this package.
        cleanup_stale_installations(&package_name, &install_id).await;
        drop(lock_file);
        drop(activation_lock);

        // 5.7 Print success message
        output::raw(&format!(
            "{} {} {} {}{}",
            style("+").green(),
            operation_past,
            style(&package_name).bold(),
            if update { "to " } else { "" },
            style(installed_version.as_deref().unwrap_or("(no version)")).bold()
        ));
        if !bin_names.is_empty() {
            let bins = bin_names
                .iter()
                .map(|bin_name| style(bin_name).bold().to_string())
                .collect::<Vec<_>>()
                .join(", ");
            output::raw(&format!("  Bins: {}", bins));
        }
        // npm only warns about an unsupported Node.js, and its output stays
        // hidden on success.
        if let Some(node_engine) = node_engine.as_deref()
            && !version_satisfies(&node_version, node_engine)
        {
            output::warn(&unsupported_node_message(
                &node_version,
                node_engine,
                &package_name,
                installed_version.as_deref().unwrap_or("unknown"),
            ));
        }
        if let (Some(version), Some(message)) = (&target.version, &target.deprecated) {
            output::warn(&deprecation_message(&package_name, version, message));
        }
        if !blocked_scripts.is_empty() {
            let hint = BlockedScriptsHint {
                package_name: &package_name,
                spec: &target.spec,
                update,
                // An update always passes the Node.js version, so it is not a choice of the user.
                node_option: options.node_version.filter(|_| !update),
                // npm copies the folder if the `install-links` setting is on.
                local_folder: metadata.linked_folder().or_else(|| real_folder_path(&target.spec)),
                env_name: vp_pm_cli::npm_config_env_name("allow-scripts"),
            };
            output::warn(&hint.message(&blocked_scripts));
        }
        if index + 1 < packages_count {
            output::raw("");
        }
    }

    if let Some(error) = first_error { Err(error) } else { Ok(()) }
}

/// Prepare packages concurrently, keeping results in input order for activation.
async fn prepare_installs(
    packages: &mut IndexMap<String, Package<'_>>,
    registry: &NpmRegistry,
    node_version: &str,
    options: &InstallOptions<'_>,
) -> Option<InstallError> {
    let operation = if options.update { "Updating" } else { "Installing" };
    let count = packages.len();
    let noun = if count == 1 { "package" } else { "packages" };
    let npm = match &registry.selected_npm {
        Some(npm) => format!(" and npm {}", npm.version),
        None => String::new(),
    };
    output::info(&format!("{operation} {count} global {noun} with Node.js {node_version}{npm}"));
    let progress = Progress::counter(&format!("{operation} global packages"), count as u64);

    let mut queue = packages.iter_mut().map(|(name, package)| async move {
        let result = install_one(name, package.target, registry, node_version, options).await;
        (name, package, result)
    });
    let mut installs: FuturesUnordered<_> =
        queue.by_ref().take(options.concurrency.max(1)).collect();
    let mut first_error = None;
    while let Some((name, package, result)) = installs.next().await {
        match result {
            Ok(outcome) => {
                package.install = Some(outcome);
                if let Some(progress) = &progress {
                    progress.bar().inc(1);
                }
            }
            Err(error) => {
                first_error.get_or_insert_with(|| package_error(name, error));
            }
        }
        // After an error, finish in-flight installs without starting new ones.
        if first_error.is_none()
            && let Some(next) = queue.next()
        {
            installs.push(next);
        }
    }
    first_error
}

/// Reuse an active registry installation or prepare a unique final prefix.
async fn install_one(
    package_name: &str,
    target: &InstallTarget,
    registry: &NpmRegistry,
    node_version: &str,
    options: &InstallOptions<'_>,
) -> Result<InstallOutcome, Error> {
    let pinned = target
        .version
        .as_deref()
        .map(|version| exact_version_spec(package_name, &target.spec, version));
    let package_spec = pinned.as_deref().unwrap_or(&target.spec);
    let source = reuse::RegistrySpec::parse(package_spec, options.ignore_scripts);
    if !options.force
        && !options.update
        && let Some(source) = &source
        && let Some(version) = source.try_reuse(package_name, registry, node_version).await?
    {
        return Ok(InstallOutcome::Reused(version));
    }

    // 1. Create an immutable install directory.
    let install_id = new_install_id();
    let install_dir = PackageMetadata::installation_dir_for(package_name, &install_id)?;
    let lock_file = lock_install_dir(&install_dir)?;
    // With `strict-allow-scripts`, npm fails if the parent of `node_modules` does not exist.
    let root = if cfg!(windows) { install_dir.clone() } else { install_dir.join("lib") };
    tokio::fs::create_dir_all(&root).await?;

    // 2. Run npm install with prefix set to the final installation directory.
    let mut command = registry.command()?;
    command.args(["install", "-g", "--no-fund", package_spec]);
    // `blocked_scripts` reads a warning that a lower log level or `json` in `.npmrc` hides.
    // This also overrides a higher log level, but the log file of npm keeps the details.
    command.args(["--loglevel=notice", "--no-json"]);
    if options.ignore_scripts {
        command.arg("--ignore-scripts");
    }
    let output = command
        .env("npm_config_prefix", install_dir.as_path())
        .env("npm_config_update_notifier", "false")
        .output()
        .await?;

    if !output.status.success() {
        // Show captured output to help debug the failure. npm's stdout joins
        // stderr when vp's stdout must stay parseable (shim dispatch).
        if output::user_output_to_stderr() {
            let _ = std::io::stderr().write_all(&output.stdout);
        } else {
            let _ = std::io::stdout().write_all(&output.stdout);
        }
        let _ = std::io::stderr().write_all(&output.stderr);
        cleanup_failed_install(&install_dir).await?;
        return Err(Error::Other(format!("npm install failed with {}", output.status).into()));
    }

    let node_modules_dir = get_node_modules_dir(&install_dir, package_name);
    let package_json_path = node_modules_dir.join("package.json");

    if !tokio::fs::try_exists(&package_json_path).await.unwrap_or(false) {
        cleanup_failed_install(&install_dir).await?;
        return Err(Error::Other(
            format!(
                "Package was not installed correctly, package.json not found at {}",
                package_json_path.as_path().display()
            )
            .into(),
        ));
    }

    let package_json_content = match tokio::fs::read_to_string(&package_json_path).await {
        Ok(content) => content,
        Err(error) => {
            cleanup_failed_install(&install_dir).await?;
            return Err(error.into());
        }
    };
    let package_json: serde_json::Value = match serde_json::from_str(&package_json_content) {
        Ok(package_json) => package_json,
        Err(error) => {
            cleanup_failed_install(&install_dir).await?;
            return Err(Error::Other(format!("Failed to parse package.json: {error}").into()));
        }
    };

    let installed_version = package_json["version"].as_str().map(ToString::to_string);
    let node_engine = package_json["engines"]["node"].as_str().map(ToString::to_string);
    let binary_infos = extract_binaries(&package_json, &node_modules_dir);

    let mut bin_names = Vec::new();
    let mut js_bins = HashSet::new();
    for info in &binary_infos {
        bin_names.push(info.name.clone());
        let binary_path = node_modules_dir.join(&info.path);
        match is_javascript_binary(&binary_path).and_then(|is_js| {
            ensure_executable_bits(&binary_path, &node_modules_dir).map(|()| is_js)
        }) {
            Ok(true) => {
                js_bins.insert(info.name.clone());
            }
            Ok(false) => {}
            Err(error) => {
                cleanup_failed_install(&install_dir).await?;
                return Err(Error::Other(
                    format!(
                        "Failed to inspect binary '{}' at {}: {error}",
                        info.name,
                        binary_path.as_path().display()
                    )
                    .into(),
                ));
            }
        }
    }

    let blocked_scripts = blocked_scripts(&output.stderr);
    Ok(InstallOutcome::Prepared(Box::new(InstalledPackage {
        // Another npm version can run the blocked scripts, so do not reuse this installation.
        registry_install: source
            .filter(|_| blocked_scripts.is_empty())
            .map(|source| source.settings),
        installed_version,
        node_engine,
        blocked_scripts,
        bin_names,
        js_bins,
        install_id,
        install_dir,
        lock_file,
    })))
}

/// The packages whose install scripts npm blocked, such as
/// `esbuild@0.28.1 (postinstall: node install.js)`.
///
/// npm 12 skips the scripts that its `allow-scripts` setting does not cover and exits
/// successfully. npm 11 runs them and only prints a similar notice.
fn blocked_scripts(npm_stderr: &[u8]) -> Vec<String> {
    let stderr = String::from_utf8_lossy(npm_stderr);
    console::strip_ansi_codes(&stderr)
        .lines()
        // The `heading` setting replaces `npm`.
        .filter_map(|line| Some(line.split_once(" warn install-scripts ")?.1))
        .skip_while(|line| !line.contains("install scripts blocked because"))
        .filter_map(|line| line.strip_prefix("  "))
        .filter(|entry| entry.contains(" ("))
        .map(str::to_owned)
        .collect()
}

/// How to run the scripts that npm blocked while it installed a package.
#[derive(Default)]
struct BlockedScriptsHint<'a> {
    package_name: &'a str,
    spec: &'a str,
    /// Whether `vp update -g` installed the package.
    update: bool,
    /// Value of `--node`.
    node_option: Option<&'a str>,
    /// Real path of the local folder that `spec` names.
    local_folder: Option<AbsolutePathBuf>,
    /// Environment variable that overrides `allow-scripts` in `.npmrc`.
    env_name: Option<String>,
}

impl BlockedScriptsHint<'_> {
    fn message(&self, blocked_scripts: &[String]) -> String {
        let source = non_registry_spec(self.spec);
        // npm matches a folder, tarball, Git repository, or URL by its source, not by its name.
        let allowed_source = source.as_deref().map(|source| match &self.local_folder {
            Some(folder) => folder.as_path().display().to_string(),
            // `#` starts a comment in `.npmrc`, and npm does not match a Git tag or branch.
            None => source.split('#').next().unwrap_or(source).to_owned(),
        });
        let allowed: Vec<_> = blocked_scripts
            .iter()
            .filter_map(|entry| entry.split_once(' '))
            .map(|(package, _)| match (split_package_spec(package).0, &allowed_source) {
                (name, Some(source)) if name == self.package_name => source.as_str(),
                (name, _) => name,
            })
            .collect();
        let allowed = format!("`{}`", allowed.join(","));
        // `vp install -g` can resolve a name or range to an older release than the update did.
        let operation = if self.update { "update" } else { "install" };
        // An update by name uses the recorded tag or range, but `latest` is not recorded.
        let is_recorded = self.update && update_version_spec(self.spec).is_some();
        let spec = if is_recorded { self.package_name } else { self.spec };
        let mut args = vec!["vp", operation, "-g"];
        if let Some(node_version) = self.node_option {
            args.extend(["--node", node_version]);
        }
        args.push(source.as_deref().unwrap_or(spec));
        let args: Vec<_> = args.into_iter().map(str::to_owned).collect();
        let command = format_command_args(None, &args);
        // A setting or a command with a redacted credential would fail.
        let is_usable = |text: &String| !text.contains("***");
        let allowed = Some(allowed).filter(is_usable);
        let command = command.filter(is_usable).map(|command| format!("run `{command}` again"));
        let list = match &self.env_name {
            Some(name) => {
                format!("list in the `{name}` environment variable, which overrides .npmrc files,")
            }
            None => "`allow-scripts` list in your user .npmrc file".to_owned(),
        };
        format!(
            "npm blocked these install scripts:\n  {}\nTo allow them, add {} to the \
             comma-separated {list} and {}.",
            blocked_scripts.join("\n  "),
            allowed.as_deref().unwrap_or("the packages"),
            command.as_deref().unwrap_or("install the package again"),
        )
    }
}

fn new_install_id() -> String {
    Uuid::new_v4().to_string()
}

async fn restore_package_metadata(package_name: &str, previous_metadata: Option<&PackageMetadata>) {
    let result = match previous_metadata {
        Some(metadata) => metadata.save().await,
        None => PackageMetadata::delete(package_name).await,
    };
    if let Err(error) = result {
        tracing::warn!("Failed to restore global package metadata for {package_name}: {error}");
    }
}

/// The regular file at `bin_name`'s shim path when Vite+ does not own it.
fn foreign_bin(bin_dir: &AbsolutePath, bin_name: &str) -> Option<AbsolutePathBuf> {
    if is_protected_shim(bin_name, true) {
        return None;
    }
    let path = if cfg!(windows) {
        bin_dir.join(format!("{bin_name}.exe"))
    } else {
        bin_dir.join(bin_name)
    };
    let metadata = std::fs::symlink_metadata(path.as_path()).ok()?;
    (metadata.is_file() && !is_vp_shim_target(&path)).then_some(path)
}

/// Save only paths an installation is about to change, including their original owners.
#[derive(Default)]
struct BinRollback {
    directory: Option<tempfile::TempDir>,
    files: Vec<(AbsolutePathBuf, Option<AbsolutePathBuf>)>,
}

impl BinRollback {
    async fn capture_bin(&mut self, bin_dir: &AbsolutePath, bin_name: &str) -> Result<(), Error> {
        let config_path = BinConfig::path(bin_name)?;
        let captured_len = self.files.len();
        let result = async {
            #[cfg(unix)]
            let suffixes = [""];
            #[cfg(windows)]
            let suffixes = [".exe", ".shim", ".cmd", ".ps1", ""];
            if !is_protected_shim(bin_name, false) {
                for suffix in suffixes {
                    self.capture(bin_dir.join(format!("{bin_name}{suffix}"))).await?;
                }
            }
            self.capture(config_path).await
        }
        .await;
        if result.is_err() {
            // The caller has not changed these paths when capture fails.
            self.files.truncate(captured_len);
        }
        result
    }

    async fn capture(&mut self, path: AbsolutePathBuf) -> Result<(), Error> {
        if self.files.iter().any(|(captured, _)| *captured == path) {
            return Ok(());
        }
        let backup = match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) => {
                let directory = match &self.directory {
                    Some(directory) => directory,
                    None => self.directory.insert(tempfile::tempdir()?),
                };
                let backup =
                    AbsolutePathBuf::new(directory.path().join(self.files.len().to_string()))
                        .expect("temporary directory is absolute");
                if metadata.file_type().is_symlink() {
                    let target = tokio::fs::read_link(&path).await?;
                    #[cfg(unix)]
                    tokio::fs::symlink(target, &backup).await?;
                    #[cfg(windows)]
                    tokio::fs::symlink_file(target, &backup).await?;
                } else if metadata.is_file() {
                    tokio::fs::copy(&path, &backup).await?;
                } else {
                    return Err(Error::Other(
                        format!("Cannot replace non-file {}", path.as_path().display()).into(),
                    ));
                }
                Some(backup)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error.into()),
        };
        self.files.push((path, backup));
        Ok(())
    }

    async fn restore(self) {
        let mut failed = false;
        for (path, backup) in self.files.into_iter().rev() {
            let result = async {
                if let Some(backup) = &backup {
                    let metadata = tokio::fs::symlink_metadata(backup).await?;
                    if metadata.file_type().is_symlink()
                        && tokio::fs::read_link(&path).await.ok()
                            == Some(tokio::fs::read_link(backup).await?)
                    {
                        return Ok::<(), std::io::Error>(());
                    }
                }

                #[cfg(windows)]
                {
                    crate::commands::env::remove_or_rename_to_old(&path).await;
                    match tokio::fs::symlink_metadata(&path).await {
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error),
                        Ok(_) => {
                            return Err(std::io::Error::other(
                                "Could not remove replacement binary",
                            ));
                        }
                    }
                }
                #[cfg(unix)]
                match tokio::fs::remove_file(&path).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                if let Some(backup) = &backup {
                    if tokio::fs::symlink_metadata(backup).await?.file_type().is_symlink() {
                        let target = tokio::fs::read_link(backup).await?;
                        #[cfg(unix)]
                        tokio::fs::symlink(target, &path).await?;
                        #[cfg(windows)]
                        tokio::fs::symlink_file(target, &path).await?;
                    } else {
                        tokio::fs::copy(backup, &path).await?;
                    }
                }
                Ok(())
            }
            .await;
            if let Err(error) = result {
                failed = true;
                if let Some(backup) = backup {
                    output::warn(&format!(
                        "Failed to restore {} from {}: {error}",
                        path.as_path().display(),
                        backup.as_path().display()
                    ));
                } else {
                    output::warn(&format!(
                        "Failed to remove new binary {}: {error}",
                        path.as_path().display()
                    ));
                }
            }
        }
        if failed && let Some(directory) = self.directory {
            output::warn(&format!(
                "Could not fully restore global binaries. Backups kept at {}",
                directory.keep().display()
            ));
        }
    }
}

async fn restore_previous_install_state(
    package_name: &str,
    previous_metadata: Option<&PackageMetadata>,
    rollback: BinRollback,
) {
    restore_package_metadata(package_name, previous_metadata).await;
    rollback.restore().await;
}

async fn cleanup_failed_install(install_dir: &AbsolutePathBuf) -> Result<(), Error> {
    remove_dir_all_if_exists(install_dir).await
}

async fn remove_dir_all_if_exists(path: &AbsolutePathBuf) -> Result<(), Error> {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn install_dir_lock_path(install_dir: &AbsolutePathBuf) -> Result<AbsolutePathBuf, Error> {
    let parent = install_dir.as_path().parent().ok_or_else(|| {
        Error::ConfigError(
            format!(
                "Global package installation path has no parent: {}",
                install_dir.as_path().display()
            )
            .into(),
        )
    })?;
    let file_name =
        install_dir.as_path().file_name().and_then(|name| name.to_str()).ok_or_else(|| {
            Error::ConfigError(
                format!(
                    "Global package installation path has no file name: {}",
                    install_dir.as_path().display()
                )
                .into(),
            )
        })?;
    AbsolutePathBuf::new(parent.join(format!("{file_name}.lock"))).ok_or_else(|| {
        Error::ConfigError(
            format!(
                "Invalid global package installation lock path for {}",
                install_dir.as_path().display()
            )
            .into(),
        )
    })
}

fn open_install_dir_lock_file(
    install_dir: &AbsolutePathBuf,
) -> Result<(AbsolutePathBuf, File), Error> {
    let lock_path = install_dir_lock_path(install_dir)?;
    if let Some(parent) = lock_path.as_path().parent() {
        std::fs::create_dir_all(parent)?;
    }

    let lock_file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path.as_path())?;

    Ok((lock_path, lock_file))
}

fn lock_install_dir(install_dir: &AbsolutePathBuf) -> Result<File, Error> {
    let (_, lock_file) = open_install_dir_lock_file(install_dir)?;
    lock_file.lock()?;
    Ok(lock_file)
}

fn try_lock_install_dir(
    install_dir: &AbsolutePathBuf,
) -> Result<Option<(AbsolutePathBuf, File)>, Error> {
    let (lock_path, lock_file) = open_install_dir_lock_file(install_dir)?;
    match lock_file.try_lock() {
        Ok(()) => Ok(Some((lock_path, lock_file))),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

async fn cleanup_stale_installations(package_name: &str, current_install_id: &str) {
    let Ok(stale_dirs) = stale_installation_dirs(package_name, current_install_id).await else {
        return;
    };

    for install_dir in stale_dirs {
        let (lock_path, lock_file) = match try_lock_install_dir(&install_dir) {
            Ok(Some(lock)) => lock,
            Ok(None) => continue,
            Err(error) => {
                tracing::warn!(
                    "Failed to lock stale global package installation at {}: {}",
                    install_dir.as_path().display(),
                    error
                );
                continue;
            }
        };

        if let Err(error) = remove_dir_all_if_exists(&install_dir).await {
            tracing::warn!(
                "Failed to remove stale global package installation at {}: {}",
                install_dir.as_path().display(),
                error
            );
            continue;
        }

        drop(lock_file);
        if let Err(error) = tokio::fs::remove_file(&lock_path).await {
            tracing::warn!(
                "Failed to remove stale global package installation lock at {}: {}",
                lock_path.as_path().display(),
                error
            );
        }
    }

    if !is_nested_install_id(current_install_id) {
        return;
    }

    let result: Result<(), Error> = async {
        let package_dir = PackageMetadata::installation_dir_for(package_name, "")?;
        let package_json = get_node_modules_dir(&package_dir, package_name).join("package.json");
        if !tokio::fs::try_exists(&package_json).await.unwrap_or(false) {
            return Ok(());
        }

        let Some((lock_path, lock_file)) = try_lock_install_dir(&package_dir)? else {
            return Ok(());
        };

        remove_legacy_installation_contents(&package_dir).await?;

        drop(lock_file);
        match tokio::fs::remove_file(&lock_path).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
    .await;
    if let Err(error) = result {
        tracing::warn!(
            "Failed to clean legacy global package installation for {package_name}: {error}"
        );
    }
}

async fn remove_legacy_installation_contents(package_dir: &AbsolutePathBuf) -> Result<(), Error> {
    // Preserve nested installs while removing npm contents from the legacy prefix.
    let mut entries = tokio::fs::read_dir(package_dir).await?;
    while let Some(entry) = entries.next_entry().await? {
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else { continue };
        if is_nested_install_id(file_name)
            || file_name.strip_suffix(".lock").is_some_and(is_nested_install_id)
        {
            continue;
        }

        if entry.file_type().await?.is_dir() {
            tokio::fs::remove_dir_all(entry.path()).await?;
        } else {
            tokio::fs::remove_file(entry.path()).await?;
        }
    }

    match tokio::fs::remove_dir(package_dir).await {
        Ok(()) => Ok(()),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::DirectoryNotEmpty
            ) =>
        {
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

async fn stale_installation_dirs(
    package_name: &str,
    current_install_id: &str,
) -> Result<Vec<AbsolutePathBuf>, Error> {
    let package_dir = PackageMetadata::installation_dir_for(package_name, "")?;
    let mut stale_dirs = Vec::new();
    // Current installs are UUID children of the package directory.
    if tokio::fs::try_exists(&package_dir).await.unwrap_or(false) {
        let mut entries = tokio::fs::read_dir(&package_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            if !entry.file_type().await?.is_dir() {
                continue;
            }

            let file_name = entry.file_name();
            let Some(install_id) = file_name.to_str().filter(|name| is_nested_install_id(name))
            else {
                continue;
            };
            if install_id != current_install_id
                && let Some(path) = AbsolutePathBuf::new(entry.path())
            {
                stale_dirs.push(path);
            }
        }
    }

    let Some(parent) = package_dir.as_path().parent() else { return Ok(stale_dirs) };
    let Some(base_name) = package_dir.as_path().file_name().and_then(|name| name.to_str()) else {
        return Ok(stale_dirs);
    };
    if !tokio::fs::try_exists(parent).await.unwrap_or(false) {
        return Ok(stale_dirs);
    }

    // Vite+ 0.2.2 through 0.2.5 stored immutable installs as `<package>#<uuid>` siblings.
    let mut entries = tokio::fs::read_dir(parent).await?;
    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_dir() {
            continue;
        }

        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let Some(install_id) =
            file_name.strip_prefix(base_name).filter(|install_id| is_legacy_install_id(install_id))
        else {
            continue;
        };
        if install_id == current_install_id {
            continue;
        }
        if let Some(path) = AbsolutePathBuf::new(entry.path()) {
            stale_dirs.push(path);
        }
    }

    Ok(stale_dirs)
}
async fn stale_bin_names_for_package(
    previous_metadata: Option<&PackageMetadata>,
    package_name: &str,
    current_bin_names: &[String],
) -> Result<Vec<String>, Error> {
    let current_bin_names: HashSet<_> = current_bin_names.iter().cloned().collect();
    let mut previous_bin_names = HashSet::new();

    if let Some(metadata) = previous_metadata {
        previous_bin_names.extend(metadata.bins.iter().cloned());
    }

    previous_bin_names.extend(BinConfig::find_by_package(package_name).await?);
    for bin_name in &previous_bin_names {
        validate_bin_name(bin_name)?;
    }
    previous_bin_names.retain(|bin_name| !current_bin_names.contains(bin_name));

    Ok(previous_bin_names.into_iter().collect())
}

/// Uninstall a global package.
///
/// Uses two-phase uninstall:
/// 1. Try to use PackageMetadata for binary list
/// 2. Fallback to scanning BinConfig files for orphaned binaries
pub async fn uninstall(package_name: &str, dry_run: bool) -> Result<(), Error> {
    let _lock = bin_lock::acquire().await?;
    uninstall_locked(package_name, dry_run).await
}

// Called directly by forced activation, which already holds the global bin lock.
async fn uninstall_locked(package_name: &str, dry_run: bool) -> Result<(), Error> {
    if is_local_package_spec(package_name) {
        // We can't resolve local packages for uninstall, follow npm's behavior
        return Err(Error::Other(
            format!(
                "Local path {} can't be resolved, please enter a package name instead",
                package_name
            )
            .into(),
        ));
    }

    let (package_name, _) = parse_package_spec(package_name).unwrap();

    // Phase 1: Try to use PackageMetadata for binary list and installation path.
    let metadata = PackageMetadata::load(&package_name).await?;
    let bins = if let Some(metadata) = &metadata {
        metadata.bins.clone()
    } else {
        // Phase 2: Fallback - scan BinConfig files for orphaned binaries
        let orphan_bins = BinConfig::find_by_package(&package_name).await?;
        if orphan_bins.is_empty() {
            return Err(Error::Other(format!("Package {} is not installed", package_name).into()));
        }
        orphan_bins
    };

    for bin_name in &bins {
        validate_bin_name(bin_name)?;
    }

    let bin_dir = get_bin_dir()?;
    let package_dir = match &metadata {
        Some(metadata) => metadata.installation_dir()?,
        None => PackageMetadata::installation_dir_for(&package_name, "")?,
    };
    if dry_run {
        let metadata_path = PackageMetadata::metadata_path(&package_name)?;

        output::raw(&format!("Would uninstall {}:", package_name));
        for bin_name in &bins {
            // Protected shims survive the real uninstall; keep dry-run honest.
            if is_protected_shim(bin_name, false) {
                output::raw(&format!(
                    "  - shim: {} (kept: default shim)",
                    bin_dir.join(bin_name).as_path().display()
                ));
            } else {
                output::raw(&format!("  - shim: {}", bin_dir.join(bin_name).as_path().display()));
            }
        }
        output::raw(&format!("  - package dir: {}", package_dir.as_path().display()));
        output::raw(&format!("  - metadata: {}", metadata_path.as_path().display()));
        return Ok(());
    }

    let legacy = metadata.as_ref().is_none_or(|metadata| metadata.install_id.is_empty());
    #[cfg(windows)]
    {
        // Preserve the active shims and ownership records if the package is still running.
        use crate::commands::windows_uninstall;
        windows_uninstall::check_tree(package_dir.as_path(), |name| {
            legacy && is_nested_install_id(name)
        })?;
        for bin_name in &bins {
            if !is_protected_shim(bin_name, false) {
                windows_uninstall::check_executable(
                    bin_dir.join(format!("{bin_name}.exe")).as_path(),
                )?;
            }
        }
    }

    // Remove shims and bin configs
    for bin_name in &bins {
        remove_package_shim(&bin_dir, bin_name).await?;
        BinConfig::delete(bin_name).await?;
    }

    // Remove package directory
    if tokio::fs::try_exists(&package_dir).await.unwrap_or(false) {
        if legacy {
            remove_legacy_installation_contents(&package_dir).await?;
        } else {
            tokio::fs::remove_dir_all(&package_dir).await?;
        }
    }

    // Remove metadata file
    PackageMetadata::delete(&package_name).await?;

    output::raw(&format!("{} Uninstalled {}", style("-").red(), style(&package_name).bold()));

    Ok(())
}

/// Binary info extracted from package.json.
pub(crate) struct BinaryInfo {
    /// Binary name (the command users will run)
    pub name: String,
    /// Path to the binary file from package root
    pub path: String,
}

/// Extract safe binary names and paths from package.json, skipping invalid entries.
pub(crate) fn extract_binaries(
    package_json: &serde_json::Value,
    package_dir: &AbsolutePath,
) -> Vec<BinaryInfo> {
    let mut bins = Vec::new();

    if let Some(bin) = package_json.get("bin") {
        match bin {
            serde_json::Value::String(path) if !path.is_empty() => {
                if let Some(name) = package_json["name"].as_str() {
                    bins.push(BinaryInfo { name: name.to_string(), path: path.clone() });
                }
            }
            serde_json::Value::Object(map) => {
                // Multiple binaries
                for (name, path) in map {
                    if let serde_json::Value::String(path) = path {
                        bins.push(BinaryInfo { name: name.clone(), path: path.clone() });
                    }
                }
            }
            _ => {}
        }
    }

    let Some(package_root) = package_dir.clean() else {
        return Vec::new();
    };
    bins.retain_mut(|bin| {
        if bin.name.starts_with('@') {
            if let Some((_, name)) = bin.name.split_once('/') {
                bin.name = name.to_string();
            }
        }
        // Like pnpm, check lexical containment without requiring the target to exist.
        validate_bin_name(&bin.name).is_ok()
            && package_dir
                .join(&bin.path)
                .clean()
                .is_some_and(|p| p.as_path().starts_with(package_root.as_path()))
    });
    // Match npm: later valid entries overwrite earlier targets for the same command.
    bins.into_iter()
        .map(|bin| (bin.name.clone(), bin))
        .collect::<IndexMap<_, _>>()
        .into_values()
        .collect()
}

/// Check if a file is a JavaScript file that should be run with Node.
///
/// Returns true if:
/// - The file has a .js, .mjs, or .cjs extension
/// - The file has a shebang containing "node"
///
/// Reads only the first 256 bytes, tolerating genuinely missing targets.
fn is_javascript_binary(path: &AbsolutePath) -> std::io::Result<bool> {
    inspect_binary(path, &mut [0; 256]).map(|(is_js, _)| is_js)
}

/// Also return the shebang for npm launcher repair, including for .js files.
pub(crate) fn inspect_binary<'a>(
    path: &AbsolutePath,
    buffer: &'a mut [u8],
) -> std::io::Result<(bool, &'a str)> {
    // Probe even known extensions so directories and unreadable files fail installation.
    let n = match std::fs::File::open(path.as_path()).and_then(|mut file| file.read(buffer)) {
        Ok(n) => n,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Windows can report NotFound when opening an existing directory with a trailing separator.
            match std::fs::metadata(path.as_path()) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
                Err(error) => return Err(error),
                Ok(metadata) if metadata.is_dir() => {
                    return Err(std::io::ErrorKind::IsADirectory.into());
                }
                Ok(_) => return Err(error),
            }
        }
        Err(error) => return Err(error),
    };

    // Keep extension-based classification for targets not yet created by lifecycle scripts.
    let js_extension = path
        .as_path()
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ["js", "mjs", "cjs"].iter().any(|js| ext.eq_ignore_ascii_case(js)));
    if !buffer[..n].starts_with(b"#!") {
        return Ok((js_extension, ""));
    }
    let end = buffer[..n].iter().position(|&b| b == b'\n').unwrap_or(n);
    let shebang = std::str::from_utf8(&buffer[..end]).unwrap_or_default().trim_end_matches('\r');
    let is_js = js_extension || shebang.contains("node");
    // A partial first line can identify Node but must not supply truncated arguments.
    Ok((is_js, if end == buffer.len() { "" } else { shebang }))
}

/// Add missing executable bits to a binary target inside the package, like pnpm.
///
/// npm only fixes the targets selected by its own normalization, so a target Vite+
/// retains instead can stay non-executable. Missing targets are skipped.
fn ensure_executable_bits(path: &AbsolutePath, package_root: &AbsolutePath) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let target = match std::fs::canonicalize(path.as_path()) {
            Ok(target) => target,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        // Never chmod a file that a symlink resolves to outside the package.
        if !target.starts_with(std::fs::canonicalize(package_root.as_path())?) {
            return Ok(());
        }
        let mode = std::fs::metadata(&target)?.permissions().mode();
        // Skip files that are already executable so files owned by other users still work.
        if mode & 0o111 != 0o111 {
            std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode | 0o111))?;
        }
    }
    #[cfg(not(unix))]
    let _ = (path, package_root);
    Ok(())
}

/// Create a shim for a package binary.
///
/// On Unix: Creates a symlink to `<DATA>/current/bin/vp`
/// On Windows: Creates a trampoline .exe that forwards to vp.exe
pub(crate) async fn create_package_shim(
    bin_dir: &vt_path::AbsolutePath,
    bin_name: &str,
    package_name: &str,
) -> Result<(), Error> {
    validate_bin_name(bin_name)?;
    // Defense in depth: the finalize loop already filters protected bin
    // names; keep the guard here so no other caller can hand one to a package.
    if is_protected_shim(bin_name, true) {
        output::warn(&format!(
            "Package '{}' provides '{}' binary, but it conflicts with a built-in shim. Skipping.",
            package_name, bin_name
        ));
        return Ok(());
    }

    // Ensure bin directory exists
    tokio::fs::create_dir_all(bin_dir).await?;

    #[cfg(unix)]
    {
        let shim_path = bin_dir.join(bin_name);

        // Keep an existing Vite+ shim: replacing an external/dev-layout link
        // with the relative target would dangle when VP_HOME/current is absent.
        if tokio::fs::read_link(&shim_path).await.is_ok() {
            if is_vp_shim_target(&shim_path) {
                return Ok(());
            }
            // Exists but points elsewhere (e.g., npm-installed direct symlink) — replace it
            tokio::fs::remove_file(&shim_path).await?;
        }

        // Point at the active vp the same way `vp env setup` does.
        let current_exe = std::env::current_exe()?;
        let target = crate::commands::env::setup::resolve_unix_vp_shim_target(&current_exe).await?;
        tokio::fs::symlink(&target, &shim_path).await?;
        tracing::debug!("Created package shim symlink {:?} -> {:?}", shim_path, target);
    }

    #[cfg(windows)]
    {
        use crate::commands::env::{
            cleanup_legacy_windows_shim, get_trampoline_path, remove_or_rename_to_old,
        };

        let shim_path = bin_dir.join(format!("{}.exe", bin_name));

        // Delete before overwrite; falls back to rename if the exe is locked.
        remove_or_rename_to_old(&shim_path).await;

        // Copy the trampoline binary as <bin_name>.exe.
        // The trampoline detects the tool name from its own filename and sets
        // VP_SHIM_TOOL env var before spawning vp.exe.
        let trampoline_src = get_trampoline_path()?;
        tokio::fs::copy(trampoline_src.as_path(), &shim_path).await?;
        vp_shared::EnvConfig::get().dirs.write_shim_pointer_beside(shim_path.as_path())?;

        // Remove legacy .cmd and shell script wrappers from previous versions.
        // In Git Bash/MSYS, the extensionless script takes precedence over .exe,
        // so leftover wrappers would bypass the trampoline.
        cleanup_legacy_windows_shim(bin_dir, bin_name).await;

        tracing::debug!("Created package trampoline shim {:?}", shim_path);
    }

    Ok(())
}

/// Remove a shim for a package binary.
async fn remove_package_shim(bin_dir: &vt_path::AbsolutePath, bin_name: &str) -> Result<(), Error> {
    validate_bin_name(bin_name)?;
    // Don't remove protected shims.
    if is_protected_shim(bin_name, false) {
        return Ok(());
    }

    #[cfg(unix)]
    {
        let shim_path = bin_dir.join(bin_name);
        // Use symlink_metadata to detect symlinks (even broken ones)
        if tokio::fs::symlink_metadata(&shim_path).await.is_ok() {
            tokio::fs::remove_file(&shim_path).await?;
        }
    }

    #[cfg(windows)]
    {
        // Remove trampoline .exe shim and legacy .cmd / shell script wrappers.
        // Best-effort: ignore NotFound errors for files that don't exist.
        for suffix in &[".exe", ".cmd", ".shim", ""] {
            let path = if suffix.is_empty() {
                bin_dir.join(bin_name)
            } else {
                bin_dir.join(format!("{bin_name}{suffix}"))
            };
            let _ = tokio::fs::remove_file(&path).await;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use vp_shared::env_vars;

    use super::*;
    use crate::commands::global::is_local_package_spec;

    /// Write a fake `vp-shim.exe` trampoline binary for shim-creation tests.
    /// Pair with a `VP_TRAMPOLINE_PATH` pin via `EnvConfig::with_vars[_async]`.
    fn write_fake_trampoline(dir: &std::path::Path) -> std::path::PathBuf {
        let trampoline = dir.join("vp-shim.exe");
        std::fs::write(&trampoline, b"fake-trampoline").unwrap();
        trampoline
    }

    #[tokio::test]
    async fn test_uninstall_waits_for_global_activation() {
        let temp = tempfile::tempdir().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp.path())], |_| async {
            let metadata = PackageMetadata::new(
                "test-package".into(),
                "1.0.0".into(),
                "22.18.0".into(),
                None,
                vec![],
                HashSet::new(),
                "npm".into(),
            );
            metadata.save().await.unwrap();
            let bin_dir = get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let lock = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(bin_dir.join(".vp-global-bin.lock"))
                .unwrap();
            lock.lock().unwrap();

            let removal = uninstall("test-package", false);
            tokio::pin!(removal);
            assert!(tokio::time::timeout(Duration::from_millis(150), &mut removal).await.is_err());
            assert!(PackageMetadata::load("test-package").await.unwrap().is_some());
            drop(lock);
            tokio::time::timeout(Duration::from_secs(5), removal).await.unwrap().unwrap();
            assert!(PackageMetadata::load("test-package").await.unwrap().is_none());
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_concurrent_installs_prepare_outside_lock_and_keep_active_installation() {
        use std::os::unix::fs::PermissionsExt;

        use tokio::process::Command;

        let temp = tempfile::tempdir().unwrap();
        let vars = [
            (env_vars::VP_HOME, Some(temp.path())),
            (env_vars::VP_NPM_VERSION, None),
            (env_vars::VP_ENV_FORBIDDEN, None),
        ];
        vp_shared::EnvConfig::with_vars_async(vars, |env| async move {
            // A local npm stand-in exercises activation without downloads or lifecycle scripts.
            let node_bin = env.dirs.data.join("js_runtime/node/22.18.0/bin");
            std::fs::create_dir_all(&node_bin).unwrap();
            std::fs::write(node_bin.join("node"), b"").unwrap();
            let npm = node_bin.join("npm");
            std::fs::write(&npm, r#"#!/bin/sh
set -eu
package="$npm_config_prefix/lib/node_modules/test-package"
mkdir -p "$package"
printf '%s' '{"name":"test-package","version":"1.0.0","bin":{"test-cli":"cli"}}' > "$package/package.json"
printf '#!/bin/sh\nprintf working' > "$package/cli"
touch "$npm_config_prefix/prepared"
"#).unwrap();
            std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();

            let lock = bin_lock::acquire().await.unwrap();
            let specs = [InstallTarget::from("test-package".to_string())];
            let options = || InstallOptions {
                node_version: Some("22.18.0"),
                force: false,
                ignore_scripts: true,
                concurrency: 5,
                update: false,
            };
            let mut installs = Box::pin(async {
                tokio::join!(install(&specs, options()), install(&specs, options()))
            });
            let package_dir = PackageMetadata::installation_dir_for("test-package", "").unwrap();
            let prepared = async {
                loop {
                    let count = std::fs::read_dir(&package_dir).into_iter().flatten().flatten()
                        .filter(|entry| entry.path().join("prepared").exists()).count();
                    if count == 2 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            tokio::select! {
                _ = &mut installs => panic!("installation finished while activation was locked"),
                result = tokio::time::timeout(Duration::from_secs(10), prepared) => result.unwrap(),
            }
            assert!(tokio::time::timeout(Duration::from_millis(150), &mut installs).await.is_err());
            assert!(PackageMetadata::load("test-package").await.unwrap().is_none());
            drop(lock);
            let (first, second) = tokio::time::timeout(Duration::from_secs(10), installs).await.unwrap();
            first.unwrap();
            second.unwrap();
            let active = PackageMetadata::load("test-package").await.unwrap().unwrap();
            let installation = active.installation_dir().unwrap();
            let binary = get_node_modules_dir(&installation, "test-package").join("cli");
            let output = Command::new(binary.as_path()).output().await.unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, b"working");
            let installations: Vec<_> = std::fs::read_dir(&package_dir).unwrap()
                .map(Result::unwrap).filter(|entry| entry.file_type().unwrap().is_dir()).collect();
            assert_eq!(installations.len(), 1);
            assert_eq!(installations[0].path(), installation.as_path());
        }).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_force_install_rejected_by_foreign_bin_keeps_conflicting_package() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(temp.path())),
                (env_vars::VP_NPM_VERSION, None),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |env| async move {
                // A local npm stand-in installs `pkg-a` with `shared`, and `pkg-b` with `shared` and `foreign`.
                let node_bin = env.dirs.data.join("js_runtime/node/22.18.0/bin");
                std::fs::create_dir_all(&node_bin).unwrap();
                std::fs::write(node_bin.join("node"), b"").unwrap();
                let npm = node_bin.join("npm");
                std::fs::write(
                    &npm,
                    r#"#!/bin/sh
set -eu
name="$4"
package="$npm_config_prefix/lib/node_modules/$name"
mkdir -p "$package"
if [ "$name" = pkg-a ]; then bins='"shared":"cli"'; else bins='"shared":"cli","foreign":"cli"'; fi
printf '{"name":"%s","version":"1.0.0","bin":{%s}}' "$name" "$bins" > "$package/package.json"
printf '#!/bin/sh\n' > "$package/cli"
"#,
                )
                .unwrap();
                std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
                let options = |force| InstallOptions {
                    node_version: Some("22.18.0"),
                    force,
                    ignore_scripts: true,
                    concurrency: 1,
                    update: false,
                };

                install(&["pkg-a".to_string().into()], options(false)).await.unwrap();
                let bin_dir = get_bin_dir().unwrap();
                std::fs::write(bin_dir.join("foreign").as_path(), b"user file").unwrap();

                assert!(install(&["pkg-b".to_string().into()], options(true)).await.is_err());
                assert!(PackageMetadata::load("pkg-a").await.unwrap().is_some());
                assert_eq!(BinConfig::load("shared").await.unwrap().unwrap().package, "pkg-a");
                assert!(PackageMetadata::load("pkg-b").await.unwrap().is_none());
            },
        )
        .await;
    }

    #[test]
    fn test_blocked_scripts_come_from_the_npm_12_warning() {
        // npm 12.2.3 wrote this for `npm install -g`; the second entry is added.
        let stderr = b"npm warn deprecated old@1.0.0: use (new) instead\n\
            npm warn install-scripts 2 packages had install scripts blocked because they are not covered by allowScripts:\n\
            npm warn install-scripts   @opencode/cli@2.6.7 (postinstall: node ./postinstall.mjs)\n\
            npm warn install-scripts   native@1.0.0 (preinstall: node a.js; install: node-gyp rebuild)\n\
            npm warn install-scripts\n\
            npm warn install-scripts Run `npm install -g --allow-scripts=@opencode/cli,native` to allow these scripts once, or `npm config set allow-scripts=@opencode/cli,native --location=user` to allow them for all global installs.\n";
        let blocked = blocked_scripts(stderr);
        assert_eq!(
            blocked,
            [
                "@opencode/cli@2.6.7 (postinstall: node ./postinstall.mjs)",
                "native@1.0.0 (preinstall: node a.js; install: node-gyp rebuild)",
            ]
        );
        let stderr = String::from_utf8_lossy(stderr).replace("npm warn", "custom warn");
        assert_eq!(blocked_scripts(stderr.as_bytes()), blocked);

        // npm 11 runs the scripts that it lists.
        let notice = b"npm warn install-scripts 1 package has install scripts not yet covered by allowScripts:\n\
            npm warn install-scripts   esbuild@0.28.1 (postinstall: node install.js)\n";
        assert!(blocked_scripts(notice).is_empty());
    }

    #[test]
    fn test_blocked_scripts_message_names_the_setting_and_the_command() {
        let blocked = ["tool@1.0.0 (install: a)", "@scope/native@2.0.0 (install: b)"];
        let blocked = blocked.map(str::to_owned);
        let last_line =
            |hint: BlockedScriptsHint| hint.message(&blocked).lines().last().unwrap().to_owned();
        let hint = |spec: &str| {
            last_line(BlockedScriptsHint { package_name: "tool", spec, ..Default::default() })
        };
        let expected = |packages: &str, retry: &str| {
            format!(
                "To allow them, add {packages} to the comma-separated `allow-scripts` list in \
                 your user .npmrc file and {retry}."
            )
        };

        assert_eq!(
            hint("tool@next"),
            expected("`tool,@scope/native`", "run `vp install -g \"tool@next\"` again")
        );
        assert_eq!(
            last_line(BlockedScriptsHint {
                package_name: "tool",
                spec: "tool",
                node_option: Some("24.24.0"),
                ..Default::default()
            }),
            expected("`tool,@scope/native`", "run `vp install -g --node 24.24.0 tool` again")
        );
        assert_eq!(
            last_line(BlockedScriptsHint {
                package_name: "tool",
                spec: "tool",
                env_name: Some("npm_config_allow_scripts".to_owned()),
                ..Default::default()
            }),
            "To allow them, add `tool,@scope/native` to the comma-separated list in the \
             `npm_config_allow_scripts` environment variable, which overrides .npmrc files, and \
             run `vp install -g tool` again."
        );
        // No shell-independent quotes exist for `^`.
        assert_eq!(hint("tool@^1"), expected("`tool,@scope/native`", "install the package again"));
        let update_hint = |spec: &str| {
            let package_name = "tool";
            last_line(BlockedScriptsHint { package_name, spec, update: true, ..Default::default() })
        };
        for spec in ["tool", "tool@^1", "tool@npm:other@1"] {
            assert_eq!(
                update_hint(spec),
                expected("`tool,@scope/native`", "run `vp update -g tool` again")
            );
        }
        // The `tag` setting of npm can give a bare name another release.
        assert_eq!(
            update_hint("tool@latest"),
            expected("`tool,@scope/native`", "run `vp update -g \"tool@latest\"` again")
        );
        let url = "tool@https://example.com/tool.tgz";
        assert_eq!(
            update_hint(url),
            expected(
                &format!("`{url},@scope/native`"),
                &format!("run `vp update -g \"{url}\"` again")
            )
        );
        assert_eq!(
            hint(url),
            expected(
                &format!("`{url},@scope/native`"),
                &format!("run `vp install -g \"{url}\"` again")
            )
        );
        let git = "tool@git+https://example.com/tool.git";
        assert_eq!(
            hint(&format!("{git}#v1")),
            expected(&format!("`{git},@scope/native`"), "install the package again")
        );
        assert_eq!(
            hint("tool@https://user:secret@example.com/tool.tgz"),
            expected("the packages", "install the package again")
        );
    }

    #[test]
    fn test_default_shims_are_protected() {
        for shim in crate::shim::DEFAULT_SHIM_TOOLS.iter().chain([&"vp"]) {
            assert!(is_protected_shim(shim, false), "{shim} should be protected");
        }
    }

    #[test]
    fn test_extract_binaries_filters_unsafe_entries() {
        let temp = tempfile::tempdir().unwrap();
        let package_dir = AbsolutePathBuf::new(temp.path().join("package")).unwrap();
        for manifest in [
            serde_json::json!({ "name": "my-tool", "bin": "./dist/cli.js" }),
            serde_json::json!({ "name": "@scope/my-tool", "bin": "./dist/cli.js" }),
            serde_json::json!({ "bin": { "my-tool": "./dist/cli.js" } }),
            serde_json::json!({ "bin": { "@scope/my-tool": "./dist/cli.js" } }),
        ] {
            let bins = extract_binaries(&manifest, &package_dir);
            assert_eq!(bins.len(), 1);
            assert_eq!(bins[0].name, "my-tool");
            assert_eq!(bins[0].path, "./dist/cli.js");
        }
        for manifest in [
            serde_json::json!({ "bin": { "../../outside/victim": "./cli.js" } }),
            serde_json::json!({ "bin": { "@scope/../../victim": "./cli.js" } }),
            serde_json::json!({ "bin": { "my-tool": "../outside/cli.js" } }),
            serde_json::json!({ "name": "my-tool", "bin": "../outside/cli.js" }),
            serde_json::json!({ "name": "my-tool", "bin": "" }),
            serde_json::json!({ "name": "..", "bin": "./cli.js" }),
            serde_json::json!({ "name": r"..\outside", "bin": "./cli.js" }),
            serde_json::json!({ "name": "../my-tool", "bin": "./cli.js" }),
            serde_json::json!({ "bin": { "my-tool": temp.path().join("outside/cli.js") } }),
            serde_json::json!({ "bin": { "my-tool": "dist/../../outside/cli.js" } }),
            serde_json::json!({ "bin": { "my-tool": "../package-sibling/cli.js" } }),
            serde_json::json!({ "name": "my-tool" }),
            serde_json::json!({ "bin": 42 }),
            serde_json::json!({ "bin": { "my-tool": 42 } }),
        ] {
            assert!(extract_binaries(&manifest, &package_dir).is_empty(), "{manifest}");
        }
        let manifest = serde_json::json!({ "bin": {
            "my-tool": "./dist/cli.js",
            "./node": "./dist/cli.js",
            "outside": "../outside/cli.js",
            "with space": "./dist/cli.js",
        } });
        let bins = extract_binaries(&manifest, &package_dir);
        assert_eq!(bins.len(), 1);
        assert_eq!(bins[0].name, "my-tool");
        for path in [
            "dist/../cli.js".to_string(),
            "../package/cli.js".to_string(),
            package_dir.join("cli.js").as_path().display().to_string(),
        ] {
            let manifest = serde_json::json!({"bin": {"my-tool": path}});
            let bins = extract_binaries(&manifest, &package_dir);
            assert_eq!(bins.len(), 1);
            assert_eq!(bins[0].path, path);
        }
        #[cfg(windows)]
        for path in [r"..\outside\cli.js", r"C:\outside\cli.js", r"\\server\share\cli.js"] {
            let manifest = serde_json::json!({"bin": {"my-tool": path}});
            assert!(extract_binaries(&manifest, &package_dir).is_empty(), "{manifest}");
        }
    }

    #[test]
    fn test_extract_binaries_keeps_last_valid_normalized_name() {
        let temp = tempfile::tempdir().unwrap();
        let package_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        for (first_name, last_name) in
            [("@z/foo", "@a/foo"), ("foo", "@scope/foo"), ("@scope/foo", "foo")]
        {
            for (first, last, expected) in [
                ("./native-tool", "./cli.js", "./cli.js"),
                ("./cli.js", "./native-tool", "./native-tool"),
                ("../outside", "./cli.js", "./cli.js"),
                ("./cli.js", "../outside", "./cli.js"),
            ] {
                let manifest = serde_json::json!({ "bin": {
                    (first_name): first,
                    "@b/other": "./other.js",
                    (last_name): last,
                } });
                let bins = extract_binaries(&manifest, &package_dir);
                assert_eq!(bins.len(), 2);
                let foo = bins.iter().find(|bin| bin.name == "foo").unwrap();
                assert_eq!(foo.path, expected);
                assert!(bins.iter().any(|bin| bin.name == "other" && bin.path == "./other.js"));
            }
        }
    }

    #[tokio::test]
    async fn test_invalid_binary_name_in_metadata_preserves_existing_install() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let metadata = PackageMetadata::new(
                "test-package".to_string(),
                "1.0.0".to_string(),
                "22.18.0".to_string(),
                None,
                vec!["valid-command".to_string(), "../outside".to_string()],
                HashSet::new(),
                "npm".to_string(),
            );
            metadata.save().await.unwrap();
            let bin_dir = get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            std::fs::write(bin_dir.join("valid-command"), b"keep command").unwrap();
            let outside = temp_dir.path().join("outside");
            std::fs::write(&outside, b"keep outside").unwrap();

            assert!(
                stale_bin_names_for_package(Some(&metadata), "test-package", &[]).await.is_err()
            );
            assert!(uninstall("test-package", false).await.is_err());
            assert_eq!(std::fs::read(bin_dir.join("valid-command")).unwrap(), b"keep command");
            assert_eq!(std::fs::read(&outside).unwrap(), b"keep outside");
            assert!(PackageMetadata::load("test-package").await.unwrap().is_some());
        })
        .await;
    }

    #[tokio::test]
    async fn test_invalid_binary_name_cannot_create_capture_or_remove_shim() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let bin_dir = get_bin_dir().unwrap();
            tokio::fs::create_dir_all(&bin_dir).await.unwrap();
            let outside = temp_dir.path().join("outside");
            std::fs::write(&outside, b"keep me").unwrap();
            assert!(create_package_shim(&bin_dir, "../new-command", "test-package").await.is_err());
            assert!(std::fs::symlink_metadata(temp_dir.path().join("new-command")).is_err());
            assert!(std::fs::symlink_metadata(temp_dir.path().join("new-command.exe")).is_err());

            let mut rollback = BinRollback::default();
            assert!(rollback.capture_bin(&bin_dir, "../outside").await.is_err());
            assert!(rollback.files.is_empty());
            assert!(remove_package_shim(&bin_dir, "../outside").await.is_err());
            assert_eq!(std::fs::read(&outside).unwrap(), b"keep me");
        })
        .await;
    }

    #[tokio::test]
    async fn test_create_package_shim_creates_bin_dir() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        // Create a temp directory but don't create the bin subdirectory
        let temp_dir = TempDir::new().unwrap();
        let trampoline = write_fake_trampoline(temp_dir.path());
        let bin_dir = temp_dir.path().join("bin");
        let bin_dir = AbsolutePathBuf::new(bin_dir).unwrap();

        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_TRAMPOLINE_PATH, trampoline.as_os_str())],
            |_| async {
                // Verify bin directory doesn't exist
                assert!(!bin_dir.as_path().exists());

                // Create a shim - this should create the bin directory
                create_package_shim(&bin_dir, "test-shim", "test-package").await.unwrap();

                // Verify bin directory was created
                assert!(bin_dir.as_path().exists());

                // Verify shim file was created (on Windows, shims have .exe extension)
                // On Unix, symlinks may be broken (target doesn't exist), so use symlink_metadata
                #[cfg(unix)]
                {
                    let shim_path = bin_dir.join("test-shim");
                    assert!(
                        std::fs::symlink_metadata(shim_path.as_path()).is_ok(),
                        "Symlink shim should exist"
                    );
                }
                #[cfg(windows)]
                {
                    let shim_path = bin_dir.join("test-shim.exe");
                    assert!(shim_path.as_path().exists());
                    let pointer = bin_dir.join("test-shim.shim");
                    assert!(pointer.as_path().exists(), "per-exe sidecar must be written");
                    let contents = std::fs::read_to_string(pointer.as_path()).unwrap();
                    let dirs = &vp_shared::EnvConfig::get().dirs;
                    assert_eq!(
                        contents,
                        format!(
                            "{}\nlayout={}\ndata={}\ncache={}\nbin={}\n",
                            vp_shared::SHIM_POINTER_HEADER,
                            dirs.layout().as_str(),
                            dirs.data.as_path().display(),
                            dirs.cache.as_path().display(),
                            dirs.bin.as_path().display()
                        )
                    );
                }
            },
        )
        .await;
    }

    #[cfg(windows)]
    #[test]
    fn is_vp_shim_target_requires_sidecar_for_windows_exes() {
        vp_shared::EnvConfig::scoped(|config| {
            let bin = &config.dirs.bin;
            std::fs::create_dir_all(bin).unwrap();
            std::fs::write(bin.join("node.exe").as_path(), b"system-node").unwrap();
            assert!(
                !is_vp_shim_target(&bin.join("node.exe")),
                "unrelated node.exe without a sidecar must not be treated as ours"
            );

            config.dirs.write_shim_pointer("node").unwrap();
            assert!(
                is_vp_shim_target(&bin.join("node.exe")),
                "trampoline with this install's sidecar is owned"
            );

            std::fs::write(bin.join("vp-use.cmd").as_path(), b"@echo off").unwrap();
            assert!(is_vp_shim_target(&bin.join("vp-use.cmd")));
        });
    }

    #[tokio::test]
    async fn test_create_package_shim_skips_core_shims() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let bin_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Try to create a shim for "node" which is a core shim
        create_package_shim(&bin_dir, "node", "some-package").await.unwrap();

        // Verify the shim was NOT created (core shims should be skipped)
        #[cfg(unix)]
        let shim_path = bin_dir.join("node");
        #[cfg(windows)]
        let shim_path = bin_dir.join("node.exe");
        assert!(!shim_path.as_path().exists());
    }

    #[tokio::test]
    async fn test_remove_package_shim_removes_shim() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let trampoline = write_fake_trampoline(temp_dir.path());
        let bin_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_TRAMPOLINE_PATH, trampoline.as_os_str())],
            |_| async {
                // Create a shim
                create_package_shim(&bin_dir, "tsc", "typescript").await.unwrap();

                // Verify the shim was created
                // On Unix, symlinks may be broken (target doesn't exist), so use symlink_metadata
                #[cfg(unix)]
                {
                    let shim_path = bin_dir.join("tsc");
                    assert!(
                        std::fs::symlink_metadata(shim_path.as_path()).is_ok(),
                        "Shim should exist after creation"
                    );

                    // Remove the shim
                    remove_package_shim(&bin_dir, "tsc").await.unwrap();

                    // Verify the shim was removed
                    assert!(
                        std::fs::symlink_metadata(shim_path.as_path()).is_err(),
                        "Shim should be removed"
                    );
                }
                #[cfg(windows)]
                {
                    let shim_path = bin_dir.join("tsc.exe");
                    assert!(shim_path.as_path().exists(), "Shim should exist after creation");

                    // Remove the shim
                    remove_package_shim(&bin_dir, "tsc").await.unwrap();

                    // Verify the shim was removed
                    assert!(!shim_path.as_path().exists(), "Shim should be removed");
                    assert!(
                        !bin_dir.join("tsc.shim").as_path().exists(),
                        "per-exe sidecar should be removed"
                    );
                }
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_remove_package_shim_handles_missing_shim() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let bin_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Remove a shim that doesn't exist - should not error
        remove_package_shim(&bin_dir, "nonexistent").await.unwrap();
    }

    #[tokio::test]
    async fn test_uninstall_removes_shims_from_metadata() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let temp_path = temp_dir.path().to_path_buf();
        let trampoline = write_fake_trampoline(&temp_path);
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_path.as_os_str()),
                (env_vars::VP_TRAMPOLINE_PATH, trampoline.as_os_str()),
            ],
            |_| async {
                // Create bin directory
                let bin_dir = AbsolutePathBuf::new(temp_path.join("bin")).unwrap();
                tokio::fs::create_dir_all(&bin_dir).await.unwrap();

                // Create shims for "tsc" and "tsserver"
                create_package_shim(&bin_dir, "tsc", "typescript").await.unwrap();
                create_package_shim(&bin_dir, "tsserver", "typescript").await.unwrap();

                // Verify shims exist
                // On Unix, symlinks may be broken (target doesn't exist), so use symlink_metadata
                #[cfg(unix)]
                {
                    assert!(
                        std::fs::symlink_metadata(bin_dir.join("tsc").as_path()).is_ok(),
                        "tsc shim should exist"
                    );
                    assert!(
                        std::fs::symlink_metadata(bin_dir.join("tsserver").as_path()).is_ok(),
                        "tsserver shim should exist"
                    );
                }
                #[cfg(windows)]
                {
                    assert!(
                        bin_dir.join("tsc.exe").as_path().exists(),
                        "tsc.exe shim should exist"
                    );
                    assert!(
                        bin_dir.join("tsserver.exe").as_path().exists(),
                        "tsserver.exe shim should exist"
                    );
                }

                // Create metadata with bins
                let mut metadata = PackageMetadata::new(
                    "typescript".to_string(),
                    "5.9.3".to_string(),
                    "20.18.0".to_string(),
                    None,
                    vec!["tsc".to_string(), "tsserver".to_string()],
                    HashSet::from(["tsc".to_string(), "tsserver".to_string()]),
                    "npm".to_string(),
                );
                metadata.install_id = "#123e4567-e89b-42d3-a456-426614174000".to_string();
                metadata.save().await.unwrap();

                // Create identified package directory (needed for uninstall)
                let package_dir = metadata.installation_dir().unwrap();
                tokio::fs::create_dir_all(&package_dir).await.unwrap();

                // Verify metadata was saved
                let loaded = PackageMetadata::load("typescript").await.unwrap();
                assert!(loaded.is_some(), "Metadata should be loaded");
                let loaded = loaded.unwrap();
                assert_eq!(loaded.bins, vec!["tsc", "tsserver"], "bins should match");

                // Run uninstall
                uninstall("typescript", false).await.unwrap();

                // Verify shims were removed
                #[cfg(unix)]
                {
                    assert!(!bin_dir.join("tsc").as_path().exists(), "tsc shim should be removed");
                    assert!(
                        !bin_dir.join("tsserver").as_path().exists(),
                        "tsserver shim should be removed"
                    );
                }
                #[cfg(windows)]
                {
                    assert!(
                        !bin_dir.join("tsc.exe").as_path().exists(),
                        "tsc.exe shim should be removed"
                    );
                    assert!(
                        !bin_dir.join("tsserver.exe").as_path().exists(),
                        "tsserver.exe shim should be removed"
                    );
                }
                assert!(
                    !package_dir.as_path().exists(),
                    "identified package directory should be removed"
                );
            },
        )
        .await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn uninstall_preserves_a_running_global_package_and_its_shim() {
        let temp = tempfile::tempdir().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, temp.path())],
            |env| async move {
                let mut metadata = PackageMetadata::new(
                    "test-package".into(),
                    "1.0.0".into(),
                    "22.18.0".into(),
                    None,
                    vec!["tool".into()],
                    HashSet::new(),
                    "npm".into(),
                );
                metadata.install_id = Uuid::new_v4().to_string();
                metadata.save().await.unwrap();
                metadata.bin_config("tool".into()).save().await.unwrap();
                let dir = metadata.installation_dir().unwrap();
                let package = get_node_modules_dir(&dir, "test-package");
                let shim = env.dirs.bin.join("tool.exe");
                let marker = dir.join("a.txt");
                std::fs::create_dir_all(&env.dirs.bin).unwrap();
                std::fs::create_dir_all(&package).unwrap();
                std::fs::write(&shim, "shim").unwrap();
                std::fs::write(&marker, "keep").unwrap();
                let exe = package.join("native.exe");
                let mut child = crate::commands::windows_uninstall::run_executable(exe.as_path());

                uninstall("test-package", true).await.unwrap();
                let error = uninstall("test-package", false).await.unwrap_err();
                assert!(error.to_string().contains("native.exe is in use"));
                assert!(child.try_wait().unwrap().is_none());
                assert!(marker.as_path().exists());
                assert!(shim.as_path().exists());
                assert!(BinConfig::load_sync("tool").unwrap().is_some());
                assert!(PackageMetadata::load("test-package").await.unwrap().is_some());

                child.wait().unwrap();
                let mut launcher =
                    crate::commands::windows_uninstall::run_executable(shim.as_path());
                let error = uninstall("test-package", false).await.unwrap_err();
                assert!(error.to_string().contains("tool.exe is in use"));
                assert!(exe.as_path().exists());
                assert!(BinConfig::load_sync("tool").unwrap().is_some());
                launcher.wait().unwrap();

                use std::os::windows::fs::OpenOptionsExt;
                use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
                let addon = package.join("binding.node");
                std::fs::write(&addon, "addon").unwrap();
                // Both an exclusive handle and one sharing reads and writes block deletion.
                for share in [0, FILE_SHARE_READ | FILE_SHARE_WRITE] {
                    let _handle = std::fs::OpenOptions::new()
                        .read(true)
                        .share_mode(share)
                        .open(&addon)
                        .unwrap();
                    let error = uninstall("test-package", false).await.unwrap_err();
                    assert!(error.to_string().contains("binding.node is in use"), "{error}");
                    assert!(marker.as_path().exists());
                    assert!(shim.as_path().exists());
                    assert!(BinConfig::load_sync("tool").unwrap().is_some());
                    assert!(PackageMetadata::load("test-package").await.unwrap().is_some());
                }

                uninstall("test-package", false).await.unwrap();
                assert!(!dir.as_path().exists());
                assert!(!shim.as_path().exists());
                assert!(BinConfig::load_sync("tool").unwrap().is_none());
                assert!(PackageMetadata::load("test-package").await.unwrap().is_none());
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_uninstall_legacy_install_preserves_in_progress_nested_install() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let package_name = "test-package";

            let metadata = PackageMetadata::new(
                package_name.to_string(),
                "1.0.0".to_string(),
                "20.0.0".to_string(),
                None,
                Vec::new(),
                HashSet::new(),
                "npm".to_string(),
            );
            metadata.save().await.unwrap();

            let legacy_dir = metadata.installation_dir().unwrap();
            let legacy_package_json =
                get_node_modules_dir(&legacy_dir, package_name).join("package.json");
            tokio::fs::create_dir_all(legacy_package_json.parent().unwrap()).await.unwrap();
            tokio::fs::write(&legacy_package_json, "{}").await.unwrap();

            // Model uninstall starting after npm populated the replacement but before metadata changed.
            let replacement_dir = PackageMetadata::installation_dir_for(
                package_name,
                "123e4567-e89b-42d3-a456-426614174000",
            )
            .unwrap();
            let replacement_package_json =
                get_node_modules_dir(&replacement_dir, package_name).join("package.json");
            let replacement_lock = lock_install_dir(&replacement_dir).unwrap();
            tokio::fs::create_dir_all(replacement_package_json.parent().unwrap()).await.unwrap();
            tokio::fs::write(&replacement_package_json, "{}").await.unwrap();

            // The replacement is outside the legacy uninstall, even if it is in use.
            #[cfg(windows)]
            let mut replacement = crate::commands::windows_uninstall::run_executable(
                replacement_dir.join("replacement.exe").as_path(),
            );
            uninstall(package_name, false).await.unwrap();
            #[cfg(windows)]
            replacement.wait().unwrap();

            assert!(!legacy_package_json.as_path().exists());
            assert!(replacement_package_json.as_path().exists());
            assert!(install_dir_lock_path(&replacement_dir).unwrap().as_path().exists());
            drop(replacement_lock);
        })
        .await;
    }

    #[tokio::test]
    async fn test_restore_previous_install_state_removes_partial_new_bins() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let temp_path = temp_dir.path().to_path_buf();
        let trampoline = write_fake_trampoline(&temp_path);
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_path.as_os_str()),
                (env_vars::VP_TRAMPOLINE_PATH, trampoline.as_os_str()),
            ],
            |_| async {
                let bin_dir = AbsolutePathBuf::new(temp_path.join("bin")).unwrap();

                let mut previous_metadata = PackageMetadata::new(
                    "test-package".to_string(),
                    "1.0.0".to_string(),
                    "20.0.0".to_string(),
                    None,
                    vec!["keep".to_string(), "drop".to_string()],
                    HashSet::from(["keep".to_string(), "drop".to_string()]),
                    "npm".to_string(),
                );
                previous_metadata.install_id = "#123e4567-e89b-42d3-a456-426614174000".to_string();
                previous_metadata.save().await.unwrap();
                for bin_name in &previous_metadata.bins {
                    create_package_shim(&bin_dir, bin_name, "test-package").await.unwrap();
                    BinConfig::new(
                        bin_name.clone(),
                        "test-package".into(),
                        "1.0.0".into(),
                        "20.0.0".into(),
                    )
                    .save()
                    .await
                    .unwrap();
                }
                let mut rollback = BinRollback::default();
                rollback.capture_bin(&bin_dir, "drop").await.unwrap();
                remove_package_shim(&bin_dir, "drop").await.unwrap();
                BinConfig::delete("drop").await.unwrap();

                let mut new_metadata = PackageMetadata::new(
                    "test-package".to_string(),
                    "2.0.0".to_string(),
                    "22.0.0".to_string(),
                    None,
                    vec!["keep".to_string(), "new".to_string()],
                    HashSet::from(["keep".to_string(), "new".to_string()]),
                    "npm".to_string(),
                );
                new_metadata.install_id = "#987e6543-e21b-42d3-a456-426614174000".to_string();
                new_metadata.save().await.unwrap();

                for bin_name in ["keep", "new"] {
                    rollback.capture_bin(&bin_dir, bin_name).await.unwrap();
                    create_package_shim(&bin_dir, bin_name, "test-package").await.unwrap();
                    BinConfig::new(
                        bin_name.to_string(),
                        "test-package".to_string(),
                        "2.0.0".to_string(),
                        "22.0.0".to_string(),
                    )
                    .save()
                    .await
                    .unwrap();
                }

                restore_previous_install_state("test-package", Some(&previous_metadata), rollback)
                    .await;

                let restored = PackageMetadata::load("test-package").await.unwrap().unwrap();
                assert_eq!(restored.install_id, previous_metadata.install_id);
                assert_eq!(BinConfig::load("keep").await.unwrap().unwrap().version, "1.0.0");
                assert_eq!(BinConfig::load("drop").await.unwrap().unwrap().version, "1.0.0");
                assert!(BinConfig::load("new").await.unwrap().is_none());
                #[cfg(unix)]
                {
                    assert!(std::fs::symlink_metadata(bin_dir.join("drop").as_path()).is_ok());
                    assert!(std::fs::symlink_metadata(bin_dir.join("new").as_path()).is_err());
                }
                #[cfg(windows)]
                {
                    assert!(bin_dir.join("drop.exe").as_path().exists());
                    assert!(!bin_dir.join("new.exe").as_path().exists());
                }
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_rollback_preserves_protected_shims_and_restores_bin_config() {
        let temp = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp.path())], |_| async {
            let bin_dir = get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            #[cfg(unix)]
            let suffixes = [""];
            #[cfg(windows)]
            let suffixes = [".exe", ".shim", ".cmd", ".ps1", ""];
            for suffix in suffixes {
                let path = bin_dir.join(format!("node{suffix}"));
                std::fs::write(&path, b"protected shim").unwrap();
                std::fs::hard_link(&path, temp.path().join(format!("original-node{suffix}")))
                    .unwrap();
            }
            BinConfig::new(
                "node".into(),
                "legacy-package".into(),
                "1.0.0".into(),
                "22.18.0".into(),
            )
            .save()
            .await
            .unwrap();
            let config_path = BinConfig::path("node").unwrap();
            let original_config = std::fs::read(&config_path).unwrap();
            let stale_bins =
                stale_bin_names_for_package(None, "legacy-package", &[]).await.unwrap();
            assert_eq!(stale_bins, ["node"]);

            let mut rollback = BinRollback::default();
            for bin_name in stale_bins {
                rollback.capture_bin(&bin_dir, &bin_name).await.unwrap();
                remove_package_shim(&bin_dir, &bin_name).await.unwrap();
                BinConfig::delete(&bin_name).await.unwrap();
            }
            std::fs::create_dir(bin_dir.join(format!("blocked{}", std::env::consts::EXE_SUFFIX)))
                .unwrap();
            assert!(rollback.capture_bin(&bin_dir, "blocked").await.is_err());
            rollback.restore().await;

            assert_eq!(std::fs::read(&config_path).unwrap(), original_config);
            for suffix in suffixes {
                let path = bin_dir.join(format!("node{suffix}"));
                assert_eq!(std::fs::read(&path).unwrap(), b"protected shim");
                assert!(
                    same_file::is_same_file(
                        &path,
                        temp.path().join(format!("original-node{suffix}"))
                    )
                    .unwrap()
                );
            }
        })
        .await;
    }

    #[tokio::test]
    async fn test_failed_capture_preserves_untouched_files_and_prior_backups() {
        let temp = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp.path())], |_| async {
            let bin_dir = get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let changed = bin_dir.join(format!("changed{}", std::env::consts::EXE_SUFFIX));
            std::fs::write(&changed, b"original contents").unwrap();
            BinConfig::new("changed".into(), "package".into(), "1.0.0".into(), "22.18.0".into())
                .save()
                .await
                .unwrap();
            let config_path = BinConfig::path("changed").unwrap();
            let original_config = std::fs::read(&config_path).unwrap();
            let mut rollback = BinRollback::default();
            rollback.capture_bin(&bin_dir, "changed").await.unwrap();
            std::fs::write(&changed, b"replacement contents").unwrap();
            BinConfig::delete("changed").await.unwrap();

            let untouched = bin_dir.join(format!("untouched{}", std::env::consts::EXE_SUFFIX));
            std::fs::write(&untouched, b"untouched contents").unwrap();
            let original = temp.path().join("original-untouched");
            std::fs::hard_link(&untouched, &original).unwrap();
            std::fs::create_dir(BinConfig::path("untouched").unwrap()).unwrap();
            assert!(rollback.capture_bin(&bin_dir, "untouched").await.is_err());

            rollback.restore().await;

            assert_eq!(std::fs::read(&changed).unwrap(), b"original contents");
            assert_eq!(std::fs::read(&config_path).unwrap(), original_config);
            assert_eq!(std::fs::read(&untouched).unwrap(), b"untouched contents");
            assert!(same_file::is_same_file(&untouched, &original).unwrap());
        })
        .await;
    }

    #[tokio::test]
    async fn test_rollback_restores_regular_wrappers_and_sidecars() {
        let temp = tempfile::TempDir::new().unwrap();
        let bin_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let mut rollback = BinRollback::default();
        for suffix in [".exe", ".shim", ".cmd", ".ps1", ""] {
            let path = bin_dir.join(format!("tool{suffix}"));
            std::fs::write(&path, b"original contents").unwrap();
            rollback.capture(path.clone()).await.unwrap();
            std::fs::write(&path, b"replacement contents").unwrap();
            rollback.capture(path.clone()).await.unwrap();
            std::fs::remove_file(&path).unwrap();
        }
        rollback.restore().await;
        for suffix in [".exe", ".shim", ".cmd", ".ps1", ""] {
            assert_eq!(
                std::fs::read(bin_dir.join(format!("tool{suffix}"))).unwrap(),
                b"original contents"
            );
        }
    }

    #[tokio::test]
    async fn test_rollback_restores_changed_regular_files() {
        let temp = tempfile::TempDir::new().unwrap();
        let path = AbsolutePathBuf::new(temp.path().join("tool")).unwrap();
        std::fs::write(&path, b"original contents").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let permissions = std::fs::metadata(&path).unwrap().permissions();
        let mut rollback = BinRollback::default();
        rollback.capture(path.clone()).await.unwrap();
        std::fs::write(&path, b"replacement contents").unwrap();

        rollback.restore().await;

        assert_eq!(std::fs::read(&path).unwrap(), b"original contents");
        assert_eq!(std::fs::metadata(&path).unwrap().permissions(), permissions);
    }

    #[tokio::test]
    async fn test_rollback_keeps_backup_when_restoration_fails() {
        let temp = tempfile::TempDir::new().unwrap();
        let parent = temp.path().join("parent");
        std::fs::create_dir(&parent).unwrap();
        let path = AbsolutePathBuf::new(parent.join("tool")).unwrap();
        std::fs::write(&path, b"original contents").unwrap();
        let mut rollback = BinRollback::default();
        rollback.capture(path.clone()).await.unwrap();
        let backup = rollback.files[0].1.clone().unwrap();
        let backup_dir = rollback.directory.as_ref().unwrap().path().to_path_buf();
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_dir(&parent).unwrap();
        std::fs::write(&parent, b"blocks restoration").unwrap();

        rollback.restore().await;

        assert_eq!(std::fs::read(&backup).unwrap(), b"original contents");
        assert_eq!(std::fs::read(&parent).unwrap(), b"blocks restoration");
        std::fs::remove_dir_all(backup_dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn test_foreign_bin_detects_only_unowned_regular_files() {
        let temp = tempfile::TempDir::new().unwrap();
        let bin_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        std::fs::write(bin_dir.join("foreign"), b"original executable").unwrap();
        std::os::unix::fs::symlink(temp.path().join("cli.js"), bin_dir.join("npm-link")).unwrap();
        std::fs::write(bin_dir.join("node"), b"protected shim").unwrap();

        assert_eq!(foreign_bin(&bin_dir, "foreign"), Some(bin_dir.join("foreign")));
        assert_eq!(foreign_bin(&bin_dir, "npm-link"), None);
        assert_eq!(foreign_bin(&bin_dir, "missing"), None);
        assert_eq!(foreign_bin(&bin_dir, "node"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_rollback_restores_replaced_npm_link_and_owner() {
        let temp = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp.path())], |_| async {
            let bin_dir = get_bin_dir().unwrap();
            std::fs::create_dir_all(&bin_dir).unwrap();
            let old_target = temp.path().join("original-cli.js");
            std::fs::write(&old_target, b"original npm binary").unwrap();
            std::os::unix::fs::symlink(&old_target, bin_dir.join("replaced")).unwrap();
            BinConfig::new_npm("replaced".into(), "test-package".into(), "22.18.0".into())
                .save()
                .await
                .unwrap();
            let config_path = BinConfig::path("replaced").unwrap();
            let old_config = std::fs::read(&config_path).unwrap();

            let mut rollback = BinRollback::default();
            rollback.capture_bin(&bin_dir, "replaced").await.unwrap();
            create_package_shim(&bin_dir, "replaced", "test-package").await.unwrap();
            BinConfig::new(
                "replaced".into(),
                "test-package".into(),
                "2.0.0".into(),
                "22.18.0".into(),
            )
            .save()
            .await
            .unwrap();
            restore_previous_install_state("test-package", None, rollback).await;

            assert_eq!(std::fs::read_link(bin_dir.join("replaced")).unwrap(), old_target);
            assert_eq!(std::fs::read(config_path).unwrap(), old_config);
        })
        .await;
    }

    #[tokio::test]
    async fn test_cleanup_stale_installations_supports_all_layouts() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let package_name = "@scope/test-package";
            let current_id = "123e4567-e89b-42d3-a456-426614174000";
            let stale_id = "987e6543-e21b-42d3-a456-426614174000";
            let legacy_id = "#2753e02c-9319-456f-bc0f-23d6d7b6fba5";
            let package_dir = PackageMetadata::installation_dir_for(package_name, "").unwrap();
            let current_dir =
                PackageMetadata::installation_dir_for(package_name, current_id).unwrap();
            let stale_dir = PackageMetadata::installation_dir_for(package_name, stale_id).unwrap();
            let legacy_dir =
                PackageMetadata::installation_dir_for(package_name, legacy_id).unwrap();

            tokio::fs::create_dir_all(&current_dir).await.unwrap();
            tokio::fs::create_dir_all(&stale_dir).await.unwrap();
            tokio::fs::create_dir_all(&legacy_dir).await.unwrap();
            tokio::fs::write(install_dir_lock_path(&current_dir).unwrap(), "").await.unwrap();
            let legacy_package_json =
                get_node_modules_dir(&package_dir, package_name).join("package.json");
            tokio::fs::create_dir_all(legacy_package_json.parent().unwrap()).await.unwrap();
            tokio::fs::write(&legacy_package_json, "{}").await.unwrap();

            cleanup_stale_installations(package_name, current_id).await;

            assert!(current_dir.as_path().is_dir());
            assert!(install_dir_lock_path(&current_dir).unwrap().as_path().is_file());
            assert!(!stale_dir.as_path().exists());
            assert!(!legacy_dir.as_path().exists());
            assert!(!legacy_package_json.as_path().exists());
            assert!(!install_dir_lock_path(&package_dir).unwrap().as_path().exists());
        })
        .await;
    }

    #[test]
    fn test_new_install_id_is_uuid() {
        let install_id = new_install_id();

        assert!(is_nested_install_id(&install_id));
    }

    #[test]
    fn test_is_local_package_spec_relative_paths() {
        assert!(is_local_package_spec("."));
        assert!(is_local_package_spec(".."));
        assert!(is_local_package_spec("./pkg"));
        assert!(is_local_package_spec("../pkg"));
        assert!(is_local_package_spec("file:../pkg"));
    }

    #[test]
    fn test_is_local_package_spec_absolute_paths() {
        assert!(is_local_package_spec("/usr/local/pkg"));
        if cfg!(windows) {
            assert!(is_local_package_spec("C:\\pkg"));
            assert!(is_local_package_spec("D:/projects/my-pkg"));
            assert!(!is_local_package_spec("C"));
        }
    }

    #[test]
    fn test_is_local_package_spec_tarballs() {
        assert!(is_local_package_spec("pkg-1.0.0.tgz"));
        assert!(is_local_package_spec("dist/packages/pkg.tar.gz"));
        assert!(is_local_package_spec("dist/pkg@1.0.0.tgz"));
        assert!(is_local_package_spec("dist/pkg@1.0.0/pkg-1.0.0.tgz"));
        // A GitHub repository, URLs, and a package with a name
        assert!(!is_local_package_spec("owner/repo.tgz"));
        assert!(!is_local_package_spec("https://example.org/pkg.tgz"));
        assert!(!is_local_package_spec("git@example.org:repo.tar"));
        assert!(!is_local_package_spec("pkg@pkg-1.0.0.tgz"));
        assert!(!is_local_package_spec("@scope/pkg@a/b/pkg.tgz"));
    }

    #[test]
    fn test_is_local_package_spec_registry_packages() {
        assert!(!is_local_package_spec("typescript"));
        assert!(!is_local_package_spec("typescript@5.9.3"));
        assert!(!is_local_package_spec("@scope/pkg"));
        assert!(!is_local_package_spec("@scope/pkg@1.0.0"));
    }

    #[test]
    fn test_parse_package_spec_simple() {
        let (name, version) = parse_package_spec("typescript").unwrap();
        assert_eq!(name, "typescript");
        assert_eq!(version, None);
    }

    #[test]
    fn test_parse_package_spec_with_version() {
        let (name, version) = parse_package_spec("typescript@5.0.0").unwrap();
        assert_eq!(name, "typescript");
        assert_eq!(version, Some("5.0.0".to_string()));
    }

    #[test]
    fn test_parse_package_spec_scoped() {
        let (name, version) = parse_package_spec("@types/node").unwrap();
        assert_eq!(name, "@types/node");
        assert_eq!(version, None);
    }

    #[test]
    fn test_parse_package_spec_scoped_with_version() {
        let (name, version) = parse_package_spec("@types/node@20.0.0").unwrap();
        assert_eq!(name, "@types/node");
        assert_eq!(version, Some("20.0.0".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn test_ensure_executable_bits_only_changes_package_files() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::TempDir::new().unwrap();
        let package_dir = temp.path().join("package");
        std::fs::create_dir(&package_dir).unwrap();
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let write = |path: &std::path::Path, mode: u32| {
            std::fs::write(path, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let package_root = AbsolutePathBuf::new(package_dir.clone()).unwrap();

        let native = package_dir.join("native.sh");
        write(&native, 0o640);
        ensure_executable_bits(&AbsolutePathBuf::new(native.clone()).unwrap(), &package_root)
            .unwrap();
        assert_eq!(mode(&native), 0o751);

        let outside = temp.path().join("outside.sh");
        write(&outside, 0o644);
        let link = package_dir.join("link.sh");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        ensure_executable_bits(&AbsolutePathBuf::new(link).unwrap(), &package_root).unwrap();
        assert_eq!(mode(&outside), 0o644);

        let missing = AbsolutePathBuf::new(package_dir.join("missing.sh")).unwrap();
        ensure_executable_bits(&missing, &package_root).unwrap();
    }

    #[test]
    fn test_is_javascript_binary_with_js_extension() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let js_file = temp_dir.path().join("cli.js");
        std::fs::write(&js_file, "console.log('hello')").unwrap();

        let path = AbsolutePathBuf::new(js_file).unwrap();
        assert!(is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_with_mjs_extension() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let mjs_file = temp_dir.path().join("cli.mjs");
        std::fs::write(&mjs_file, "export default 'hello'").unwrap();

        let path = AbsolutePathBuf::new(mjs_file).unwrap();
        assert!(is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_with_cjs_extension() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let cjs_file = temp_dir.path().join("cli.cjs");
        std::fs::write(&cjs_file, "module.exports = 'hello'").unwrap();

        let path = AbsolutePathBuf::new(cjs_file).unwrap();
        assert!(is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_with_node_shebang() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let cli_file = temp_dir.path().join("cli");
        std::fs::write(&cli_file, "#!/usr/bin/env node\nconsole.log('hello')").unwrap();

        let path = AbsolutePathBuf::new(cli_file).unwrap();
        assert!(is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_with_direct_node_shebang() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let cli_file = temp_dir.path().join("cli");
        std::fs::write(&cli_file, "#!/usr/bin/node\nconsole.log('hello')").unwrap();

        let path = AbsolutePathBuf::new(cli_file).unwrap();
        assert!(is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_native_executable() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        // Simulate a native binary (ELF header)
        let native_file = temp_dir.path().join("native-cli");
        std::fs::write(&native_file, b"\x7fELF").unwrap();

        let path = AbsolutePathBuf::new(native_file).unwrap();
        assert!(!is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_shell_script() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let shell_file = temp_dir.path().join("script.sh");
        std::fs::write(&shell_file, "#!/bin/bash\necho hello").unwrap();

        let path = AbsolutePathBuf::new(shell_file).unwrap();
        assert!(!is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_python_script() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let python_file = temp_dir.path().join("script.py");
        std::fs::write(&python_file, "#!/usr/bin/env python3\nprint('hello')").unwrap();

        let path = AbsolutePathBuf::new(python_file).unwrap();
        assert!(!is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_empty_file() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let empty_file = temp_dir.path().join("empty");
        std::fs::write(&empty_file, "").unwrap();

        let path = AbsolutePathBuf::new(empty_file).unwrap();
        assert!(!is_javascript_binary(&path).unwrap());
    }

    #[test]
    fn test_is_javascript_binary_rejects_directories() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        for name in ["directory", "directory.js", "directory.mjs", "directory.cjs"] {
            let path = AbsolutePathBuf::new(temp_dir.path().join(name)).unwrap();
            std::fs::create_dir(&path).unwrap();
            for target in [path.clone(), path.join(""), path.join(".")] {
                assert!(is_javascript_binary(&target).is_err(), "{target:?}");
            }
        }
    }

    #[test]
    fn test_is_javascript_binary_preserves_missing_target_classification() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        for (name, expected) in
            [("missing", false), ("missing.js", true), ("missing.mjs", true), ("missing.cjs", true)]
        {
            let path = AbsolutePathBuf::new(temp_dir.path().join(name)).unwrap();
            assert_eq!(is_javascript_binary(&path).unwrap(), expected, "{name}");
        }
    }
}
