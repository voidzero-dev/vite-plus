//! Per-user setup receipts for binaries owned by an external installer.

use std::{
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    time::SystemTime,
};

use serde::{Deserialize, Serialize};
use vp_setup::SELF_SETUP_MARKER;
use vp_shared::EnvConfig;
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::error::Error;

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Source {
    path: PathBuf,
    version: String,
    modified: SystemTime,
    len: u64,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    source: Source,
    // A Homebrew mode change can finish local configuration before dependency setup.
    binary: Option<PathBuf>,
}

pub(super) struct SetupState {
    source: Source,
    path: AbsolutePathBuf,
}

pub(super) enum SetupStatus {
    Missing,
    PreferencesSaved,
    Complete(AbsolutePathBuf),
}

impl SetupState {
    /// Serialize external setup before reading or changing preferences and shims.
    pub(super) async fn lock(&self) -> Result<std::fs::File, Error> {
        let parent = self.path.parent().expect("setup state has a parent");
        tokio::fs::create_dir_all(parent).await?;
        let path = parent.join("setup.lock");
        Ok(vp_shared::file_lock::lock_exclusive(&path).await?)
    }

    pub(super) fn new(binary: &Path, local_version: Option<&str>) -> Result<Self, Error> {
        let metadata = std::fs::metadata(binary)?;
        let mut hash = rustc_hash::FxHasher::default();
        binary.hash(&mut hash);
        Ok(Self {
            source: Source {
                path: binary.to_path_buf(),
                version: local_version.unwrap_or(env!("CARGO_PKG_VERSION")).to_string(),
                modified: metadata.modified()?,
                len: metadata.len(),
            },
            path: EnvConfig::get()
                .dirs
                .state
                .join("self-setup")
                .join(format!("{:016x}.json", hash.finish())),
        })
    }

