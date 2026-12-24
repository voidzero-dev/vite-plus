use std::time::Duration;

use backon::{ExponentialBuilder, Retryable};
use js_semver::{Range, Version};
use vp_shared::OnFail;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::{
    Error, Platform,
    cache::remove_dir_best_effort,
    dev_engines::{PackageJson, read_node_version_file, read_nvmrc_file},
    download::{
        download_bytes, download_file, download_text, extract_archive, lock_installation,
        move_to_cache, verify_file_hash,
    },
    provider::{HashVerification, JsRuntimeProvider, ShasumsSignature},
    providers::NodeProvider,
};

/// Directory in a managed install that contains only the runtime binary.
const BINARY_ONLY_DIR: &str = "binary-only";

/// Version of a [`JsRuntime`] that was found on the system, not downloaded.
const SYSTEM_VERSION: &str = "system";

/// Supported JavaScript runtime types
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsRuntimeType {
    Node,
    // Future: Bun, Deno
}

impl std::fmt::Display for JsRuntimeType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Node => write!(f, "node"),
        }
    }
}

/// Represents a downloaded JavaScript runtime
#[derive(Debug)]
pub struct JsRuntime {
    pub runtime_type: JsRuntimeType,
    pub version: Str,
    pub install_dir: AbsolutePathBuf,
    /// Relative path from `install_dir` to the binary
    binary_relative_path: Str,
    /// Relative path from `install_dir` to the bin directory
    bin_dir_relative_path: Str,
}

impl JsRuntime {
    /// Get the path to the runtime binary (e.g., node, bun)
    #[must_use]
    pub fn get_binary_path(&self) -> AbsolutePathBuf {
        self.install_dir.join(&self.binary_relative_path)
    }

    /// Get the bin directory containing the runtime
    #[must_use]
    pub fn get_bin_prefix(&self) -> AbsolutePathBuf {
        if self.bin_dir_relative_path.is_empty() {
            self.install_dir.clone()
        } else {
            self.install_dir.join(&self.bin_dir_relative_path)
        }
    }

    /// Create a directory that contains only the binary of this managed install.
    ///
    /// The bin directory also contains tools such as npm. With this directory on
    /// PATH, the runtime is selected and the lookup of those tools stays the same.
    ///
    /// # Errors
    ///
    /// Returns an error if the link to the binary cannot be created, for example
    /// in a read-only install.
    pub fn create_binary_only_dir(&self) -> std::io::Result<AbsolutePathBuf> {
        let dir = self.install_dir.join(BINARY_ONLY_DIR);
        let binary = self.get_binary_path();
        let link = dir.join(binary.as_path().file_name().unwrap_or_default());
        std::fs::create_dir_all(&dir)?;
        // A relative target stays valid when the Vite+ home moves.
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(
            std::path::Path::new("..").join(self.binary_relative_path.as_str()),
            &link,
        );
        // Windows restricts symbolic links to privileged users, but not hard links.
        #[cfg(windows)]
        let linked = std::fs::hard_link(&binary, &link);
        match linked {
            Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => Err(error),
            _ => Ok(dir),
        }
    }

    /// Describe the managed install of `version` without downloading it.
    ///
    /// The paths match what [`download_runtime`] installs, so callers can check
    /// whether the version is installed or locate its binaries.
    #[must_use]
    pub fn managed(runtime_type: JsRuntimeType, version: &str) -> Self {
        match runtime_type {
            JsRuntimeType::Node => {
                Self::managed_with_provider(&NodeProvider::new(), runtime_type, version)
            }
        }
    }

    /// Directory that holds every managed install of `runtime_type`.
    #[must_use]
    pub fn managed_dir(runtime_type: JsRuntimeType) -> AbsolutePathBuf {
        match runtime_type {
            JsRuntimeType::Node => crate::cache::runtime_root().join(NodeProvider::new().name()),
        }
    }

    fn managed_with_provider<P: JsRuntimeProvider>(
        provider: &P,
        runtime_type: JsRuntimeType,
        version: &str,
    ) -> Self {
        let platform = Platform::current();
        // Cache path: <DATA>/js_runtime/{runtime}/{version}/
        Self {
            runtime_type,
            version: version.into(),
            install_dir: crate::cache::runtime_root().join(provider.name()).join(version),
            binary_relative_path: provider.binary_relative_path(platform),
            bin_dir_relative_path: provider.bin_dir_relative_path(platform),
        }
    }

    /// Get the runtime type
    #[must_use]
    pub const fn runtime_type(&self) -> JsRuntimeType {
        self.runtime_type
    }

    /// Get the version string
    #[must_use]
    pub fn version(&self) -> &str {
        &self.version
    }

    /// Whether [`Self::from_system`] created this runtime.
    #[must_use]
    pub fn is_system(&self) -> bool {
        self.version == SYSTEM_VERSION
    }

    /// Create a `JsRuntime` from a system-installed binary path.
    ///
    /// `get_bin_prefix()` returns the parent directory of `binary_path`.
    #[must_use]
    pub fn from_system(runtime_type: JsRuntimeType, binary_path: AbsolutePathBuf) -> Self {
        let install_dir = binary_path
            .parent()
            .map_or_else(|| binary_path.clone(), vt_path::AbsolutePath::to_absolute_path_buf);
        let binary_filename: Str = Str::from(
            binary_path.as_path().file_name().unwrap_or_default().to_string_lossy().as_ref(),
        );
        debug_assert!(!binary_filename.is_empty(), "binary_path has no filename: {binary_path:?}");
        Self {
            runtime_type,
            version: SYSTEM_VERSION.into(),
            install_dir,
            binary_relative_path: binary_filename,
            bin_dir_relative_path: Str::default(),
        }
    }
}

/// Return the binary in the bin directory for a link that
/// [`JsRuntime::create_binary_only_dir`] created, or `binary` for another path.
///
/// Only the bin directory contains tools such as npm. On Windows, the link is a
/// hard link, so canonicalization does not find that directory.
#[must_use]
pub fn resolve_binary_only_link(
    runtime_type: JsRuntimeType,
    binary: AbsolutePathBuf,
) -> AbsolutePathBuf {
    let relative_path = match runtime_type {
        JsRuntimeType::Node => NodeProvider::new().binary_relative_path(Platform::current()),
    };
    binary
        .parent()
        .filter(|dir| dir.as_path().file_name().is_some_and(|name| name == BINARY_ONLY_DIR))
        .and_then(AbsolutePath::parent)
        .map(|install_dir| install_dir.join(relative_path))
        .filter(|target| target.as_path().is_file())
        .unwrap_or(binary)
}

/// Download and cache a JavaScript runtime
///
/// # Arguments
/// * `runtime_type` - The type of runtime to download
/// * `version` - The exact version (e.g., "22.13.1")
///
/// # Returns
/// A `JsRuntime` instance with the installation path
///
/// # Errors
/// Returns an error if download, verification, or extraction fails
pub async fn download_runtime(
    runtime_type: JsRuntimeType,
    version: &str,
) -> Result<JsRuntime, Error> {
    match runtime_type {
        JsRuntimeType::Node => {
            let provider = NodeProvider::new();
            download_runtime_with_provider(&provider, JsRuntimeType::Node, version).await
        }
    }
}

/// Fetch the SHASUMS content to parse for the expected archive hash.
///
/// With a signature, fetch and PGP-verify it (see [`resolve_signed_shasums`]).
/// When no signature is available (the unofficial musl builds, or a custom
/// mirror that publishes only `SHASUMS256.txt`) it falls back to the plain
/// SHASUMS and logs that the download is verified by checksum only.
async fn resolve_shasums_content(
    plain_url: &str,
    signature: Option<&ShasumsSignature>,
    archive_filename: &str,
    version: &str,
) -> Result<String, Error> {
    // Escape hatch: skip PGP verification entirely (e.g. to work around a stale
    // keyring or a signature-fetch failure). The SHA-256 checksum still runs, so
    // this only drops authenticity, not integrity. Warn loudly, including in CI,
    // since it is a deliberate security downgrade the operator opted into.
    if vp_shared::EnvConfig::get().node_skip_signature_verify {
        vp_shared::output::warn(&format!(
            "PGP signature verification skipped for {archive_filename} \
             (VP_NODE_SKIP_SIGNATURE_VERIFY set); verifying SHA-256 checksum only"
        ));
        return download_text(plain_url).await;
    }
    let Some(signature) = signature else {
        // No signature is published for this source (e.g. unofficial musl builds).
        log_checksum_only(archive_filename);
        return download_text(plain_url).await;
    };
    resolve_signed_shasums(plain_url, signature, archive_filename, version).await
}

/// Fetch the SHASUMS content through its PGP signature.
///
/// The clearsigned `.asc` comes first. If its download fails and the signature
/// is required (the official source), verify the detached signature over the
/// plain SHASUMS instead. A custom mirror falls back to the plain SHASUMS
/// without a signature. A downloaded signature that fails verification always
/// fails, and no other source is tried.
async fn resolve_signed_shasums(
    plain_url: &str,
    signature: &ShasumsSignature,
    archive_filename: &str,
    version: &str,
) -> Result<String, Error> {
    match download_text(&signature.url).await {
        Ok(signed) => {
            let file = release_file_name(version, &signature.url);
            crate::pgp_verify::verify_signed_shasums(signed, &file).await
        }
        Err(clearsigned_error) if signature.required => {
            resolve_detached_shasums(plain_url, signature, version, clearsigned_error).await
        }
        Err(_) => {
            // A custom mirror may publish only the plain SHASUMS256.txt.
            log_checksum_only(archive_filename);
            download_text(plain_url).await
        }
    }
}

/// Download the plain SHASUMS and its detached signature after the clearsigned
/// download failed, and verify the signature over the exact downloaded bytes.
///
/// # Errors
///
/// Returns [`Error::SignedShasumsUnavailable`] with the cause of each failed
/// download if either file fails to download.
async fn resolve_detached_shasums(
    plain_url: &str,
    signature: &ShasumsSignature,
    version: &str,
    clearsigned_error: Error,
) -> Result<String, Error> {
    let detached_file = release_file_name(version, &signature.detached_url);
    tracing::debug!(
        "{clearsigned_error}; verifying the detached signature {detached_file} instead"
    );

    let (shasums, detached) =
        tokio::join!(download_bytes(plain_url), download_bytes(&signature.detached_url));
    match (shasums, detached) {
        (Ok(shasums), Ok(detached)) => {
            crate::pgp_verify::verify_detached_shasums(shasums, detached, &detached_file).await
        }
        (shasums, detached) => Err(Error::SignedShasumsUnavailable {
            version: version.into(),
            failures: format_download_failures([
                (signature.url.as_str(), Some(clearsigned_error)),
                (plain_url, shasums.err()),
                (signature.detached_url.as_str(), detached.err()),
            ]),
        }),
    }
}

/// Name a release file in diagnostics as `v<version>/<file>`, for example
/// `v22.13.1/SHASUMS256.txt.asc`.
///
/// A private mirror can carry an access token in its URL path, so signature
/// verification errors use this name and not the mirror URL.
fn release_file_name(version: &str, url: &str) -> Str {
    vt_str::format!("v{version}/{}", url_file_name(url))
}

/// Return the last path segment of a URL.
fn url_file_name(url: &str) -> &str {
    url.rsplit_once('/').map_or(url, |(_, file)| file)
}

/// Format each failed download as an indented `<file>: <cause>` line.
///
/// The cause is the HTTP status or network error. The file is the last path
/// segment of its URL, which holds no credentials.
fn format_download_failures<'a>(
    downloads: impl IntoIterator<Item = (&'a str, Option<Error>)>,
) -> Str {
    use std::fmt::Write;

    let mut lines = String::new();
    for (url, error) in downloads {
        let Some(error) = error else { continue };
        let file = url_file_name(url);
        let cause = match error {
            Error::DownloadFailed { reason, .. } => reason,
            other => other.to_string().into(),
        };
        let _ = write!(lines, "\n  {file}: {cause}");
    }
    lines.into()
}

/// Record that a runtime download is verified by SHA-256 checksum only because
/// no PGP signature is available (the unofficial musl builds, or a custom mirror
/// that publishes only `SHASUMS256.txt`).
///
/// This is an expected, non-actionable condition for those sources, so it is a
/// debug log (visible via `VP_LOG`) rather than a user-facing warning.
fn log_checksum_only(archive_filename: &str) {
    tracing::debug!(
        "no PGP signature available for {archive_filename}; verifying SHA-256 checksum only"
    );
}

