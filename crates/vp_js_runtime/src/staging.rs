//! Staging directories for runtime downloads.
//!
//! [`crate::runtime::download_runtime_with_provider`] stages each download in a
//! temporary directory inside `<DATA>/js_runtime`, next to the installation it
//! will publish, so the final move never crosses a filesystem boundary. The
//! directory is normally removed by the `TempDir` guard when the install
//! finishes. A process killed by SIGTERM or SIGKILL runs no destructors, so its
//! staging directory and partial archive stay behind.
//!
//! Staging directories are only ever created while their version's installation
//! lock ([`crate::download::lock_installation`]) is held, which makes leftover
//! removal precise:
//!
//! - Current staging directories are named `.tmp-<provider>-<version>-<rand>`,
//!   so a later install of the same version can remove its predecessors while
//!   holding that version's lock ([`remove_stale_staging_dirs`]).
//! - [`clean_interrupted_staging_dirs`] additionally removes leftovers of any
//!   version whose installation lock is currently free, which is what
//!   `vp env clean` uses to reclaim disk space after interrupted downloads.

use tokio::{fs, fs::DirEntry};
use vt_path::AbsolutePath;
use vt_str::Str;

use crate::Error;

/// Shared prefix of every staging directory, so cleanups find them in one pass.
const STAGING_DIR_PREFIX: &str = ".tmp";

/// The prefix of a staging directory created by this version of Vite+.
///
/// Embeds the provider and exact version so a later install (or
/// `vp env clean`) can attribute a leftover without inspecting its contents.
pub(super) fn staging_dir_prefix(provider_name: &str, version: &str) -> String {
    format!("{STAGING_DIR_PREFIX}-{provider_name}-{version}-")
}

/// Remove staging directories left by interrupted installs of `version`.
///
/// Safe only while the installation lock for `version` is held: staging
/// directories exist exclusively under that lock, so every match belongs to a
/// process that died before cleanup could run. Staging directories of other
/// versions may belong to concurrent live installs and are left alone.
///
/// Legacy staging directories (created by Vite+ ≤ 1.8.0 as `.tmp<rand>` with
/// no version in the name) are attributed by the archive or extracted
/// directory inside them and removed when they name `version`.
///
/// Removal is best effort: an undeletable leftover is logged and skipped rather
/// than failing the install that triggered the cleanup.
pub(super) async fn remove_stale_staging_dirs(
    cache_dir: &AbsolutePath,
    provider_name: &str,
    version: &str,
) -> usize {
    let current_prefix = staging_dir_prefix(provider_name, version);
    let mut removed = 0;
    let mut entries = match fs::read_dir(cache_dir).await {
        Ok(entries) => entries,
        Err(_) => return 0, // No cache directory yet means no leftovers either.
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(STAGING_DIR_PREFIX) || !entry_is_dir(&entry).await {
            continue;
        }
        let is_leftover = if name.starts_with(&current_prefix) {
            true
        } else {
            legacy_dir_names_version(entry.path().as_path(), provider_name, version).await
        };
        if is_leftover && remove_dir_best_effort(entry.path().as_path()).await {
            removed += 1;
        }
    }
    if removed > 0 {
        tracing::debug!(
            "Removed {removed} staging directory(ies) left by interrupted \
             {provider_name} {version} installs"
        );
    }
    removed
}

