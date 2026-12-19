//! Bootstrap setup's pinned pnpm through the shared authenticated downloader.

use serde::Deserialize;
use vp_error::Error;
use vt_path::AbsolutePathBuf;

use super::{
    DownloadSource, PackageManagerType, download_package_manager_inner,
    is_package_manager_install_complete, legacy, resolve_install,
};
use crate::{
    config::NpmConfig, env_forbidden::ensure_managed_package_manager_allowed, request::HttpClient,
};

/// The pnpm version pinned in the wrapper package.json for global installs.
/// This ensures consistent install behavior regardless of the user's global pnpm version.
pub const PINNED_PNPM_VERSION: &str = "10.34.10";

/// Integrity of the pinned pnpm npm tarball, in the `packageManager` hash
/// format (`sha512.<hex>`). Setup verifies the downloaded pnpm against this
/// value, which the binary carries.
///
/// Setup checks the official tarball digest independently of the registry
/// selected by the user. Mirrors that serve identical bytes work with the
/// same pin. Update this value together with `PINNED_PNPM_VERSION`.
pub const PINNED_PNPM_INTEGRITY: &str = "sha512.d3f54fd81d194586d220d5aeb3989e627aa3cd0ad8a26162bae2a4a6e0a4178d5e99056d8d33f63034b0633da942c7f59f843baba3716a9837a826c9aaa01e4a";

#[derive(Deserialize)]
struct Metadata {
    name: String,
    version: String,
    dist: Distribution,
}

#[derive(Deserialize)]
struct Distribution {
    tarball: String,
}

/// Keep the normal cache, authentication, extraction, and installation lock.
/// Metadata supplies the registry's tarball URL for the exact pin.
///
/// `expected_integrity` is the `packageManager`-format hash (`sha512.<hex>`)
/// that the caller pins in the binary. The download is verified against it, not
/// against any value the registry reports.
pub async fn bootstrap_pnpm(
    version: &str,
    expected_integrity: &str,
    registry: Option<&str>,
) -> Result<AbsolutePathBuf, Error> {
    let parsed = semver::Version::parse(version)
        .map_err(|_| Error::InvalidArgument("pnpm bootstrap requires an exact version".into()))?;
    if parsed.major >= 12 {
        return Err(Error::InvalidArgument(
            "pnpm bootstrap requires a JavaScript pnpm release".into(),
        ));
    }
    // Checked before the cache lookup: VP_ENV_FORBIDDEN also forbids cached installs.
    ensure_managed_package_manager_allowed(PackageManagerType::Pnpm)?;
    // Only the pin built into setup is trusted independently of the registry.
    // Keep its cache available offline across registry and layout changes.
    let install = legacy::install_dir(PackageManagerType::Pnpm, version, expected_integrity);
    if is_package_manager_install_complete(&install, "pnpm")? {
        return Ok(install);
    }

    let mut config = NpmConfig::load_for_package_manager();
    if let Some(registry) = registry {
        config.set_registry(registry);
    }
    // A regular install verified against this same pin is also safe to reuse.
    let (_, managed) =
        resolve_install(PackageManagerType::Pnpm, version, Some(expected_integrity), &config)?;
    if is_package_manager_install_complete(&managed, "pnpm")? {
        return Ok(managed);
    }
    let metadata: Metadata = HttpClient::with_npm_config(3, 500, config.clone())
        .get_json(&config.package_version_url("pnpm", version))
        .await?;
    if metadata.name != "pnpm" || metadata.version != version {
        return Err(Error::InvalidArgument("Registry returned an unexpected pnpm package".into()));
    }
    let (install, _, _) = download_package_manager_inner(
        None,
        PackageManagerType::Pnpm,
        version,
        Some(expected_integrity),
        &config,
        DownloadSource::Bootstrap { url: &metadata.dist.tarball, install_dir: install },
    )
    .await?;
    Ok(install)
}

#[cfg(test)]
mod tests {
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    /// `VP_ENV_FORBIDDEN=1` rejects the pinned pnpm before the cache and the
    /// registry; other values still reuse the cached pin.
    #[tokio::test(flavor = "current_thread")]
    async fn env_forbidden_rejects_even_a_cached_pin() {
        use httpmock::prelude::*;

        let home = tempfile::tempdir().unwrap();
        let server = MockServer::start();
        let requests = server.mock(|when, then| {
            when.any_request();
            then.status(500);
        });
        let registry = server.base_url();
        // Any pin works: the cached install below is keyed by it, and no download runs.
        let integrity = format!("sha512.{}", "0".repeat(128));
        let vars = |forbidden: Option<&'static str>| {
            [
                (env_vars::VP_HOME, Some(home.path().as_os_str())),
                (env_vars::VP_ENV_FORBIDDEN, forbidden.map(std::ffi::OsStr::new)),
            ]
        };

        // A complete cached install under the pin's key, as
        // `is_package_manager_install_complete` checks it on every platform.
        let cached = EnvConfig::with_vars_async(vars(None), |_| async {
            let install = legacy::install_dir(PackageManagerType::Pnpm, "10.0.0", &integrity);
            let bin = install.join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            for name in ["pnpm", "pnpm.cmd", "pnpm.ps1", "pnpm.cjs"] {
                std::fs::write(bin.join(name), "").unwrap();
            }
            install
        })
        .await;

        for value in [None, Some("true")] {
            EnvConfig::with_vars_async(vars(value), |_| async {
                let install = bootstrap_pnpm("10.0.0", &integrity, Some(&registry)).await.unwrap();
                assert_eq!(install, cached, "{value:?}");
            })
            .await;
        }
        EnvConfig::with_vars_async(vars(Some("1")), |_| async {
            let error = bootstrap_pnpm("10.0.0", &integrity, Some(&registry)).await.unwrap_err();
            assert!(
                matches!(&error, Error::DisabledByEnvForbidden { tool } if tool == "pnpm"),
                "{error}"
            );
            assert!(!error.is_integrity_failure());
        })
        .await;
        requests.assert_hits(0);
    }
}