/// Fail when `VP_ENV_FORBIDDEN=1` stops Vite+ from managing Node.js.
///
/// # Errors
///
/// Returns [`Error::DisabledByEnvForbidden`] when `VP_ENV_FORBIDDEN=1`.
pub fn ensure_managed_node_allowed() -> Result<(), Error> {
    if vp_shared::EnvConfig::get().env_forbidden {
        return Err(Error::DisabledByEnvForbidden);
    }
    Ok(())
}

/// Download and cache a JavaScript runtime using a provider
///
/// This is the generic download function that works with any `JsRuntimeProvider`.
///
/// # Errors
///
/// Returns an error if download, verification, or extraction fails, or
/// [`Error::DisabledByEnvForbidden`] for Node.js when `VP_ENV_FORBIDDEN=1`, even
/// when the version is already cached.
pub async fn download_runtime_with_provider<P: JsRuntimeProvider>(
    provider: &P,
    runtime_type: JsRuntimeType,
    version: &str,
) -> Result<JsRuntime, Error> {
    // Checked before the cache lookup: VP_ENV_FORBIDDEN also forbids cached installs.
    match runtime_type {
        JsRuntimeType::Node => ensure_managed_node_allowed()?,
    }
    let platform = Platform::current();
    let runtime_dir = crate::cache::runtime_root().join(provider.name());
    let runtime = JsRuntime::managed_with_provider(provider, runtime_type, version);
    let install_dir = &runtime.install_dir;
    let binary_path = runtime.get_binary_path();

    if tokio::fs::try_exists(&binary_path).await.unwrap_or(false) {
        tracing::debug!("{} {version} already cached at {install_dir:?}", provider.name());
        return Ok(runtime);
    }

    // Validate platform support before taking the install lock or logging a download.
    let download_info = provider.get_download_info(version, platform)?;

    // Lock before downloading so concurrent commands share one download and
    // extraction. A peer may finish installing while we wait for the lock.
    let _lock = lock_installation(install_dir, version).await?;
    if tokio::fs::try_exists(&binary_path).await.unwrap_or(false) {
        return Ok(runtime);
    }

    let download_message = format!("Downloading {} v{version}...", provider.name());
    tracing::info!("{download_message}");

    // Staying beside the install dir keeps the final rename on one filesystem.
    let staging_path = crate::cache::staging_dir(&runtime_dir, version);
    let archive_path = staging_path.join(&download_info.archive_filename);

    // Resolve the expected hash once. The SHASUMS fetch/verify/parse is
    // deterministic (parse and signature failures are permanent and the fetch
    // already retries internally), so it stays outside the content-integrity
    // retry below.
    let expected_hash: Option<Str> = match &download_info.hash_verification {
        HashVerification::ShasumsFile { url, signature } => {
            let shasums_content = resolve_shasums_content(
                url,
                signature.as_ref(),
                &download_info.archive_filename,
                version,
            )
            .await?;
            Some(provider.parse_shasums(&shasums_content, &download_info.archive_filename)?)
        }
        HashVerification::None => None,
    };

    let extracted_path = staging_path.join(&download_info.extracted_dir_name);
    tokio::fs::create_dir_all(&staging_path).await?;

    // Retry the download → verify → extract pipeline on transient corruption.
    // `download_file` already retries the network layer (and surfaces an
    // exhausted download as `DownloadFailed`, which `is_retryable_runtime_error`
    // excludes), so this layer only re-downloads when a complete-but-corrupt
    // archive fails hash verification or extraction. Each attempt starts from a
    // clean extraction target so a partial prior attempt can't interfere.
    let pipeline = (|| async {
        let staged_archive_verified = match &expected_hash {
            Some(expected_hash) => {
                verify_file_hash(&archive_path, expected_hash, &download_info.archive_filename)
                    .await
                    .is_ok()
            }
            None => false,
        };
        if !staged_archive_verified {
            download_file(&download_info.archive_url, &archive_path, &download_message).await?;

            if let Some(expected_hash) = &expected_hash {
                verify_file_hash(&archive_path, expected_hash, &download_info.archive_filename)
                    .await?;
            }
        }

        if tokio::fs::try_exists(&extracted_path).await.unwrap_or(false) {
            tokio::fs::remove_dir_all(&extracted_path).await?;
        }
        extract_archive(&archive_path, &staging_path, download_info.archive_format).await?;

        Ok::<(), Error>(())
    })
    .retry(
        ExponentialBuilder::default()
            .with_jitter()
            .with_min_delay(vp_shared::retry_min_delay(
                &download_info.archive_url,
                Duration::from_millis(200),
            ))
            .with_max_times(3),
    )
    .when(is_retryable_runtime_error)
    .await;
    if let Err(error) = pipeline {
        if matches!(error, Error::DownloadFailed { .. }) {
            remove_dir_best_effort(&extracted_path).await;
        } else {
            remove_dir_best_effort(&staging_path).await;
        }
        return Err(error);
    }

    // Move extracted directory to cache location
    let published = move_to_cache(&extracted_path, install_dir, &binary_path).await;
    remove_dir_best_effort(&staging_path).await;
    published?;

    tracing::info!("{} {version} installed at {install_dir:?}", provider.name());

    Ok(runtime)
}

/// Predicate for the content-integrity retry in
/// [`download_runtime_with_provider`].
///
/// Retries only a complete-but-corrupt download: a hash mismatch, or an
/// extraction failure (`ExtractionFailed` from zip, `Io`/`UnexpectedEof` from
/// tar.gz). Everything else fails fast — `DownloadFailed`/`Reqwest` are already
/// retried inside `download_file`, and permanent errors (version-not-found,
/// SHASUMS parse failures, `JoinError` panics) can never succeed on retry.
fn is_retryable_runtime_error(err: &Error) -> bool {
    matches!(err, Error::HashMismatch { .. } | Error::ExtractionFailed { .. } | Error::Io(_))
}

/// Represents the source from which a Node.js version was read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionSource {
    /// Version from `.node-version` file (highest priority)
    NodeVersionFile,
    /// Version from `devEngines.runtime` in package.json
    DevEnginesRuntime,
    /// Version from `engines.node` in package.json
    EnginesNode,
    /// Version from `.nvmrc` file
    NvmrcFile,
}

impl VersionSource {
    /// The source name shown to users, for example `.node-version`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NodeVersionFile => ".node-version",
            Self::EnginesNode => "engines.node",
            Self::DevEnginesRuntime => "devEngines.runtime",
            Self::NvmrcFile => ".nvmrc",
        }
    }
}

impl std::fmt::Display for VersionSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Resolved version information with source tracking.
#[derive(Debug, Clone)]
pub struct VersionResolution {
    /// The resolved version string (e.g., "20.18.0" or "^20.18.0")
    pub version: Str,
    /// The source type of the version
    pub source: VersionSource,
    /// Path to the source file (e.g., .node-version or package.json)
    pub source_path: Option<AbsolutePathBuf>,
    /// Project root directory (the directory containing the version source)
    pub project_root: Option<AbsolutePathBuf>,
    /// Effective `onFail` of the `devEngines.runtime` node entry: `Some`
    /// exactly when `source` is [`VersionSource::DevEnginesRuntime`].
    pub on_fail: Option<OnFail>,
}

/// Resolve Node.js version from project configuration.
///
/// At each directory level, searches for version in the following priority order
/// (see rfcs/dev-engines.md: `devEngines.runtime` is the development-environment
/// requirement, while `engines.node` is a consumer-facing support range):
/// 1. `.node-version` file
/// 2. `package.json#devEngines.runtime[name="node"]`
/// 3. `package.json#engines.node`
/// 4. `.nvmrc` file
///
/// If `walk_up` is true, walks up the directory tree checking each level until
/// a version is found or the root is reached.
///
/// # Arguments
/// * `start_dir` - The directory to start searching from
/// * `walk_up` - Whether to walk up the directory tree
///
/// # Returns
/// `Some(VersionResolution)` if a version source is found, `None` otherwise.
///
/// # Errors
/// Returns an error if file reading fails.
pub async fn resolve_node_version(
    start_dir: &AbsolutePath,
    walk_up: bool,
) -> Result<Option<VersionResolution>, Error> {
    Ok(walk_node_version_sources(start_dir, walk_up).await?.map(|(resolution, _)| resolution))
}

/// [`resolve_node_version`], plus the `package.json` that the walk parsed when
/// the source is `devEngines.runtime` or `engines.node`. For the file sources
/// (`.node-version`, `.nvmrc`) the manifest is `None`.
async fn walk_node_version_sources(
    start_dir: &AbsolutePath,
    walk_up: bool,
) -> Result<Option<(VersionResolution, Option<PackageJson>)>, Error> {
    let mut current = start_dir.to_owned();

    loop {
        // At each directory level, check both .node-version and package.json
        // before moving to parent directory

        // 1. Check .node-version file
        if let Some(version) = read_node_version_file(current).await {
            let node_version_path = current.join(".node-version");
            let resolution = VersionResolution {
                version,
                source: VersionSource::NodeVersionFile,
                source_path: Some(node_version_path),
                project_root: Some(current.to_absolute_path_buf()),
                on_fail: None,
            };
            return Ok(Some((resolution, None)));
        }

        // 2-3. Check package.json (devEngines.runtime and engines.node)
        let package_json_path = current.join("package.json");
        if tokio::fs::try_exists(&package_json_path).await.unwrap_or(false) {
            let content = tokio::fs::read_to_string(&package_json_path).await?;
            if let Ok(pkg) = serde_json::from_str::<PackageJson>(&content) {
                // Check devEngines.runtime first (dev-environment requirement)
                if let Some((version, on_fail)) = pkg.dev_engines_runtime_version("node") {
                    let resolution = VersionResolution {
                        version: version.clone(),
                        source: VersionSource::DevEnginesRuntime,
                        source_path: Some(package_json_path),
                        project_root: Some(current.to_absolute_path_buf()),
                        on_fail: Some(on_fail),
                    };
                    return Ok(Some((resolution, Some(pkg))));
                }

                // Check engines.node (consumer-facing support range)
                if let Some(engines) = &pkg.engines
                    && let Some(node) = &engines.node
                    && !node.is_empty()
                {
                    let resolution = VersionResolution {
                        version: node.clone(),
                        source: VersionSource::EnginesNode,
                        source_path: Some(package_json_path),
                        project_root: Some(current.to_absolute_path_buf()),
                        on_fail: None,
                    };
                    return Ok(Some((resolution, Some(pkg))));
                }
            }
        }

        // 4. Check .nvmrc after the native Vite+ and package.json sources
        if let Some(version) = read_nvmrc_file(current).await {
            let nvmrc_path = current.join(".nvmrc");
            let resolution = VersionResolution {
                version,
                source: VersionSource::NvmrcFile,
                source_path: Some(nvmrc_path),
                project_root: Some(current.to_absolute_path_buf()),
                on_fail: None,
            };
            return Ok(Some((resolution, None)));
        }

        // Move to parent directory if walk_up is enabled
        if !walk_up {
            break;
        }

        match current.parent() {
            Some(parent) => current = parent.to_owned(),
            None => break,
        }
    }

    // No version source found
    Ok(None)
}

/// A project's validated Node.js version requirement and its source
/// (see [`select_project_node_version`]).
#[derive(Debug, Clone)]
pub struct ProjectNodeVersion {
    /// The validated version requirement, for example `20.18.0`, `^20.18.0`,
    /// or an alias such as `lts/*` from a source that allows one
    pub version: Str,
    /// The source that selects the version
    pub source: VersionSource,
    /// Path to the file of that source
    pub source_path: AbsolutePathBuf,
    /// The directory that contains the source
    pub project_root: AbsolutePathBuf,
    /// The valid `engines.node` below the selected source in `project_root`,
    /// for the compatibility check
    pub engines_node: Option<Str>,
    /// The valid `devEngines.runtime` node version below the selected source
    /// in `project_root`, for the compatibility check
    pub dev_engines_runtime: Option<Str>,
}

