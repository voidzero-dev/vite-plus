//! Upgrade command for the vp CLI.
//!
//! Downloads and installs a new version of the CLI from the npm registry
//! with SHA-512 integrity verification.

use std::process::ExitStatus;

use console::style;
use vp_pm_cli::HttpClient;
use vp_setup::{install, integrity, platform, registry};
use vp_shared::output;
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::error::Error;

/// Options for the upgrade command.
pub struct UpgradeOptions {
    /// Target version (e.g., "0.2.0"). None means use the tag.
    pub version: Option<String>,
    /// npm dist-tag (default: "latest")
    pub tag: String,
    /// Check for updates without installing
    pub check: bool,
    /// Revert to previous version
    pub rollback: bool,
    /// Force reinstall even if already on the target version
    pub force: bool,
    /// Suppress output
    pub silent: bool,
    /// Custom npm registry URL
    pub registry: Option<String>,
    /// Refresh cached update status in a background helper
    pub background_check: bool,
}

/// Execute the upgrade command.
#[allow(clippy::print_stderr)]
pub async fn execute(options: UpgradeOptions) -> Result<ExitStatus, Error> {
    if options.background_check {
        crate::upgrade_check::run_background_check().await;
        return Ok(ExitStatus::default());
    }

    if let Some(homebrew) = crate::homebrew::current() {
        let (action, purpose) = if options.check {
            ("outdated", "check for updates")
        } else {
            ("upgrade", "update it")
        };
        let mut message = format!(
            "{} manages this installation. Run `brew {action} {}` to {purpose}.",
            homebrew.source_label(),
            homebrew.formula,
        );
        if homebrew.source == crate::homebrew::Source::Core && !options.silent {
            message.push_str(&format!(
                concat!(
                    "\n\nTo switch to the official Vite+ tap while keeping your settings:\n\n",
                    "  brew uninstall {}\n",
                    "  brew tap voidzero-dev/vite-plus https://github.com/voidzero-dev/vite-plus\n",
                    "  brew install voidzero-dev/vite-plus/vp\n",
                    "  \"$(brew --prefix)/bin/vp\" env setup --refresh\n",
                    "  hash -r",
                ),
                homebrew.formula,
            ));
        }
        if !options.check {
            return Err(Error::Upgrade(message.into()));
        }
        if !options.silent {
            output::info(&message);
        }
        return Ok(ExitStatus::default());
    }

    let config = vp_shared::EnvConfig::get();
    let install_dir = &config.dirs.data;

    // Handle --rollback
    if options.rollback {
        return execute_rollback(install_dir, options.silent).await;
    }

    // Step 1: Detect platform
    let platform_suffix = platform::detect_platform_suffix()?;
    tracing::debug!("Platform: {}", platform_suffix);

    // Step 2: Determine version to resolve
    let version_or_tag = options.version.as_deref().unwrap_or(&options.tag);

    if !options.silent {
        output::info("checking for updates...");
    }

    // Step 3: Resolve version from npm registry
    let resolved =
        registry::resolve_version(version_or_tag, &platform_suffix, options.registry.as_deref())
            .await?;

    let current_version = env!("CARGO_PKG_VERSION");

    if !options.silent {
        output::info(&format!(
            "found vite-plus@{} (current: {})",
            resolved.version, current_version
        ));
    }

    // Step 4: Handle --check (report and exit)
    if options.check {
        if resolved.version == current_version {
            print_up_to_date(current_version);
        } else {
            vp_shared::output::print_stdout_line(format_args!(
                "Update available: {} \u{2192} {}",
                current_version, resolved.version
            ));
            vp_shared::output::print_stdout_line(format_args!("Run `vp upgrade` to update."));
        }
        return Ok(ExitStatus::default());
    }

    // Step 5: Handle already up-to-date
    if resolved.version == current_version && !options.force {
        if !options.silent {
            print_up_to_date(current_version);
        }
        return Ok(ExitStatus::default());
    }

    // Step 6: Reject a target that cannot use the current layout.
    //
    // A pre-split payload resolves each path from VP_HOME. Its default is
    // ~/.vite-plus. On a split install, it would move configuration, runtimes,
    // and later upgrades to that root. The split PATH would still use this
    // binary. A monolithic install accepts each release. This includes a
    // VP_HOME pin and an existing ~/.vite-plus install.
    let legacy = vp_shared::VpDirs::legacy_single_root(&config.user_home);
    if legacy.data != config.dirs.data && !vp_setup::supports_split_layout(&resolved.version) {
        return Err(Error::Upgrade(
            format!(
                "vite-plus {} does not support this split directory layout. \
                 Run `vp upgrade` to install the latest version. To use one directory, set VP_HOME.",
                resolved.version
            )
            .into(),
        ));
    }

    if !options.silent {
        output::info(&format!(
            "downloading vite-plus@{} for {}...",
            resolved.version, platform_suffix
        ));
    }

    // Step 6: Download platform tarball (main package is installed via npm)
    let client = HttpClient::new();

    let platform_data = if options.silent {
        client.get_bytes(&resolved.platform_tarball_url).await
    } else {
        client
            .download_bytes(
                &resolved.platform_tarball_url,
                &format!("Downloading vite-plus@{}...", resolved.version),
            )
            .await
    }
    .map_err(|e| Error::Upgrade(format!("Failed to download platform package: {e}").into()))?;

    // Step 7: Verify integrity
    integrity::verify_integrity(&platform_data, &resolved.platform_integrity)?;

    // Hold the lock until cleanup finishes. Another process may have activated
    // the target version while this one waited. A `current` link whose binary
    // is missing still needs this install to repair it.
    let _install_lock = install::lock_install_dir(install_dir).await?;
    let active_install_dir = install::read_current_version(install_dir).await;
    if !options.force
        && active_install_dir
            .as_deref()
            .is_some_and(|active| install::is_install_dir_for_version(active, &resolved.version))
        && tokio::fs::try_exists(
            install_dir.join("current").join("bin").join(vp_setup::VP_BINARY_NAME),
        )
        .await
        .unwrap_or(false)
    {
        if !options.silent {
            print_up_to_date(&resolved.version);
        }
        return Ok(ExitStatus::default());
    }

    if !options.silent {
        output::info("installing...");
    }

    install_version(
        &platform_data,
        install_dir,
        &resolved,
        current_version,
        options.force,
        options.silent,
        options.registry.as_deref(),
    )
    .await
}

