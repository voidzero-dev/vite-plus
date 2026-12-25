//! Per-binary configuration storage for global packages.
//!
//! Each binary installed via `vp install -g` gets a config file at
//! `<DATA>/bins/{name}.json` that tracks which package owns it.
//! This enables:
//! - Deterministic binary-to-package resolution
//! - Conflict detection when installing packages with overlapping binaries
//! - Safe uninstall (only removes binaries owned by the package)

use serde::{Deserialize, Serialize};
use vt_path::AbsolutePathBuf;

use crate::error::Error;

/// Binary names are filenames, not paths, on every supported platform.
pub(crate) fn validate_bin_name(name: &str) -> Result<(), Error> {
    // Match pnpm's URL-safe names, but also reject Windows trailing-dot aliases.
    if name != "$"
        && (name.is_empty()
            || name.ends_with('.')
            || !name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(byte, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')')
            }))
    {
        return Err(Error::Other(vt_str::format!("Invalid binary name {name:?}")));
    }
    Ok(())
}

/// Source that installed a binary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BinSource {
    /// Installed via `vp install -g` (managed shim)
    #[default]
    Vp,
    /// Installed via `npm install -g` shim interception (direct symlink)
    Npm,
}

/// Config for a single binary, stored at `<DATA>/bins/{name}.json`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinConfig {
    /// Binary name
    pub name: String,
    /// Package that installed this binary
    pub package: String,
    /// Package version
    pub version: String,
    /// Node.js version used
    pub node_version: String,
    /// How this binary was installed
    #[serde(default)]
    pub source: BinSource,
}

impl BinConfig {
    /// Create a new BinConfig with `Vp` source (used by `vp install -g`).
    pub fn new(name: String, package: String, version: String, node_version: String) -> Self {
        Self { name, package, version, node_version, source: BinSource::Vp }
    }

    /// Create a new BinConfig with `Npm` source (used by npm install -g interception).
    pub fn new_npm(name: String, package: String, node_version: String) -> Self {
        Self { name, package, version: String::new(), node_version, source: BinSource::Npm }
    }

    /// Get the bins directory path (`<DATA>/bins`).
    pub fn bins_dir() -> Result<AbsolutePathBuf, Error> {
        Ok(vp_shared::EnvConfig::get().dirs.data.join("bins"))
    }

    /// Get the path to a binary's config file.
    pub fn path(bin_name: &str) -> Result<AbsolutePathBuf, Error> {
        validate_bin_name(bin_name)?;
        Ok(Self::bins_dir()?.join(format!("{bin_name}.json")))
    }

