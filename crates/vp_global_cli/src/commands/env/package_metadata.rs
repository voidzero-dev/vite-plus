//! Package metadata storage for global packages.

use std::collections::HashSet;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use uuid::{Uuid, Version};
use vt_path::AbsolutePathBuf;

use super::{
    bin_config::BinConfig,
    config::{get_node_modules_dir, get_packages_dir},
};
use crate::{commands::global, error::Error};

// This is legacy, for old Vite+ version's compatibility
const LEGACY_INSTALL_ID_PREFIX: char = '#';
const INSTALL_ID_LENGTH: usize = 36;

pub(crate) fn is_nested_install_id(value: &str) -> bool {
    value.len() == INSTALL_ID_LENGTH
        && Uuid::parse_str(value).is_ok_and(|uuid| uuid.get_version() == Some(Version::Random))
}

pub(crate) fn is_legacy_install_id(value: &str) -> bool {
    value.strip_prefix(LEGACY_INSTALL_ID_PREFIX).is_some_and(is_nested_install_id)
}

/// Reject names that would resolve outside the packages directory.
pub(crate) fn validate_package_name(name: &str) -> Result<(), Error> {
    // npm's URL-safe name segments, without a leading `.` so `.` and `..` cannot appear.
    let is_valid_segment = |segment: &str| {
        !segment.is_empty()
            && !segment.starts_with('.')
            && segment.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')')
            })
    };
    let is_valid = match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, unscoped)| is_valid_segment(scope) && is_valid_segment(unscoped)),
        None => is_valid_segment(name),
    };
    if is_valid {
        Ok(())
    } else {
        Err(Error::ConfigError(format!("Invalid global package name {name:?}").into()))
    }
}

/// Metadata for a globally installed package.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageMetadata {
    /// Package name
    pub name: String,
    /// Package version
    pub version: String,
    /// Directory identifier for this installation. Empty or `#`-prefixed for legacy installs.
    #[serde(default)]
    pub install_id: String,
    /// Platform versions used during installation
    pub platform: Platform,
    /// Binary names provided by this package
    pub bins: Vec<String>,
    /// Binary names that are JavaScript files (need Node.js to run).
    #[serde(default)]
    pub js_bins: HashSet<String>,
    /// Version spec the package was installed with (a dist-tag like
    /// `nightly`, a range, an exact version, or an npm alias like
    /// `npm:other@^1`), so `vp update -g` keeps resolving within it.
    /// `None` means the implicit `latest` tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_spec: Option<String>,
    /// Spec that reinstalls a package that did not come from the registry.
    /// Absent for registry packages and for installs older than this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_spec: Option<String>,
    /// Absent for local sources and older installs whose script policy is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_install: Option<RegistryInstall>,
    /// Whether npm blocked install scripts, so `vp update -g <package>` installs
    /// the package again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blocked_scripts: bool,
    /// Package manager used for installation (npm, yarn, pnpm)
    pub manager: String,
    /// Installation timestamp
    pub installed_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryInstall {
    pub ignore_scripts: bool,
    pub config_hash: String,
}

/// Platform versions pinned to this package.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Platform {
    /// Node.js version
    pub node: String,
    /// npm version (if applicable)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub npm: Option<String>,
}

impl PackageMetadata {
    /// Create new package metadata.
    pub fn new(
        name: String,
        version: String,
        node_version: String,
        npm_version: Option<String>,
        bins: Vec<String>,
        js_bins: HashSet<String>,
        manager: String,
    ) -> Self {
        Self {
            name,
            version,
            install_id: String::new(),
            platform: Platform { node: node_version, npm: npm_version },
            bins,
            js_bins,
            version_spec: None,
            source_spec: None,
            registry_install: None,
            blocked_scripts: false,
            manager,
            installed_at: Timestamp::now(),
        }
    }

    /// Registry spec update flows should reinstall this package with:
    /// qualified with the recorded version spec when the install had one,
    /// the bare name (implicit `latest`) otherwise.
    pub fn update_spec(&self) -> String {
        match &self.version_spec {
            Some(spec) => format!("{}@{spec}", self.name),
            None => self.name.clone(),
        }
    }

    /// Spec that reinstalls this package from its folder, tarball, Git
    /// repository, or URL. `None` for a registry package, and for a tarball,
    /// Git, or URL install whose metadata has no `source_spec`.
    pub fn non_registry_spec(&self) -> Option<String> {
        self.source_spec.clone().or_else(|| {
            if self.registry_install.is_some() {
                return None;
            }
            // Older installs have no recorded source, but npm links a folder.
            let folder = self.linked_folder()?;
            Some(format!("{}@{}", self.name, folder.as_path().display()))
        })
    }