fn print_up_to_date(version: &str) {
    output::print_stdout_line(format_args!(
        "\n{} Already up to date ({})",
        style(output::CHECK).green(),
        version
    ));
}

/// Install `resolved` from its platform tarball and switch to it.
async fn install_version(
    platform_data: &[u8],
    install_dir: &AbsolutePathBuf,
    resolved: &registry::ResolvedVersion,
    current_version: &str,
    force: bool,
    silent: bool,
    registry: Option<&str>,
) -> Result<ExitStatus, Error> {
    let version = &resolved.version;
    // Refuse before touching the install directory: the target may be the
    // retained previous version, which failed-install cleanup would delete.
    ensure_staged_env_forbidden_support(platform_data, version).await?;
    // Select the system node and pnpm before touching it for the same reason.
    let system_tools = if vp_shared::EnvConfig::get().env_forbidden {
        Some(install::system_install_tools(resolved.node_engines.as_deref()).await?)
    } else {
        None
    };

    // Step 8: Create version directory.
    //
    // A forced reinstall of the active version cannot write into the active
    // version directory on Windows because the running `vp.exe` is locked.
    // Install into a unique semver build-metadata directory instead, then
    // repoint `current` after the install has completed.
    let active_install_dir = install::read_current_version(install_dir).await;
    let install_dir_name =
        install::target_install_dir_name(version, active_install_dir.as_deref(), force);
    let version_dir = install_dir.join(&install_dir_name);
    let created = install::create_version_dir(&version_dir).await?;

    // Step 9: Extract platform binary and install via npm
    let result = install_platform_and_main(
        platform_data,
        &version_dir,
        install_dir,
        &install_dir_name,
        resolved,
        current_version,
        silent,
        registry,
        system_tools.as_ref(),
    )
    .await;

    if result.is_err() {
        install::discard_failed_version_dir(&version_dir, created).await;
    }

    result
}

