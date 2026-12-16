//! Reuse an existing global installation only when npm would select the same package.

use super::{
    BinConfig, Error, NpmRegistry, PackageMetadata, RegistryInstall, bin_lock, extract_binaries,
    get_bin_dir, get_node_modules_dir, is_javascript_binary, is_protected_shim, is_vp_shim_target,
    update_version_spec,
};
use crate::commands::{
    env::package_metadata::validate_package_name,
    global::{
        is_local_package_spec, is_registry_selector, is_tarball_spec, parse_package_spec,
        preferred_install_release, registry_query_spec,
    },
};

pub(super) struct RegistrySpec<'a> {
    requested: &'a str,
    name: String,
    selector: Option<String>,
    pub(super) settings: RegistryInstall,
}

impl<'a> RegistrySpec<'a> {
    /// Resolve aliases before classifying the source. A missing saved version
    /// spec alone cannot distinguish a bare registry name from a local install.
    pub(super) fn parse(spec: &'a str, ignore_scripts: bool) -> Option<Self> {
        let query = registry_query_spec(spec);
        if is_local_package_spec(&query) || is_tarball_spec(&query) {
            return None;
        }
        let (name, selector) = parse_package_spec(&query).ok()?;
        validate_package_name(&name).ok()?;
        if selector.as_deref().is_some_and(|part| !is_registry_selector(part)) {
            return None;
        }
        let settings = RegistryInstall {
            ignore_scripts,
            config_hash: vp_pm_cli::npm_global_install_fingerprint(&name)?,
        };
        Some(Self { requested: spec, name, selector, settings })
    }

    /// A failed or ambiguous lookup falls through to npm with the original spec.
    /// Never pin an install to the result of a speculative lookup.
    async fn matches_version(
        &self,
        registry: &NpmRegistry,
        installed: &str,
        node_version: &str,
    ) -> Result<bool, Error> {
        let name = self.name.as_str();
        let selector = self.selector.as_deref().unwrap_or_default();
        if let Ok(exact) = js_semver::Version::parse(selector) {
            return Ok(exact.to_string() == installed);
        }

        let mut query =
            if selector.is_empty() { name.to_owned() } else { format!("{name}@{selector}") };
        if !selector.is_empty() && vp_pm_cli::is_package_manager_dist_tag(selector) {
            // An explicit tag selects exactly its release, even if deprecated.
            return Ok(registry.wanted_release(&query).await?.version == installed);
        }

        // npm prefers a compatible, non-deprecated latest within the range.
        // For bare names npm view returns only the default tag, so ask for
        // alternatives only when npm would skip that release.
        if selector.is_empty() || selector == "*" {
            let latest = registry.wanted_release(name).await?;
            if latest.fits_routine_update(node_version) {
                return Ok(latest.version == installed);
            }
            query = format!("{name}@>=0.0.0");
        }
        let releases = registry.releases(&query).await?;
        let candidate = preferred_install_release(&releases, node_version);
        Ok(candidate.is_some_and(|r| r.version == installed))
    }

    pub(super) async fn try_reuse(
        &self,
        package_name: &str,
        registry: &NpmRegistry,
        node_version: &str,
    ) -> Result<Option<String>, Error> {
        // This first read is only a hint. Do not block other packages' activation
        // while waiting for the registry or hold a lock during a first install.
        let Ok(Some(previous)) = PackageMetadata::load(package_name).await else { return Ok(None) };
        if previous.registry_install.as_ref() != Some(&self.settings)
            || previous.platform.node != node_version
            || previous.alias_target().as_deref().unwrap_or(package_name) != self.name
        {
            return Ok(None);
        }
        // npm view prefers online data. Do not let its normal retry delays
        // stall an install that npm could satisfy from its local cache.
        let lookup = self.matches_version(registry, &previous.version, node_version);
        if !matches!(
            tokio::time::timeout(std::time::Duration::from_secs(5), lookup).await,
            Ok(Ok(true))
        ) {
            return Ok(None);
        }

        let _lock = bin_lock::acquire().await?;
        let Some(mut active) = PackageMetadata::load(package_name).await? else { return Ok(None) };
        if active.install_id != previous.install_id || !is_intact(&active, &self.name).await {
            return Ok(None);
        }
        // An explicit pin can replace a range (or vice versa) without replacing
        // any files. Future updates must follow the new request.
        let version_spec = update_version_spec(self.requested);
        if active.version_spec != version_spec {
            active.version_spec = version_spec;
            active.save().await?;
        }
        Ok(Some(active.version))
    }
}