/// Remove every staging directory whose version is not being installed right
/// now, returning how many were removed.
///
/// A staging directory lives only while its version's installation lock is
/// held, so a leftover is safe to delete only once that lock is free:
/// [`vp_shared::file_lock::try_lock_exclusive`] returns `None` while a live
/// install holds it, and such directories are skipped.
///
/// Directories whose version cannot be determined are skipped; they may belong
/// to an install that was killed between creating the staging directory and
/// writing its first file.
///
/// # Errors
///
/// Returns an error when the cache directory cannot be read.
pub async fn clean_interrupted_staging_dirs(cache_dir: &AbsolutePath) -> Result<usize, Error> {
    let mut removed = 0;
    let mut entries = fs::read_dir(cache_dir).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(STAGING_DIR_PREFIX) || !entry_is_dir(&entry).await {
            continue;
        }
        let attribution = if let Some(attribution) = staging_dir_version(&name) {
            Some(attribution)
        } else {
            legacy_dir_version(entry.path().as_path()).await
        };
        let Some((provider_name, version)) = attribution else {
            tracing::debug!("Skipping unattributable staging directory {name:?}");
            continue;
        };
        let lock_dir = cache_dir.join(provider_name.as_str());
        // The lock file is created on demand, like `lock_installation` does.
        fs::create_dir_all(lock_dir.as_path()).await?;
        let lock_path = lock_dir.join(vt_str::format!("{version}.lock"));
        if vp_shared::file_lock::try_lock_exclusive(&lock_path).await?.is_none() {
            // A live process is installing this version; its staging
            // directory is still in use.
            tracing::debug!("Skipping staging directory {name:?}: its install is in progress");
            continue;
        }
        if remove_dir_best_effort(entry.path().as_path()).await {
            removed += 1;
        }
    }
    if removed > 0 {
        tracing::debug!("Removed {removed} staging directory(ies) left by interrupted installs");
    }
    Ok(removed)
}

/// Read `(provider, version)` out of a current-format staging directory name.
fn staging_dir_version(name: &str) -> Option<(Str, Str)> {
    let body = name.strip_prefix(".tmp-")?;
    // `<provider>-<version>-<rand>`: the random suffix is the only trailing
    // component, and provider names and versions contain no '-'.
    let (head, _rand) = body.rsplit_once('-')?;
    let (provider_name, version) = head.split_once('-')?;
    if version.is_empty() {
        return None;
    }
    Some((Str::from(provider_name), Str::from(version)))
}

/// Whether the legacy staging directory at `dir` holds the archive or extracted
/// directory of `version`.
///
/// Legacy staging directories were named `.tmp<rand>` by `tempfile` and never
/// recorded their version, but their contents are named after the archive:
/// `<provider>-v<version>-<platform>...`.
async fn legacy_dir_names_version(
    dir: &std::path::Path,
    provider_name: &str,
    version: &str,
) -> bool {
    let expected_prefix = vt_str::format!("{provider_name}-v{version}-");
    let Ok(mut entries) = fs::read_dir(dir).await else {
        return false;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.file_name().to_string_lossy().starts_with(expected_prefix.as_str()) {
            return true;
        }
    }
    false
}

/// Read the version out of a legacy staging directory's contents.
///
/// Returns `None` when the directory holds no recognizable archive, which
/// happens for installs killed before the download created its first file.
async fn legacy_dir_version(dir: &std::path::Path) -> Option<(Str, Str)> {
    let mut entries = fs::read_dir(dir).await.ok()?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        // Archive: `node-v<version>-<platform>.tar.gz`,
        // extracted dir: `node-v<version>-<platform>`.
        if let Some(rest) = entry.file_name().to_string_lossy().strip_prefix("node-v") {
            if let Some((version, _)) = rest.split_once('-') {
                return Some((Str::from("node"), Str::from(version)));
            }
        }
    }
    None
}

async fn entry_is_dir(entry: &DirEntry) -> bool {
    entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false)
}