/// Core installation logic, separated for error cleanup.
#[allow(clippy::print_stderr)]
async fn install_platform_and_main(
    platform_data: &[u8],
    version_dir: &AbsolutePathBuf,
    install_dir: &AbsolutePathBuf,
    install_dir_name: &str,
    resolved: &registry::ResolvedVersion,
    current_version: &str,
    silent: bool,
    registry: Option<&str>,
    system_tools: Option<&install::SystemInstallTools>,
) -> Result<ExitStatus, Error> {
    let new_version = &resolved.version;
    // Generate wrapper package.json that declares vite-plus as a dependency.
    // It comes first: it lets a retry reuse this directory when extraction is interrupted.
    install::generate_wrapper_package_json(version_dir, new_version).await?;
    extract_binary(platform_data, version_dir).await?;

    // Install production dependencies (pnpm installs vite-plus + all transitive deps)
    let node_version = system_tools
        .map(install::NodeVersion::System)
        .or_else(|| resolved.node_version.as_deref().map(install::NodeVersion::Required));
    install::install_production_deps(version_dir, registry, !silent, node_version).await?;

    // Save previous version for rollback
    let previous_version = install::save_previous_version(install_dir).await?;
    tracing::debug!("Previous version: {:?}", previous_version);

    install::clear_self_setup_marker(version_dir).await?;

    // Swap current link — POINT OF NO RETURN
    install::swap_current_link(install_dir, install_dir_name).await?;

    // Post-swap operations: non-fatal (the update already succeeded)
    if let Err(e) = install::refresh_shims(install_dir).await {
        output::warn(&format!("Shim refresh failed (non-fatal): {e}"));
    }

    let mut protected = vec![install_dir_name];
    if let Some(ref prev) = previous_version {
        protected.push(prev.as_str());
    }
    if let Err(e) =
        install::cleanup_old_versions(install_dir, vp_setup::MAX_VERSIONS_KEEP, &protected).await
    {
        output::warn(&format!("Old version cleanup failed (non-fatal): {e}"));
    }

    if !silent {
        vp_shared::output::print_stdout_line(format_args!(
            "\n{} Updated vite-plus from {} {} {}",
            style(output::CHECK).green(),
            current_version,
            output::ARROW,
            new_version
        ));
        vp_shared::output::print_stdout_line(format_args!(
            "\n  Run `vp migrate` in any Vite+ project using a version under {} to upgrade that project's Vite+ version.",
            new_version
        ));
        vp_shared::output::print_stdout_line(format_args!(
            "\n  Release notes: https://github.com/voidzero-dev/vite-plus/releases/tag/v{}",
            new_version
        ));
    }

    Ok(ExitStatus::default())
}

/// Extract the platform package into `dir` and return the path of its binary.
async fn extract_binary(
    platform_data: &[u8],
    dir: &AbsolutePath,
) -> Result<AbsolutePathBuf, Error> {
    // Extract platform package (binary only; .node files installed via npm optionalDeps)
    install::extract_platform_package(platform_data, dir).await?;

    // Verify binary was extracted
    let binary_path = dir.join("bin").join(vp_setup::VP_BINARY_NAME);
    if !tokio::fs::try_exists(&binary_path).await.unwrap_or(false) {
        return Err(Error::Upgrade(
            "Binary not found after extraction. The download may be corrupted.".into(),
        ));
    }
    Ok(binary_path)
}

/// Refuse a target without `VP_ENV_FORBIDDEN` support while
/// `VP_ENV_FORBIDDEN=1` is set. The probe runs from a temporary
/// directory, so a refusal leaves every install directory unchanged.
async fn ensure_staged_env_forbidden_support(
    platform_data: &[u8],
    target: &str,
) -> Result<(), Error> {
    if !vp_shared::EnvConfig::get().env_forbidden {
        return Ok(());
    }
    let staging = tempfile::tempdir().map_err(|e| {
        Error::Upgrade(format!("Failed to create a temporary directory: {e}").into())
    })?;
    let dir = AbsolutePathBuf::new(staging.path().to_path_buf())
        .ok_or_else(|| Error::Upgrade("Temporary directory must be absolute".into()))?;
    let binary = extract_binary(platform_data, &dir).await?;
    let support = vp_setup::support::probe_self_setup(&binary, true).await.map_err(|e| {
        Error::Upgrade(
            format!(
                "Failed to run the downloaded vp binary from a temporary directory ({}): {e}. \
                 Set TMPDIR (TMP or TEMP on Windows) to a directory that allows running programs.",
                dir.as_path().display()
            )
            .into(),
        )
    })?;
    require_env_forbidden_support(support, target)
}

