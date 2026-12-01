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
    let Some(mut entries) = read_dir_if_exists(&cache_dir).await? else { return Ok(0) };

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

/// Older releases staged each download in an unnamed `.tmp*` dir, so the version
/// is read from the `node-v<version>-<platform>` archive or extracted dir inside
/// it. Dirs without one are left alone.
///
/// shortcut: only releases since 1.2.0 hold the version lock while staging. A
/// download still running under 1.1.0 or earlier is not detected and fails if
/// removed, which only matters when both versions share one `VP_HOME` at once.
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
    let Some(mut entries) = read_dir_if_exists(dir).await? else { return Ok(None) };
    while let Some(entry) = entries.next_entry().await? {
        let file_name = entry.file_name();
        if let Some(version) = file_name.to_str().and_then(legacy_archive_version) {
            return Ok(Some(version.into()));
        }
    }
    Ok(None)
}

/// Version in a `node-v<version>-<os>-<arch>[-musl][.<ext>]` archive or
/// extracted dir name. The platform is stripped from the end because a
/// prerelease version such as `27.0.0-rc.1` contains `-` itself.
fn legacy_archive_version(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("node-v")?;
    let rest = [".tar.gz", ".zip"].iter().find_map(|ext| rest.strip_suffix(ext)).unwrap_or(rest);
    let rest = rest.strip_suffix("-musl").unwrap_or(rest);
    let mut parts = rest.rsplitn(3, '-');
    let (_arch, os, version) = (parts.next()?, parts.next()?, parts.next()?);
    (matches!(os, "darwin" | "linux" | "win") && !version.is_empty()).then_some(version)
}

async fn remove_unlocked_staging_dirs(runtime_dir: &AbsolutePath) -> Result<usize, Error> {
    let Some(mut entries) = read_dir_if_exists(runtime_dir).await? else { return Ok(0) };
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

/// `None` when the dir is already gone, for example because another process
/// finished or cleaned it up after it was listed.
async fn read_dir_if_exists(path: &AbsolutePath) -> Result<Option<tokio::fs::ReadDir>, Error> {
    match tokio::fs::read_dir(path).await {
        Ok(entries) => Ok(Some(entries)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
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

#[cfg(test)]
mod tests {
    use vt_path::AbsolutePathBuf;

    use super::{legacy_archive_version, legacy_staging_version};

    #[tokio::test]
    async fn a_vanished_legacy_staging_dir_is_skipped() {
        let temp = tempfile::tempdir().unwrap();
        let gone = AbsolutePathBuf::new(temp.path().join(".tmpGone")).unwrap();
        assert_eq!(legacy_staging_version(&gone).await.unwrap(), None);
    }

    #[test]
    fn reads_the_full_version_from_legacy_archive_names() {
        for (name, version) in [
            ("node-v24.22.1-linux-x64.tar.gz", Some("24.22.1")),
            ("node-v24.22.1-darwin-arm64", Some("24.22.1")),
            ("node-v24.22.1-win-x64.zip", Some("24.22.1")),
            ("node-v24.22.1-linux-x64-musl.tar.gz", Some("24.22.1")),
            ("node-v27.0.0-alpha.0.0.0-linux-x64.tar.gz", Some("27.0.0-alpha.0.0.0")),
            ("node-v27.0.0-rc.1-win-arm64", Some("27.0.0-rc.1")),
            ("node-v24.22.1.tar.gz", None),
            ("node-v-linux-x64.tar.gz", None),
            ("node-v24.22.1-plan9-x64.tar.gz", None),
            ("partial", None),
        ] {
            assert_eq!(legacy_archive_version(name), version, "{name}");
        }
    }
}