/// Delete a staging directory, tolerating a concurrent removal or a locked
/// entry (Windows) by returning `false` instead of failing the caller.
async fn remove_dir_best_effort(dir: &std::path::Path) -> bool {
    match fs::remove_dir_all(dir).await {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            tracing::warn!("Could not remove stale staging directory {dir:?}: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use tokio::fs;
    use vt_path::AbsolutePathBuf;

    use super::*;

    fn cache_dir(temp: &TempDir) -> AbsolutePathBuf {
        AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap()
    }

    async fn make_dir(cache: &AbsolutePath, name: &str) -> AbsolutePathBuf {
        let path = cache.join(name);
        fs::create_dir_all(path.as_path()).await.unwrap();
        path
    }

    async fn exists(path: &AbsolutePath) -> bool {
        tokio::fs::try_exists(path.as_path()).await.unwrap()
    }

    #[test]
    fn staging_dir_prefix_embeds_provider_and_version() {
        assert_eq!(staging_dir_prefix("node", "24.22.1"), ".tmp-node-24.22.1-");
    }

    #[test]
    fn staging_dir_version_parses_current_names() {
        let (provider, version) =
            staging_dir_version(".tmp-node-24.22.1-x7Kd9z").expect("current format parses");
        assert_eq!(provider, "node");
        assert_eq!(version, "24.22.1");
        // Legacy names carry no provider or version.
        assert!(staging_dir_version(".tmpAIgHeO").is_none());
    }

    #[tokio::test]
    async fn install_cleanup_removes_only_this_versions_staging_dirs() {
        let temp = TempDir::new().unwrap();
        let cache = cache_dir(&temp);

        // Leftovers of interrupted installs of the version being installed.
        let stale = make_dir(&cache, ".tmp-node-24.22.1-x7Kd9z").await;
        let legacy = make_dir(&cache, ".tmpAIgHeO").await;
        fs::write(stale.join("node-v24.22.1-linux-x64.tar.gz"), "partial").await.unwrap();
        fs::write(legacy.join("node-v24.22.1-linux-x64.tar.gz"), "partial").await.unwrap();

        // A staging directory of another version: could be a live install.
        let other = make_dir(&cache, ".tmp-node-26.14.0-abc123").await;
        // A legacy staging directory of another version.
        let other_legacy = make_dir(&cache, ".tmpZz9yXv").await;
        fs::write(other_legacy.join("node-v26.14.0-linux-x64.tar.gz"), "partial").await.unwrap();
        // An unrelated hidden directory must be untouched.
        let unrelated = make_dir(&cache, ".cache").await;

        let removed = remove_stale_staging_dirs(&cache, "node", "24.22.1").await;

        assert_eq!(removed, 2, "this version's current and legacy leftovers");
        assert!(!exists(&stale).await);
        assert!(!exists(&legacy).await, "the legacy archive names this version");
        assert!(exists(&other).await, "other versions' staging dirs are kept");
        assert!(exists(&other_legacy).await, "legacy dirs of other versions are kept");
        assert!(exists(&unrelated).await, "unrelated hidden dirs are kept");
    }

    #[tokio::test]
    async fn clean_sweep_removes_staging_dirs_of_unlocked_versions() {
        let temp = TempDir::new().unwrap();
        let cache = cache_dir(&temp);

        let stale = make_dir(&cache, ".tmp-node-24.22.1-x7Kd9z").await;
        let held = make_dir(&cache, ".tmp-node-26.14.0-abc123").await;
        let unattributable = make_dir(&cache, ".tmpempty").await;
        let node_dir = make_dir(&cache, "node").await;

        // A live install holds the lock for 26.14.0: its staging dir stays.
        let live_lock =
            vp_shared::file_lock::lock_exclusive(&node_dir.join("26.14.0.lock")).await.unwrap();

        let removed = clean_interrupted_staging_dirs(&cache).await.unwrap();

        assert_eq!(removed, 1, "only the unlocked version's staging dir goes");
        assert!(!exists(&stale).await);
        assert!(exists(&held).await, "the live install's staging dir is kept");
        assert!(exists(&unattributable).await, "unattributable dirs are kept");
        drop(live_lock);

        // Without the live install, that version's leftover is removable too.
        let removed = clean_interrupted_staging_dirs(&cache).await.unwrap();
        assert_eq!(removed, 1);
        assert!(!exists(&held).await);
    }

    #[tokio::test]
    async fn clean_sweep_removes_legacy_staging_dirs_of_unlocked_versions() {
        let temp = TempDir::new().unwrap();
        let cache = cache_dir(&temp);

        let legacy = make_dir(&cache, ".tmpAIgHeO").await;
        fs::write(legacy.join("node-v24.22.1-linux-x64.tar.gz"), "partial archive").await.unwrap();

        let removed = clean_interrupted_staging_dirs(&cache).await.unwrap();

        assert_eq!(removed, 1, "the version is read from the partial archive");
        assert!(!exists(&legacy).await);
    }
}