    /// Real path of the folder that npm linked for this package, if any.
    pub(crate) fn linked_folder(&self) -> Option<AbsolutePathBuf> {
        // npm computes relative links from the real path.
        let installation_dir = dunce::canonicalize(self.installation_dir().ok()?).ok()?;
        let installation_dir = AbsolutePathBuf::new(installation_dir)?;
        let link = get_node_modules_dir(&installation_dir, &self.name);
        let target = link.parent()?.join(std::fs::read_link(&link).ok()?).clean()?;
        // The `linked` install strategy of npm links registry packages too, to a
        // store inside the installation.
        (!target.as_path().starts_with(&installation_dir)).then_some(target)
    }

    /// Registry package installed under this name, when it is an npm alias.
    pub fn alias_target(&self) -> Option<String> {
        self.version_spec.as_deref().and_then(global::alias_target)
    }

    /// Version spec that remains once `--latest` drops the recorded one:
    /// an npm alias keeps its target, everything else falls back to `latest`.
    pub fn latest_version_spec(&self) -> Option<String> {
        self.alias_target().map(|target| format!("npm:{target}"))
    }

    /// Registry spec for the `latest` dist-tag of the installed package.
    pub fn latest_spec(&self) -> String {
        match self.latest_version_spec() {
            Some(spec) => format!("{}@{spec}", self.name),
            None => self.name.clone(),
        }
    }

    /// Check if a binary requires Node.js to run.
    pub fn is_js_binary(&self, bin_name: &str) -> bool {
        self.js_bins.contains(bin_name)
    }

    /// Ownership record written at activation and checked before reuse.
    pub(crate) fn bin_config(&self, name: String) -> BinConfig {
        BinConfig::new(name, self.name.clone(), self.version.clone(), self.platform.node.clone())
    }

    /// Get the package installation prefix.
    pub fn installation_dir(&self) -> Result<AbsolutePathBuf, Error> {
        Self::installation_dir_for(&self.name, &self.install_id)
    }

    /// Resolve an installation prefix, including both legacy layouts.
    pub fn installation_dir_for(
        package_name: &str,
        install_id: &str,
    ) -> Result<AbsolutePathBuf, Error> {
        validate_package_name(package_name)?;
        let packages_dir = get_packages_dir()?;
        let package_dir = packages_dir.join(package_name);
        if install_id.is_empty() {
            Ok(package_dir)
        } else if is_nested_install_id(install_id) {
            Ok(package_dir.join(install_id))
        } else if is_legacy_install_id(install_id) {
            Ok(packages_dir.join(format!("{package_name}{install_id}")))
        } else {
            Err(Error::ConfigError(
                format!("Invalid global package install ID: {install_id}").into(),
            ))
        }
    }

    /// Get the metadata file path for a package.
    pub fn metadata_path(package_name: &str) -> Result<AbsolutePathBuf, Error> {
        validate_package_name(package_name)?;
        let packages_dir = get_packages_dir()?;
        Ok(packages_dir.join(format!("{package_name}.json")))
    }

    /// Load metadata for a package.
    pub async fn load(package_name: &str) -> Result<Option<Self>, Error> {
        let path = Self::metadata_path(package_name)?;
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            return Ok(None);
        }
        let content = tokio::fs::read_to_string(&path).await?;
        let metadata: Self = serde_json::from_str(&content).map_err(Error::JsonError)?;
        // Callers derive install, delete, and save paths from the recorded name.
        if metadata.name != package_name {
            return Err(Error::ConfigError(
                format!(
                    "Global package metadata at {} records {:?} instead of {package_name:?}",
                    path.as_path().display(),
                    metadata.name
                )
                .into(),
            ));
        }
        Ok(Some(metadata))
    }

    /// Save metadata for a package.
    pub async fn save(&self) -> Result<(), Error> {
        let path = Self::metadata_path(&self.name)?;
        // Create parent directory (handles scoped packages like @scope/pkg.json)
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let content = serde_json::to_string_pretty(self).map_err(Error::JsonError)?;
        tokio::fs::write(&path, content).await?;
        Ok(())
    }

    /// Delete metadata for a package.
    pub async fn delete(package_name: &str) -> Result<(), Error> {
        let path = Self::metadata_path(package_name)?;
        if tokio::fs::try_exists(&path).await.unwrap_or(false) {
            tokio::fs::remove_file(&path).await?;
        }
        Ok(())
    }

    /// List all installed packages.
    pub async fn list_all() -> Result<Vec<Self>, Error> {
        Self::list_matching(None).await
    }

    /// List installed packages whose names contain the pattern, ignoring case.
    pub async fn list_matching(pattern: Option<&str>) -> Result<Vec<Self>, Error> {
        let packages_dir = get_packages_dir()?;
        if !tokio::fs::try_exists(&packages_dir).await.unwrap_or(false) {
            return Ok(Vec::new());
        }

        let pattern = pattern.map(str::to_lowercase);
        let mut packages = Vec::new();
        list_packages_recursive(&packages_dir, None, pattern.as_deref(), &mut packages).await?;
        packages.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.version.cmp(&b.version)));
        Ok(packages)
    }
}