/// Select a project's Node.js version requirement.
///
/// Walks up from `start_dir` to the first directory with a version source
/// (see [`resolve_node_version`]) and validates that source. When it is
/// invalid, the lower-priority sources in the same directory are tried in
/// order: `.node-version`, `devEngines.runtime`, `engines.node`, `.nvmrc`.
///
/// `devEngines.runtime.version` must be semver. When the entry selects the
/// version, an invalid value follows its effective `onFail`: `ignore` and
/// `warn` skip it, and `error` and `download` fail. When a valid
/// `.node-version` selects the version, the entry is only a constraint, so an
/// invalid value is skipped with a warning (unless `onFail` is `ignore`).
///
/// With `diagnostics`, invalid values print warnings, and the valid sources
/// below the selected one are returned as constraints for the compatibility
/// check. Without it (for the shim cache check), invalid values are skipped
/// silently, and a valid first source returns at once, without the
/// constraints and without another file read.
///
/// Returns `None` when that directory has no valid source.
///
/// # Errors
/// Returns an error if a file read fails, or
/// [`Error::InvalidDevEnginesRuntimeVersion`] when an invalid
/// `devEngines.runtime` version selects the version with an effective
/// `onFail` of `error` or `download`.
pub async fn select_project_node_version(
    start_dir: &AbsolutePath,
    diagnostics: bool,
) -> Result<Option<ProjectNodeVersion>, Error> {
    let Some((resolution, manifest)) = walk_node_version_sources(start_dir, true).await? else {
        return Ok(None);
    };
    let VersionResolution {
        version,
        source: first,
        source_path: Some(source_path),
        project_root: Some(project_root),
        on_fail,
    } = resolution
    else {
        return Ok(None);
    };
    // A devEngines.runtime version follows its onFail. The other sources also
    // accept Node.js aliases.
    let first_version = match on_fail {
        Some(on_fail) => {
            validate_dev_engines_runtime_version(&version, on_fail, &source_path, diagnostics)?
        }
        None => validate_version(&version, first.as_str(), diagnostics),
    };
    let mut selected = first_version.map(|version| (version, first, source_path));
    if !diagnostics && let Some((version, source, source_path)) = selected {
        return Ok(Some(ProjectNodeVersion {
            version,
            source,
            source_path,
            project_root,
            engines_node: None,
            dev_engines_runtime: None,
        }));
    }

    // The walk does not parse the package.json beside a `.node-version`
    let package_json_path = project_root.join("package.json");
    let manifest = match manifest {
        None if first == VersionSource::NodeVersionFile => {
            read_package_json(&package_json_path).await.ok().flatten()
        }
        manifest => manifest,
    };

    // Each lower-priority source either selects the version (when no source
    // above it is valid) or is a constraint for the compatibility check
    let mut dev_engines_runtime = None;
    if first == VersionSource::NodeVersionFile
        && let Some((version, on_fail)) =
            manifest.as_ref().and_then(|pkg| pkg.dev_engines_runtime_version("node"))
    {
        // A constraint never fails: an invalid value only warns, like a
        // version that does not satisfy it
        let is_constraint = selected.is_some();
        let on_fail = match on_fail {
            OnFail::Ignore => OnFail::Ignore,
            _ if is_constraint => OnFail::Warn,
            on_fail => on_fail,
        };
        let version = validate_dev_engines_runtime_version(
            version,
            on_fail,
            &package_json_path,
            diagnostics,
        )?;
        if is_constraint {
            dev_engines_runtime = version;
        } else if let Some(version) = version {
            selected = Some((version, VersionSource::DevEnginesRuntime, package_json_path.clone()));
        }
    }

    let mut engines_node = None;
    if matches!(first, VersionSource::NodeVersionFile | VersionSource::DevEnginesRuntime)
        && let Some(node) =
            manifest.as_ref().and_then(|pkg| pkg.engines.as_ref()).and_then(|e| e.node.as_ref())
        && let Some(version) = validate_version(node, "engines.node", diagnostics)
    {
        if selected.is_some() {
            engines_node = Some(version);
        } else {
            selected = Some((version, VersionSource::EnginesNode, package_json_path.clone()));
        }
    }

    if selected.is_none()
        && first != VersionSource::NvmrcFile
        && let Some(version) = read_nvmrc_file(&project_root)
            .await
            .and_then(|v| validate_version(&v, ".nvmrc", diagnostics))
    {
        selected = Some((version, VersionSource::NvmrcFile, project_root.join(".nvmrc")));
    }

    Ok(selected.map(|(version, source, source_path)| ProjectNodeVersion {
        version,
        source,
        source_path,
        project_root,
        engines_node,
        dev_engines_runtime,
    }))
}

/// Download runtime based on project's version configuration.
///
/// Reads Node.js version from multiple sources with the following priority:
/// 1. `.node-version` file (highest)
/// 2. `devEngines.runtime` in package.json
/// 3. `engines.node` in package.json
/// 4. `.nvmrc` file
///
/// If no version source is found, uses the latest installed version from cache,
/// or falls back to the latest LTS version from the network.
///
/// When the resolved version from the highest priority source does NOT satisfy
/// constraints from lower priority sources, a warning is emitted.
///
/// The selection and its `devEngines.runtime` rules are those of
/// [`select_project_node_version`].
///
/// # Arguments
/// * `project_path` - The path to the project directory
///
/// # Returns
/// A `JsRuntime` instance with the installation path
///
/// # Errors
/// Returns an error if the project's own package.json does not parse, if
/// version selection fails (see [`select_project_node_version`]), or if
/// download/extraction fails.
///
/// # Note
/// Currently only supports Node.js runtime.
pub async fn download_runtime_for_project(project_path: &AbsolutePath) -> Result<JsRuntime, Error> {
    let provider = NodeProvider::new();

    // A parse error in the project's own package.json fails. The walk skips a
    // manifest that does not parse, so check this one explicitly.
    read_package_json(&project_path.join("package.json")).await?;

    // Select the version, walking up to inherit from ancestors
    let selected = select_project_node_version(project_path, true).await?;
    let version_req = selected.as_ref().map_or("", |selected| selected.version.as_str());

    tracing::debug!(
        "Selected version source: {:?}, version_req: {version_req:?}",
        selected.as_ref().map(|selected| selected.source)
    );

    // Resolve version (if range/partial → exact)
    let version = resolve_version_for_project(version_req, &provider).await?;

    // Check compatibility with lower priority sources
    if let Some(selected) = &selected {
        check_version_compatibility(&version, selected);
    }

    tracing::info!("Resolved Node.js version: {version}");
    let runtime = download_runtime(JsRuntimeType::Node, &version).await?;

    Ok(runtime)
}

/// Resolve version requirement to an exact version.
///
/// Returns the resolved exact version string.
async fn resolve_version_for_project(
    version_req: &str,
    provider: &NodeProvider,
) -> Result<Str, Error> {
    if version_req.is_empty() {
        // No source specified - fetch latest LTS from network
        tracing::debug!("No version source specified, fetching latest LTS from network");
        return provider.resolve_latest_version().await;
    }

    // Handle LTS aliases (lts/*, lts/iron, lts/-1)
    if NodeProvider::is_lts_alias(version_req) {
        tracing::debug!("Resolving LTS alias: {version_req}");
        return provider.resolve_lts_alias(version_req).await;
    }

    // Handle "latest" alias - resolves to absolute latest version (including non-LTS)
    if NodeProvider::is_latest_alias(version_req) {
        tracing::debug!("Resolving 'latest' alias");
        return provider.resolve_absolute_latest_version().await;
    }

    // Check if it's an exact version
    if NodeProvider::is_exact_version(version_req) {
        let normalized = version_req.strip_prefix('v').unwrap_or(version_req);
        tracing::debug!("Using exact version: {normalized}");
        return Ok(normalized.into());
    }

    Ok(provider.resolve_project_range(version_req).await?.0)
}

/// Check if the resolved version satisfies the lower-priority constraints of
/// the selected source. Emit warnings if incompatible.
fn check_version_compatibility(resolved_version: &str, selected: &ProjectNodeVersion) {
    let Ok(parsed) = Version::parse(resolved_version) else {
        return; // Can't check compatibility without a valid version
    };

    for (constraint, constraint_source) in [
        (&selected.engines_node, "engines.node"),
        (&selected.dev_engines_runtime, "devEngines.runtime"),
    ] {
        if let Some(constraint) = constraint {
            check_constraint(
                &parsed,
                constraint,
                constraint_source,
                resolved_version,
                selected.source,
            );
        }
    }
}

/// Check if a version satisfies a constraint and warn if not.
fn check_constraint(
    version: &Version,
    constraint: &str,
    constraint_source: &str,
    resolved_version: &str,
    source: VersionSource,
) {
    match Range::parse(constraint) {
        Ok(range) => {
            if !range.satisfies(version) {
                // Warnings go to stderr: shims must keep the wrapped
                // tool's stdout parseable.
                eprintln!(
                    "warning: Node.js version {resolved_version} (from {source}) does not \
                     satisfy {constraint_source} constraint '{constraint}'"
                );
            }
        }
        Err(e) => {
            tracing::debug!("Failed to parse {constraint_source} constraint '{constraint}': {e}");
        }
    }
}

/// Check if a version string is valid (exact version, range, or LTS alias).
/// Trims whitespace before checking. Does not print warnings.
#[must_use]
fn is_valid_version(version: &str) -> bool {
    let trimmed = version.trim();

    // Accept version aliases (lts/*, lts/iron, lts/-1, latest)
    NodeProvider::is_version_alias(trimmed) || is_valid_semver_version(trimmed)
}

/// Check if a version string is a semver exact version or range, the only
/// syntax that `devEngines.runtime.version` allows. Unlike [`is_valid_version`],
/// rejects Node.js aliases such as `lts/*`, `lts/iron`, and `latest`.
/// Trims whitespace before checking. Does not print warnings.
#[must_use]
fn is_valid_semver_version(version: &str) -> bool {
    let trimmed = version.trim();

    if trimmed.is_empty() {
        return false;
    }

    // Try parsing as exact version (strip 'v' prefix for exact version check)
    let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
    if Version::parse(without_v).is_ok() {
        return true;
    }

    // Try parsing as range
    Range::parse(trimmed).is_ok()
}

/// Validate a `devEngines.runtime` node version read from the manifest at `path`.
///
/// The devEngines spec allows only semver versions and ranges, so Node.js
/// aliases such as `lts`, `lts/*`, `lts/iron`, and `latest` are invalid here,
/// unlike in `.node-version` and `.nvmrc`. An invalid version follows the
/// entry's effective `onFail`, as in npm: `ignore` skips the entry, `warn`
/// skips it with a warning (printed only when `warn` is true), and `error`
/// and `download` fail, because no version is available to download.
fn validate_dev_engines_runtime_version(
    version: &str,
    on_fail: OnFail,
    path: &AbsolutePath,
    warn: bool,
) -> Result<Option<Str>, Error> {
    let trimmed = version.trim();
    if is_valid_semver_version(trimmed) {
        return Ok(Some(trimmed.into()));
    }

    match on_fail {
        OnFail::Ignore => Ok(None),
        OnFail::Warn => {
            if warn {
                vp_shared::output::warn(&format!(
                    "devEngines.runtime.version \"{trimmed}\" in {} is not a valid semver \
                     range (see devEngines spec), ignoring",
                    path.as_path().display()
                ));
            }
            Ok(None)
        }
        OnFail::Error | OnFail::Download => Err(Error::InvalidDevEnginesRuntimeVersion {
            version: trimmed.into(),
            path: path.into(),
        }),
    }
}

/// Validate a version from a source that accepts Node.js aliases
/// (`.node-version`, `engines.node`, `.nvmrc`): an exact version, a range, or
/// an alias. Returns the trimmed version. An invalid value returns `None`,
/// with the [`normalize_version`] warning when `warn` is true.
#[must_use]
fn validate_version(version: &Str, source: &str, warn: bool) -> Option<Str> {
    if warn {
        return normalize_version(version, source);
    }
    let trimmed = version.trim();
    is_valid_version(trimmed).then(|| trimmed.into())
}