    /// Load config for a binary (synchronous).
    pub fn load_sync(bin_name: &str) -> Result<Option<Self>, Error> {
        let path = Self::path(bin_name)?;
        match std::fs::read_to_string(path.as_path()) {
            Ok(content) => {
                let config: Self = serde_json::from_str(&content).map_err(|e| {
                    Error::ConfigError(format!("Failed to parse bin config: {e}").into())
                })?;
                Ok(Some(config))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Save config for a binary (synchronous).
    pub fn save_sync(&self) -> Result<(), Error> {
        let path = Self::path(&self.name)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let content = serde_json::to_string_pretty(self).map_err(|e| {
            Error::ConfigError(format!("Failed to serialize bin config: {e}").into())
        })?;
        std::fs::write(path.as_path(), content)?;
        Ok(())
    }

    /// Delete config for a binary (synchronous).
    pub fn delete_sync(bin_name: &str) -> Result<(), Error> {
        let path = Self::path(bin_name)?;
        match std::fs::remove_file(path.as_path()) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    /// Load config for a binary.
    pub async fn load(bin_name: &str) -> Result<Option<Self>, Error> {
        let path = Self::path(bin_name)?;
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            return Ok(None);
        }
        let content = tokio::fs::read_to_string(&path).await?;
        let config: Self = serde_json::from_str(&content)
            .map_err(|e| Error::ConfigError(format!("Failed to parse bin config: {e}").into()))?;
        Ok(Some(config))
    }

    /// Save config for a binary.
    pub async fn save(&self) -> Result<(), Error> {
        let path = Self::path(&self.name)?;

        // Ensure bins directory exists
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        let content = serde_json::to_string_pretty(self).map_err(|e| {
            Error::ConfigError(format!("Failed to serialize bin config: {e}").into())
        })?;
        tokio::fs::write(&path, content).await?;
        Ok(())
    }

    /// Delete config for a binary.
    pub async fn delete(bin_name: &str) -> Result<(), Error> {
        let path = Self::path(bin_name)?;
        if tokio::fs::try_exists(&path).await.unwrap_or(false) {
            tokio::fs::remove_file(&path).await?;
        }
        Ok(())
    }

    /// Find all binaries with `Vp` source (installed via `vp install -g`).
    ///
    /// Used during shim refresh to discover package shims that need their
    /// trampoline executables updated after a vite-plus upgrade.
    #[cfg_attr(not(windows), allow(dead_code))] // Only called from #[cfg(windows)] refresh_package_shims
    pub async fn find_all_vp_source() -> Result<Vec<String>, Error> {
        Self::find_bins_where(|config| config.source == BinSource::Vp).await
    }

    /// Find all binaries installed by a package.
    ///
    /// This is used as a fallback during uninstall when PackageMetadata is missing
    /// (orphan recovery).
    pub async fn find_by_package(package_name: &str) -> Result<Vec<String>, Error> {
        Self::find_bins_where(|config| config.package == package_name).await
    }

    /// The Node.js versions that the installed binaries run on.
    pub async fn node_versions() -> Result<Vec<String>, Error> {
        Ok(Self::list_all().await?.into_iter().map(|config| config.node_version).collect())
    }

    /// Scan `<DATA>/bins` and return names of binaries matching a predicate.
    async fn find_bins_where(predicate: impl Fn(&BinConfig) -> bool) -> Result<Vec<String>, Error> {
        let mut bins = Vec::new();
        for config in Self::list_all().await? {
            if predicate(&config) {
                validate_bin_name(&config.name)?;
                bins.push(config.name);
            }
        }
        Ok(bins)
    }

    /// Read the configs in `<DATA>/bins`, except those that are not valid.
    async fn list_all() -> Result<Vec<Self>, Error> {
        let bins_dir = Self::bins_dir()?;
        if !tokio::fs::try_exists(&bins_dir).await.unwrap_or(false) {
            return Ok(Vec::new());
        }

        let mut configs = Vec::new();
        let mut entries = tokio::fs::read_dir(&bins_dir).await?;

        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "json") {
                if let Ok(content) = tokio::fs::read_to_string(&path).await {
                    if let Ok(config) = serde_json::from_str(&content) {
                        configs.push(config);
                    }
                }
            }
        }

        Ok(configs)
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use vp_shared::env_vars;

    use super::*;

    #[test]
    fn test_path_rejects_binary_names_with_paths() {
        for name in [
            "",
            ".",
            "..",
            "../outside",
            "../../outside/victim",
            "./node",
            "dir/tool",
            "/tmp/tool",
            r"..\outside",
            r"C:\outside\tool",
            "C:tool",
            r"\\server\share\tool",
            "tool\0",
            "node.",
            "node ",
            "with space",
            "tool%20name",
            "tool$",
        ] {
            assert!(BinConfig::path(name).is_err(), "accepted binary name {name:?}");
        }
        for name in ["tsc", "my-tool", "tool.js", "_tool", "$", "a!~*'()"] {
            assert!(BinConfig::path(name).is_ok(), "rejected binary name {name:?}");
        }
    }

    #[tokio::test]
    async fn test_invalid_binary_name_cannot_read_write_or_delete_metadata() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            std::fs::create_dir_all(BinConfig::bins_dir().unwrap()).unwrap();
            let outside = temp_dir.path().join("outside.json");
            std::fs::write(&outside, b"keep me").unwrap();
            let config = BinConfig::new(
                "../outside".to_string(),
                "test-package".to_string(),
                "1.0.0".to_string(),
                "22.18.0".to_string(),
            );
            assert!(config.save_sync().is_err());
            assert!(config.save().await.is_err());
            assert!(BinConfig::load_sync(&config.name).is_err());
            assert!(BinConfig::load(&config.name).await.is_err());
            assert!(BinConfig::delete_sync(&config.name).is_err());
            assert!(BinConfig::delete(&config.name).await.is_err());
            assert_eq!(std::fs::read(&outside).unwrap(), b"keep me");
        })
        .await;
    }

    #[tokio::test]
    async fn test_scan_rejects_invalid_binary_names_in_stored_metadata() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let bins_dir = BinConfig::bins_dir().unwrap();
            std::fs::create_dir_all(&bins_dir).unwrap();
            let config = BinConfig::new(
                "../outside".to_string(),
                "test-package".to_string(),
                "1.0.0".to_string(),
                "22.18.0".to_string(),
            );
            std::fs::write(bins_dir.join("legacy.json"), serde_json::to_vec(&config).unwrap())
                .unwrap();
            assert!(BinConfig::find_by_package("test-package").await.is_err());
            assert!(BinConfig::find_all_vp_source().await.is_err());
        })
        .await;
    }

    #[tokio::test]
    async fn test_save_and_load() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let config = BinConfig::new(
                "tsc".to_string(),
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
            );
            config.save().await.unwrap();

            let loaded = BinConfig::load("tsc").await.unwrap();
            assert!(loaded.is_some());
            let loaded = loaded.unwrap();
            assert_eq!(loaded.name, "tsc");
            assert_eq!(loaded.package, "typescript");
            assert_eq!(loaded.version, "5.0.0");
            assert_eq!(loaded.node_version, "20.18.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_find_by_package() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create configs for typescript (tsc, tsserver)
            let tsc = BinConfig::new(
                "tsc".to_string(),
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
            );
            tsc.save().await.unwrap();

            let tsserver = BinConfig::new(
                "tsserver".to_string(),
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
            );
            tsserver.save().await.unwrap();

            // Create config for eslint
            let eslint = BinConfig::new(
                "eslint".to_string(),
                "eslint".to_string(),
                "9.0.0".to_string(),
                "22.0.0".to_string(),
            );
            eslint.save().await.unwrap();

            // Find by package
            let ts_bins = BinConfig::find_by_package("typescript").await.unwrap();
            assert_eq!(ts_bins.len(), 2);
            assert!(ts_bins.iter().any(|bin| bin == "tsc"));
            assert!(ts_bins.iter().any(|bin| bin == "tsserver"));

            let eslint_bins = BinConfig::find_by_package("eslint").await.unwrap();
            assert_eq!(eslint_bins.len(), 1);
            assert!(eslint_bins.iter().any(|bin| bin == "eslint"));

            let nonexistent_bins = BinConfig::find_by_package("nonexistent").await.unwrap();
            assert!(nonexistent_bins.is_empty());
        })
        .await;
    }

    #[tokio::test]
    async fn test_delete() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let config = BinConfig::new(
                "tsc".to_string(),
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
            );
            config.save().await.unwrap();

            // Verify it exists
            let loaded = BinConfig::load("tsc").await.unwrap();
            assert!(loaded.is_some());

            // Delete
            BinConfig::delete("tsc").await.unwrap();

            // Verify it's gone
            let loaded = BinConfig::load("tsc").await.unwrap();
            assert!(loaded.is_none());

            // Delete again should not error
            BinConfig::delete("tsc").await.unwrap();
        })
        .await;
    }

    #[test]
    fn test_source_defaults_to_vp() {
        let config = BinConfig::new(
            "tsc".to_string(),
            "typescript".to_string(),
            "5.0.0".to_string(),
            "20.18.0".to_string(),
        );
        assert_eq!(config.source, BinSource::Vp);
    }

    #[test]
    fn test_new_npm_source() {
        let config = BinConfig::new_npm(
            "codex".to_string(),
            "@openai/codex".to_string(),
            "22.22.0".to_string(),
        );
        assert_eq!(config.source, BinSource::Npm);
        assert_eq!(config.name, "codex");
        assert_eq!(config.package, "@openai/codex");
        assert!(config.version.is_empty());
        assert_eq!(config.node_version, "22.22.0");
    }

    #[test]
    fn test_source_backward_compat_deserialize() {
        // Old BinConfig files without "source" field should default to "vp"
        let json =
            r#"{"name":"tsc","package":"typescript","version":"5.0.0","nodeVersion":"20.18.0"}"#;
        let config: BinConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.source, BinSource::Vp);
    }

    #[test]
    fn test_sync_save_load_delete() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp_dir.path())], |_| {
            let config = BinConfig::new_npm(
                "codex".to_string(),
                "@openai/codex".to_string(),
                "22.22.0".to_string(),
            );
            config.save_sync().unwrap();

            let loaded = BinConfig::load_sync("codex").unwrap();
            assert!(loaded.is_some());
            let loaded = loaded.unwrap();
            assert_eq!(loaded.source, BinSource::Npm);
            assert_eq!(loaded.package, "@openai/codex");

            BinConfig::delete_sync("codex").unwrap();
            let loaded = BinConfig::load_sync("codex").unwrap();
            assert!(loaded.is_none());

            // Delete again should not error
            BinConfig::delete_sync("codex").unwrap();
        });
    }

    #[tokio::test]
    async fn test_find_all_vp_source() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create Vp-source configs
            let tsc = BinConfig::new(
                "tsc".to_string(),
                "typescript".to_string(),
                "5.0.0".to_string(),
                "20.18.0".to_string(),
            );
            tsc.save().await.unwrap();

            let corepack = BinConfig::new(
                "corepack".to_string(),
                "corepack".to_string(),
                "0.20.0".to_string(),
                "20.18.0".to_string(),
            );
            corepack.save().await.unwrap();

            // Create Npm-source config (should be excluded)
            let codex = BinConfig::new_npm(
                "codex".to_string(),
                "@openai/codex".to_string(),
                "22.22.0".to_string(),
            );
            codex.save().await.unwrap();

            let mut vp_bins = BinConfig::find_all_vp_source().await.unwrap();
            vp_bins.sort();
            assert_eq!(vp_bins.len(), 2);
            assert_eq!(vp_bins, vec!["corepack", "tsc"]);
        })
        .await;
    }

    #[tokio::test]
    async fn test_find_all_vp_source_empty_bins_dir() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let vp_bins = BinConfig::find_all_vp_source().await.unwrap();
            assert!(vp_bins.is_empty());
        })
        .await;
    }
}