async fn is_intact(metadata: &PackageMetadata, name: &str) -> bool {
    let Ok(prefix) = metadata.installation_dir() else { return false };
    let dir = get_node_modules_dir(&prefix, &metadata.name);
    let Ok(bytes) = tokio::fs::read(dir.join("package.json")).await else { return false };
    let Ok(manifest) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return false };
    if manifest["name"] != name
        || manifest["version"] != metadata.version
        || !has_platform_packages(&manifest, &dir)
    {
        return false;
    }
    let Ok(bin_dir) = get_bin_dir() else { return false };
    let mut bins = extract_binaries(&manifest, &dir);
    bins.retain(|bin| !is_protected_shim(&bin.name, true));
    if bins.len() != metadata.bins.len() {
        return false;
    }
    for bin in bins {
        let target = dir.join(&bin.path);
        let shim = bin_dir.join(format!("{}{}", bin.name, std::env::consts::EXE_SUFFIX));
        if !metadata.bins.contains(&bin.name)
            || !target.as_path().is_file()
            || is_javascript_binary(&target).ok() != Some(metadata.is_js_binary(&bin.name))
            || !shim.as_path().is_file()
            || !is_vp_shim_target(&shim)
        {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if !std::fs::metadata(&target).is_ok_and(|m| m.permissions().mode() & 0o111 != 0) {
                return false;
            }
        }
        let expected = BinConfig::new(
            bin.name.clone(),
            metadata.name.clone(),
            metadata.version.clone(),
            metadata.platform.node.clone(),
        );
        if BinConfig::load(&bin.name).await.ok().flatten() != Some(expected) {
            return false;
        }
    }
    true
}

/// npm can report success when it could not download an optional native
/// package. Check only direct dependencies named for this platform. Packages
/// for other platforms are normally absent, even on a complete installation.
fn has_platform_packages(manifest: &serde_json::Value, dir: &vt_path::AbsolutePath) -> bool {
    let Some(optional) = manifest["optionalDependencies"].as_object() else { return true };
    let Ok(platform) = vp_setup::platform::detect_platform_suffix() else { return true };
    // Some packages omit the libc or Windows ABI from their name.
    let os_arch = match platform.rsplit_once('-') {
        Some((os_arch, "gnu" | "musl" | "msvc")) => os_arch,
        _ => platform.as_str(),
    };
    optional.keys().all(|name| {
        let matches = |suffix: &str| {
            name.strip_suffix(suffix).is_some_and(|p| p.is_empty() || p.ends_with(['-', '/']))
        };
        if !matches(&platform) && !matches(os_arch) {
            return true;
        }
        validate_package_name(name).is_ok()
            && dir.join("node_modules").join(name).join("package.json").as_path().is_file()
    })
}