/// Normalize and validate a version string as semver (exact version or range) or LTS alias.
/// Trims whitespace and returns the normalized version, or None with a warning if invalid.
#[must_use]
fn normalize_version(version: &Str, source: &str) -> Option<Str> {
    let trimmed: Str = version.trim().into();

    if is_valid_version(&trimmed) {
        return Some(trimmed);
    }

    // Invalid version — print warning (only if non-empty, empty is just "not specified")
    if !trimmed.is_empty() {
        eprintln!("warning: invalid version '{version}' in {source}, ignoring");
    }
    None
}

/// Read package.json contents.
async fn read_package_json(
    package_json_path: &AbsolutePathBuf,
) -> Result<Option<PackageJson>, Error> {
    if !tokio::fs::try_exists(package_json_path).await.unwrap_or(false) {
        tracing::debug!("package.json not found at {:?}", package_json_path);
        return Ok(None);
    }

    let content = tokio::fs::read_to_string(package_json_path).await?;
    let pkg: PackageJson =
        serde_json::from_str(&content).map_err(|e| Error::PackageJsonParseFailed {
            path: package_json_path.as_absolute_path().into(),
            reason: vt_str::format!("{e}"),
        })?;
    Ok(Some(pkg))
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use vp_shared::env_vars;

    use super::*;
    use crate::provider::{ArchiveFormat, DownloadInfo};

    /// A fixed version index, so resolved versions don't move with new Node.js releases.
    #[cfg(not(target_os = "android"))]
    const NODE_INDEX: &str = r#"[
        {"version": "v25.1.0", "lts": false},
        {"version": "v24.11.0", "lts": "Krypton"},
        {"version": "v22.21.0", "lts": "Jod"},
        {"version": "v20.19.0", "lts": "Iron"},
        {"version": "v20.18.1", "lts": "Iron"},
        {"version": "v20.18.0", "lts": "Iron"}
    ]"#;

    /// Run `test` on an empty project dir with an empty `VP_HOME`, against a local
    /// mirror serving [`NODE_INDEX`] and a mock archive for every listed version.
    /// `downloads` lists each expected archive download; repeat a version to expect it twice.
    #[cfg(not(target_os = "android"))]
    async fn with_mock_mirror<Fut: Future<Output = ()>>(
        downloads: &[&str],
        test: impl FnOnce(AbsolutePathBuf) -> Fut,
    ) {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha256};

        use crate::providers::NodeVersionEntry;

        let vp_home = TempDir::new().unwrap();
        let project = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                // The mirror publishes no signature, and probing for one retries with backoff.
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                server
                    .mock_async(|when, then| {
                        when.method(GET).path("/index.json");
                        then.status(200).body(NODE_INDEX);
                    })
                    .await;
                let entries: Vec<NodeVersionEntry> = serde_json::from_str(NODE_INDEX).unwrap();
                let mut archives = Vec::new();
                for entry in &entries {
                    let version = entry.version.trim_start_matches('v');
                    let info = NodeProvider::new()
                        .get_download_info(version, Platform::current())
                        .unwrap();
                    let archive = mock_runtime_archive(&info);
                    let hash = hex::encode(Sha256::digest(&archive));
                    server
                        .mock_async(|when, then| {
                            when.method(GET).path(format!("/v{version}/SHASUMS256.txt"));
                            then.status(200).body(format!("{hash}  {}\n", info.archive_filename));
                        })
                        .await;
                    let download = server
                        .mock_async(|when, then| {
                            when.method(GET).path(format!("/v{version}/{}", info.archive_filename));
                            then.status(200).body(archive);
                        })
                        .await;
                    archives.push((version, download));
                }

                test(AbsolutePathBuf::new(project.path().to_path_buf()).unwrap()).await;

                for (version, download) in archives {
                    let expected = downloads.iter().filter(|v| **v == version).count();
                    download.assert_hits_async(expected).await;
                }
            },
        )
        .await;
    }

    #[test]
    fn test_js_runtime_type_display() {
        assert_eq!(JsRuntimeType::Node.to_string(), "node");
    }

    #[test]
    fn test_js_runtime_from_system() {
        let binary_path = AbsolutePathBuf::new(std::path::PathBuf::from(if cfg!(windows) {
            "C:\\Program Files\\nodejs\\node.exe"
        } else {
            "/usr/local/bin/node"
        }))
        .unwrap();

        let runtime = JsRuntime::from_system(JsRuntimeType::Node, binary_path.clone());

        assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
        assert_eq!(runtime.version(), "system");
        assert!(runtime.is_system());
        assert_eq!(runtime.get_binary_path(), binary_path);

        // bin prefix should be the directory containing the binary
        let expected_bin_prefix = binary_path.parent().unwrap().to_absolute_path_buf();
        assert_eq!(runtime.get_bin_prefix(), expected_bin_prefix);
    }

    #[test]
    fn test_binary_only_dir_links_the_binary_without_bundled_tools() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, vp_home.path().as_os_str())], |_| {
            let runtime = JsRuntime::managed(JsRuntimeType::Node, "24.22.1");
            assert!(!runtime.is_system());
            let binary = runtime.get_binary_path();
            std::fs::create_dir_all(runtime.get_bin_prefix()).unwrap();
            std::fs::write(&binary, "node").unwrap();
            std::fs::write(runtime.get_bin_prefix().join("npm"), "npm").unwrap();

            let dir = runtime.create_binary_only_dir().unwrap();
            // A second command reuses the link.
            assert_eq!(runtime.create_binary_only_dir().unwrap(), dir);
            let entries: Vec<_> =
                std::fs::read_dir(&dir).unwrap().map(|entry| entry.unwrap().file_name()).collect();
            assert_eq!(entries, [binary.as_path().file_name().unwrap()]);
            let link = dir.join(entries[0].to_str().unwrap());
            assert_eq!(std::fs::read_to_string(&link).unwrap(), "node");

            assert_eq!(resolve_binary_only_link(JsRuntimeType::Node, link), binary);
            assert_eq!(resolve_binary_only_link(JsRuntimeType::Node, binary.clone()), binary);
        });
    }

    #[test]
    fn test_binary_only_dir_fails_when_it_cannot_be_created() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, vp_home.path().as_os_str())], |_| {
            let runtime = JsRuntime::managed(JsRuntimeType::Node, "24.22.1");
            std::fs::create_dir_all(&runtime.install_dir).unwrap();
            std::fs::write(runtime.install_dir.join(BINARY_ONLY_DIR), "").unwrap();
            assert!(runtime.create_binary_only_dir().is_err());
        });
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_dev_engines() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create package.json with devEngines.runtime
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"^20.18.0"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            // The highest LTS release satisfying the range
            assert_eq!(runtime.version(), "20.19.0");

            // Verify the binary exists
            assert!(tokio::fs::try_exists(runtime.get_binary_path()).await.unwrap());
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_multiple_runtimes() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create package.json with array of runtimes
            let package_json = r#"{
            "devEngines": {
                "runtime": [
                    {"name": "deno", "version": "^2.0.0"},
                    {"name": "node", "version": "^20.18.0"}
                ]
            }
        }"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            // Should use node runtime (deno is not supported yet)
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "20.19.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_no_dev_engines() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create package.json without devEngines (minified, will use default 2-space indent)
            let package_json = r#"{"name": "test-project"}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            // Should download the latest LTS
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "24.11.0");

            // Should NOT write .node-version
            assert!(!tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap());

            // package.json should remain unchanged
            let pkg_content =
                tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            assert_eq!(pkg_content, package_json);
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_does_not_write_back_when_no_version() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create package.json with runtime but no version
            let package_json = r#"{
  "name": "test-project",
  "devEngines": {
    "runtime": {
      "name": "node"
    }
  }
}
"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "24.11.0");

            // .node-version should NOT be written (auto-write was removed)
            assert!(
                !tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap(),
                ".node-version should not be auto-created"
            );

            // package.json should remain unchanged
            let pkg_content =
                tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            assert_eq!(pkg_content, package_json);
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_does_not_write_back_when_version_specified() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create package.json with version range
            let package_json = r#"{
  "name": "test-project",
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "^20.18.0"
    }
  }
}
"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");

            // Should NOT write .node-version since a version was specified
            assert!(!tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap());

            // package.json should remain unchanged
            let pkg_content =
                tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            assert_eq!(pkg_content, package_json);
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_v_prefix_exact_version() {
        with_mock_mirror(&["20.18.0"], |temp_path| async move {
            // Create package.json with exact version including 'v' prefix
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"v20.18.0"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            // Version should be normalized (without 'v' prefix)
            assert_eq!(runtime.version(), "20.18.0");

            // Verify the binary exists
            assert!(tokio::fs::try_exists(runtime.get_binary_path()).await.unwrap());
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_no_package_json() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // No package.json file
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            // Should download the latest LTS
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "24.11.0");

            // Should NOT write .node-version
            assert!(
                !tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap(),
                ".node-version should not be auto-created"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn test_read_package_json_invalid_json_names_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Write invalid package.json file
        let package_json_path = temp_path.join("package.json");
        tokio::fs::write(&package_json_path, "not-json").await.unwrap();

        let error = read_package_json(&package_json_path).await.unwrap_err();

        // Should be the dedicated package.json error variant
        assert!(
            matches!(error, Error::PackageJsonParseFailed { .. }),
            "unexpected error: {error:?}"
        );

        // Should name the file, line & column that failed to parse
        assert_eq!(
            error.to_string(),
            format!(
                "Failed to parse {}: expected ident at line 1 column 2",
                package_json_path.as_absolute_path()
            )
        );
    }

    #[tokio::test]
    async fn test_download_runtime_for_project_invalid_package_json() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, vp_home.path().as_os_str())],
            |_| async {
                let temp_dir = TempDir::new().unwrap();
                let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

                // Write invalid package.json file
                tokio::fs::write(temp_path.join("package.json"), "not-json").await.unwrap();

                // Write sibling .node-version to trigger proceeding to package.json re-read
                tokio::fs::write(temp_path.join(".node-version"), "22.18.0\n").await.unwrap();

                let error = download_runtime_for_project(&temp_path).await.unwrap_err();

                // Should fail on the package.json re-read
                assert!(
                    matches!(error, Error::PackageJsonParseFailed { .. }),
                    "unexpected error: {error:?}"
                );

                // Should name the file, line & column that failed to parse
                let package_json_path = temp_path.join("package.json");
                assert_eq!(
                    error.to_string(),
                    format!(
                        "Failed to parse {}: expected ident at line 1 column 2",
                        package_json_path.as_absolute_path()
                    )
                );
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_inherits_parent_node_version() {
        with_mock_mirror(&["20.18.0"], |temp_path| async move {
            // Write .node-version in root (simulating monorepo root)
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            // Create a sub-package directory with a minimal package.json (no engines/devEngines)
            let subdir = temp_path.join("packages").join("foo");
            tokio::fs::create_dir_all(&subdir).await.unwrap();
            tokio::fs::write(subdir.join("package.json"), r#"{"name": "foo"}"#).await.unwrap();

            let runtime = download_runtime_for_project(&subdir).await.unwrap();

            // Should inherit version from parent's .node-version
            assert_eq!(runtime.version(), "20.18.0");

            // Should NOT write .node-version in the sub-package
            assert!(
                !tokio::fs::try_exists(subdir.join(".node-version")).await.unwrap(),
                ".node-version should not be written in sub-package when parent already has one"
            );
        })
        .await;
    }

    /// Downloads a real Node.js release: only the published archive proves that its
    /// signed checksums, top-level directory, and binary path match what the provider expects.
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_node_integration() {
        // Share immutable runtime installs with the global CLI integration tests.
        let vp_home = std::env::temp_dir().join("vp-node-runtime-tests-vp-home");
        std::fs::create_dir_all(&vp_home).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, vp_home.as_os_str())],
            |_| async {
                let version = "20.20.2";

                let runtime = download_runtime(JsRuntimeType::Node, version).await.unwrap();

                assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
                assert_eq!(runtime.version(), version);

                // Verify the binary exists
                let binary_path = runtime.get_binary_path();
                assert!(tokio::fs::try_exists(&binary_path).await.unwrap());

                // Verify binary is executable by checking version
                let output = tokio::process::Command::new(binary_path.as_path())
                    .arg("--version")
                    .output()
                    .await
                    .unwrap();

                assert!(output.status.success());
                let version_output = String::from_utf8_lossy(&output.stdout);
                assert!(version_output.contains(version));
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_node_cache_reuse() {
        // One expected download: the second call must be served from the cache
        with_mock_mirror(&["20.18.0"], |_| async {
            let runtime1 = download_runtime(JsRuntimeType::Node, "20.18.0").await.unwrap();
            let runtime2 = download_runtime(JsRuntimeType::Node, "20.18.0").await.unwrap();

            // Should return same install directory
            assert_eq!(runtime1.install_dir, runtime2.install_dir);
        })
        .await;
    }

    /// Test that incomplete installations are cleaned up and re-downloaded
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_incomplete_installation_cleanup() {
        with_mock_mirror(&["20.18.0", "20.18.0"], |_| async {
            let runtime = download_runtime(JsRuntimeType::Node, "20.18.0").await.unwrap();

            // Simulate an incomplete installation by removing the binary but keeping the directory
            tokio::fs::remove_file(runtime.get_binary_path()).await.unwrap();
            assert!(tokio::fs::try_exists(&runtime.install_dir).await.unwrap());

            // Now download again - it should detect the incomplete installation and re-download
            let runtime2 = download_runtime(JsRuntimeType::Node, "20.18.0").await.unwrap();
            assert_eq!(runtime2.install_dir, runtime.install_dir);
            assert_eq!(
                tokio::fs::read(runtime2.get_binary_path()).await.unwrap(),
                b"mock node binary"
            );
        })
        .await;
    }

    /// A killed install leaves its staging dir behind, so the next install must
    /// resume that partial archive and then remove the staging dir.
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_interrupted_download_resumes_from_staging() {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha256};

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                let version = "20.17.0";
                let info =
                    NodeProvider::new().get_download_info(version, Platform::current()).unwrap();
                let archive = mock_runtime_archive(&info);
                let hash = hex::encode(Sha256::digest(&archive));
                server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v{version}/SHASUMS256.txt"));
                        then.status(200).body(format!("{hash}  {}\n", info.archive_filename));
                    })
                    .await;

                let node_dir = crate::cache::get_cache_dir().unwrap().join("node");
                let staging = node_dir.join(format!(".{version}.staging"));
                let split_at = archive.len() / 2;
                tokio::fs::create_dir_all(&staging).await.unwrap();
                tokio::fs::write(staging.join(&info.archive_filename), &archive[..split_at])
                    .await
                    .unwrap();

                let archive_path = format!("/v{version}/{}", info.archive_filename);
                let resumed = server
                    .mock_async(|when, then| {
                        when.method(GET)
                            .path(&archive_path)
                            .header("range", format!("bytes={split_at}-"));
                        then.status(206)
                            .header(
                                "content-range",
                                format!("bytes {split_at}-{}/{}", archive.len() - 1, archive.len()),
                            )
                            .body(&archive[split_at..]);
                    })
                    .await;
                let restarted = server
                    .mock_async(|when, then| {
                        when.method(GET).path(&archive_path);
                        then.status(200).body(&archive);
                    })
                    .await;

                let runtime = download_runtime(JsRuntimeType::Node, version).await.unwrap();

                assert_eq!(
                    tokio::fs::read(runtime.get_binary_path()).await.unwrap(),
                    b"mock node binary"
                );
                assert!(!tokio::fs::try_exists(&staging).await.unwrap());
                resumed.assert_hits_async(1).await;
                restarted.assert_hits_async(0).await;
            },
        )
        .await;
    }

    /// Shared setup for tests that stage an archive before installing 20.17.0.
    #[cfg(not(target_os = "android"))]
    async fn mock_staged_install(
        server: &httpmock::MockServer,
        staged: impl FnOnce(&[u8]) -> Vec<u8>,
    ) -> (AbsolutePathBuf, crate::provider::DownloadInfo, Vec<u8>) {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha256};

        let info = NodeProvider::new().get_download_info("20.17.0", Platform::current()).unwrap();
        let archive = mock_runtime_archive(&info);
        let hash = hex::encode(Sha256::digest(&archive));
        server
            .mock_async(|when, then| {
                when.method(GET).path("/v20.17.0/SHASUMS256.txt");
                then.status(200).body(format!("{hash}  {}\n", info.archive_filename));
            })
            .await;
        let staging = crate::cache::get_cache_dir().unwrap().join("node").join(".20.17.0.staging");
        tokio::fs::create_dir_all(&staging).await.unwrap();
        tokio::fs::write(staging.join(&info.archive_filename), staged(&archive)).await.unwrap();
        (staging, info, archive)
    }

    /// An attempt killed during extraction leaves a complete archive, which the
    /// next attempt must install without downloading it again.
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_verified_staged_archive_is_not_downloaded_again() {
        use httpmock::prelude::*;

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                let (staging, info, _) = mock_staged_install(&server, <[u8]>::to_vec).await;
                let archive_requests = server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v20.17.0/{}", info.archive_filename));
                        then.status(500);
                    })
                    .await;

                let runtime = download_runtime(JsRuntimeType::Node, "20.17.0").await.unwrap();

                assert_eq!(
                    tokio::fs::read(runtime.get_binary_path()).await.unwrap(),
                    b"mock node binary"
                );
                archive_requests.assert_hits_async(0).await;
                assert!(!tokio::fs::try_exists(&staging).await.unwrap());
            },
        )
        .await;
    }

    /// A mirror that stays busy fails the install but keeps the partial archive
    /// for the next attempt, instead of restarting the download from zero.
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_busy_mirror_keeps_the_partial_archive() {
        use httpmock::prelude::*;

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                let (staging, info, archive) =
                    mock_staged_install(&server, |archive| archive[..archive.len() / 2].to_vec())
                        .await;
                let archive_path = format!("/v20.17.0/{}", info.archive_filename);
                let ranged = server
                    .mock_async(|when, then| {
                        when.method(GET)
                            .path(&archive_path)
                            .header("range", format!("bytes={}-", archive.len() / 2));
                        then.status(503);
                    })
                    .await;
                let restarted = server
                    .mock_async(|when, then| {
                        when.method(GET).path(&archive_path);
                        then.status(200).body(&archive);
                    })
                    .await;

                let result = download_runtime(JsRuntimeType::Node, "20.17.0").await;

                assert!(matches!(result, Err(Error::DownloadFailed { .. })), "{result:?}");
                assert!(ranged.hits_async().await > 1, "the busy mirror is retried");
                restarted.assert_hits_async(0).await;
                assert_eq!(
                    tokio::fs::read(staging.join(&info.archive_filename)).await.unwrap(),
                    archive[..archive.len() / 2]
                );
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_failed_verification_removes_staging() {
        use httpmock::prelude::*;

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                let version = "20.17.0";
                let info =
                    NodeProvider::new().get_download_info(version, Platform::current()).unwrap();
                let archive = mock_runtime_archive(&info);
                server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v{version}/SHASUMS256.txt"));
                        then.status(200).body(format!(
                            "{}  {}\n",
                            "0".repeat(64),
                            info.archive_filename
                        ));
                    })
                    .await;
                server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v{version}/{}", info.archive_filename));
                        then.status(200).body(&archive);
                    })
                    .await;

                let result = download_runtime(JsRuntimeType::Node, version).await;

                assert!(matches!(result, Err(Error::HashMismatch { .. })), "{result:?}");
                let staging =
                    crate::cache::get_cache_dir().unwrap().join("node").join(".20.17.0.staging");
                assert!(!tokio::fs::try_exists(&staging).await.unwrap());
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_failed_publish_removes_staging() {
        with_mock_mirror(&["20.18.0"], |_| async {
            // A file where the install dir belongs makes publishing fail.
            let node_dir = crate::cache::get_cache_dir().unwrap().join("node");
            tokio::fs::create_dir_all(&node_dir).await.unwrap();
            tokio::fs::write(node_dir.join("20.18.0"), b"not a directory").await.unwrap();

            assert!(download_runtime(JsRuntimeType::Node, "20.18.0").await.is_err());
            assert!(!tokio::fs::try_exists(node_dir.join(".20.18.0.staging")).await.unwrap());
        })
        .await;
    }

    #[tokio::test]
    async fn test_remove_abandoned_downloads() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, vp_home.path().as_os_str())],
            |_| async {
                let cache_dir = crate::cache::get_cache_dir().unwrap();
                let node_dir = cache_dir.join("node");
                let legacy = cache_dir.join(".tmpAbC123");
                let legacy_in_progress = cache_dir.join(".tmpDeF456");
                let legacy_unknown = cache_dir.join(".tmpGhI789");
                let legacy_prerelease = cache_dir.join(".tmpJkL012");
                let abandoned = node_dir.join(".20.0.0.staging");
                let in_progress = node_dir.join(".22.0.0.staging");
                let installed = node_dir.join("20.0.0");
                // `legacy` and `abandoned` need different versions. A child process that a
                // parallel test started can keep a version lock after the first removal,
                // and the cleanup skips a locked version.
                for (dir, file) in [
                    (&legacy, "node-v18.0.0-linux-x64.tar.gz"),
                    (&legacy_in_progress, "node-v22.0.0-linux-x64.tar.gz"),
                    (&legacy_unknown, "partial"),
                    (&legacy_prerelease, "node-v27.0.0-alpha.0-linux-x64.tar.gz"),
                    (&abandoned, "node-v20.0.0-linux-x64.tar.gz"),
                    (&in_progress, "node-v22.0.0-linux-x64.tar.gz"),
                    (&installed, "node"),
                ] {
                    tokio::fs::create_dir_all(dir).await.unwrap();
                    tokio::fs::write(dir.join(file), b"partial").await.unwrap();
                }

                let _lock = lock_installation(&node_dir.join("22.0.0"), "22.0.0").await.unwrap();
                let _prerelease_lock =
                    lock_installation(&node_dir.join("27.0.0-alpha.0"), "27.0.0-alpha.0")
                        .await
                        .unwrap();
                assert_eq!(crate::remove_abandoned_downloads().await.unwrap(), 2);

                assert!(!tokio::fs::try_exists(&legacy).await.unwrap());
                assert!(!tokio::fs::try_exists(&abandoned).await.unwrap());
                for kept in [
                    &legacy_in_progress,
                    &legacy_unknown,
                    &legacy_prerelease,
                    &in_progress,
                    &installed,
                ] {
                    assert!(tokio::fs::try_exists(kept).await.unwrap(), "{kept:?} was removed");
                }
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    fn mock_runtime_archive(info: &crate::provider::DownloadInfo) -> Vec<u8> {
        use std::io::{Cursor, Write};

        use crate::provider::ArchiveFormat;

        let binary = NodeProvider::new().binary_relative_path(Platform::current());
        let path = format!("{}/{binary}", info.extracted_dir_name);
        let contents = b"mock node binary";
        match info.archive_format {
            ArchiveFormat::TarGz => {
                let encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                let mut archive = tar::Builder::new(encoder);
                let mut header = tar::Header::new_gnu();
                header.set_size(contents.len() as u64);
                header.set_mode(0o755);
                header.set_cksum();
                archive.append_data(&mut header, path, contents.as_slice()).unwrap();
                archive.into_inner().unwrap().finish().unwrap()
            }
            ArchiveFormat::Zip => {
                let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
                archive.start_file(path, zip::write::SimpleFileOptions::default()).unwrap();
                archive.write_all(contents).unwrap();
                archive.finish().unwrap().into_inner()
            }
        }
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_concurrent_downloads() {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha256};

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
            ],
            |_| async {
                let version = "20.17.0";
                let info =
                    NodeProvider::new().get_download_info(version, Platform::current()).unwrap();
                let archive = mock_runtime_archive(&info);
                let hash = hex::encode(Sha256::digest(&archive));
                let checksums = server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v{version}/SHASUMS256.txt"));
                        then.status(200).body(format!("{hash}  {}\n", info.archive_filename));
                    })
                    .await;
                let download = server
                    .mock_async(|when, then| {
                        when.method(GET).path(format!("/v{version}/{}", info.archive_filename));
                        // Keep the first download in flight while the other callers start.
                        then.status(200).delay(Duration::from_millis(100)).body(archive);
                    })
                    .await;

                let results = tokio::time::timeout(
                    Duration::from_secs(10),
                    futures_util::future::join_all(
                        (0..8).map(|_| download_runtime(JsRuntimeType::Node, version)),
                    ),
                )
                .await
                .unwrap();
                let expected_dir =
                    crate::cache::get_cache_dir().unwrap().join("node").join(version);
                for result in results {
                    let runtime = result.unwrap();
                    assert_eq!(runtime.install_dir, expected_dir);
                    assert_eq!(
                        tokio::fs::read(runtime.get_binary_path()).await.unwrap(),
                        b"mock node binary"
                    );
                }
                checksums.assert_hits_async(1).await;
                download.assert_hits_async(1).await;
            },
        )
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_failed_download_releases_installation_lock() {
        use httpmock::prelude::*;

        let vp_home = TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        let checksums = server
            .mock_async(|when, then| {
                when.method(GET).path("/v20.17.0/SHASUMS256.txt");
                then.status(200).body("");
            })
            .await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
                // Probing for the missing signature retries with backoff, eating into the timeout.
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, std::ffi::OsStr::new("1")),
            ],
            |_| async {
                for _ in 0..2 {
                    let result = tokio::time::timeout(
                        Duration::from_secs(10),
                        download_runtime(JsRuntimeType::Node, "20.17.0"),
                    )
                    .await
                    .unwrap();
                    assert!(matches!(result, Err(Error::HashNotFound { .. })));
                }
                checksums.assert_hits_async(2).await;
                let staging =
                    crate::cache::get_cache_dir().unwrap().join("node").join(".20.17.0.staging");
                assert!(!tokio::fs::try_exists(&staging).await.unwrap());
            },
        )
        .await;
    }

    // ==========================================
    // Multi-source version reading tests
    // ==========================================

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_node_version_file_takes_priority() {
        with_mock_mirror(&["20.18.0"], |temp_path| async move {
            // Create .node-version with exact version
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            // Create package.json with engines.node (should be ignored)
            let package_json = r#"{"engines":{"node":">=22.0.0"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.18.0");

            // Should NOT write back since .node-version had exact version
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "20.18.0\n");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_dev_engines_takes_priority_over_engines_node() {
        with_mock_mirror(&["22.21.0"], |temp_path| async move {
            // Create package.json with both engines.node and devEngines.runtime
            let package_json = r#"{
  "engines": {"node": "^20.18.0"},
  "devEngines": {"runtime": {"name": "node", "version": "^22.0.0"}}
}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            // devEngines.runtime is the dev-environment requirement and wins over the
            // consumer-facing engines.node range (rfcs/dev-engines.md)
            assert_eq!(runtime.version(), "22.21.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_only_engines_node_source() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create package.json with only engines.node
            let package_json = r#"{"engines":{"node":"^20.18.0"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");

            // Should NOT write .node-version since a version was specified
            assert!(!tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap());
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_node_version_file_partial_version() {
        with_mock_mirror(&["20.18.1"], |temp_path| async move {
            // Create .node-version with partial version (two parts)
            tokio::fs::write(temp_path.join(".node-version"), "20.18\n").await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            // Should resolve to the highest 20.18.x release
            assert_eq!(runtime.version(), "20.18.1");

            // Should NOT write back - .node-version already has a version specified
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "20.18\n");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_node_version_file_single_part_version() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create .node-version with single-part version
            tokio::fs::write(temp_path.join(".node-version"), "20\n").await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            // Should resolve to the highest 20.x.x release
            assert_eq!(runtime.version(), "20.19.0");

            // Should NOT write back - .node-version already has a version specified
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "20\n");
        })
        .await;
    }

    #[test]
    fn test_version_source_display() {
        assert_eq!(VersionSource::NodeVersionFile.to_string(), ".node-version");
        assert_eq!(VersionSource::EnginesNode.to_string(), "engines.node");
        assert_eq!(VersionSource::DevEnginesRuntime.to_string(), "devEngines.runtime");
        assert_eq!(VersionSource::NvmrcFile.to_string(), ".nvmrc");
    }

    // ==========================================
    // Invalid version validation tests
    // ==========================================

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_node_version_file_is_ignored() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create .node-version with invalid version
            tokio::fs::write(temp_path.join(".node-version"), "invalid\n").await.unwrap();

            // Create package.json without any version
            let package_json = r#"{"name": "test-project"}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // Should fall through to fetch latest LTS since .node-version is invalid
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "24.11.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_engines_node_is_ignored() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create package.json with invalid engines.node
            let package_json = r#"{"engines":{"node":"invalid"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // Should fall through to fetch latest LTS since engines.node is invalid
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "24.11.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_dev_engines_runtime_with_ignore_falls_through() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create package.json with invalid devEngines.runtime version
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"invalid","onFail":"ignore"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // Should fall through to fetch latest LTS since devEngines.runtime is invalid
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            assert_eq!(runtime.version(), "24.11.0");
        })
        .await;
    }

    // npm and pnpm reject Node.js aliases in devEngines.runtime.version, and
    // npm treats onFail "download" like "error" for an invalid version
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_dev_engines_runtime_fails_for_error_and_download() {
        with_mock_mirror(&[], |temp_path| async move {
            for version in ["invalid", "lts", "lts/*", "lts/iron", "lts/-1", "latest"] {
                for on_fail in [None, Some("error"), Some("download")] {
                    let mut entry = serde_json::json!({ "name": "node", "version": version });
                    if let Some(on_fail) = on_fail {
                        entry["onFail"] = on_fail.into();
                    }
                    let package_json = serde_json::json!({ "devEngines": { "runtime": entry } });
                    tokio::fs::write(temp_path.join("package.json"), package_json.to_string())
                        .await
                        .unwrap();

                    let error = download_runtime_for_project(&temp_path).await.unwrap_err();
                    assert!(
                        matches!(
                            &error,
                            Error::InvalidDevEnginesRuntimeVersion { version: v, .. } if v == version
                        ),
                        "{version} with onFail {on_fail:?}: {error}"
                    );
                    assert!(error.to_string().contains("package.json"), "{error}");
                }
            }
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_dev_engines_runtime_alias_with_warn_falls_through_to_engines_node() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            let package_json = r#"{
  "devEngines": {"runtime": {"name": "node", "version": "lts/*", "onFail": "warn"}},
  "engines": {"node": "^20.18.0"}
}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // The alias is not resolved: engines.node selects the version
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_parent_dev_engines_runtime_alias_falls_through_to_parent_engines_node() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            let child = temp_path.join("child");
            tokio::fs::create_dir(&child).await.unwrap();
            let package_json = r#"{
  "devEngines": {"runtime": {"name": "node", "version": "lts/*", "onFail": "warn"}},
  "engines": {"node": "^20.18.0"}
}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();
            tokio::fs::write(temp_path.join(".nvmrc"), "22.21.0\n").await.unwrap();

            // The fallback uses the directory of the skipped entry, not the child,
            // so engines.node wins over the lower-priority .nvmrc
            let runtime = download_runtime_for_project(&child).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_parent_node_version_ignores_unparsable_parent_package_json() {
        with_mock_mirror(&["20.18.0"], |temp_path| async move {
            let child = temp_path.join("child");
            tokio::fs::create_dir(&child).await.unwrap();
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();
            tokio::fs::write(temp_path.join("package.json"), "not-json").await.unwrap();
            tokio::fs::write(child.join("package.json"), r#"{"name":"child"}"#).await.unwrap();

            // resolve_node_version skips the ancestor manifest that does not parse,
            // so it must not block the valid inherited pin here
            let runtime = download_runtime_for_project(&child).await.unwrap();
            assert_eq!(runtime.version(), "20.18.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_node_version_file_falls_through_to_dev_engines_alias_error() {
        with_mock_mirror(&[], |temp_path| async move {
            tokio::fs::write(temp_path.join(".node-version"), "invalid\n").await.unwrap();
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"lts/*"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // devEngines.runtime would select the version, so its default onFail applies
            let error = download_runtime_for_project(&temp_path).await.unwrap_err();
            assert!(matches!(error, Error::InvalidDevEnginesRuntimeVersion { .. }), "{error}");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_node_version_file_skips_invalid_dev_engines_constraint() {
        with_mock_mirror(&["20.18.0"], |temp_path| async move {
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"lts/*"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // .node-version selects the version; the invalid constraint only warns
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.18.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_node_version_file_falls_through_to_valid_engines() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create .node-version with invalid version
            tokio::fs::write(temp_path.join(".node-version"), "invalid\n").await.unwrap();

            // Create package.json with valid engines.node
            let package_json = r#"{"engines":{"node":"^20.18.0"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // Should use engines.node since .node-version is invalid
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_invalid_engines_falls_through_to_valid_dev_engines() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create package.json with invalid engines.node but valid devEngines.runtime
            let package_json = r#"{
  "engines": {"node": "invalid"},
  "devEngines": {"runtime": {"name": "node", "version": "^20.18.0"}}
}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // Should use devEngines.runtime since engines.node is invalid
            let runtime = download_runtime_for_project(&temp_path).await.unwrap();
            assert_eq!(runtime.version(), "20.19.0");
        })
        .await;
    }

    #[test]
    fn test_normalize_version_exact() {
        let version = Str::from("20.18.0");
        assert_eq!(normalize_version(&version, "test"), Some(version.clone()));
    }

    #[test]
    fn test_normalize_version_with_v_prefix() {
        let version = Str::from("v20.18.0");
        assert_eq!(normalize_version(&version, "test"), Some(version.clone()));
    }

    #[test]
    fn test_normalize_version_range() {
        let version = Str::from("^20.18.0");
        assert_eq!(normalize_version(&version, "test"), Some(version.clone()));
    }

    #[test]
    fn test_normalize_version_partial() {
        // Partial versions like "20" or "20.18" should be valid as ranges
        let version = Str::from("20");
        assert_eq!(normalize_version(&version, "test"), Some(version.clone()));

        let version = Str::from("20.18");
        assert_eq!(normalize_version(&version, "test"), Some(version.clone()));
    }

    #[test]
    fn test_normalize_version_invalid() {
        let version = Str::from("invalid");
        assert_eq!(normalize_version(&version, "test"), None);

        let version = Str::from("not-a-version");
        assert_eq!(normalize_version(&version, "test"), None);
    }

    #[test]
    fn test_normalize_version_real_world_ranges() {
        // Test various real-world version range formats
        let valid_ranges = [
            ">=18",
            ">=18 <21",
            "^18.18.0",
            "~20.11.1",
            "18.x",
            "20.*",
            "18 || 20 || >=22",
            ">=16 <=20",
            ">=20.0.0-rc.0",
            "*",
        ];

        for range in valid_ranges {
            let version = Str::from(range);
            assert_eq!(
                normalize_version(&version, "test"),
                Some(version.clone()),
                "Expected '{range}' to be valid"
            );
        }
    }

    #[test]
    fn test_normalize_version_with_whitespace() {
        // Versions with leading/trailing whitespace are trimmed
        let version = Str::from("   20  ");
        assert_eq!(
            normalize_version(&version, "test"),
            Some(Str::from("20")),
            "Expected '   20  ' to be trimmed to '20'"
        );

        let version = Str::from("  v20.2.0   ");
        assert_eq!(
            normalize_version(&version, "test"),
            Some(Str::from("v20.2.0")),
            "Expected '  v20.2.0   ' to be trimmed to 'v20.2.0'"
        );
    }

    #[test]
    fn test_normalize_version_empty_or_whitespace_only() {
        let version = Str::from("");
        assert_eq!(normalize_version(&version, "test"), None);

        let version = Str::from("   ");
        assert_eq!(normalize_version(&version, "test"), None);
    }

    #[test]
    fn test_normalize_version_lts_aliases() {
        // LTS aliases should be accepted by normalize_version
        assert_eq!(normalize_version(&"lts/*".into(), ".node-version"), Some("lts/*".into()));
        assert_eq!(normalize_version(&"lts/iron".into(), ".node-version"), Some("lts/iron".into()));
        assert_eq!(normalize_version(&"lts/jod".into(), ".node-version"), Some("lts/jod".into()));
        assert_eq!(normalize_version(&"lts/-1".into(), ".node-version"), Some("lts/-1".into()));
        assert_eq!(normalize_version(&"lts/-2".into(), ".node-version"), Some("lts/-2".into()));
    }

    #[test]
    fn test_normalize_version_latest_alias() {
        // "latest" alias should be accepted by normalize_version (case-insensitive)
        assert_eq!(normalize_version(&"latest".into(), ".node-version"), Some("latest".into()));
        assert_eq!(normalize_version(&"Latest".into(), ".node-version"), Some("Latest".into()));
        assert_eq!(normalize_version(&"LATEST".into(), ".node-version"), Some("LATEST".into()));
    }

    #[test]
    fn test_is_valid_semver_version_rejects_aliases() {
        for version in ["lts", "lts/*", "lts/iron", "lts/-1", "latest", "LATEST", "node", " "] {
            assert!(!is_valid_semver_version(version), "{version:?}");
        }
    }

    #[test]
    fn test_is_valid_semver_version_accepts_semver() {
        for version in ["20.18.0", "v20.18.0", " ^20.18.0 ", "20", "20.x", ">=20 <23", "*"] {
            assert!(is_valid_semver_version(version), "{version:?}");
        }
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_lts_alias_in_node_version() {
        with_mock_mirror(&["20.19.0"], |temp_path| async move {
            // Create .node-version with LTS alias
            tokio::fs::write(temp_path.join(".node-version"), "lts/iron\n").await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            // lts/iron should resolve to the highest v20.x
            assert_eq!(runtime.version(), "20.19.0");

            // Should NOT overwrite .node-version - user explicitly specified an LTS alias
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "lts/iron\n", ".node-version should remain unchanged");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_lts_latest_alias() {
        with_mock_mirror(&["24.11.0"], |temp_path| async move {
            // Create .node-version with lts/* alias
            tokio::fs::write(temp_path.join(".node-version"), "lts/*\n").await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            // lts/* should resolve to the latest LTS, skipping the newer non-LTS release
            assert_eq!(runtime.version(), "24.11.0");

            // Should NOT overwrite .node-version
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "lts/*\n", ".node-version should remain unchanged");
        })
        .await;
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn test_download_runtime_for_project_with_latest_alias_in_node_version() {
        with_mock_mirror(&["25.1.0"], |temp_path| async move {
            // Create .node-version with "latest" alias
            tokio::fs::write(temp_path.join(".node-version"), "latest\n").await.unwrap();

            let runtime = download_runtime_for_project(&temp_path).await.unwrap();

            assert_eq!(runtime.runtime_type(), JsRuntimeType::Node);
            // "latest" should resolve to the absolute latest version (including non-LTS)
            assert_eq!(runtime.version(), "25.1.0");

            // Should NOT overwrite .node-version - user explicitly specified "latest"
            let node_version_content =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version_content, "latest\n", ".node-version should remain unchanged");
        })
        .await;
    }

    // ==========================================
    // resolve_node_version tests
    // ==========================================

    #[tokio::test]
    async fn test_resolve_node_version_no_walk_up() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version file
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::NodeVersionFile);
        assert!(resolution.source_path.is_some());
        assert!(resolution.project_root.is_some());
    }

    #[tokio::test]
    async fn test_resolve_node_version_with_walk_up() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version in parent
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

        // Create subdirectory
        let subdir = temp_path.join("subdir");
        tokio::fs::create_dir(&subdir).await.unwrap();

        // With walk_up=true, should find version in parent
        let resolution = resolve_node_version(&subdir, true).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::NodeVersionFile);

        // With walk_up=false, should not find version
        let resolution = resolve_node_version(&subdir, false).await.unwrap();
        assert!(resolution.is_none());
    }

    #[tokio::test]
    async fn test_resolve_node_version_engines_node() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create package.json with engines.node
        let package_json = r#"{"engines":{"node":"20.18.0"}}"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::EnginesNode);
    }

    #[tokio::test]
    async fn test_resolve_node_version_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create package.json with devEngines.runtime
        let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"20.18.0"}}}"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::DevEnginesRuntime);
        // A single entry without onFail defaults to error
        assert_eq!(resolution.on_fail, Some(OnFail::Error));
    }

    #[tokio::test]
    async fn test_select_project_node_version_returns_lower_constraints() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();
        let package_json = r#"{
  "devEngines": {"runtime": {"name": "node", "version": "^20.0.0"}},
  "engines": {"node": ">=18"}
}"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let selected = select_project_node_version(&temp_path, true).await.unwrap().unwrap();
        assert_eq!(selected.version.as_str(), "20.18.0");
        assert_eq!(selected.source, VersionSource::NodeVersionFile);
        assert_eq!(selected.source_path, temp_path.join(".node-version"));
        assert_eq!(selected.dev_engines_runtime.as_deref(), Some("^20.0.0"));
        assert_eq!(selected.engines_node.as_deref(), Some(">=18"));

        // Without diagnostics, a valid first source returns without the constraints
        let selected = select_project_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(selected.source, VersionSource::NodeVersionFile);
        assert!(selected.dev_engines_runtime.is_none());
        assert!(selected.engines_node.is_none());
    }

    #[tokio::test]
    async fn test_select_project_node_version_fallback_keeps_lower_constraint() {
        let temp_dir = TempDir::new().unwrap();
        let parent = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let child = parent.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        tokio::fs::write(parent.join(".node-version"), "invalid\n").await.unwrap();
        let package_json = r#"{
  "devEngines": {"runtime": {"name": "node", "version": "^20.18.0"}},
  "engines": {"node": ">=18"}
}"#;
        tokio::fs::write(parent.join("package.json"), package_json).await.unwrap();

        // The invalid parent .node-version falls back to the parent devEngines.runtime,
        // and engines.node below it stays a constraint
        let selected = select_project_node_version(&child, true).await.unwrap().unwrap();
        assert_eq!(selected.version.as_str(), "^20.18.0");
        assert_eq!(selected.source, VersionSource::DevEnginesRuntime);
        assert_eq!(selected.source_path, parent.join("package.json"));
        assert_eq!(selected.project_root, parent);
        assert!(selected.dev_engines_runtime.is_none());
        assert_eq!(selected.engines_node.as_deref(), Some(">=18"));
    }

    #[tokio::test]
    async fn test_resolve_node_version_from_nvmrc() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(temp_path.join(".nvmrc"), "v20.18.0\n").await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::NvmrcFile);
        assert_eq!(resolution.source_path, Some(temp_path.join(".nvmrc")));
    }

    #[tokio::test]
    async fn test_resolve_node_version_nvmrc_has_lowest_priority() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(temp_path.join(".nvmrc"), "20.18.0\n").await.unwrap();
        tokio::fs::write(temp_path.join("package.json"), r#"{"engines":{"node":"22.22.0"}}"#)
            .await
            .unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "22.22.0");
        assert_eq!(resolution.source, VersionSource::EnginesNode);
    }

    #[tokio::test]
    async fn test_resolve_node_version_priority() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create both .node-version and package.json with different versions
        tokio::fs::write(temp_path.join(".node-version"), "22.0.0\n").await.unwrap();
        let package_json = r#"{"engines":{"node":"20.18.0"}}"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        // .node-version should take priority
        assert_eq!(&*resolution.version, "22.0.0");
        assert_eq!(resolution.source, VersionSource::NodeVersionFile);
    }

    // npm-install-checks: "spec 2" (runtime array [bun, node]: the node entry is used)
    #[tokio::test]
    async fn test_resolve_node_version_dev_engines_array_form() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let package_json = r#"{
            "devEngines": {
                "runtime": [
                    {"name": "bun", "version": ">= 1.0.0", "onFail": "ignore"},
                    {"name": "node", "version": "^22.0.0", "onFail": "error"}
                ]
            }
        }"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "^22.0.0");
        assert_eq!(resolution.source, VersionSource::DevEnginesRuntime);
    }

    // npm-install-checks: "invalid name"; runtimes Vite+ does not manage are
    // skipped and resolution falls through to engines.node
    #[tokio::test]
    async fn test_resolve_node_version_dev_engines_without_node_entry_falls_through() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let package_json = r#"{
            "engines": {"node": ">=20.0.0"},
            "devEngines": {
                "runtime": [{"name": "deno", "version": "^2.0.0"}]
            }
        }"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, ">=20.0.0");
        assert_eq!(resolution.source, VersionSource::EnginesNode);
    }

    // npm-install-checks: "name only" (no version means any version satisfies);
    // the entry imposes no constraint, so resolution falls through to engines.node
    #[tokio::test]
    async fn test_resolve_node_version_dev_engines_name_only_falls_through() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let package_json = r#"{
            "engines": {"node": ">=20.0.0"},
            "devEngines": {"runtime": {"name": "node"}}
        }"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        let resolution = resolve_node_version(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, ">=20.0.0");
        assert_eq!(resolution.source, VersionSource::EnginesNode);
    }

    #[tokio::test]
    async fn test_resolve_node_version_none_when_no_sources() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // No version sources at all
        let resolution = resolve_node_version(&temp_path, false).await.unwrap();
        assert!(resolution.is_none());
    }

    /// Test that package.json in child directory takes priority over .node-version in parent.
    ///
    /// Directory structure:
    /// ```
    /// parent/
    ///   .node-version (22.0.0)
    ///   child/
    ///     package.json (engines.node: "20.18.0")
    /// ```
    ///
    /// When resolving from `child/` with walk_up=true, it should find `package.json` in child
    /// (20.18.0) instead of `.node-version` in parent (22.0.0).
    #[tokio::test]
    async fn test_resolve_node_version_child_package_json_over_parent_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let parent_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version in parent
        tokio::fs::write(parent_path.join(".node-version"), "22.0.0\n").await.unwrap();

        // Create child directory with package.json
        let child_path = parent_path.join("child");
        tokio::fs::create_dir(&child_path).await.unwrap();
        let package_json = r#"{"engines":{"node":"20.18.0"}}"#;
        tokio::fs::write(child_path.join("package.json"), package_json).await.unwrap();

        // When resolving from child with walk_up=true, should find package.json in child
        // NOT the .node-version in parent
        let resolution = resolve_node_version(&child_path, true).await.unwrap().unwrap();
        assert_eq!(
            &*resolution.version, "20.18.0",
            "Should use child's package.json (20.18.0), not parent's .node-version (22.0.0)"
        );
        assert_eq!(resolution.source, VersionSource::EnginesNode);
    }

    #[tokio::test]
    async fn test_resolve_node_version_child_nvmrc_over_parent_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let parent_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(parent_path.join(".node-version"), "22.0.0\n").await.unwrap();

        let child_path = parent_path.join("child");
        tokio::fs::create_dir(&child_path).await.unwrap();
        tokio::fs::write(child_path.join(".nvmrc"), "20.18.0\n").await.unwrap();

        let resolution = resolve_node_version(&child_path, true).await.unwrap().unwrap();
        assert_eq!(&*resolution.version, "20.18.0");
        assert_eq!(resolution.source, VersionSource::NvmrcFile);
    }

    /// `VP_ENV_FORBIDDEN=1` rejects a managed Node.js before the cache lookup,
    /// so an already installed version is not used either.
    #[tokio::test]
    async fn test_env_forbidden_rejects_cached_runtime() {
        let vp_home = TempDir::new().unwrap();
        let provider = NodeProvider::new();
        let install_dir = vp_home.path().join("js_runtime").join("node").join("24.0.0");
        let binary = install_dir.join(provider.binary_relative_path(Platform::current()).as_str());
        std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
        std::fs::write(&binary, "").unwrap();

        for (forbidden, rejected) in [(None, false), (Some("true"), false), (Some("1"), true)] {
            vp_shared::EnvConfig::with_vars_async(
                [
                    (env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
                    (env_vars::VP_ENV_FORBIDDEN, forbidden.map(std::ffi::OsStr::new)),
                ],
                |_| async {
                    let result =
                        download_runtime_with_provider(&provider, JsRuntimeType::Node, "24.0.0")
                            .await;
                    if rejected {
                        assert!(matches!(result, Err(Error::DisabledByEnvForbidden)));
                    } else {
                        assert_eq!(result.unwrap().get_binary_path().as_path(), binary);
                    }
                },
            )
            .await;
        }
    }

    /// `JsRuntime::managed` describes the same paths that `download_runtime` uses.
    #[tokio::test]
    async fn test_managed_runtime_matches_downloaded_runtime() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(vp_home.path().as_os_str()))],
            |_| async {
                let managed = JsRuntime::managed(JsRuntimeType::Node, "24.0.0");
                let binary = managed.get_binary_path();
                std::fs::create_dir_all(binary.parent().unwrap()).unwrap();
                std::fs::write(&binary, "").unwrap();

                // The binary exists, so this returns the cached runtime without a download.
                let downloaded = download_runtime(JsRuntimeType::Node, "24.0.0").await.unwrap();
                assert_eq!(managed.install_dir, downloaded.install_dir);
                assert_eq!(binary, downloaded.get_binary_path());
                assert_eq!(managed.get_bin_prefix(), downloaded.get_bin_prefix());
                assert_eq!(
                    JsRuntime::managed_dir(JsRuntimeType::Node).join("24.0.0"),
                    downloaded.install_dir
                );
            },
        )
        .await;
    }

    #[cfg(target_os = "android")]
    #[tokio::test]
    async fn test_download_node_returns_unsupported_platform_on_android() {
        let vp_home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, Some(vp_home.path().as_os_str()))],
            |_| async {
                let expected_platform = Platform::current().to_string();
                let err = download_runtime(JsRuntimeType::Node, "24.0.0").await.unwrap_err();
                assert!(
                    matches!(
                        err,
                        Error::UnsupportedPlatform { ref platform, ref runtime }
                            if platform.as_str() == expected_platform && runtime == "node"
                    ),
                    "expected UnsupportedPlatform on Android, got: {err:?}"
                );
            },
        )
        .await;
    }

    /// The release whose real, signed checksum files are vendored in `assets/test`.
    const SIGNED_VERSION: &str = "22.13.1";
    const SIGNED_ARCHIVE: &str = "node-v22.13.1-linux-x64.tar.gz";
    const SIGNED_ARCHIVE_HASH: &str =
        "666148b9fe0c7e1301cc1b029e33a45e9e4a893f68d2d2bb1cc88a931a88a004";
    const CLEARSIGNED_SHASUMS: &str = include_str!("assets/test/SHASUMS256-v22.13.1.txt.asc");
    const PLAIN_SHASUMS: &str = include_str!("assets/test/SHASUMS256-v22.13.1.txt");
    const DETACHED_SIGNATURE: &[u8] = include_bytes!("assets/test/SHASUMS256-v22.13.1.txt.sig");

    /// Serve one checksum file of [`SIGNED_VERSION`] with `status` and `body`.
    async fn mock_release_file<'a>(
        server: &'a httpmock::MockServer,
        file: &str,
        status: u16,
        body: impl AsRef<[u8]>,
    ) -> httpmock::Mock<'a> {
        server
            .mock_async(|when, then| {
                when.method(httpmock::Method::GET).path(format!("/v{SIGNED_VERSION}/{file}"));
                then.status(status).body(body);
            })
            .await
    }

    /// The checksum URLs of [`SIGNED_VERSION`] under `base_url`.
    fn signed_release_urls(base_url: &str, required: bool) -> (Str, ShasumsSignature) {
        let release = format!("{base_url}/v{SIGNED_VERSION}");
        let signature = ShasumsSignature {
            url: format!("{release}/SHASUMS256.txt.asc").into(),
            detached_url: format!("{release}/SHASUMS256.txt.sig").into(),
            required,
        };
        (format!("{release}/SHASUMS256.txt").into(), signature)
    }

    /// Resolve the checksums of [`SIGNED_ARCHIVE`] from `base_url`. `required`
    /// is `true` for the official host and `false` for a custom mirror.
    ///
    /// This reads no environment variable, so these tests run in parallel
    /// without the `EnvConfig` lock while each waits for download retries.
    async fn resolve_release_shasums(base_url: &str, required: bool) -> Result<String, Error> {
        let (plain_url, signature) = signed_release_urls(base_url, required);
        resolve_signed_shasums(&plain_url, &signature, SIGNED_ARCHIVE, SIGNED_VERSION).await
    }

    fn signed_archive_hash(shasums: &str) -> Str {
        NodeProvider::new().parse_shasums(shasums, SIGNED_ARCHIVE).unwrap()
    }

    #[tokio::test]
    async fn test_valid_clearsigned_shasums_skip_detached_files() {
        let server = httpmock::MockServer::start_async().await;
        let clearsigned =
            mock_release_file(&server, "SHASUMS256.txt.asc", 200, CLEARSIGNED_SHASUMS).await;
        let plain = mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        let detached =
            mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;

        let shasums = resolve_release_shasums(&server.base_url(), true).await.unwrap();

        assert_eq!(signed_archive_hash(&shasums), SIGNED_ARCHIVE_HASH);
        clearsigned.assert_hits_async(1).await;
        plain.assert_hits_async(0).await;
        detached.assert_hits_async(0).await;
    }

    /// Issue #3702: a proxy blocks only `SHASUMS256.txt.asc`.
    #[tokio::test]
    async fn test_blocked_clearsigned_shasums_use_detached_signature() {
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 403, "Forbidden").await;
        let plain = mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        let detached =
            mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;

        let shasums = resolve_release_shasums(&server.base_url(), true).await.unwrap();

        assert_eq!(signed_archive_hash(&shasums), SIGNED_ARCHIVE_HASH);
        plain.assert_hits_async(1).await;
        detached.assert_hits_async(1).await;
    }

    #[tokio::test]
    async fn test_invalid_clearsigned_shasums_do_not_fall_back() {
        let server = httpmock::MockServer::start_async().await;
        let tampered_hash = format!("7{}", &SIGNED_ARCHIVE_HASH[1..]);
        let tampered = CLEARSIGNED_SHASUMS.replacen(SIGNED_ARCHIVE_HASH, &tampered_hash, 1);
        assert_ne!(tampered, CLEARSIGNED_SHASUMS);
        mock_release_file(&server, "SHASUMS256.txt.asc", 200, tampered).await;
        let plain = mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        let detached =
            mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;

        let error = resolve_release_shasums(&server.base_url(), true).await.unwrap_err();

        assert!(matches!(error, Error::SignatureVerificationFailed { .. }), "{error}");
        assert!(error.to_string().contains("for v22.13.1/SHASUMS256.txt.asc:"), "{error}");
        plain.assert_hits_async(0).await;
        detached.assert_hits_async(0).await;
    }

    #[tokio::test]
    async fn test_tampered_shasums_fail_detached_verification() {
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 403, "Forbidden").await;
        let tampered = PLAIN_SHASUMS.replacen(SIGNED_ARCHIVE_HASH, &"0".repeat(64), 1);
        assert_ne!(tampered, PLAIN_SHASUMS);
        mock_release_file(&server, "SHASUMS256.txt", 200, tampered).await;
        mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;

        let error = resolve_release_shasums(&server.base_url(), true).await.unwrap_err();

        assert!(matches!(error, Error::SignatureVerificationFailed { .. }), "{error}");
        assert!(error.to_string().contains("for v22.13.1/SHASUMS256.txt.sig:"), "{error}");
    }

    #[tokio::test]
    async fn test_invalid_detached_signature_fails() {
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 403, "Forbidden").await;
        mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        mock_release_file(&server, "SHASUMS256.txt.sig", 200, "not a signature").await;

        let error = resolve_release_shasums(&server.base_url(), true).await.unwrap_err();

        assert!(matches!(error, Error::SignatureVerificationFailed { .. }), "{error}");
    }

    #[tokio::test]
    async fn test_unavailable_signed_shasums_report_each_download_failure() {
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 403, "Forbidden").await;
        mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        mock_release_file(&server, "SHASUMS256.txt.sig", 404, "Not Found").await;
        let base_url = format!("http://user:secret@{}", server.address());

        let error = resolve_release_shasums(&base_url, true).await.unwrap_err();

        let message = error.to_string();
        for expected in [
            "Node.js v22.13.1",
            "SHASUMS256.txt.asc: HTTP status client error (403 Forbidden)",
            "SHASUMS256.txt.sig: HTTP status client error (404 Not Found)",
            env_vars::VP_NODE_DIST_MIRROR,
            env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY,
            "https://viteplus.dev/guide/env#node-js-signature-verification",
        ] {
            assert!(message.contains(expected), "missing {expected:?} in: {message}");
        }
        // The plain checksum file downloaded, so it is not a failure.
        assert!(!message.contains("SHASUMS256.txt:"), "{message}");
        assert!(!message.contains("secret"), "{message}");
    }

    #[tokio::test]
    async fn test_custom_mirror_without_clearsigned_shasums_skips_detached_signature() {
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 404, "Not Found").await;
        let plain = mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        let detached =
            mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;

        let shasums = resolve_release_shasums(&server.base_url(), false).await.unwrap();

        assert_eq!(signed_archive_hash(&shasums), SIGNED_ARCHIVE_HASH);
        plain.assert_hits_async(1).await;
        detached.assert_hits_async(0).await;
    }

    /// A private mirror can carry an access token in its path. A proxy block
    /// page served with HTTP 200 fails verification, and the error names the
    /// file without the mirror URL.
    #[tokio::test]
    async fn test_signature_error_hides_mirror_path() {
        let server = httpmock::MockServer::start_async().await;
        let prefix = "/DEMO_TOKEN/org/repo/generic/node";
        server
            .mock_async(|when, then| {
                when.method(httpmock::Method::GET)
                    .path(format!("{prefix}/v{SIGNED_VERSION}/SHASUMS256.txt.asc"));
                then.status(200).body("<html>Blocked by proxy</html>");
            })
            .await;

        let base_url = format!("{}{prefix}", server.base_url());
        let error = resolve_release_shasums(&base_url, false).await.unwrap_err();

        assert!(matches!(error, Error::SignatureVerificationFailed { .. }), "{error}");
        let message = error.to_string();
        assert!(message.contains("for v22.13.1/SHASUMS256.txt.asc:"), "{message}");
        assert!(!message.contains("DEMO_TOKEN"), "{message}");
    }

    /// Serves [`SIGNED_ARCHIVE`] from a mock server and requires its signature,
    /// as [`NodeProvider`] does for the official host.
    struct SignedReleaseProvider {
        base_url: String,
    }

    impl JsRuntimeProvider for SignedReleaseProvider {
        fn name(&self) -> &'static str {
            "node"
        }

        fn platform_string(&self, _platform: Platform) -> Result<Str, Error> {
            Ok("linux-x64".into())
        }

        fn get_download_info(
            &self,
            version: &str,
            _platform: Platform,
        ) -> Result<DownloadInfo, Error> {
            let (url, signature) = signed_release_urls(&self.base_url, true);
            Ok(DownloadInfo {
                archive_url: format!("{}/v{version}/{SIGNED_ARCHIVE}", self.base_url).into(),
                archive_filename: SIGNED_ARCHIVE.into(),
                archive_format: ArchiveFormat::TarGz,
                hash_verification: HashVerification::ShasumsFile {
                    url,
                    signature: Some(signature),
                },
                extracted_dir_name: format!("node-v{version}-linux-x64").into(),
            })
        }

        fn binary_relative_path(&self, _platform: Platform) -> Str {
            "bin/node".into()
        }

        fn bin_dir_relative_path(&self, _platform: Platform) -> Str {
            "bin".into()
        }

        fn parse_shasums(&self, shasums_content: &str, filename: &str) -> Result<Str, Error> {
            NodeProvider::new().parse_shasums(shasums_content, filename)
        }
    }

    /// The archive is checked against the checksums that the detached
    /// signature verified.
    #[tokio::test]
    async fn test_archive_is_checked_against_detached_checksums() {
        let vp_home = TempDir::new().unwrap();
        let server = httpmock::MockServer::start_async().await;
        mock_release_file(&server, "SHASUMS256.txt.asc", 403, "Forbidden").await;
        mock_release_file(&server, "SHASUMS256.txt", 200, PLAIN_SHASUMS).await;
        mock_release_file(&server, "SHASUMS256.txt.sig", 200, DETACHED_SIGNATURE).await;
        let archive = mock_release_file(&server, SIGNED_ARCHIVE, 200, "not the release").await;
        let provider = SignedReleaseProvider { base_url: server.base_url() };

        let error = vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
                (env_vars::VP_NODE_SKIP_SIGNATURE_VERIFY, None),
            ],
            |_| download_runtime_with_provider(&provider, JsRuntimeType::Node, SIGNED_VERSION),
        )
        .await
        .unwrap_err();

        match error {
            Error::HashMismatch { expected, .. } => assert_eq!(expected, SIGNED_ARCHIVE_HASH),
            other => panic!("expected a hash mismatch, got: {other}"),
        }
        assert!(archive.hits_async().await > 0);
    }
}
