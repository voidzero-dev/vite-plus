//! Cache directory utilities for JavaScript runtimes.

use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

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
/// held, because a download is still in progress. The same applies to `.tmp*`
/// directories that older releases left directly under the cache. Returns how
/// many directories were removed.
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
            removed += remove_unlocked_legacy_staging_dir(&cache_dir, &path).await?;
        } else if !name.starts_with('.') {
            removed += remove_unlocked_staging_dirs(&path).await?;
        }
    }
    Ok(removed)
}

/// Older releases staged each download in an unnamed `.tmp*` dir while holding
/// the version lock, so the version is read from the `node-v<version>-<platform>`
/// archive or extracted dir inside it. Dirs without one are left alone.
async fn remove_unlocked_legacy_staging_dir(
    cache_dir: &AbsolutePath,
    dir: &AbsolutePath,
) -> Result<usize, Error> {
    let Some(version) = legacy_staging_version(dir).await? else { return Ok(0) };
    let node_dir = cache_dir.join("node");
    tokio::fs::create_dir_all(&node_dir).await?;
    let lock_path = installation_lock_path(&node_dir, &version);
    let Some(_lock) = vp_shared::file_lock::try_lock_exclusive(&lock_path).await? else {
        return Ok(0);
    };
    Ok(usize::from(remove_dir_best_effort(dir).await))
}

async fn legacy_staging_version(dir: &AbsolutePath) -> Result<Option<Str>, Error> {
    let mut entries = tokio::fs::read_dir(dir).await?;
    while let Some(entry) = entries.next_entry().await? {
        let file_name = entry.file_name();
        let version = file_name
            .to_str()
            .and_then(|name| name.strip_prefix("node-v"))
            .and_then(|name| name.split_once('-'))
            .map(|(version, _)| version)
            .filter(|version| {
                !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            });
        if let Some(version) = version {
            return Ok(Some(version.into()));
        }
    }
    Ok(None)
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
