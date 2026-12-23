use vp_pm_cli::{
    EnvironmentPackageManagerResolution, PackageManagerSpec, PackageManagerType,
    resolve_environment_package_manager, resolve_environment_package_manager_spec,
    resolve_package_manager_version_for_cwd,
};
use vt_path::AbsolutePath;

use super::{config, spec::parse_package_manager_spec_with_hash};
use crate::error::Error;

pub(crate) async fn resolve_current(
    cwd: &AbsolutePath,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    resolve_current_for(cwd, None).await
}

/// Select the npm that runs global package operations, or `None` for the npm
/// bundled with Node.js.
///
/// Follows the rules of [`config::resolve_global_version`]: global packages
/// belong to no project, so this skips project files, and the mode of the shims
/// has no effect. The session override wins, then the user default.
pub(crate) async fn select_global_npm() -> Result<Option<PackageManagerSpec>, Error> {
    let npm = PackageManagerType::Npm;
    let session = match environment_version(npm) {
        Some(version) => Some(version),
        None => config::read_session_package_manager(npm).await,
    };
    match session {
        Some(version) => {
            parse_package_manager_spec_with_hash(&format!("{npm}@{version}")).map(Some)
        }
        None => configured_default_for(&config::load_config().await?, npm),
    }
}

/// Direct shims have independent overrides; selecting a manager for vp commands must not change them.
pub(crate) async fn resolve_shim_for(
    cwd: &AbsolutePath,
    expected: PackageManagerType,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let (version, source, source_path) = if let Some(version) = environment_version(expected) {
        (Some(version), version_env_var(expected).to_string(), None)
    } else {
        (
            config::read_session_package_manager(expected).await,
            format!(".session-{expected}-version"),
            config::get_session_package_manager_path(expected).ok(),
        )
    };
    let override_spec = version
        .map(|version| parse_package_manager_spec_with_hash(&format!("{expected}@{version}")))
        .transpose()?;
    let resolution = resolve_environment_package_manager_spec(
        cwd,
        override_spec
            .as_ref()
            .map(|(kind, version, hash)| (*kind, version.as_str(), hash.as_deref())),
    )?;
    let mut resolution = resolve_selection(cwd, resolution, Some(expected)).await?;
    if override_spec.is_some()
        && let Some(resolution) = &mut resolution
    {
        resolution.source = source.into();
        resolution.source_path = source_path;
    }
    Ok(resolution)
}

pub(crate) fn version_env_var(kind: PackageManagerType) -> &'static str {
    use vp_shared::env_vars;
    match kind {
        PackageManagerType::Npm => env_vars::VP_NPM_VERSION,
        PackageManagerType::Pnpm => env_vars::VP_PNPM_VERSION,
        PackageManagerType::Yarn => env_vars::VP_YARN_VERSION,
        PackageManagerType::Bun => env_vars::VP_BUN_VERSION,
    }
}

pub(crate) fn environment_version(kind: PackageManagerType) -> Option<String> {
    let env = vp_shared::EnvConfig::get();
    match kind {
        PackageManagerType::Npm => env.npm_version.as_deref(),
        PackageManagerType::Pnpm => env.pnpm_version.as_deref(),
        PackageManagerType::Yarn => env.yarn_version.as_deref(),
        PackageManagerType::Bun => env.bun_version.as_deref(),
    }
    .map(str::trim)
    .filter(|version| !version.is_empty())
    .map(str::to_string)
}

pub(crate) async fn resolve_current_for(
    cwd: &AbsolutePath,
    expected: Option<PackageManagerType>,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let resolution = resolve_current_spec(cwd).await?;
    resolve_selection(cwd, resolution, expected).await
}

pub(crate) async fn resolve_current_or_fallback_for(
    cwd: &AbsolutePath,
    package_manager: PackageManagerType,
) -> Result<EnvironmentPackageManagerResolution, Error> {
    if let Some(resolution) = resolve_shim_for(cwd, package_manager).await? {
        return Ok(resolution);
    }

    registry_fallback_for(cwd, package_manager).await
}

pub(crate) async fn resolve_current_spec(
    cwd: &AbsolutePath,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let selected = vp_pm_cli::package_manager_override()?;
    let mut resolution = resolve_environment_package_manager_spec(
        cwd,
        selected.as_ref().map(|(kind, version, hash)| (*kind, version.as_str(), hash.as_deref())),
    )?;
    if selected.is_some()
        && let Some(resolution) = &mut resolution
    {
        resolution.source = config::PACKAGE_MANAGER_ENV_VAR.into();
    }
    Ok(resolution)
}