    async fn receipt(&self) -> Result<Option<Receipt>, Error> {
        let data = match tokio::fs::read(&self.path).await {
            Ok(data) => data,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        // An interrupted receipt write must allow setup to retry.
        let Ok(receipt) = serde_json::from_slice::<Receipt>(&data) else { return Ok(None) };
        Ok((receipt.source == self.source).then_some(receipt))
    }

    pub(super) async fn completed_binary(
        &self,
        retains_binary: bool,
    ) -> Result<Option<AbsolutePathBuf>, Error> {
        match self.status(retains_binary, None).await? {
            SetupStatus::Complete(binary) => Ok(Some(binary)),
            _ => Ok(None),
        }
    }

    /// A missing payload requires setup again, but the saved modes still apply.
    pub(super) async fn status(
        &self,
        retains_binary: bool,
        user_package: Option<&AbsolutePath>,
    ) -> Result<SetupStatus, Error> {
        let Some(receipt) = self.receipt().await? else {
            return Ok(SetupStatus::Missing);
        };
        let Some(binary) = receipt.binary.and_then(AbsolutePathBuf::new) else {
            return Ok(SetupStatus::PreferencesSaved);
        };
        let same_binary = binary.as_path() == self.source.path;
        let valid_target = if retains_binary {
            same_binary
        } else {
            !same_binary
                && binary
                    .parent()
                    .is_some_and(|bin| bin.join(SELF_SETUP_MARKER).as_path().is_file())
        };
        if !valid_target || !binary.as_path().is_file() {
            return Ok(SetupStatus::PreferencesSaved);
        }
        if let Some(package) = user_package
            && !package_complete(&binary, package).await?
        {
            return Ok(SetupStatus::PreferencesSaved);
        }
        Ok(SetupStatus::Complete(binary))
    }

    pub(super) async fn save(self, binary: &AbsolutePath) -> Result<(), Error> {
        self.write_receipt(Some(binary.as_path().to_path_buf())).await
    }

    pub(super) async fn save_preferences(self) -> Result<(), Error> {
        // Never downgrade an existing completion receipt.
        if self.receipt().await?.is_some() {
            return Ok(());
        }
        self.write_receipt(None).await
    }

    async fn write_receipt(self, binary: Option<PathBuf>) -> Result<(), Error> {
        let parent = self.path.parent().ok_or(Error::CliBinaryNotFound)?;
        tokio::fs::create_dir_all(parent).await?;
        let receipt = Receipt { source: self.source, binary };
        let temporary = tempfile::NamedTempFile::new_in(parent)?;
        tokio::fs::write(temporary.path(), serde_json::to_vec(&receipt)?).await?;
        temporary.persist(&self.path).map_err(|error| error.error)?;
        Ok(())
    }
}

pub(crate) async fn package_complete(
    source: &AbsolutePath,
    package: &AbsolutePath,
) -> Result<bool, Error> {
    Ok(package_matches_binary(package) && vp_setup::lockfile::is_complete(source, package).await?)
}

pub(super) fn package_matches_binary(package: &AbsolutePath) -> bool {
    package.join("node_modules/vite-plus/dist/bin.js").as_path().is_file()
        && std::fs::read(package.join("node_modules/vite-plus/package.json"))
            .ok()
            .and_then(|data| serde_json::from_slice::<serde_json::Value>(&data).ok())
            .is_some_and(|manifest| {
                manifest.get("version").and_then(serde_json::Value::as_str)
                    == Some(env!("CARGO_PKG_VERSION"))
            })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn dependency_completion_requires_the_matching_package_and_install_receipt() {
        EnvConfig::scoped_async(|env| async move {
            let directory = env.dirs.cli_package(env!("CARGO_PKG_VERSION"), "test-platform");
            let source = directory.join("bin/vp");
            let package = directory.join("node_modules/vite-plus");
            std::fs::create_dir_all(package.join("dist")).unwrap();
            let manifest = package.join("package.json");
            std::fs::write(
                &manifest,
                serde_json::json!({"version": env!("CARGO_PKG_VERSION")}).to_string(),
            )
            .unwrap();
            std::fs::write(package.join("dist/bin.js"), b"// CLI").unwrap();
            assert!(!package_complete(&source, &directory).await.unwrap());
            // An old external marker cannot substitute for the shared install receipt.
            std::fs::write(directory.join(".vp-deps-complete"), b"").unwrap();
            assert!(!package_complete(&source, &directory).await.unwrap());
            // Explicitly unlocked installs still require the shared installer's receipt.
            EnvConfig::with_vars_async([("VP_SETUP_SKIP_INSTALL_LOCKFILE", "1")], |_| async {
                std::fs::write(directory.join(vp_setup::lockfile::INSTALL_RECEIPT), b"unlocked")
                    .unwrap();
                assert!(package_complete(&source, &directory).await.unwrap());
                std::fs::remove_file(package.join("dist/bin.js")).unwrap();
                assert!(!package_complete(&source, &directory).await.unwrap());
                std::fs::write(package.join("dist/bin.js"), b"// CLI").unwrap();
                std::fs::write(&manifest, br#"{"version":"0.0.0"}"#).unwrap();
                assert!(!package_complete(&source, &directory).await.unwrap());
            })
            .await;
        })
        .await;
    }

    #[tokio::test]
    async fn mode_change_preserves_preferences_without_completing_setup() {
        EnvConfig::scoped_async(|env| async move {
            let binary = env.dirs.data.join("vp");
            tokio::fs::write(&binary, b"vp").await.unwrap();
            let state = || SetupState::new(binary.as_path(), None).unwrap();
            state().save_preferences().await.unwrap();
            assert!(matches!(
                state().status(true, None).await.unwrap(),
                SetupStatus::PreferencesSaved
            ));
            assert!(state().completed_binary(true).await.unwrap().is_none());

            state().save(&binary).await.unwrap();
            state().save_preferences().await.unwrap();
            assert_eq!(state().completed_binary(true).await.unwrap(), Some(binary.clone()));

            tokio::fs::write(&binary, b"replacement").await.unwrap();
            assert!(matches!(state().status(true, None).await.unwrap(), SetupStatus::Missing));
        })
        .await;
    }

    #[tokio::test]
    async fn bundled_receipt_is_per_user_and_invalidated_when_source_changes() {
        EnvConfig::scoped_async(|env| async move {
            let binary = env.dirs.data.join("external/bin/vp");
            tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
            tokio::fs::write(&binary, b"vp").await.unwrap();
            let state = SetupState::new(binary.as_path(), None).unwrap();
            assert!(state.path.as_path().starts_with(env.dirs.state.as_path()));
            assert!(state.completed_binary(true).await.unwrap().is_none());
            state.save(&binary).await.unwrap();

            let state = SetupState::new(binary.as_path(), None).unwrap();
            assert_eq!(state.completed_binary(true).await.unwrap(), Some(binary.clone()));
            assert!(state.completed_binary(false).await.unwrap().is_none());
            assert!(!binary.parent().unwrap().join(SELF_SETUP_MARKER).as_path().exists());

            tokio::fs::write(&binary, b"new vp build").await.unwrap();
            let state = SetupState::new(binary.as_path(), None).unwrap();
            assert!(state.completed_binary(true).await.unwrap().is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn standalone_receipt_requires_a_marked_deployed_binary() {
        EnvConfig::scoped_async(|env| async move {
            let source = env.dirs.data.join("vp");
            let binary = env.dirs.data.join("version/bin/vp");
            tokio::fs::write(&source, b"vp").await.unwrap();
            tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
            tokio::fs::write(&binary, b"vp").await.unwrap();
            SetupState::new(source.as_path(), None).unwrap().save(&binary).await.unwrap();
            let state = SetupState::new(source.as_path(), None).unwrap();
            assert!(state.completed_binary(false).await.unwrap().is_none());

            let marker = binary.parent().unwrap().join(SELF_SETUP_MARKER);
            tokio::fs::write(&marker, b"").await.unwrap();
            assert_eq!(state.completed_binary(false).await.unwrap(), Some(binary.clone()));
            // A package manager can add a bundled CLI after a bare-binary install.
            assert!(state.completed_binary(true).await.unwrap().is_none());

            // Upgrade clears the marker; cleanup or implode can remove the target entirely.
            tokio::fs::remove_file(&marker).await.unwrap();
            assert!(state.completed_binary(false).await.unwrap().is_none());
            tokio::fs::write(&marker, b"").await.unwrap();
            tokio::fs::remove_file(&binary).await.unwrap();
            assert!(state.completed_binary(false).await.unwrap().is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn changed_version_or_incomplete_receipt_retries_setup() {
        EnvConfig::scoped_async(|env| async move {
            let binary = env.dirs.data.join("vp");
            tokio::fs::write(&binary, b"vp").await.unwrap();
            SetupState::new(binary.as_path(), Some("first")).unwrap().save(&binary).await.unwrap();
            let state = SetupState::new(binary.as_path(), Some("second")).unwrap();
            assert!(state.completed_binary(true).await.unwrap().is_none());

            tokio::fs::write(&state.path, b"{\"source\":").await.unwrap();
            let state = SetupState::new(binary.as_path(), Some("first")).unwrap();
            assert!(state.completed_binary(true).await.unwrap().is_none());
        })
        .await;
    }
}
