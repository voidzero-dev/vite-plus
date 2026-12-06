use thiserror::Error;
use vp_shared::RedactedUrl;
use vt_path::AbsolutePath;
use vt_str::Str;

/// Errors that can occur during JavaScript runtime management
#[derive(Error, Debug)]
pub enum Error {
    /// Version not found in official releases
    #[error("Version {version} not found for {runtime}")]
    VersionNotFound { runtime: Str, version: Str },

    /// `VP_ENV_FORBIDDEN=1` forbids downloading or using a managed runtime
    #[error(
        "{var}=1: Vite+ does not manage Node.js; it neither downloads nor uses a managed Node.js",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    DisabledByEnvForbidden,

    /// Platform not supported for this runtime
    #[error("Platform {platform} is not supported for {runtime}")]
    UnsupportedPlatform { platform: Str, runtime: Str },

    /// Download failed after retries
    #[error("Failed to download from {url}: {reason}")]
    DownloadFailed { url: RedactedUrl, reason: Str },

    /// Hash verification failed (download corrupted)
    #[error("Hash mismatch for {filename}: expected {expected}, got {actual}")]
    HashMismatch { filename: Str, expected: Str, actual: Str },

    /// Archive extraction failed
    #[error("Failed to extract archive: {reason}")]
    ExtractionFailed { reason: Str },

    /// SHASUMS file parsing failed
    #[error("Failed to parse SHASUMS256.txt: {reason}")]
    ShasumsParseFailed { reason: Str },

    /// Hash not found in SHASUMS file
    #[error("Hash not found for {filename} in SHASUMS256.txt")]
    HashNotFound { filename: Str },

    /// PGP signature verification of the SHASUMS file failed
    #[error("PGP signature verification failed for {file}: {reason}")]
    SignatureVerificationFailed { file: Str, reason: Str },

    /// Failed to parse version index
    #[error("Failed to parse version index: {reason}")]
    VersionIndexParseFailed { reason: Str },

    /// Failed to parse package.json
    #[error("Failed to parse {path}: {reason}")]
    PackageJsonParseFailed { path: Box<AbsolutePath>, reason: Str },

    /// `devEngines.runtime.version` is not a semver version or range, and the
    /// entry's effective `onFail` is `error` or `download`
    #[error(
        "devEngines.runtime.version \"{version}\" in {path} is not a valid semver range \
         (see devEngines spec). Use a semver version or range instead, or run \
         `vp env pin lts` in that directory to pin the current LTS version"
    )]
    InvalidDevEnginesRuntimeVersion { version: Str, path: Box<AbsolutePath> },

    /// No version matching the requirement found
    #[error("No version matching '{version_req}' found")]
    NoMatchingVersion { version_req: Str },

    /// Invalid LTS alias format
    #[error("Invalid LTS alias format: '{alias}'")]
    InvalidLtsAlias { alias: Str },

    /// Unknown LTS codename
    #[error(
        "Unknown LTS codename: '{codename}'. Valid codenames include: hydrogen (18.x), iron (20.x), jod (22.x)"
    )]
    UnknownLtsCodename { codename: Str },

    /// Invalid LTS offset (too large)
    #[error("Invalid LTS offset: {offset}. Only {available} LTS lines are available")]
    InvalidLtsOffset { offset: i32, available: usize },

    /// IO error
    #[error(transparent)]
    Io(#[from] std::io::Error),

    /// HTTP request error.
    ///
    /// Surface the full `source()` chain (TLS handshake / connect / hyper
    /// IO) rather than reqwest's top-level message only. Body-streaming
    /// failures inside `download_file` propagate via `?` into this variant,
    /// so the chain has to be exposed here — not at the call site.
    #[error("{}", vp_shared::format_error_chain(.0))]
    Reqwest(#[from] reqwest::Error),

    /// The shared HTTP client could not be built at all, so no request was
    /// attempted. Its own message already names the cause and the remedy.
    #[error(transparent)]
    HttpClient(#[from] vp_shared::HttpClientError),

    /// Join error from tokio
    #[error(transparent)]
    JoinError(#[from] tokio::task::JoinError),

    /// JSON parsing error
    #[error(transparent)]
    Json(#[from] serde_json::Error),

    /// Semver range parsing error
    #[error(transparent)]
    SemverRange(#[from] js_semver::SemverError),
}
