#![allow(clippy::allow_attributes, clippy::disallowed_types)]

use std::sync::Arc;

use thiserror::Error;
use vp_shared::RedactedUrl;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

#[derive(Error, Debug)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error("IO error: {err} at {}", .path.as_path().display())]
    IoWithPath { err: std::io::Error, path: Arc<AbsolutePath> },

    #[error(transparent)]
    JoinPathsError(#[from] std::env::JoinPathsError),

    #[cfg(unix)]
    #[error(transparent)]
    Nix(#[from] nix::Error),

    #[error(transparent)]
    Serde(#[from] serde_json::Error),

    #[error(transparent)]
    Utf8Error(#[from] bstr::Utf8Error),

    #[cfg(feature = "migration")]
    #[error(transparent)]
    IgnoreError(#[from] ignore::Error),

    #[error(transparent)]
    WorkspaceError(#[from] vt_workspace::Error),

    #[error("Unsupported package manager: {0}")]
    UnsupportedPackageManager(Str),

    /// `declared` is `name@version`, without the integrity hash. `exact_version` says
    /// whether the version has the format that the field requires.
    #[error(
        "packageManager {declared:?} in {} is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.",
        .package_json_path.as_path().display()
    )]
    UnsupportedPackageManagerField {
        declared: Str,
        exact_version: bool,
        package_json_path: AbsolutePathBuf,
    },

    /// `declared` lists the name of each entry.
    #[error(
        "devEngines.packageManager {declared:?} in {} is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.",
        .package_json_path.as_path().display()
    )]
    UnsupportedDevEnginesPackageManager { declared: Str, package_json_path: AbsolutePathBuf },

    #[error("Unrecognized any package manager, please specify the package manager")]
    UnrecognizedPackageManager,

    #[error(
        "Package manager {name}@{version} in {} is invalid, expected format: 'package-manager-name@major.minor.patch'",
        .package_json_path.as_path().display()
    )]
    PackageManagerVersionInvalid { name: Str, version: Str, package_json_path: AbsolutePathBuf },

    #[error("Package manager {name}@{version} not found on {url}")]
    PackageManagerVersionNotFound { name: Str, version: Str, url: RedactedUrl },

    #[error(
        "No usable {0} was found on PATH. Install it, or install the global `vp` CLI so Vite+ can manage it."
    )]
    PackageManagerNotInstalled(Str),

    #[error(
        "{name} at {} failed to report its version. Fix or reinstall it, or install the global `vp` CLI so Vite+ can manage it.",
        .executable.as_path().display()
    )]
    PackageManagerNotRunnable { name: Str, executable: AbsolutePathBuf },

    #[error(transparent)]
    Semver(#[from] semver::Error),

    // `#[error("{}", ...)]` not `transparent`: surface the full `source()`
    // chain (TLS handshake → UnknownIssuer, hyper IO errors, etc.) instead of
    // just reqwest's top-level "error sending request for url (...)" message.
    // Keeps `From<reqwest::Error>` and `source()` semantics intact, so 404
    // detection via `e.status()` at call sites still works.
    #[error("{}", vp_shared::format_error_chain(.0))]
    Reqwest(#[from] reqwest::Error),

    // The shared HTTP client could not be built at all, so no request was
    // attempted. Its own message already names the cause and the remedy.
    #[error(transparent)]
    HttpClient(#[from] vp_shared::HttpClientError),

    #[error(transparent)]
    JoinError(#[from] tokio::task::JoinError),

    #[error("Hash mismatch: expected {expected}, got {actual}")]
    HashMismatch { expected: Str, actual: Str },

    /// A `packageManager` integrity pin does not match the artifact it covers.
    ///
    /// This variant boxes its payload. Without the box, it makes every
    /// `Result<_, Error>` in the CLI larger (`clippy::result_large_err`).
    #[error(transparent)]
    PackageManagerHashMismatch(#[from] Box<PackageManagerHashMismatch>),

    /// The registry gives no `dist.integrity` for a package-manager download
    /// that no `packageManager` pin covers, so vp cannot check it.
    ///
    /// This variant boxes its payload for the same reason as
    /// [`Self::PackageManagerHashMismatch`].
    #[error(transparent)]
    PackageManagerIntegrityUnavailable(#[from] Box<PackageManagerIntegrityUnavailable>),

    #[error("Invalid hash format: {0}")]
    InvalidHashFormat(Str),

    #[error("Unsupported hash algorithm: {0}")]
    UnsupportedHashAlgorithm(Str),

    #[error("Cannot find binary path for command '{0}'")]
    CannotFindBinaryPath(Str),

    #[error("Invalid argument: {0}")]
    InvalidArgument(Str),

    /// `VP_ENV_FORBIDDEN=1` forbids downloading or using a managed release of
    /// `tool`, and resolving one through the registry.
    #[error(
        "{var}=1: Vite+ does not manage {tool}; it neither downloads nor uses a managed {tool}",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    DisabledByEnvForbidden { tool: Str },

    #[cfg(feature = "migration")]
    #[error(transparent)]
    AstGrepConfigError(#[from] ast_grep_config::RuleConfigError),

    #[error(transparent)]
    Anyhow(#[from] anyhow::Error),
}

/// A `package.json` declaration of a package manager that Vite+ does not support.
#[derive(Debug, Clone, Copy)]
pub struct UnsupportedDeclaration<'a> {
    pub declared: &'a str,
    pub field: &'static str,
    pub package_json_path: &'a AbsolutePath,
}

impl Error {
    /// The declaration, if the error says that the project declares a package
    /// manager that Vite+ does not support.
    ///
    /// Only a command that runs the package manager must stop for this error.
    #[must_use]
    pub fn unsupported_declaration(&self) -> Option<UnsupportedDeclaration<'_>> {
        let (field, declared, package_json_path) = match self {
            Self::UnsupportedPackageManagerField { declared, package_json_path, .. } => {
                ("packageManager", declared, package_json_path)
            }
            Self::UnsupportedDevEnginesPackageManager { declared, package_json_path } => {
                ("devEngines.packageManager", declared, package_json_path)
            }
            _ => return None,
        };
        Some(UnsupportedDeclaration { declared, field, package_json_path })
    }

    /// Whether the error says that an artifact failed its integrity check, or
    /// that vp cannot check it.
    ///
    /// Some callers continue when a managed tool is missing. They must stop for
    /// this error. The user must fix an unverified artifact, and a fallback
    /// hides the cause behind a later, unrelated failure.
    #[must_use]
    pub const fn is_integrity_failure(&self) -> bool {
        matches!(
            self,
            Self::PackageManagerHashMismatch(_)
                | Self::PackageManagerIntegrityUnavailable(_)
                | Self::HashMismatch { .. }
                | Self::InvalidHashFormat(_)
                | Self::UnsupportedHashAlgorithm(_)
        )
    }
}

/// Details of a package-manager download that vp cannot check, because the
/// registry gives no `dist.integrity` for it.
///
/// `package` is the npm package that vp looked up: the manager itself, or the
/// platform package of Bun or pnpm 12+. `url` is the package document that
/// vp read last. `hint` tells the user how to fix the install.
#[derive(Error, Debug)]
#[error(
    "Cannot verify {name}@{version}: the registry does not provide `dist.integrity` for {package}@{version} ({url})\n\
     {hint}"
)]
pub struct PackageManagerIntegrityUnavailable {
    pub name: Str,
    pub version: Str,
    pub package: Str,
    pub url: RedactedUrl,
    pub hint: Str,
}

/// Details of a failed `packageManager` integrity check.
///
/// `basis` names the artifact that vp hashed: the extracted CLI for Yarn 2+ or
/// the npm package tarball for npm, pnpm, and Yarn Classic. Naming the artifact
/// distinguishes a wrong hash basis from a corrupt download.
#[derive(Error, Debug)]
#[error(
    "Hash mismatch for {name}@{version}: expected {expected}, got {actual}\n\
     The `packageManager` hash covers {basis}. Corepack hashes the same artifact."
)]
pub struct PackageManagerHashMismatch {
    pub name: Str,
    pub version: Str,
    pub expected: Str,
    pub actual: Str,
    pub basis: Str,
}
