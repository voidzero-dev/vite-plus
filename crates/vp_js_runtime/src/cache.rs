//! Cache directory utilities for JavaScript runtimes.

use std::fs::{OpenOptions, TryLockError};

use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::Error;

const STAGING_SUFFIX: &str = ".staging";

/// Get the cache directory for JavaScript runtimes.
///
/// Returns `<DATA>/js_runtime`.
pub fn get_cache_dir() -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.data.join("js_runtime"))
}

/// Name of the directory that stages a download beside `<runtime>/<version>`.
///
/// The leading dot keeps it out of installed-version listings.
pub(crate) fn staging_dir_name(version: &str) -> Str {
    vt_str::format!(".{version}{STAGING_SUFFIX}")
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
            removed += usize::from(remove_dir(&path).await);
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

        // Same lock file as `download::lock_installation`.
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(runtime_dir.join(vt_str::format!("{version}.lock")))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => continue,
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
        removed += usize::from(remove_dir(&runtime_dir.join(name)).await);
    }
    Ok(removed)
}

/// Remove a directory, warning instead of failing so one stuck entry does not stop the sweep.
async fn remove_dir(path: &AbsolutePath) -> bool {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            tracing::warn!("Failed to remove {path:?}: {error}");
            false
        }
    }
}
