//! Cache directory utilities for JavaScript runtimes.

use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::{Error, download::installation_lock_path};

const STAGING_SUFFIX: &str = ".staging";

/// Get the cache directory for JavaScript runtimes.
///
/// Returns `<DATA>/js_runtime`.
pub fn get_cache_dir() -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.data.join("js_runtime"))
}

pub(crate) fn staging_dir(runtime_dir: &AbsolutePath, version: &str) -> AbsolutePathBuf {
    runtime_dir.join(vt_str::format!(".{version}{STAGING_SUFFIX}"))
}

/// Remove download staging left behind by interrupted runtime installs.
///
/// A `<runtime>/.<version>.staging` directory is kept while its install lock is
/// held, because a download is still in progress. `.tmp*` directories directly
/// under the cache come from older releases, which staged each download in a new
/// unnamed temp directory. Returns how many directories were removed.
///
/// # Errors
/// Returns an error if the cache directory or an install lock cannot be read.
pub async fn remove_abandoned_downloads() -> Result<usize, Error> {
    let cache_dir = get_cache_dir()?;
    let mut entries = match tokio::fs::read_dir(&cache_dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.into()),
    };

    let mut removed = 0;
    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else { continue };
        let path = cache_dir.join(name);
        if name.starts_with(".tmp") {
            removed += usize::from(remove_dir_best_effort(&path).await);
        } else if !name.starts_with('.') {
            removed += remove_unlocked_staging_dirs(&path).await?;
        }
    }
    Ok(removed)
}

async fn remove_unlocked_staging_dirs(runtime_dir: &AbsolutePath) -> Result<usize, Error> {
    let mut entries = tokio::fs::read_dir(runtime_dir).await?;
    let mut removed = 0;
    while let Some(entry) = entries.next_entry().await? {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else { continue };
        let Some(version) =
            name.strip_prefix('.').and_then(|name| name.strip_suffix(STAGING_SUFFIX))
        else {
            continue;
        };

        let lock_path = installation_lock_path(runtime_dir, version);
        let Some(_lock) = vp_shared::file_lock::try_lock_exclusive(&lock_path).await? else {
            continue;
        };
        removed += usize::from(remove_dir_best_effort(&runtime_dir.join(name)).await);
    }
    Ok(removed)
}

pub(crate) async fn remove_dir_best_effort(path: &AbsolutePath) -> bool {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            tracing::warn!("Failed to remove {path:?}: {error}");
            false
        }
    }
}