/// Refuse to roll back to `binary` when it cannot run, or when `VP_ENV_FORBIDDEN=1`
/// is set and the binary does not support `VP_ENV_FORBIDDEN`.
async fn ensure_rollback_target_runs(binary: &AbsolutePath, target: &str) -> Result<(), Error> {
    let env_forbidden = vp_shared::EnvConfig::get().env_forbidden;
    let support =
        vp_setup::support::probe_self_setup(binary, env_forbidden).await.map_err(|e| {
            Error::Upgrade(
                format!(
                    "Cannot run the vp binary of the previous version ({target}) at {}: {e}. Cannot rollback.",
                    binary.as_path().display()
                )
                .into(),
            )
        })?;
    if !env_forbidden {
        return Ok(());
    }
    require_env_forbidden_support(support, target)
}

/// A target without `VP_ENV_FORBIDDEN` support would download managed tools.
fn require_env_forbidden_support(
    support: vp_setup::support::SelfSetupSupport,
    target: &str,
) -> Result<(), Error> {
    if support == vp_setup::support::SelfSetupSupport::EnvForbidden {
        return Ok(());
    }
    Err(Error::Upgrade(vp_setup::support::env_forbidden_unsupported_message(target).into()))
}

/// Execute rollback to the previous version.
#[allow(clippy::print_stderr)]
async fn execute_rollback(
    install_dir: &AbsolutePathBuf,
    silent: bool,
) -> Result<ExitStatus, Error> {
    let _install_lock = install::lock_install_dir(install_dir).await?;
    let previous = install::read_previous_version(install_dir)
        .await?
        .ok_or_else(|| Error::Upgrade("No previous version found. Cannot rollback.".into()))?;

    // Verify the version directory still exists
    let prev_dir = install_dir.join(&previous);
    if !tokio::fs::try_exists(&prev_dir).await.unwrap_or(false) {
        return Err(Error::Upgrade(
            format!("Previous version directory ({}) no longer exists. Cannot rollback.", previous)
                .into(),
        ));
    }

    // Switching to a directory without the binary would remove the `vp` command.
    let prev_binary = prev_dir.join("bin").join(vp_setup::VP_BINARY_NAME);
    if !tokio::fs::metadata(&prev_binary).await.is_ok_and(|m| m.is_file()) {
        return Err(Error::Upgrade(
            format!("Previous version ({previous}) has no vp binary. Cannot rollback.").into(),
        ));
    }
    ensure_rollback_target_runs(&prev_binary, &previous).await?;

    if !silent {
        let current_version = env!("CARGO_PKG_VERSION");
        output::info("rolling back to previous version...");
        output::info(&format!("switching from {} {} {}", current_version, output::ARROW, previous));
    }

    // Save the current version as the new "previous" before swapping
    install::save_previous_version(install_dir).await?;

    // Swap to the previous version
    install::swap_current_link(install_dir, &previous).await?;

    // Refresh shims
    install::refresh_shims(install_dir).await?;

    if !silent {
        vp_shared::output::print_stdout_line(format_args!(
            "\n{} Rolled back to {}",
            style(output::CHECK).green(),
            previous
        ));
    }

    Ok(ExitStatus::default())
}

#[cfg(all(test, unix))]
mod tests {
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    #[tokio::test]
    async fn rollback_target_must_run_and_support_env_forbidden() {
        use std::os::unix::fs::PermissionsExt;

        use vp_setup::support::{
            ENV_FORBIDDEN_SUPPORT_CHECK, ENV_FORBIDDEN_SUPPORT_RESPONSE,
            SELF_SETUP_SUPPORT_RESPONSE,
        };

        let temp = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = temp.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            AbsolutePathBuf::new(path).unwrap()
        };
        let supported = script(
            "supported",
            &format!(
                r#"echo {SELF_SETUP_SUPPORT_RESPONSE}; [ "$VP_SELF_SETUP_SUPPORT_CHECK" = {ENV_FORBIDDEN_SUPPORT_CHECK} ] && echo {ENV_FORBIDDEN_SUPPORT_RESPONSE}; exit 0"#
            ),
        );
        let unsupported = script("unsupported", &format!("echo {SELF_SETUP_SUPPORT_RESPONSE}"));
        let failing = script("failing", "exit 1");