/// Both entry points select a family before looking up its default version.
pub(crate) async fn resolve_selection(
    cwd: &AbsolutePath,
    resolution: Option<EnvironmentPackageManagerResolution>,
    expected: Option<PackageManagerType>,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let kind =
        expected.or_else(|| resolution.as_ref().map(|resolution| resolution.package_manager_type));
    let config = config::load_config().await?;
    let default = kind.map(|kind| configured_default_for(&config, kind)).transpose()?.flatten();
    resolve_environment_package_manager(
        cwd,
        resolution,
        default.as_ref().map(|(kind, version, hash)| (*kind, version.as_str(), hash.as_deref())),
        expected,
    )
    .await
    .map_err(Error::from)
}

pub(crate) fn configured_default_for(
    config: &config::Config,
    package_manager: PackageManagerType,
) -> Result<Option<PackageManagerSpec>, Error> {
    config
        .default_package_manager_version_for(package_manager)
        .map(|version| {
            parse_package_manager_spec_with_hash(&format!("{package_manager}@{version}"))
        })
        .transpose()
}

pub(crate) async fn resolve_from_files_for(
    cwd: &AbsolutePath,
    expected: Option<PackageManagerType>,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let resolution = resolve_environment_package_manager_spec(cwd, None)?;
    resolve_selection(cwd, resolution, expected).await
}

pub(crate) async fn resolve_from_files_or_fallback_for(
    cwd: &AbsolutePath,
    package_manager: PackageManagerType,
) -> Result<EnvironmentPackageManagerResolution, Error> {
    if let Some(resolution) = resolve_from_files_for(cwd, Some(package_manager)).await? {
        return Ok(resolution);
    }

    registry_fallback_for(cwd, package_manager).await
}

async fn registry_fallback_for(
    cwd: &AbsolutePath,
    package_manager: PackageManagerType,
) -> Result<EnvironmentPackageManagerResolution, Error> {
    Ok(EnvironmentPackageManagerResolution {
        package_manager_type: package_manager,
        version: resolve_package_manager_version_for_cwd(cwd, package_manager, "latest").await?,
        hash: None,
        source: "registry fallback".into(),
        source_path: None,
        project_root: None,
    })
}

pub(crate) async fn warn_if_target_differs(cwd: &AbsolutePath, target: PackageManagerType) {
    let Ok(Some(current)) = resolve_current_spec(cwd).await else {
        return;
    };
    if current.source != "default" && current.package_manager_type != target {
        vp_shared::output::warn(&format!(
            "Current environment resolves to {} from {}, but {target} was requested.",
            current.package_manager_type, current.source
        ));
    }
}

pub(crate) fn selected(scope: super::spec::EnvScope) -> Vec<PackageManagerType> {
    match scope {
        super::spec::EnvScope::All | super::spec::EnvScope::PackageManagers => {
            PackageManagerType::ALL.to_vec()
        }
        super::spec::EnvScope::PackageManager(kind) => vec![kind],
        super::spec::EnvScope::Node => Vec::new(),
    }
}

pub(crate) const fn title(kind: PackageManagerType) -> &'static str {
    match kind {
        PackageManagerType::Npm => "npm",
        PackageManagerType::Pnpm => "pnpm",
        PackageManagerType::Yarn => "Yarn",
        PackageManagerType::Bun => "Bun",
    }
}

#[cfg(test)]
mod tests {
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    #[tokio::test]
    async fn global_npm_prefers_session_over_default() {
        let home = tempfile::tempdir().unwrap();
        let vars = |npm_version: &'static str| {
            [
                (env_vars::VP_HOME, home.path().as_os_str()),
                (env_vars::VP_NPM_VERSION, npm_version.as_ref()),
            ]
        };
        let version =
            || async { select_global_npm().await.unwrap().map(|(_, version, _)| version) };

        EnvConfig::with_vars_async(vars(""), |_| async {
            assert_eq!(version().await, None);

            let mut config = config::Config::default();
            config.set_default_package_manager_version(PackageManagerType::Npm, "11.11.0".into());
            config::save_config(&config).await.unwrap();
            assert_eq!(version().await.as_deref(), Some("11.11.0"));

            config::write_session_package_manager(PackageManagerType::Npm, "10.9.4").await.unwrap();
            assert_eq!(version().await.as_deref(), Some("10.9.4"));
        })
        .await;
        EnvConfig::with_vars_async(vars("10.5.0"), |_| async {
            assert_eq!(version().await.as_deref(), Some("10.5.0"));
        })
        .await;
    }
}