/// Recursively list packages in a directory (handles scoped packages in subdirs).
async fn list_packages_recursive(
    dir: &vt_path::AbsolutePath,
    scope: Option<&str>,
    pattern: Option<&str>,
    packages: &mut Vec<PackageMetadata>,
) -> Result<(), Error> {
    let mut entries = tokio::fs::read_dir(dir).await?;

    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        let file_type = entry.file_type().await?;

        if file_type.is_dir() {
            // Only recurse into scoped package directories (@scope/)
            // Skip package installation directories (typescript/, projj/)
            if let Some(name) = entry.file_name().to_str() {
                if name.starts_with('@') {
                    if let Some(abs_path) = AbsolutePathBuf::new(path) {
                        Box::pin(list_packages_recursive(&abs_path, Some(name), pattern, packages))
                            .await?;
                    }
                }
            }
        } else if path.extension().is_some_and(|e| e == "json") {
            if let Some(pattern) = pattern {
                let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
                    continue;
                };
                let mut name = match scope {
                    Some(scope) => format!("{scope}/{stem}"),
                    None => stem.to_owned(),
                };
                name.make_ascii_lowercase();
                if !name.contains(pattern) {
                    continue;
                }
            }
            if let Ok(content) = tokio::fs::read_to_string(&path).await
                && let Ok(metadata) = serde_json::from_str::<PackageMetadata>(&content)
                && PackageMetadata::metadata_path(&metadata.name)
                    .is_ok_and(|expected| expected.as_path() == path)
            {
                packages.push(metadata);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use vp_shared::env_vars;

    use super::*;

    #[test]
    fn test_metadata_path_regular_package() {
        // Regular package: typescript.json
        let path = PackageMetadata::metadata_path("typescript").unwrap();
        assert!(path.as_path().ends_with("typescript.json"));
    }

    #[test]
    fn test_metadata_path_scoped_package() {
        // Scoped package: @types/node.json (inside @types directory)
        let path = PackageMetadata::metadata_path("@types/node").unwrap();
        let path_str = path.as_path().to_string_lossy();
        assert!(
            path_str.ends_with("@types/node.json"),
            "Expected path ending with @types/node.json, got: {}",
            path_str
        );
    }

    #[test]
    fn test_legacy_metadata_preserves_timestamp_and_defaults() {
        let metadata: PackageMetadata = serde_json::from_str(
            r#"{
                "name": "typescript",
                "version": "5.9.3",
                "platform": { "node": "22.0.0" },
                "bins": ["tsc"],
                "manager": "npm",
                "installedAt": "2026-01-01T00:00:00.123456789Z"
            }"#,
        )
        .unwrap();

        assert!(metadata.install_id.is_empty());
        assert_eq!(metadata.version_spec, None);
        assert_eq!(metadata.registry_install, None);
        assert_eq!(
            serde_json::to_value(&metadata).unwrap()["installedAt"],
            "2026-01-01T00:00:00.123456789Z"
        );
    }

    #[test]
    fn test_version_spec_roundtrips_through_serialization() {
        let mut metadata = PackageMetadata::new(
            "some-pkg".to_string(),
            "1.2.3-nightly.4".to_string(),
            "22.0.0".to_string(),
            None,
            vec!["some-pkg".to_string()],
            HashSet::new(),
            "npm".to_string(),
        );
        metadata.version_spec = Some("nightly".to_string());

        let json = serde_json::to_string(&metadata).unwrap();
        assert!(json.contains(r#""versionSpec":"nightly""#));
        let loaded: PackageMetadata = serde_json::from_str(&json).unwrap();
        assert_eq!(loaded.version_spec, Some("nightly".to_string()));
    }

    #[test]
    fn test_update_spec_follows_version_spec() {
        let mut metadata = PackageMetadata::new(
            "some-pkg".to_string(),
            "1.0.0".to_string(),
            "22.0.0".to_string(),
            None,
            vec![],
            HashSet::new(),
            "npm".to_string(),
        );
        assert_eq!(metadata.update_spec(), "some-pkg");

        metadata.version_spec = Some("nightly".to_string());
        assert_eq!(metadata.update_spec(), "some-pkg@nightly");

        metadata.version_spec = Some("^1.0.0".to_string());
        assert_eq!(metadata.update_spec(), "some-pkg@^1.0.0");
        assert_eq!(metadata.latest_spec(), "some-pkg");
    }

    #[test]
    fn test_npm_alias_specs_keep_the_alias_target() {
        let mut metadata = PackageMetadata::new(
            "typescript".to_string(),
            "1.5.0".to_string(),
            "22.0.0".to_string(),
            None,
            vec![],
            HashSet::new(),
            "npm".to_string(),
        );
        metadata.version_spec = Some("npm:cowsay@^1.5".to_string());

        assert_eq!(metadata.alias_target().as_deref(), Some("cowsay"));
        assert_eq!(metadata.update_spec(), "typescript@npm:cowsay@^1.5");
        assert_eq!(metadata.latest_version_spec().as_deref(), Some("npm:cowsay"));
        assert_eq!(metadata.latest_spec(), "typescript@npm:cowsay");
    }

    #[cfg(unix)]
    #[test]
    fn test_unrecorded_link_is_local_only_outside_the_installation() {
        use std::os::unix::fs::symlink;

        let temp_dir = tempfile::TempDir::new().unwrap();
        let root = dunce::canonicalize(temp_dir.path()).unwrap();
        // A symlinked home at another depth: npm's relative links start at the real path.
        let home = root.join("home");
        std::fs::create_dir_all(root.join("real/home")).unwrap();
        symlink("real/home", &home).unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, &home)], |_| {
            let metadata = PackageMetadata::new(
                "some-pkg".to_string(),
                "1.0.0".to_string(),
                "22.0.0".to_string(),
                None,
                vec![],
                HashSet::new(),
                "npm".to_string(),
            );
            let node_modules = metadata.installation_dir().unwrap().join("lib/node_modules");
            let link = node_modules.join("some-pkg");
            let store = ".store/some-pkg@1.0.0/node_modules/some-pkg";
            std::fs::create_dir_all(node_modules.join(store)).unwrap();
            symlink(store, &link).unwrap();
            assert_eq!(metadata.non_registry_spec(), None);

            let folder = root.join("folder");
            std::fs::create_dir(&folder).unwrap();
            std::fs::remove_file(&link).unwrap();
            symlink("../../../../../../folder", &link).unwrap();
            let expected = format!("some-pkg@{}", folder.display());
            assert_eq!(metadata.non_registry_spec(), Some(expected));
        });
    }

    #[test]
    fn test_installation_dir_supports_current_and_legacy_layouts() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp_dir.path())], |_| {
            let legacy = PackageMetadata::installation_dir_for("@scope/pkg", "").unwrap();
            let legacy_identified = PackageMetadata::installation_dir_for(
                "@scope/pkg",
                "#123e4567-e89b-42d3-a456-426614174000",
            )
            .unwrap();
            let identified = PackageMetadata::installation_dir_for(
                "@scope/pkg",
                "987e6543-e21b-42d3-a456-426614174000",
            )
            .unwrap();

            assert!(legacy.as_path().ends_with("packages/@scope/pkg"));
            assert!(
                legacy_identified
                    .as_path()
                    .ends_with("packages/@scope/pkg#123e4567-e89b-42d3-a456-426614174000")
            );
            assert!(
                identified
                    .as_path()
                    .ends_with("packages/@scope/pkg/987e6543-e21b-42d3-a456-426614174000")
            );
            assert!(PackageMetadata::installation_dir_for("@scope/pkg", "invalid").is_err());
        });
    }

    #[test]
    fn test_package_paths_reject_names_outside_packages_dir() {
        for name in [
            "",
            ".",
            "..",
            "../x",
            "/tmp/x",
            "a/b",
            "a\\b",
            "C:x",
            "@scope",
            "@/x",
            "@scope/",
            "@scope/..",
            "@../x",
            "@scope/a/b",
        ] {
            assert!(PackageMetadata::metadata_path(name).is_err(), "accepted {name:?}");
            assert!(PackageMetadata::installation_dir_for(name, "").is_err(), "accepted {name:?}");
        }
        assert!(PackageMetadata::metadata_path("JSONStream").is_ok());
        assert!(PackageMetadata::metadata_path("@scope/pkg.js").is_ok());
    }

    #[tokio::test]
    async fn test_mismatched_metadata_name_is_not_trusted() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let packages_dir = temp_dir.path().join("packages");
            std::fs::create_dir_all(&packages_dir).unwrap();
            std::fs::write(
                packages_dir.join("foo.json"),
                r#"{
                    "name": "bar",
                    "version": "1.0.0",
                    "platform": { "node": "22.0.0" },
                    "bins": [],
                    "manager": "npm",
                    "installedAt": "2026-01-01T00:00:00Z"
                }"#,
            )
            .unwrap();

            assert!(PackageMetadata::load("foo").await.is_err());
            assert!(PackageMetadata::list_all().await.unwrap().is_empty());
        })
        .await;
    }

    #[tokio::test]
    async fn test_save_scoped_package_metadata() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        // VP_HOME pins <DATA> to the root, so packages live directly under it.
        let packages_dir = AbsolutePathBuf::new(temp_dir.path().join("packages")).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let metadata = PackageMetadata::new(
                "@scope/test-pkg".to_string(),
                "1.0.0".to_string(),
                "20.18.0".to_string(),
                None,
                vec!["test-bin".to_string()],
                HashSet::from(["test-bin".to_string()]),
                "npm".to_string(),
            );

            // This should not fail with "No such file or directory"
            // because save() should create the @scope parent directory
            let result = metadata.save().await;
            assert!(result.is_ok(), "Failed to save scoped package metadata: {:?}", result.err());

            // Verify the file exists at the correct location
            let expected_path = packages_dir.join("@scope").join("test-pkg.json");
            assert!(
                expected_path.as_path().exists(),
                "Metadata file not found at {:?}",
                expected_path
            );
        })
        .await;
    }

    #[tokio::test]
    async fn test_list_all_includes_scoped_packages() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        let temp_path = temp_dir.path().to_path_buf();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, &temp_path)], |_| async {
            // Create regular package metadata
            let regular = PackageMetadata::new(
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
                None,
                vec!["tsc".to_string()],
                HashSet::from(["tsc".to_string()]),
                "npm".to_string(),
            );
            regular.save().await.unwrap();

            // Create scoped package metadata
            let scoped = PackageMetadata::new(
                "@types/node".to_string(),
                "20.0.0".to_string(),
                "20.18.0".to_string(),
                None,
                vec![],
                HashSet::new(),
                "npm".to_string(),
            );
            scoped.save().await.unwrap();

            // list_all should find both
            let all = PackageMetadata::list_all().await.unwrap();
            assert_eq!(all.len(), 2, "Expected 2 packages, got {}", all.len());

            let names: Vec<_> = all.iter().map(|p| p.name.as_str()).collect();
            assert!(names.contains(&"typescript"), "Missing typescript package");
            assert!(names.contains(&"@types/node"), "Missing @types/node package");

            let scoped = PackageMetadata::list_matching(Some("TYPES/no")).await.unwrap();
            assert_eq!(scoped.len(), 1);
            assert_eq!(scoped[0].name, "@types/node");
            assert!(PackageMetadata::list_matching(Some(".json")).await.unwrap().is_empty());
        })
        .await;
    }

    #[tokio::test]
    async fn test_list_all_sorts_packages_by_name() {
        use tempfile::TempDir;

        let temp_dir = TempDir::new().unwrap();
        let temp_path = temp_dir.path().to_path_buf();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, &temp_path)], |_| async {
            let zed = PackageMetadata::new(
                "zed".to_string(),
                "1.0.0".to_string(),
                "20.18.0".to_string(),
                None,
                vec![],
                HashSet::new(),
                "npm".to_string(),
            );
            zed.save().await.unwrap();

            let alpha = PackageMetadata::new(
                "alpha".to_string(),
                "1.0.0".to_string(),
                "20.18.0".to_string(),
                None,
                vec![],
                HashSet::new(),
                "npm".to_string(),
            );
            alpha.save().await.unwrap();

            let all = PackageMetadata::list_all().await.unwrap();
            let names: Vec<_> = all.iter().map(|p| p.name.as_str()).collect();
            assert_eq!(names, vec!["alpha", "zed"]);
        })
        .await;
    }
}
