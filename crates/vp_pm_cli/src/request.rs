use std::{
    path::{Component, Path},
    time::Duration,
};

use backon::{ExponentialBuilder, Retryable};
use flate2::read::GzDecoder;
use futures_util::stream::StreamExt;
use indicatif::ProgressBar;
use reqwest::{Response, StatusCode};
use serde::de::DeserializeOwned;
use sha1::Sha1;
use sha2::{Digest, Sha224, Sha256, Sha512};
use tar::Archive;
use tokio::{fs, io::AsyncWriteExt};
use vp_error::Error;
use vp_shared::progress::Progress;

use crate::config::NpmConfig;

/// HTTP client with built-in retry support
#[derive(Clone)]
pub struct HttpClient {
    max_times: usize,
    min_delay: u64,
    npm_config: Option<NpmConfig>,
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpClient {
    const MAX_NPM_REDIRECTS: usize = 10;

    /// Create a new HTTP client with default settings (3 retries, 500ms min delay)
    #[must_use]
    pub const fn new() -> Self {
        Self::with_config(3, 500)
    }

    /// Create a new HTTP client with custom retry configuration
    ///
    /// # Arguments
    ///
    /// * `max_times` - Maximum number of retry attempts
    /// * `min_delay` - Minimum delay in milliseconds for exponential backoff
    #[must_use]
    pub const fn with_config(max_times: usize, min_delay: u64) -> Self {
        Self { max_times, min_delay, npm_config: None }
    }

    pub(crate) fn with_npm_config(max_times: usize, min_delay: u64, npm_config: NpmConfig) -> Self {
        Self { max_times, min_delay, npm_config: Some(npm_config) }
    }

    fn apply_auth(&self, request: reqwest::RequestBuilder, url: &str) -> reqwest::RequestBuilder {
        match &self.npm_config {
            Some(config) => config.apply_auth(request, url),
            None => request,
        }
    }

    fn request_client(&self) -> Result<&'static reqwest::Client, Error> {
        if self.npm_config.is_some() {
            Ok(vp_shared::shared_http_client_without_redirects()?)
        } else {
            Ok(vp_shared::shared_http_client()?)
        }
    }