        // Only the exact value `1` requires support.
        for value in [None, Some("true")] {
            EnvConfig::with_vars_async([(env_vars::VP_ENV_FORBIDDEN, value)], |_| async {
                ensure_rollback_target_runs(&unsupported, "0.1.0").await.unwrap();
                ensure_rollback_target_runs(&failing, "0.1.0").await.unwrap();
            })
            .await;
        }
        EnvConfig::with_vars_async(env_forbidden(), |_| async {
            ensure_rollback_target_runs(&supported, "9.0.0").await.unwrap();
            let error = ensure_rollback_target_runs(&unsupported, "0.1.0").await.unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains(&vp_setup::support::env_forbidden_unsupported_message("0.1.0")),
                "{error}"
            );
        })
        .await;
    }

    fn env_forbidden() -> [(&'static str, Option<&'static str>); 1] {
        [(env_vars::VP_ENV_FORBIDDEN, Some("1"))]
    }

    /// A registry resolution of `version` without a Node.js pin.
    fn resolved(version: &str) -> registry::ResolvedVersion {
        registry::ResolvedVersion {
            version: version.into(),
            platform_tarball_url: String::new(),
            platform_integrity: String::new(),
            has_install_lockfile: false,
            node_version: None,
            node_engines: None,
        }
    }

    /// A platform tarball whose `vp` binary is the shell script `vp_script`.
    fn platform_tarball(vp_script: &str) -> Vec<u8> {
        use flate2::{Compression, write::GzEncoder};

        let mut archive = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::default()));
        for (path, data, mode) in
            [("package/package.json", "{}", 0o644), ("package/vp", vp_script, 0o755)]
        {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(mode);
            header.set_cksum();
            archive.append_data(&mut header, path, data.as_bytes()).unwrap();
        }
        archive.into_inner().unwrap().finish().unwrap()
    }

    #[tokio::test]
    async fn cold_upgrade_uses_the_same_registry_for_the_cli_and_pnpm() {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha512};

        let mirror = MockServer::start_async().await;
        let tarball = platform_tarball("#!/bin/sh\nexit 0\n");
        let digest = base64_simd::STANDARD.encode_to_string(Sha512::digest(&tarball));
        let suffix = platform::detect_platform_suffix().unwrap();
        let metadata = serde_json::json!({
            "version": "9.0.0",
            "dist": {
                "tarball": mirror.url("/cli.tgz"),
                "integrity": format!("sha512-{digest}"),
                "attestations": {"provenance": {"predicateType": "https://slsa.dev/provenance/v1"}}
            }
        });
        let main = mirror.mock(|when, then| {
            when.path("/vite-plus/latest");
            then.json_body(metadata.clone());
        });
        let platform = mirror.mock(|when, then| {
            when.path(format!("/@voidzero-dev/vite-plus-cli-{suffix}/9.0.0"));
            then.json_body(metadata);
        });
        let cli = mirror.mock(|when, then| {
            when.path("/cli.tgz");
            then.body(tarball);
        });
        // Stop at the pinned pnpm request, before downloading Node.js or running an install.
        let pnpm = mirror.mock(|when, then| {
            when.path(format!("/pnpm/{}", vp_pm_cli::PINNED_PNPM_VERSION));
            then.status(404);
        });

        let url = mirror.base_url();
        for (env_registry, registry) in
            [(url.as_str(), None), ("http://127.0.0.1:9", Some(url.clone()))]
        {
            let home = tempfile::tempdir().unwrap();
            let home = home.path().to_str().unwrap();
            let error = EnvConfig::with_vars_async(
                [
                    ("HOME", Some(home)),
                    (env_vars::VP_HOME, Some(home)),
                    (env_vars::VP_SELF_SETUP_NO_MODIFY_PATH, Some("1")),
                    (env_vars::VP_ENV_FORBIDDEN, None),
                    (env_vars::VP_PM_REGISTRY, None),
                    (env_vars::NPM_CONFIG_REGISTRY, None),
                    (env_vars::NPM_CONFIG_REGISTRY_UPPER, Some(env_registry)),
                    ("NPM_CONFIG_USERCONFIG", None),
                    ("NPM_CONFIG_GLOBALCONFIG", None),
                ],
                |_| async move {
                    Box::pin(execute(UpgradeOptions {
                        version: None,
                        tag: "latest".into(),
                        check: false,
                        rollback: false,
                        force: true,
                        silent: true,
                        registry,
                        background_check: false,
                    }))
                    .await
                    .unwrap_err()
                },
            )
            .await;
            assert!(error.to_string().contains("Failed to install pnpm"), "{error}");
        }
        main.assert_calls(2);
        platform.assert_calls(2);
        cli.assert_calls(2);
        pnpm.assert_calls(2);
    }

    #[tokio::test]
    async fn interrupted_extraction_can_be_retried() {
        let temp = tempfile::tempdir().unwrap();
        let install_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let version_dir = install_dir.join("1.2.3");
        assert!(install::create_version_dir(&version_dir).await.unwrap());

        // Stop at extraction, then leave the temporary file of a killed process.
        Box::pin(install_platform_and_main(
            b"not a tarball",
            &version_dir,
            &install_dir,
            "1.2.3",
            &resolved("1.2.3"),
            "1.0.0",
            true,
            None,
            None,
        ))
        .await
        .unwrap_err();
        std::fs::create_dir_all(version_dir.join("bin")).unwrap();
        std::fs::write(version_dir.join("bin/.tmpAbCdEf"), "partial").unwrap();

        assert!(!install::create_version_dir(&version_dir).await.unwrap());
    }

    #[tokio::test]
    async fn env_forbidden_refusal_preserves_retained_version() {
        let temp = tempfile::tempdir().unwrap();
        let install_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let retained = install_dir.join("0.1.0");
        std::fs::create_dir_all(&retained).unwrap();
        std::fs::write(retained.join("marker"), "").unwrap();
        std::fs::write(install_dir.join(".previous-version"), "0.1.0").unwrap();
        let tarball = platform_tarball(&format!(
            "#!/bin/sh\necho {}\n",
            vp_setup::support::SELF_SETUP_SUPPORT_RESPONSE
        ));

        EnvConfig::with_vars_async(env_forbidden(), |_| async {
            let error = Box::pin(install_version(
                &tarball,
                &install_dir,
                &resolved("0.1.0"),
                "9.9.9",
                false,
                true,
                None,
            ))
            .await
            .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains(&vp_setup::support::env_forbidden_unsupported_message("0.1.0")),
                "{error}"
            );
        })
        .await;

        assert!(retained.join("marker").as_path().exists(), "retained version was removed");
        assert!(!retained.join("bin").as_path().exists(), "retained version was modified");
        assert_eq!(
            std::fs::read_to_string(install_dir.join(".previous-version")).unwrap(),
            "0.1.0"
        );
    }

    // The probe must succeed, which needs the shell-script binary.
    #[cfg(unix)]
    #[tokio::test]
    async fn env_forbidden_system_tool_refusal_preserves_retained_version() {
        let temp = tempfile::tempdir().unwrap();
        let install_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let retained = install_dir.join("0.1.0");
        std::fs::create_dir_all(&retained).unwrap();
        std::fs::write(retained.join("marker"), "").unwrap();
        std::fs::write(install_dir.join(".previous-version"), "0.1.0").unwrap();
        let tarball = platform_tarball(&format!(
            "#!/bin/sh\necho {}\necho {}\n",
            vp_setup::support::SELF_SETUP_SUPPORT_RESPONSE,
            vp_setup::support::ENV_FORBIDDEN_SUPPORT_RESPONSE
        ));
        // No Node.js satisfies this range, so the check fails whatever PATH holds.
        let resolved =
            registry::ResolvedVersion { node_engines: Some("<0.0.1".into()), ..resolved("0.1.0") };

        EnvConfig::with_vars_async(env_forbidden(), |_| async {
            let error = Box::pin(install_version(
                &tarball,
                &install_dir,
                &resolved,
                "9.9.9",
                false,
                true,
                None,
            ))
            .await
            .unwrap_err();
            assert!(
                error.to_string().contains("Vite+ installs its dependencies with the system"),
                "{error}"
            );
        })
        .await;

        assert!(retained.join("marker").as_path().exists(), "retained version was removed");
        assert!(!retained.join("bin").as_path().exists(), "retained version was modified");
        assert_eq!(
            std::fs::read_to_string(install_dir.join(".previous-version")).unwrap(),
            "0.1.0"
        );
    }

    #[tokio::test]
    async fn env_forbidden_probe_launch_failure_explains_temporary_directory() {
        let temp = tempfile::tempdir().unwrap();
        let install_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let tarball = platform_tarball("#!/nonexistent/sh\n");

        EnvConfig::with_vars_async(env_forbidden(), |_| async {
            let error = Box::pin(install_version(
                &tarball,
                &install_dir,
                &resolved("9.0.0"),
                "0.1.0",
                false,
                true,
                None,
            ))
            .await
            .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("Failed to run the downloaded vp binary from a temporary directory"),
                "{error}"
            );
        })
        .await;

        assert!(!install_dir.join("9.0.0").as_path().exists(), "version directory was created");
    }
}