#[cfg(test)]
mod tests {
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    #[test]
    fn only_require_optional_packages_for_the_current_platform() {
        let temp = tempfile::tempdir().unwrap();
        let dir = vt_path::AbsolutePath::new(temp.path()).unwrap();
        let platform = vp_setup::platform::detect_platform_suffix().unwrap();
        let binding = format!("@pkg/binding-{platform}");
        let mut manifest = serde_json::json!({
            "optionalDependencies": {
                "@pkg/binding-freebsd-x64": "1.0.0",
                "other": "1.0.0",
                format!("other{platform}"): "1.0.0",
            }
        });
        assert!(has_platform_packages(&manifest, dir));
        manifest["optionalDependencies"][&binding] = "1.0.0".into();
        assert!(!has_platform_packages(&manifest, dir));
        let package = dir.join("node_modules").join(&binding);
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), "{}").unwrap();
        assert!(has_platform_packages(&manifest, dir));
    }

    #[test]
    fn non_registry_sources_are_never_reused() {
        for spec in [
            "./pkg",
            "archive.tgz",
            "file:./pkg.tgz",
            "pkg@file:../pkg",
            "pkg@archive.tgz",
            "pkg@github:user/repo",
            "pkg@git+https://example.org/pkg.git",
            "pkg@https://example.org/pkg.tgz",
            "pkg@npm:./other",
            "user/repo",
        ] {
            assert!(RegistrySpec::parse(spec, false).is_none(), "{spec}");
        }
    }

    #[tokio::test]
    async fn exact_alias_needs_no_npm_and_cannot_cross_targets_or_node_versions() {
        let temp = tempfile::tempdir().unwrap();
        // Developer npm policies can disable reuse even for an exact version.
        let npmrc = temp.path().join("empty.npmrc");
        std::fs::write(&npmrc, "").unwrap();
        let vars = [
            (env_vars::VP_HOME, Some(temp.path())),
            ("npm_config_userconfig", Some(npmrc.as_path())),
            ("npm_config_globalconfig", Some(npmrc.as_path())),
            ("npm_config_before", None),
            ("NPM_CONFIG_BEFORE", None),
            ("npm_config_min_release_age", None),
            ("NPM_CONFIG_MIN_RELEASE_AGE", None),
            ("npm_config_engine_strict", None),
            ("NPM_CONFIG_ENGINE_STRICT", None),
        ];
        EnvConfig::with_vars_async(vars, |env| async move {
            let registry = NpmRegistry::new(env.dirs.data.join("no-npm"));
            let spec = RegistrySpec::parse("alias@npm:@scope/pkg@1.0.0", false).unwrap();
            let mut metadata = PackageMetadata::new(
                "alias".into(),
                "1.0.0".into(),
                "22.18.0".into(),
                None,
                vec![],
                Default::default(),
                "npm".into(),
            );
            metadata.install_id = super::super::new_install_id();
            metadata.version_spec = Some("npm:@scope/pkg".into());
            let dir = get_node_modules_dir(&metadata.installation_dir().unwrap(), "alias");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("package.json"), r#"{"name":"@scope/pkg","version":"1.0.0"}"#)
                .unwrap();
            metadata.save().await.unwrap();
            // Old metadata does not identify the source or script settings.
            assert_eq!(spec.try_reuse("alias", &registry, "22.18.0").await.unwrap(), None);
            metadata.registry_install = Some(spec.settings.clone());
            metadata.save().await.unwrap();
            assert_eq!(spec.try_reuse("alias", &registry, "24.0.0").await.unwrap(), None);
            let other = RegistrySpec::parse("alias@npm:other@1.0.0", false).unwrap();
            assert_eq!(other.try_reuse("alias", &registry, "22.18.0").await.unwrap(), None);
            assert_eq!(
                spec.try_reuse("alias", &registry, "22.18.0").await.unwrap().as_deref(),
                Some("1.0.0")
            );
            let saved = PackageMetadata::load("alias").await.unwrap().unwrap();
            assert_eq!(saved.installed_at, metadata.installed_at);
            assert_eq!(saved.install_id, metadata.install_id);
            assert_eq!(saved.update_spec(), spec.requested);
            std::fs::remove_file(dir.join("package.json")).unwrap();
            assert_eq!(spec.try_reuse("alias", &registry, "22.18.0").await.unwrap(), None);
        })
        .await;
    }
}