    async fn send_get(
        &self,
        client: &reqwest::Client,
        url: &str,
        accept: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<Response, Error> {
        let mut url = url.to_string();
        let deadline = timeout.map(|timeout| std::time::Instant::now() + timeout);
        let mut allow_auth = true;
        for redirects in 0..=Self::MAX_NPM_REDIRECTS {
            let mut request = client.get(&url);
            if let Some(accept) = accept {
                request = request.header(reqwest::header::ACCEPT, accept);
            }
            if let Some(deadline) = deadline {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err(Error::Io(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "package registry request timed out",
                    )));
                }
                request = request.timeout(remaining);
            }
            let request = if allow_auth { self.apply_auth(request, &url) } else { request };
            let response = request.send().await?;
            if self.npm_config.is_some()
                && matches!(
                    response.status(),
                    StatusCode::MOVED_PERMANENTLY
                        | StatusCode::FOUND
                        | StatusCode::SEE_OTHER
                        | StatusCode::TEMPORARY_REDIRECT
                        | StatusCode::PERMANENT_REDIRECT
                )
                && let Some(location) = response.headers().get(reqwest::header::LOCATION)
            {
                if redirects == Self::MAX_NPM_REDIRECTS {
                    return Err(Error::InvalidArgument(
                        "too many package registry redirects".into(),
                    ));
                }
                let location = location.to_str().map_err(|_| {
                    Error::InvalidArgument("invalid package registry redirect location".into())
                })?;
                let next_url = response.url().join(location).map_err(|_| {
                    Error::InvalidArgument("invalid package registry redirect location".into())
                })?;
                // Match reqwest's existing behavior: credentials removed on a
                // cross-origin redirect must not return later in the chain.
                if next_url.origin() != response.url().origin() {
                    allow_auth = false;
                }
                url = next_url.to_string();
                continue;
            }
            return Ok(response.error_for_status()?);
        }
        unreachable!("the redirect limit returns before the loop can end")
    }

    /// Get raw bytes from a URL
    ///
    /// # Arguments
    ///
    /// * `url` - The URL to fetch bytes from
    ///
    /// # Returns
    ///
    /// * `Ok(Vec<u8>)` - The raw bytes from the response
    /// * `Err(e)` - If the request fails
    pub async fn get_bytes(&self, url: &str) -> Result<Vec<u8>, Error> {
        self.fetch_bytes(url, None).await
    }

    /// Get raw bytes from a URL, showing a progress bar while they download
    ///
    /// The `message` is displayed alongside the progress bar (e.g. "Downloading
    /// vite-plus@1.0.0..."), shown only on a TTY and outside CI so
    /// piped/non-interactive output stays clean.
    ///
    /// # Arguments
    ///
    /// * `url` - The URL to fetch bytes from
    /// * `message` - Message shown alongside the progress bar
    ///
    /// # Returns
    ///
    /// * `Ok(Vec<u8>)` - The raw bytes from the response
    /// * `Err(e)` - If the request fails
    pub async fn download_bytes(&self, url: &str, message: &str) -> Result<Vec<u8>, Error> {
        let progress = Progress::download(message);
        self.fetch_bytes(url, progress.as_ref().map(Progress::bar)).await
    }

    /// Internal helper to read a response body into memory.
    async fn fetch_bytes(
        &self,
        url: &str,
        progress: Option<&ProgressBar>,
    ) -> Result<Vec<u8>, Error> {
        tracing::debug!("Fetching bytes from: {}", vp_shared::RedactedUrl::new(url));

        let client = vp_shared::shared_http_client()?;

        // Read the body inside the retry so a mid-body connection drop gets
        // retried instead of failing outright, like `download_file`. The
        // progress position is reset at the start of every attempt so a
        // retried download doesn't double-count bytes.
        (|| async {
            let response = client.get(url).send().await?.error_for_status()?;
            if let Some(pb) = progress {
                pb.set_position(0);
                if let Some(size) = response.content_length() {
                    pb.set_length(size);
                }
            }

            let mut bytes = Vec::new();
            let mut stream = response.bytes_stream();
            while let Some(chunk_result) = stream.next().await {
                let chunk = chunk_result?;
                if let Some(pb) = progress {
                    pb.inc(chunk.len() as u64);
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok::<_, Error>(bytes)
        })
        .retry(
            ExponentialBuilder::default()
                .with_jitter()
                .with_min_delay(vp_shared::retry_min_delay(
                    url,
                    Duration::from_millis(self.min_delay),
                ))
                .with_max_times(self.max_times),
        )
        .await
    }

    /// Get JSON data from a URL
    ///
    /// # Arguments
    ///
    /// * `url` - The URL to fetch JSON from
    ///
    /// # Returns
    ///
    /// * `Ok(T)` - Deserialized JSON data
    /// * `Err(e)` - If the request fails or JSON deserialization fails
    pub async fn get_json<T: DeserializeOwned>(&self, url: &str) -> Result<T, Error> {
        self.get_json_with_optional_accept(url, None).await
    }

    /// Get JSON data from a URL with a custom Accept header
    /// (e.g. the npm abbreviated metadata format, which is much smaller than the
    /// full packument)
    ///
    /// # Arguments
    ///
    /// * `url` - The URL to fetch JSON from
    /// * `accept` - The Accept header value
    ///
    /// # Returns
    ///
    /// * `Ok(T)` - Deserialized JSON data
    /// * `Err(e)` - If the request fails or JSON deserialization fails
    pub(crate) async fn get_json_with_accept<T: DeserializeOwned>(
        &self,
        url: &str,
        accept: &str,
    ) -> Result<T, Error> {
        self.get_json_with_optional_accept(url, Some(accept)).await
    }

    async fn get_json_with_optional_accept<T: DeserializeOwned>(
        &self,
        url: &str,
        accept: Option<&str>,
    ) -> Result<T, Error> {
        tracing::debug!(
            "Fetching JSON from: {} (accept: {:?})",
            vp_shared::RedactedUrl::new(url),
            accept
        );

        let client = self.request_client()?;
        (|| async {
            let timeout = self.npm_config.as_ref().map(|_| vp_shared::request_timeout());
            let response = self.send_get(client, url, accept, timeout).await?;
            Ok::<T, Error>(response.json::<T>().await?)
        })
        .retry(
            ExponentialBuilder::default()
                .with_jitter()
                .with_min_delay(vp_shared::retry_min_delay(
                    url,
                    Duration::from_millis(self.min_delay),
                ))
                .with_max_times(self.max_times),
        )
        .when(|error| !is_not_found(error))
        .await
    }

    /// Download a file to a specified path
    ///
    /// The optional `message` is displayed alongside a progress bar (e.g. "Downloading
    /// pnpm v10.0.0..."), shown only on a TTY and outside CI so piped/non-interactive
    /// output stays clean. Pass `None` for downloads that shouldn't surface progress
    /// (e.g. small metadata probes).
    ///
    /// # Arguments
    ///
    /// * `url` - The URL of the file to download
    /// * `target_path` - The path where the file will be saved
    /// * `message` - Optional message shown alongside the progress bar
    ///
    /// # Returns
    ///
    /// * `Ok(())` - If the file is downloaded successfully
    /// * `Err(e)` - If the download fails
    pub(crate) async fn download_file(
        &self,
        url: &str,
        target_path: impl AsRef<Path>,
        message: Option<&str>,
    ) -> Result<(), Error> {
        let target_path = target_path.as_ref();
        tracing::debug!("Downloading {} to {:?}", vp_shared::RedactedUrl::new(url), target_path);

        let client = self.request_client()?;

        // Progress bar (only in TTY and not in CI). Built once and reused across
        // retry attempts; its position is reset at the start of every attempt so
        // a retried download doesn't double-count bytes.
        let progress = message.and_then(Progress::download);

        // Make the request *and* the body stream a single retried unit. Doing
        // the request inline (instead of calling `self.get`) avoids a double
        // retry layer. A truncated download (bytes written != advertised
        // Content-Length) returns an error so the retry re-downloads.
        //
        // Tarballs are large, so the request gets the longer, configurable
        // download budget instead of the shared client's 2-minute default —
        // a slow-but-steady transfer must be allowed to finish.
        let timeout = vp_shared::download_timeout();
        let result = (|| async {
            let response = self.send_get(client, url, None, Some(timeout)).await?;
            if let Some(ref pb) = progress {
                let pb = pb.bar();
                pb.set_position(0);
                if let Some(size) = response.content_length() {
                    pb.set_length(size);
                }
            }
            Self::write_response_to_file(
                response,
                target_path,
                progress.as_ref().map(Progress::bar),
            )
            .await
        })
        .retry(
            ExponentialBuilder::default()
                .with_jitter()
                .with_min_delay(vp_shared::retry_min_delay(
                    url,
                    Duration::from_millis(self.min_delay),
                ))
                .with_max_times(self.max_times),
        )
        .await;

        drop(progress);
        result?;

        tracing::debug!("Download completed: {:?}", target_path);
        Ok(())
    }

    /// Internal helper to write response body to file.
    ///
    /// Captures the advertised `Content-Length` before streaming and verifies
    /// the number of bytes written matches it, so a truncated/short read
    /// surfaces as an error that the caller's retry can re-download.
    async fn write_response_to_file(
        response: Response,
        target_path: &Path,
        progress: Option<&ProgressBar>,
    ) -> Result<(), Error> {
        let content_length = response.content_length();

        // Create the target file
        let mut file = fs::File::create(target_path).await?;

        // Stream the response body to the file
        let mut bytes_written: u64 = 0;
        let mut stream = response.bytes_stream();
        while let Some(chunk_result) = stream.next().await {
            let chunk = chunk_result?;
            bytes_written += chunk.len() as u64;
            if let Some(pb) = progress {
                pb.inc(chunk.len() as u64);
            }
            file.write_all(&chunk).await?;
        }

        file.flush().await?;

        // Detect truncation: if a Content-Length was advertised and the bytes
        // written don't match, the download is incomplete — error out so the
        // retry re-downloads from scratch.
        if let Some(expected_len) = content_length
            && bytes_written != expected_len
        {
            return Err(Error::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                vt_str::format!(
                    "incomplete download: expected {expected_len} bytes, got {bytes_written}"
                )
                .to_string(),
            )));
        }

        Ok(())
    }
}

/// Extract a tgz archive into `target_dir`, skipping symbolic and hard link
/// entries.
///
/// Callers then build the install tree inside `target_dir` with
/// `create_dir_all`, `rename` and shim writes, and those follow links, so an
/// archive-supplied link could redirect them into another install or any
/// existing directory. npm skips link entries in package tarballs the same way.
/// Otherwise this matches `Archive::unpack`.
fn extract_tgz(tgz_file: impl AsRef<Path>, target_dir: impl AsRef<Path>) -> Result<(), Error> {
    let tgz_file = tgz_file.as_ref();
    let target_dir = target_dir.as_ref();
    tracing::debug!("Extract tgz: {:?} to {:?}", tgz_file, target_dir);

    let file = std::fs::File::open(tgz_file)?;
    let tar_stream = GzDecoder::new(file);
    let mut archive = Archive::new(tar_stream);
    if target_dir.symlink_metadata().is_err() {
        std::fs::create_dir_all(target_dir)?;
    }
    // Canonicalize as `Archive::unpack` does, so Windows accepts long paths.
    let target_dir = target_dir.canonicalize().unwrap_or_else(|_| target_dir.to_path_buf());
    // Apply directories last, deepest first, as `Archive::unpack` does, so a
    // directory's permissions cannot block extracting its contents.
    let mut directories = Vec::new();
    for entry in archive.entries()? {
        let mut entry = entry?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            tracing::debug!("Skip link entry {:?}", entry.path()?);
        } else if entry_type.is_dir() {
            directories.push(entry);
        } else {
            entry.unpack_in(&target_dir)?;
        }
    }
    directories.sort_by(|a, b| b.path_bytes().cmp(&a.path_bytes()));
    for mut directory in directories {
        directory.unpack_in(&target_dir)?;
    }

    tracing::debug!("Extract tgz finished");

    Ok(())
}

/// Extract exactly one regular file from a tgz archive.
///
/// Unlike [`extract_tgz`], this function never writes an archive-controlled
/// path. Use it when an integrity pin covers one file inside an
/// unauthenticated archive.
fn extract_tgz_file(
    tgz_file: impl AsRef<Path>,
    archive_file: impl AsRef<Path>,
    target_file: impl AsRef<Path>,
) -> Result<(), Error> {
    let tgz_file = tgz_file.as_ref();
    let archive_file = archive_file.as_ref();
    let target_file = target_file.as_ref();
    tracing::debug!("Extract {:?} from tgz {:?} to {:?}", archive_file, tgz_file, target_file);

    let file = std::fs::File::open(tgz_file)?;
    let tar_stream = GzDecoder::new(file);
    let mut archive = Archive::new(tar_stream);

    for entry in archive.entries()? {
        let mut entry = entry?;
        if entry.path()?.as_ref() != archive_file {
            continue;
        }
        if !entry.header().entry_type().is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "package archive CLI entry is not a regular file",
            )
            .into());
        }

        if let Some(parent) = target_file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut output =
            std::fs::OpenOptions::new().write(true).create_new(true).open(target_file)?;
        std::io::copy(&mut entry, &mut output)?;
        tracing::debug!("Extract tgz file finished");
        return Ok(());
    }

    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "package archive does not contain the expected CLI entry",
    )
    .into())
}

/// The entries of a downloaded tgz that vp writes, and the digest that covers them.
#[derive(Clone, Copy)]
pub(crate) enum Unpack<'a> {
    /// Write every entry except links. Only [`TgzDownload::archive_digest`]
    /// authenticates them.
    All,
    /// Write only the regular file at `path`, a relative path of normal
    /// components, to the same path under the target directory. vp ignores
    /// every other entry. `digest` covers the extracted file, not the archive.
    Entry { path: &'a Path, digest: Option<&'a str> },
}

/// A tgz to download, verify, and extract.
///
/// A digest is "algorithm.hex" or SRI "algorithm-base64" (see [`verify_file_hash`]).
#[derive(Clone, Copy)]
pub(crate) struct TgzDownload<'a> {
    pub(crate) url: &'a str,
    /// The digest of the downloaded `.tgz` bytes. vp checks it before it reads any entry.
    pub(crate) archive_digest: Option<&'a str>,
    pub(crate) unpack: Unpack<'a>,
    /// A message shown above a progress bar while downloading (see [`HttpClient::download_file`]).
    pub(crate) message: Option<&'a str>,
}

/// Download a tgz, verify its digests, and extract it to `target_dir`.
///
/// A failed attempt is retried from a clean `target_dir`.
pub(crate) async fn download_and_extract_tgz(
    download: TgzDownload<'_>,
    target_dir: impl AsRef<Path>,
    npm_config: &NpmConfig,
) -> Result<(), Error> {
    if let Unpack::Entry { path, .. } = download.unpack
        && (path.as_os_str().is_empty()
            || !path.components().all(|component| matches!(component, Component::Normal(_))))
    {
        return Err(Error::InvalidArgument(
            "archive file path must be a safe relative path".into(),
        ));
    }

    let target_dir = target_dir.as_ref().to_path_buf();
    tracing::debug!(
        "Start download and extract {} to {:?}",
        vp_shared::RedactedUrl::new(&download.url),
        target_dir
    );

    // This is the single retry layer for the whole download → verify → extract
    // pipeline: each attempt does one download (no nested retry — see
    // `_once`), so a transient network error, a truncated download, a corrupt
    // archive, or a hash mismatch all re-download from scratch exactly once per
    // attempt. A 404 (version not found) and permanent config errors fail fast
    // and propagate unchanged so the caller in `package_manager.rs` can map a
    // 404 to `PackageManagerVersionNotFound`.
    (|| async { download_and_extract_tgz_once(download, &target_dir, npm_config).await })
        .retry(
            ExponentialBuilder::default()
                .with_jitter()
                .with_min_delay(vp_shared::retry_min_delay(
                    download.url,
                    Duration::from_millis(500),
                ))
                .with_max_times(3),
        )
        .when(is_retryable_download_error)
        .await
}

/// A single download → verify → extract attempt.
///
/// Starts from clean state by removing and recreating `target_dir`, so a
/// partially-extracted or corrupt prior attempt cannot interfere with a retry.
async fn download_and_extract_tgz_once(
    download: TgzDownload<'_>,
    target_dir: &Path,
    npm_config: &NpmConfig,
) -> Result<(), Error> {
    // Reset target directory so a partial prior attempt can't interfere.
    if fs::try_exists(target_dir).await.unwrap_or(false) {
        fs::remove_dir_all(target_dir).await?;
    }
    fs::create_dir_all(target_dir).await?;

    // Download the tgz file with a single attempt (no internal retry). The
    // pipeline retry in `download_and_extract_tgz` owns all retries;
    // letting `download_file` retry here too would nest two retry layers and
    // multiply attempts (up to N×M downloads) for a persistent failure.
    let tgz_file = target_dir.join("package.tgz");
    let client = HttpClient::with_npm_config(0, 0, npm_config.clone());
    client.download_file(download.url, &tgz_file, download.message).await?;

    if let Some(archive_digest) = download.archive_digest {
        verify_file_hash(&tgz_file, archive_digest).await?;
    }

    match download.unpack {
        Unpack::All => {
            let tgz_file_for_extract = tgz_file.clone();
            let target_dir_for_extract = target_dir.to_path_buf();
            tokio::task::spawn_blocking(move || {
                extract_tgz(&tgz_file_for_extract, &target_dir_for_extract)
            })
            .await??;
        }
        Unpack::Entry { path, digest } => {
            let target_file = target_dir.join(path);
            let tgz_file_for_extract = tgz_file.clone();
            let archive_file_for_extract = path.to_path_buf();
            let target_file_for_extract = target_file.clone();
            tokio::task::spawn_blocking(move || {
                extract_tgz_file(
                    &tgz_file_for_extract,
                    &archive_file_for_extract,
                    &target_file_for_extract,
                )
            })
            .await??;

            if let Some(digest) = digest {
                verify_file_hash(&target_file, digest).await?;
            }
        }
    }

    // Remove the temp file
    fs::remove_file(&tgz_file).await?;
    tracing::debug!("Download and extract finished");
    Ok(())
}

/// Predicate for the single download → verify → extract retry in
/// [`download_and_extract_tgz`].
///
/// Retries transient failures that a fresh re-download can fix; everything else
/// fails fast:
/// - `Reqwest`: retry transient network/HTTP errors, but NOT a 404 — that means
///   the version doesn't exist, so it must propagate unchanged for the caller's
///   `PackageManagerVersionNotFound` mapping (and there's no point retrying it).
/// - `Io` / `IoWithPath`: truncated download or corrupt-archive extraction
///   (e.g. tar `UnexpectedEof`).
/// - `HashMismatch`: integrity failure, most likely a corrupt/truncated download.
/// - Everything else (bad hash format, unsupported algorithm, a `JoinError`
///   from a `spawn_blocking` panic, …) is permanent and is not retried.
fn is_retryable_download_error(err: &Error) -> bool {
    match err {
        Error::Reqwest(_) => !is_not_found(err),
        Error::Io(_) | Error::IoWithPath { .. } | Error::HashMismatch { .. } => true,
        _ => false,
    }
}

/// A registry 404 means the package, version, or dist-tag does not exist, so retrying cannot help.
pub fn is_not_found(err: &Error) -> bool {
    matches!(err, Error::Reqwest(e) if e.status() == Some(StatusCode::NOT_FOUND))
}

/// Compute the digest of a file in chunks.
///
/// A chunked read keeps peak memory flat, because it never holds the whole
/// artifact. `bin/yarn.js` is about 3 MB, and vp hashes it on every command
/// that resolves a hash-pinned Yarn.
fn digest_file<D: Digest>(file_path: &Path) -> Result<Vec<u8>, std::io::Error> {
    let mut file = std::fs::File::open(file_path)?;
    let mut hasher = D::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().to_vec())
}

/// Verify the hash of a file against an expected hash.
///
/// # Arguments
/// * `file_path` - Path to the file to verify
/// * `expected_hash` - Expected hash, either "algorithm.hex" (e.g.,
///   "sha512.abcd1234...", the `packageManager` declaration format) or SRI
///   "algorithm-base64" (e.g., "sha512-q83v...", the registry `dist.integrity`
///   format)
///
/// # Returns
/// * `Ok(())` - If the file hash matches the expected hash
/// * `Err(Error::HashMismatch)` - If the file hash doesn't match
pub(crate) async fn verify_file_hash(
    file_path: impl AsRef<Path>,
    expected_hash: &str,
) -> Result<(), Error> {
    let file_path = file_path.as_ref().to_path_buf();

    // "algorithm.hex" carries the hash in hex, SRI "algorithm-base64" in
    // base64; hex never contains '-' and base64 never contains '.', so the
    // separator alone identifies the format.
    let (algorithm, expected, separator) = if let Some((algo, hash)) = expected_hash.split_once('.')
    {
        (algo, hash, '.')
    } else if let Some((algo, hash)) = expected_hash.split_once('-') {
        (algo, hash, '-')
    } else {
        return Err(Error::InvalidHashFormat(expected_hash.into()));
    };

    // Read and hash on the blocking pool. A hash of a multi-megabyte artifact
    // is CPU-bound and stalls a runtime worker thread.
    let algorithm_for_digest = algorithm.to_owned();
    let digest = tokio::task::spawn_blocking(move || match algorithm_for_digest.as_str() {
        "sha512" => digest_file::<Sha512>(&file_path).map(Some),
        "sha256" => digest_file::<Sha256>(&file_path).map(Some),
        "sha224" => digest_file::<Sha224>(&file_path).map(Some),
        "sha1" => digest_file::<Sha1>(&file_path).map(Some),
        _ => Ok(None),
    })
    .await??;
    let Some(digest) = digest else {
        return Err(Error::UnsupportedHashAlgorithm(algorithm.into()));
    };
    let actual = if separator == '-' {
        base64_simd::STANDARD.encode_to_string(&digest)
    } else {
        hex::encode(&digest)
    };

    if actual != expected {
        return Err(Error::HashMismatch {
            expected: expected_hash.into(),
            actual: vt_str::format!("{algorithm}{separator}{actual}").into(),
        });
    }

    tracing::debug!("Hash verification successful");
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use httpmock::prelude::*;
    use tempfile::TempDir;

    use super::*;

    /// The content of `package/bin/yarn` in [`create_mock_package_tgz`].
    const MOCK_YARN_CLI: &[u8] = b"#!/usr/bin/env node\nconsole.log('mock yarn');";

    /// Helper function to create a mock package tar.gz that mimics npm package structure
    fn create_mock_package_tgz() -> Vec<u8> {
        let mut tar_builder = tar::Builder::new(Vec::new());

        // Add package.json
        let package_json = br#"{"name":"test-package","version":"1.0.0"}"#;
        let mut header = tar::Header::new_gnu();
        header.set_size(package_json.len() as u64);
        header.set_mode(0o644);
        tar_builder
            .append_data(&mut header, "package/package.json", std::io::Cursor::new(package_json))
            .unwrap();

        // Add bin/yarn mock file
        let yarn_content = MOCK_YARN_CLI;
        let mut header = tar::Header::new_gnu();
        header.set_size(yarn_content.len() as u64);
        header.set_mode(0o755);
        tar_builder
            .append_data(&mut header, "package/bin/yarn", std::io::Cursor::new(yarn_content))
            .unwrap();

        // Add bin/yarn.cmd mock file
        let yarn_cmd_content = b"@echo off\nnode yarn %*";
        let mut header = tar::Header::new_gnu();
        header.set_size(yarn_cmd_content.len() as u64);
        header.set_mode(0o755);
        tar_builder
            .append_data(
                &mut header,
                "package/bin/yarn.cmd",
                std::io::Cursor::new(yarn_cmd_content),
            )
            .unwrap();

        let tar_data = tar_builder.into_inner().unwrap();

        // Compress with gzip
        let mut gz_data = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz_data, flate2::Compression::default());
            std::io::copy(&mut std::io::Cursor::new(tar_data), &mut encoder).unwrap();
        }
        gz_data
    }

    #[tokio::test]
    #[test_log::test]
    async fn test_extract_tgz_function() {
        // Test the extract_tgz function directly
        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");

        // Create a simple tar.gz file content for testing
        let test_content = b"test file content";
        let mut tar_builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(test_content.len() as u64);
        tar_builder
            .append_data(&mut header, "test.txt", std::io::Cursor::new(test_content))
            .unwrap();
        let tar_data = tar_builder.into_inner().unwrap();

        // Compress with gzip
        let mut gz_data = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz_data, flate2::Compression::default());
            std::io::copy(&mut std::io::Cursor::new(tar_data), &mut encoder).unwrap();
        }

        // Write the compressed data to a temporary file
        let tgz_file = temp_dir.path().join("test.tgz");
        fs::write(&tgz_file, gz_data).unwrap();

        // Test extraction
        let result = extract_tgz(&tgz_file, &target_dir);
        assert!(result.is_ok());

        // Verify the file was extracted
        let extracted_file = target_dir.join("test.txt");
        assert!(extracted_file.exists());

        // Verify the content
        let content = fs::read_to_string(extracted_file).unwrap();
        assert_eq!(content, "test file content");
    }

    #[tokio::test]
    async fn test_extract_tgz_large_file() {
        // Test extraction with a larger file
        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");

        // Create a larger tar.gz file for testing
        let large_content = vec![b'a'; 1024 * 1024]; // 1MB
        let mut tar_builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(large_content.len() as u64);
        tar_builder
            .append_data(&mut header, "large.txt", std::io::Cursor::new(&large_content))
            .unwrap();
        let tar_data = tar_builder.into_inner().unwrap();

        // Compress with gzip
        let mut gz_data = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz_data, flate2::Compression::default());
            std::io::copy(&mut std::io::Cursor::new(tar_data), &mut encoder).unwrap();
        }

        // Write the compressed data to a temporary file
        let tgz_file = temp_dir.path().join("large.tgz");
        fs::write(&tgz_file, gz_data).unwrap();

        // Test extraction
        let result = extract_tgz(&tgz_file, &target_dir);
        assert!(result.is_ok());

        // Verify the file was extracted
        let extracted_file = target_dir.join("large.txt");
        assert!(extracted_file.exists());

        // Verify the content size
        let content = fs::read(extracted_file).unwrap();
        assert_eq!(content.len(), 1024 * 1024);
    }

    #[tokio::test]
    async fn test_extract_tgz_invalid_file() {
        // Test extraction with invalid tar.gz content
        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");

        // Create an invalid tar.gz file
        let invalid_content = b"this is not a valid tar.gz file";
        let tgz_file = temp_dir.path().join("invalid.tgz");
        fs::write(&tgz_file, invalid_content).unwrap();

        // Test extraction - should fail gracefully
        let result = extract_tgz(&tgz_file, &target_dir);
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_extract_tgz_empty_file() {
        // Test extraction with empty tar.gz
        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");

        // Create an empty tar.gz file
        let tgz_file = temp_dir.path().join("empty.tgz");
        fs::write(&tgz_file, Vec::<u8>::new()).unwrap();

        // Test extraction - should handle empty file gracefully
        let result = extract_tgz(&tgz_file, &target_dir);
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_http_client_get_json() {
        #[derive(serde::Deserialize, Debug, PartialEq)]
        struct PackageInfo {
            name: String,
            version: String,
            description: String,
        }

        let server = MockServer::start();

        // Create mock JSON response
        let mock_json = serde_json::json!({
            "name": "test-package",
            "version": "1.0.0",
            "description": "A test package"
        });

        server.mock(|when, then| {
            when.method(GET).path("/api/package.json");
            then.status(200)
                .header("content-type", "application/json")
                .json_body(mock_json.clone());
        });

        let client = HttpClient::new();
        let url = vt_str::format!("{}/api/package.json", server.base_url());

        let result: Result<PackageInfo, _> = client.get_json(&url).await;
        assert!(result.is_ok());

        let package_info = result.unwrap();
        assert_eq!(package_info.name, "test-package");
        assert_eq!(package_info.version, "1.0.0");
        assert_eq!(package_info.description, "A test package");
    }

    #[tokio::test]
    async fn npm_auth_is_sent_on_the_first_registry_requests() {
        let server = MockServer::start();
        let registry_url = server.base_url();
        let registry_key = registry_url.trim_start_matches("http:");
        let client = HttpClient {
            max_times: 0,
            min_delay: 0,
            npm_config: Some(NpmConfig {
                values: std::collections::HashMap::from([(
                    vt_str::format!("{registry_key}/:_authtoken").to_string(),
                    "SECRET".to_string(),
                )]),
            }),
        };

        let authenticated = server.mock(|when, then| {
            when.method(GET).path("/package").header("authorization", "Bearer SECRET");
            then.status(200)
                .header("content-type", "application/json")
                .json_body(serde_json::json!({ "value": true }));
        });
        let authenticated_download = server.mock(|when, then| {
            when.method(GET).path("/package.tgz").header("authorization", "Bearer SECRET");
            then.status(200).body("archive");
        });
        let result: serde_json::Value =
            client.get_json(&vt_str::format!("{}/package", server.base_url())).await.unwrap();
        let target = TempDir::new().unwrap();
        client
            .download_file(
                &vt_str::format!("{}/package.tgz", server.base_url()),
                target.path().join("package.tgz"),
                None,
            )
            .await
            .unwrap();

        assert_eq!(result, serde_json::json!({ "value": true }));
        authenticated.assert_hits(1);
        authenticated_download.assert_hits(1);
        assert_eq!(fs::read(target.path().join("package.tgz")).unwrap(), b"archive");
    }

    #[tokio::test]
    async fn npm_auth_is_rechecked_on_same_origin_redirects() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for _ in 0..8 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                loop {
                    let mut buffer = [0u8; 1024];
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0, "request ended before its headers");
                    bytes.extend_from_slice(&buffer[..count]);
                    if bytes.ends_with(b"\r\n\r\n")
                        || bytes.windows(4).any(|part| part == b"\r\n\r\n")
                    {
                        break;
                    }
                }
                let request = String::from_utf8(bytes).unwrap();
                let path = request.split_whitespace().nth(1).unwrap().to_string();
                let has_auth = request
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("authorization: Bearer SECRET"));
                let response = match path.as_str() {
                    "/private/metadata" => {
                        "HTTP/1.1 302 Found\r\nLocation: /public/metadata\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/public/metadata" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{\"value\":true}"
                    }
                    "/private/package.tgz" => {
                        "HTTP/1.1 302 Found\r\nLocation: /public/package.tgz\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/public/package.tgz" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\narchive"
                    }
                    "/team/private/metadata" => {
                        "HTTP/1.1 302 Found\r\nLocation: /team//private/metadata\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/team//private/metadata" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\n{\"value\":true}"
                    }
                    "/team/private/package.tgz" => {
                        "HTTP/1.1 302 Found\r\nLocation: /team/private\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/team/private" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\narchive"
                    }
                    _ => panic!("unexpected request path: {path}"),
                };
                socket.write_all(response.as_bytes()).await.unwrap();
                requests.push((path, has_auth));
            }
            requests
        });

        let client = HttpClient::with_npm_config(
            0,
            0,
            NpmConfig {
                values: std::collections::HashMap::from([
                    (
                        vt_str::format!("//{addr}/private/:_authtoken").to_string(),
                        "SECRET".to_string(),
                    ),
                    (
                        vt_str::format!("//{addr}/team/private/:_authtoken").to_string(),
                        "SECRET".to_string(),
                    ),
                ]),
            },
        );
        let metadata: serde_json::Value =
            client.get_json(&vt_str::format!("http://{addr}/private/metadata")).await.unwrap();
        let target = TempDir::new().unwrap();
        let archive = target.path().join("package.tgz");
        client
            .download_file(&vt_str::format!("http://{addr}/private/package.tgz"), &archive, None)
            .await
            .unwrap();

        assert_eq!(metadata, serde_json::json!({ "value": true }));
        assert_eq!(fs::read(archive).unwrap(), b"archive");
        let metadata: serde_json::Value =
            client.get_json(&vt_str::format!("http://{addr}/team/private/metadata")).await.unwrap();
        client
            .download_file(
                &vt_str::format!("http://{addr}/team/private/package.tgz"),
                &target.path().join("boundary.tgz"),
                None,
            )
            .await
            .unwrap();
        assert_eq!(metadata, serde_json::json!({ "value": true }));
        assert_eq!(fs::read(target.path().join("boundary.tgz")).unwrap(), b"archive");
        let requests =
            tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap();
        assert_eq!(
            requests,
            [
                ("/private/metadata".to_string(), true),
                ("/public/metadata".to_string(), false),
                ("/private/package.tgz".to_string(), true),
                ("/public/package.tgz".to_string(), false),
                ("/team/private/metadata".to_string(), true),
                ("/team//private/metadata".to_string(), false),
                ("/team/private/package.tgz".to_string(), true),
                ("/team/private".to_string(), false),
            ]
        );
    }

    #[tokio::test]
    async fn npm_auth_is_preserved_on_matching_redirects() {
        let registry = MockServer::start();
        let redirect = registry.mock(|when, then| {
            when.method(GET).path("/private/first").header("authorization", "Bearer SECRET");
            then.status(302).header("location", "/private/second");
        });
        let destination = registry.mock(|when, then| {
            when.method(GET).path("/private/second").header("authorization", "Bearer SECRET");
            then.status(200).json_body(serde_json::json!({ "value": true }));
        });
        let registry_url = registry.base_url();
        let client = HttpClient::with_npm_config(
            0,
            0,
            NpmConfig {
                values: std::collections::HashMap::from([(
                    vt_str::format!(
                        "{}/private/:_authtoken",
                        registry_url.trim_start_matches("http:")
                    )
                    .to_string(),
                    "SECRET".to_string(),
                )]),
            },
        );

        let result: serde_json::Value =
            client.get_json(&vt_str::format!("{registry_url}/private/first")).await.unwrap();
        assert_eq!(result, serde_json::json!({ "value": true }));
        redirect.assert_hits(1);
        destination.assert_hits(1);
    }

    #[tokio::test]
    async fn npm_tarball_download_follows_external_redirect() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let registry = MockServer::start();
        let cdn = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdn_addr = cdn.local_addr().unwrap();
        let cdn_request = tokio::spawn(async move {
            let (mut socket, _) = cdn.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut buffer = [0u8; 1024];
                let count = socket.read(&mut buffer).await.unwrap();
                assert!(count > 0, "CDN request ended before its headers");
                bytes.extend_from_slice(&buffer[..count]);
                if bytes.windows(4).any(|part| part == b"\r\n\r\n") {
                    break;
                }
            }
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\narchive",
                )
                .await
                .unwrap();
            String::from_utf8(bytes).unwrap()
        });
        let redirect = registry.mock(|when, then| {
            when.method(GET).path("/private/package.tgz").header("authorization", "Bearer SECRET");
            then.status(302)
                .header("location", vt_str::format!("http://{cdn_addr}/package.tgz").as_str());
        });
        let registry_url = registry.base_url();
        let client = HttpClient::with_npm_config(
            0,
            0,
            NpmConfig {
                values: std::collections::HashMap::from([
                    (
                        vt_str::format!(
                            "{}/private/:_authtoken",
                            registry_url.trim_start_matches("http:")
                        )
                        .to_string(),
                        "SECRET".to_string(),
                    ),
                    (
                        vt_str::format!("//{cdn_addr}/:_authtoken").to_string(),
                        "CDN_SECRET".to_string(),
                    ),
                ]),
            },
        );
        let target = TempDir::new().unwrap();
        let archive = target.path().join("package.tgz");
        client
            .download_file(&vt_str::format!("{registry_url}/private/package.tgz"), &archive, None)
            .await
            .unwrap();

        redirect.assert_hits(1);
        let cdn_request =
            tokio::time::timeout(Duration::from_secs(10), cdn_request).await.unwrap().unwrap();
        assert!(cdn_request.starts_with("GET /package.tgz "));
        assert!(!cdn_request.lines().any(|line| {
            line.split_once(':').is_some_and(|(name, _)| name.eq_ignore_ascii_case("authorization"))
        }));
        assert_eq!(fs::read(archive).unwrap(), b"archive");
    }

    #[test]
    fn default_http_client_does_not_apply_npm_auth() {
        vp_shared::ensure_tls_provider();
        let client = HttpClient::new();
        let request = client
            .apply_auth(
                reqwest::Client::new().get("https://registry.example/package"),
                "https://registry.example/package",
            )
            .build()
            .unwrap();
        assert!(!request.headers().contains_key(reqwest::header::AUTHORIZATION));
    }

    #[tokio::test]
    async fn test_http_client_download_file() {
        let server = MockServer::start();
        let temp_dir = TempDir::new().unwrap();
        let target_file = temp_dir.path().join("downloaded.txt");

        let mock_content = b"Hello, World! This is test content.";

        server.mock(|when, then| {
            when.method(GET).path("/file.txt");
            then.status(200).header("content-type", "text/plain").body(mock_content);
        });

        let client = HttpClient::new();
        let url = vt_str::format!("{}/file.txt", server.base_url());

        let result = client.download_file(&url, &target_file, None).await;
        assert!(result.is_ok(), "Failed to download file: {result:?}");

        // Verify file exists and has correct content
        assert!(target_file.exists());
        let content = fs::read(&target_file).unwrap();
        assert_eq!(content, mock_content);
    }

    #[tokio::test]
    async fn test_http_client_retry_on_server_error() {
        // Test that the client correctly retries on server errors
        let server = MockServer::start();
        let temp_dir = TempDir::new().unwrap();
        let target_file = temp_dir.path().join("test.txt");

        let mock = server.mock(|when, then| {
            when.method(GET).path("/server_error");
            then.status(500).body("Internal Server Error");
        });

        let client = HttpClient::with_config(2, 50); // 2 retries with 50ms base interval
        let url = vt_str::format!("{}/server_error", server.base_url());

        // Should fail after retries
        let result = client.download_file(&url, &target_file, None).await;
        assert!(result.is_err(), "Expected download to fail with 500 after retries");

        // Should try 3 times, 1 for first request, 2 for retries
        mock.assert_hits(3);
    }

    #[tokio::test]
    async fn test_download_and_extract_tgz() {
        // Start a mock server
        let server = MockServer::start();
        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");

        // Create mock response with package tar.gz
        let mock_tgz = create_mock_package_tgz();
        server.mock(|when, then| {
            when.method(GET).path("/test-package.tgz");
            then.status(200).header("content-type", "application/octet-stream").body(mock_tgz);
        });

        let url = vt_str::format!("{}/test-package.tgz", server.base_url());
        let result = download_and_extract_tgz(
            TgzDownload { url: &url, archive_digest: None, unpack: Unpack::All, message: None },
            &target_dir,
            &NpmConfig { values: Default::default() },
        )
        .await;
        assert!(result.is_ok(), "Failed to download and extract: {result:?}");

        assert!(target_dir.join("package/bin/yarn").exists());
        assert!(target_dir.join("package/bin/yarn.cmd").exists());

        // TempDir automatically cleans up when it goes out of scope
    }

    /// In single-entry mode, `archive_digest` covers the `.tgz` bytes and the
    /// entry `digest` covers the extracted file. A mismatch in either one fails
    /// the download, and vp writes only the named entry. The cases use one
    /// attempt, so a mismatch does not wait for the retry delays.
    #[tokio::test]
    async fn single_entry_download_checks_both_digests() {
        let mock_tgz = create_mock_package_tgz();
        let sha512 =
            |bytes: &[u8]| vt_str::format!("sha512.{}", hex::encode(Sha512::digest(bytes)));
        let archive = sha512(&mock_tgz);
        let entry = sha512(MOCK_YARN_CLI);
        let wrong = sha512(b"other");
        let server = MockServer::start();
        server.mock(|when, then| {
            when.method(GET).path("/entry.tgz");
            then.status(200).body(mock_tgz);
        });
        let url = vt_str::format!("{}/entry.tgz", server.base_url());
        let path = Path::new("package/bin/yarn");

        for (archive_digest, digest, matches) in [
            (Some(archive.as_str()), Some(entry.as_str()), true),
            (Some(archive.as_str()), None, true),
            (Some(wrong.as_str()), Some(entry.as_str()), false),
            (Some(archive.as_str()), Some(wrong.as_str()), false),
            // The entry digest must not be checked against the archive bytes.
            (None, Some(archive.as_str()), false),
        ] {
            let temp_dir = TempDir::new().unwrap();
            let target_dir = temp_dir.path().join("extracted");
            let result = download_and_extract_tgz_once(
                TgzDownload {
                    url: &url,
                    archive_digest,
                    unpack: Unpack::Entry { path, digest },
                    message: None,
                },
                &target_dir,
                &NpmConfig { values: Default::default() },
            )
            .await;

            let case = vt_str::format!("archive={archive_digest:?} entry={digest:?}");
            if matches {
                result.unwrap_or_else(|error| panic!("{case}: {error}"));
                assert!(target_dir.join(path).is_file(), "{case}");
                assert!(!target_dir.join("package/package.json").exists(), "{case}");
            } else {
                assert!(matches!(result, Err(Error::HashMismatch { .. })), "{case}: {result:?}");
            }
        }
    }

    /// Regression test for flaky package-manager / node downloads.
    ///
    /// The retry logic used to wrap only the HTTP request setup
    /// (`send().await?.error_for_status()`), which returns as soon as the
    /// response *headers* arrive. The body stream and tar extraction happened
    /// *after* the retry closure returned, so a corrupt or truncated download
    /// surfaced immediately as an `UnexpectedEof` extraction error without ever
    /// being retried. A corrupt archive served with a 200 status must instead
    /// be retried by the full download+extract pipeline.
    #[tokio::test]
    async fn test_download_and_extract_retries_on_corrupt_archive() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(GET).path("/corrupt.tgz");
            then.status(200)
                .header("content-type", "application/octet-stream")
                .body("this is not a valid gzip archive");
        });

        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");
        let url = vt_str::format!("{}/corrupt.tgz", server.base_url());

        let result = download_and_extract_tgz(
            TgzDownload { url: &url, archive_digest: None, unpack: Unpack::All, message: None },
            &target_dir,
            &NpmConfig { values: Default::default() },
        )
        .await;
        assert!(result.is_err(), "corrupt archive should fail to extract: {result:?}");
        assert!(
            mock.hits() > 1,
            "a corrupt download must be retried by the full pipeline, but it was only attempted {} time(s)",
            mock.hits()
        );
    }

    /// A complete-but-wrong download (hash mismatch) must also be retried,
    /// since a transient corrupt/truncated download is the most likely cause of
    /// an integrity mismatch for an immutable npm tarball.
    #[tokio::test]
    async fn test_download_and_extract_retries_on_hash_mismatch() {
        let server = MockServer::start();
        let mock_tgz = create_mock_package_tgz();
        let mock = server.mock(|when, then| {
            when.method(GET).path("/mismatch.tgz");
            then.status(200).header("content-type", "application/octet-stream").body(mock_tgz);
        });

        let temp_dir = TempDir::new().unwrap();
        let target_dir = temp_dir.path().join("extracted");
        let url = vt_str::format!("{}/mismatch.tgz", server.base_url());
        let wrong_hash = "sha512.0000000000000000000000000000000000000000000000000000000000000000\
             0000000000000000000000000000000000000000000000000000000000000000";

        let result = download_and_extract_tgz(
            TgzDownload {
                url: &url,
                archive_digest: Some(wrong_hash),
                unpack: Unpack::All,
                message: None,
            },
            &target_dir,
            &NpmConfig { values: Default::default() },
        )
        .await;
        assert!(result.is_err(), "hash mismatch should fail: {result:?}");
        assert!(
            mock.hits() > 1,
            "a hash mismatch must be retried, but it was only attempted {} time(s)",
            mock.hits()
        );
    }

    #[tokio::test]
    async fn test_download_bytes_returns_the_body() {
        let server = MockServer::start();
        let body = vec![7u8; 64 * 1024];

        server.mock(|when, then| {
            when.method(GET).path("/pkg.tgz");
            then.status(200).body(&body);
        });

        let client = HttpClient::with_config(0, 10);
        let url = vt_str::format!("{}/pkg.tgz", server.base_url());
        let bytes = client.download_bytes(&url, "Downloading pkg...").await.unwrap();

        assert_eq!(bytes, body);
    }

    /// `get_bytes` used to read the body outside the retry, so a connection
    /// dropped mid-body never got retried. The server truncates the first
    /// response, then sends the whole body — `get_bytes` should retry and succeed.
    #[tokio::test]
    async fn test_get_bytes_retries_on_truncated_body() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let body = b"the complete body payload that must arrive intact";
        let len = body.len();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let connections = Arc::new(AtomicUsize::new(0));

        let server_connections = Arc::clone(&connections);
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let attempt = server_connections.fetch_add(1, Ordering::SeqCst);

                // Drain the request before replying.
                let mut scratch = [0u8; 1024];
                let _ = socket.read(&mut scratch).await;

                let head = vt_str::format!("HTTP/1.1 200 OK\r\nContent-Length: {len}\r\n\r\n");
                socket.write_all(head.as_bytes()).await.unwrap();
                if attempt == 0 {
                    // First attempt: send half the body, then drop the connection.
                    socket.write_all(&body[..len / 2]).await.unwrap();
                } else {
                    // Retry: send the whole body.
                    socket.write_all(body).await.unwrap();
                }
                socket.flush().await.unwrap();
            }
        });

        let client = HttpClient::with_config(3, 10);
        let url = vt_str::format!("http://{addr}/");
        let result = client.get_bytes(&url).await;

        server.abort();

        let attempts = connections.load(Ordering::SeqCst);
        assert!(
            result.is_ok(),
            "get_bytes must retry a truncated body and eventually succeed, but got {result:?} after {attempts} attempt(s)"
        );
        assert_eq!(result.unwrap(), body);
        assert!(
            attempts >= 2,
            "a body-level failure must be retried, but get_bytes only made {attempts} connection(s)"
        );
    }

    #[tokio::test]
    async fn test_verify_file_hash_sha1() {
        use sha1::Sha1;
        use sha2::Digest;
        use tokio::io::AsyncWriteExt;

        let temp_dir = TempDir::new().unwrap();
        let test_file = temp_dir.path().join("test.txt");

        // Write test content
        let content = b"Hello, World!";
        let mut file = tokio::fs::File::create(&test_file).await.unwrap();
        file.write_all(content).await.unwrap();
        // Finish the background write before hashing through another file handle.
        file.flush().await.unwrap();

        // Calculate expected SHA1
        let mut hasher = Sha1::new();
        hasher.update(content);
        let expected_hash = vt_str::format!("sha1.{}", hex::encode(hasher.finalize()));

        // Test successful verification
        let result = verify_file_hash(&test_file, &expected_hash).await;
        assert!(result.is_ok(), "{result:?}");

        // Test failed verification
        let wrong_hash = "sha1.0000000000000000000000000000000000000000";
        let result = verify_file_hash(&test_file, wrong_hash).await;
        assert!(matches!(result, Err(Error::HashMismatch { .. })), "{result:?}");
    }

    #[tokio::test]
    async fn test_verify_file_hash_sri() {
        use sha2::{Digest, Sha512};
        use tokio::io::AsyncWriteExt;

        let temp_dir = TempDir::new().unwrap();
        let test_file = temp_dir.path().join("test.txt");

        // Write test content
        let content = b"Hello, World!";
        let mut file = tokio::fs::File::create(&test_file).await.unwrap();
        file.write_all(content).await.unwrap();
        // Finish the background write before hashing through another file handle.
        file.flush().await.unwrap();

        // Calculate the expected SRI (registry `dist.integrity` format)
        let digest = Sha512::digest(content);
        let expected_sri =
            vt_str::format!("sha512-{}", base64_simd::STANDARD.encode_to_string(digest));

        // Test successful verification
        let result = verify_file_hash(&test_file, &expected_sri).await;
        assert!(result.is_ok(), "{result:?}");

        // Test failed verification
        let wrong_sri =
            vt_str::format!("sha512-{}", base64_simd::STANDARD.encode_to_string([0u8; 64]));
        let result = verify_file_hash(&test_file, &wrong_sri).await;
        assert!(matches!(result, Err(Error::HashMismatch { .. })), "{result:?}");
    }

    #[tokio::test]
    async fn test_verify_file_hash_sha224() {
        use sha2::{Digest, Sha224};
        use tokio::io::AsyncWriteExt;

        let temp_dir = TempDir::new().unwrap();
        let test_file = temp_dir.path().join("test.txt");

        // Write test content
        let content = b"Test content for SHA224";
        let mut file = tokio::fs::File::create(&test_file).await.unwrap();
        file.write_all(content).await.unwrap();
        // Finish the background write before hashing through another file handle.
        file.flush().await.unwrap();

        // Calculate expected SHA224
        let mut hasher = Sha224::new();
        hasher.update(content);
        let expected_hash = vt_str::format!("sha224.{}", hex::encode(hasher.finalize()));

        // Test successful verification
        let result = verify_file_hash(&test_file, &expected_hash).await;
        assert!(result.is_ok(), "{result:?}");

        // Test failed verification
        let wrong_hash = "sha224.00000000000000000000000000000000000000000000000000000000";
        let result = verify_file_hash(&test_file, wrong_hash).await;
        assert!(matches!(result, Err(Error::HashMismatch { .. })), "{result:?}");
    }

    #[tokio::test]
    async fn test_http_client_download_with_404_error() {
        let server = MockServer::start();
        let temp_dir = TempDir::new().unwrap();
        let target_file = temp_dir.path().join("test.txt");

        // Mock a 404 response
        let mock = server.mock(|when, then| {
            when.method(GET).path("/nonexistent");
            then.status(404).body("Not Found");
        });

        let client = HttpClient::new();
        let url = vt_str::format!("{}/nonexistent", server.base_url());

        // Should fail with 404
        let result = client.download_file(&url, &target_file, None).await;
        assert!(result.is_err(), "Expected download to fail with 404");

        // Should try 4 times, 1 for first request, 3 for retries
        mock.assert_hits(4);
    }

    #[tokio::test]
    async fn test_http_client_json_with_invalid_response() {
        #[derive(serde::Deserialize)]
        struct TestData {
            _field: String,
        }

        let server = MockServer::start();

        // Mock response with invalid JSON
        let mock = server.mock(|when, then| {
            when.method(GET).path("/invalid.json");
            then.status(200).header("content-type", "application/json").body("not valid json");
        });

        let client = HttpClient::with_config(2, 1);
        let url = vt_str::format!("{}/invalid.json", server.base_url());

        let result: Result<TestData, _> = client.get_json(&url).await;
        assert!(result.is_err(), "Expected JSON parsing to fail");
        mock.assert_hits(3);
    }
}
