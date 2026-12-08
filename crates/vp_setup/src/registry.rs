//! npm registry client for version resolution.
//!
//! Queries the npm registry to resolve versions and get tarball URLs
//! with integrity hashes for both the main package and platform-specific package.

use serde::{Deserialize, Deserializer, de};
use vp_pm_cli::{HttpClient, is_not_found, npm_registry};

use crate::{error::Error, is_commit_preview_version};

/// npm package version metadata (subset of fields we need).
#[derive(Debug, Deserialize)]
pub struct PackageVersionMetadata {
    pub version: String,
    pub dist: DistInfo,
    #[serde(default, rename = "vpInstallLockfile")]
    pub has_install_lockfile: bool,
    #[serde(default, rename = "vpNodeVersion", deserialize_with = "deserialize_node_version")]
    pub node_version: Option<String>,
    #[serde(default)]
    pub engines: Option<Engines>,
}

/// The `engines` field of a package version.
#[derive(Debug, Deserialize)]
pub struct Engines {
    pub node: Option<String>,
}

fn deserialize_node_version<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let version = String::deserialize(deserializer)?;
    let is_exact = js_semver::Version::parse(&version).is_ok_and(|parsed| {
        parsed.pre_release.is_empty() && parsed.build.is_empty() && parsed.to_string() == version
    });
    if !is_exact {
        return Err(de::Error::custom("vpNodeVersion must be an exact Node.js version (x.y.z)"));
    }
    Ok(Some(version))
}

/// Distribution info from npm registry.
#[derive(Debug, Deserialize)]
pub struct DistInfo {
    pub tarball: String,
    pub integrity: String,
    pub attestations: Option<NpmAttestations>,
}

/// npm attestations attached to a package version.
#[derive(Debug, Deserialize)]
pub struct NpmAttestations {
    pub provenance: Option<NpmProvenance>,
}

/// npm provenance metadata used to identify the attestation predicate.
#[derive(Debug, Deserialize)]
pub struct NpmProvenance {
    #[serde(rename = "predicateType")]
    pub predicate_type: Option<String>,
}

/// Resolved version info with URLs and integrity for the platform package.
#[derive(Debug)]
pub struct ResolvedVersion {
    pub version: String,
    pub platform_tarball_url: String,
    pub platform_integrity: String,
    pub has_install_lockfile: bool,
    pub node_version: Option<String>,
    /// `engines.node` of the main `vite-plus` package. Only [`resolve_version`]
    /// sets it; the platform package declares a looser range.
    pub node_engines: Option<String>,
}

const MAIN_PACKAGE_NAME: &str = "vite-plus";
const PLATFORM_PACKAGE_SCOPE: &str = "@voidzero-dev";
const CLI_PACKAGE_NAME_PREFIX: &str = "vite-plus-cli";
const SUPPORTED_PROVENANCE_PREDICATE_TYPES: [&str; 2] =
    ["https://slsa.dev/provenance/v1", "https://slsa.dev/provenance/v0.2"];

fn validate_platform_package_provenance(
    package_name: &str,
    version: &str,
    dist: &DistInfo,
) -> Result<(), Error> {
    // Commit preview builds do not carry npm provenance, regardless of registry.
    if is_commit_preview_version(version) {
        return Ok(());
    }

    let predicate_type = dist
        .attestations
        .as_ref()
        .and_then(|attestations| attestations.provenance.as_ref())
        .and_then(|provenance| provenance.predicate_type.as_deref());

    if predicate_type.is_some_and(|predicate_type| {
        SUPPORTED_PROVENANCE_PREDICATE_TYPES.contains(&predicate_type)
    }) {
        return Ok(());
    }

    Err(Error::UnsupportedPlatformPackageProvenance {
        package: package_name.into(),
        version: version.into(),
    })
}

/// Resolve a version string from the npm registry.
///
/// Single HTTP call to resolve a version or tag (e.g., "latest" → "1.2.3").
/// Does NOT verify the platform-specific package exists.
pub async fn resolve_version_string(
    version_or_tag: &str,
    registry_override: Option<&str>,
) -> Result<String, Error> {
    Ok(fetch_main_metadata(version_or_tag, registry_override).await?.version)
}

async fn fetch_main_metadata(
    version_or_tag: &str,
    registry_override: Option<&str>,
) -> Result<PackageVersionMetadata, Error> {
    let default_registry = npm_registry();
    let registry_raw = registry_override.unwrap_or(&default_registry);
    let registry = registry_raw.trim_end_matches('/');
    let client = HttpClient::new();

    let main_url = format!("{registry}/{MAIN_PACKAGE_NAME}/{version_or_tag}");
    let shown_url = vp_shared::RedactedUrl::new(&main_url);
    tracing::debug!("Fetching main package metadata: {}", shown_url);

    let main_meta: PackageVersionMetadata = client.get_json(&main_url).await.map_err(|e| {
        Error::Setup(format!("Failed to fetch package metadata from {shown_url}: {e}").into())
    })?;

    // The version becomes an install directory name, so it must not be a path.
    if js_semver::Version::parse(&main_meta.version).is_err() {
        return Err(Error::Setup(
            format!("Invalid version {:?} in package metadata from {shown_url}", main_meta.version)
                .into(),
        ));
    }

    Ok(main_meta)
}

/// Resolve the platform-specific package metadata for a given version.
///
/// Single HTTP call to fetch the tarball URL and integrity hash for the
/// platform-specific CLI binary package.
pub async fn resolve_platform_package(
    version: &str,
    platform_suffix: &str,
    registry_override: Option<&str>,
) -> Result<ResolvedVersion, Error> {
    resolve_platform_package_with(&HttpClient::new(), version, platform_suffix, registry_override)
        .await
}

async fn resolve_platform_package_with(
    client: &HttpClient,
    version: &str,
    platform_suffix: &str,
    registry_override: Option<&str>,
) -> Result<ResolvedVersion, Error> {
    let default_registry = npm_registry();
    let registry_raw = registry_override.unwrap_or(&default_registry);
    let registry = registry_raw.trim_end_matches('/');

    let cli_package_name =
        format!("{PLATFORM_PACKAGE_SCOPE}/{CLI_PACKAGE_NAME_PREFIX}-{platform_suffix}");
    let cli_url = format!("{registry}/{cli_package_name}/{version}");
    let shown_url = vp_shared::RedactedUrl::new(&cli_url);
    tracing::debug!("Fetching CLI package metadata: {}", shown_url);

    let cli_meta: PackageVersionMetadata = client.get_json(&cli_url).await.map_err(|e| {
        // A 404 means the registry has no package for this platform and version.
        // Network, TLS, and server errors say nothing about the platform.
        let hint = if is_not_found(&e) {
            format!(". Your platform ({platform_suffix}) may not be supported.")
        } else {
            String::new()
        };
        Error::Setup(
            format!("Failed to fetch CLI package metadata from {shown_url}: {e}{hint}").into(),
        )
    })?;

    // Check release provenance metadata before returning the tarball URL.
    validate_platform_package_provenance(&cli_package_name, version, &cli_meta.dist)?;

    Ok(ResolvedVersion {
        version: version.to_owned(),
        platform_tarball_url: cli_meta.dist.tarball,
        platform_integrity: cli_meta.dist.integrity,
        has_install_lockfile: cli_meta.has_install_lockfile,
        node_version: cli_meta.node_version,
        node_engines: None,
    })
}

/// Resolve a version from the npm registry with platform package verification.
///
/// Makes two HTTP calls:
/// 1. Main package metadata to resolve version tags (e.g., "latest" → "1.2.3")
/// 2. CLI platform package metadata to get tarball URL and integrity
pub async fn resolve_version(
    version_or_tag: &str,
    platform_suffix: &str,
    registry_override: Option<&str>,
) -> Result<ResolvedVersion, Error> {
    let main = fetch_main_metadata(version_or_tag, registry_override).await?;
    let mut resolved =
        resolve_platform_package(&main.version, platform_suffix, registry_override).await?;
    resolved.node_engines = main.engines.and_then(|engines| engines.node);
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use httpmock::prelude::*;

    use super::*;

    const TEST_PACKAGE_NAME: &str = "@voidzero-dev/vite-plus-cli-darwin-arm64";
    const TEST_VERSION: &str = "1.2.3";

    fn parse_metadata(dist: serde_json::Value) -> PackageVersionMetadata {
        serde_json::from_value(serde_json::json!({
            "version": TEST_VERSION,
            "dist": dist,
        }))
        .unwrap()
    }

    fn dist_with_provenance(predicate_type: &str) -> serde_json::Value {
        serde_json::json!({
            "tarball": "https://registry.example.test/platform.tgz",
            "integrity": "sha512-test",
            "signatures": [{ "keyid": "registry-signature-is-not-provenance" }],
            "attestations": {
                "provenance": {
                    "predicateType": predicate_type,
                }
            }
        })
    }

    #[test]
    fn test_platform_package_accepts_supported_provenance_predicates() {
        for predicate_type in SUPPORTED_PROVENANCE_PREDICATE_TYPES {
            let metadata = parse_metadata(dist_with_provenance(predicate_type));
            assert!(
                validate_platform_package_provenance(
                    TEST_PACKAGE_NAME,
                    TEST_VERSION,
                    &metadata.dist,
                )
                .is_ok(),
                "expected {predicate_type} to be accepted"
            );
        }
    }

    #[test]
    fn test_platform_package_rejects_missing_or_unsupported_provenance() {
        let cases = [
            serde_json::json!({
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test",
            }),
            serde_json::json!({
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test",
                "attestations": {},
            }),
            serde_json::json!({
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test",
                "attestations": { "provenance": {} },
            }),
            dist_with_provenance(""),
            dist_with_provenance(" https://slsa.dev/provenance/v1 "),
            dist_with_provenance("https://example.test/unknown-provenance/v1"),
            serde_json::json!({
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test",
                "signatures": [{ "keyid": "signature-only" }],
            }),
        ];

        for dist in cases {
            let metadata = parse_metadata(dist);
            let error = validate_platform_package_provenance(
                TEST_PACKAGE_NAME,
                TEST_VERSION,
                &metadata.dist,
            )
            .unwrap_err();

            match error {
                Error::UnsupportedPlatformPackageProvenance { package, version } => {
                    assert_eq!(package.as_str(), TEST_PACKAGE_NAME);
                    assert_eq!(version.as_str(), TEST_VERSION);
                }
                other => panic!("unexpected error: {other:?}"),
            }
        }
    }

    #[test]
    fn test_platform_package_ignores_top_level_attestations() {
        let metadata: PackageVersionMetadata = serde_json::from_value(serde_json::json!({
            "version": TEST_VERSION,
            "attestations": {
                "provenance": {
                    "predicateType": "https://slsa.dev/provenance/v1"
                }
            },
            "dist": {
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test"
            }
        }))
        .unwrap();

        assert!(matches!(
            validate_platform_package_provenance(TEST_PACKAGE_NAME, TEST_VERSION, &metadata.dist,),
            Err(Error::UnsupportedPlatformPackageProvenance { .. })
        ));
    }

    #[test]
    fn test_platform_package_metadata_rejects_malformed_provenance_shape() {
        let result = serde_json::from_value::<PackageVersionMetadata>(serde_json::json!({
            "version": TEST_VERSION,
            "dist": {
                "tarball": "https://registry.example.test/platform.tgz",
                "integrity": "sha512-test",
                "attestations": { "provenance": "not-an-object" }
            }
        }));

        assert!(result.is_err());
    }

    #[test]
    fn test_platform_node_version_rejects_non_exact_versions() {
        for node_version in serde_json::json!([
            null,
            24,
            false,
            {},
            "",
            "lts",
            "latest",
            "24",
            "24.22",
            "^24.22.1",
            "v24.22.1",
            " 24.22.1",
            "24.22.1\n",
            "24.22.1-rc.1",
            "24.22.1+build",
            "024.22.1"
        ])
        .as_array()
        .unwrap()
        {
            let metadata = serde_json::json!({
                "version": TEST_VERSION,
                "dist": dist_with_provenance("https://slsa.dev/provenance/v1"),
                "vpNodeVersion": node_version,
            });
            assert!(
                serde_json::from_value::<PackageVersionMetadata>(metadata).is_err(),
                "accepted invalid vpNodeVersion: {node_version}",
            );
        }
    }

    #[tokio::test]
    async fn test_resolve_node_version_from_exact_platform_metadata() {
        for node_version in [Some("22.23.1"), None] {
            let server = MockServer::start();
            let main_mock = server.mock(|when, then| {
                when.method(GET).path("/vite-plus/latest");
                then.status(200).json_body(serde_json::json!({
                    "version": TEST_VERSION,
                    "dist": dist_with_provenance("https://slsa.dev/provenance/v1"),
                    "vpNodeVersion": "24.22.1",
                }));
            });
            let mut platform_metadata = serde_json::json!({
                "version": TEST_VERSION,
                "dist": dist_with_provenance("https://slsa.dev/provenance/v1"),
            });
            if let Some(node_version) = node_version {
                platform_metadata["vpNodeVersion"] = node_version.into();
            }
            let platform_mock = server.mock(|when, then| {
                when.method(GET).path(format!("/{TEST_PACKAGE_NAME}/{TEST_VERSION}"));
                then.status(200).json_body(platform_metadata);
            });

            let resolved =
                resolve_version("latest", "darwin-arm64", Some(&server.base_url())).await.unwrap();

            main_mock.assert_calls(1);
            platform_mock.assert_calls(1);
            assert_eq!(resolved.version, TEST_VERSION);
            assert_eq!(resolved.node_version.as_deref(), node_version);
        }
    }

    #[tokio::test]
    async fn test_resolve_platform_package_returns_verified_distribution() {
        let server = MockServer::start();
        let metadata_mock = server.mock(|when, then| {
            when.method(GET).path("/@voidzero-dev/vite-plus-cli-darwin-arm64/1.2.3");
            then.status(200).json_body(serde_json::json!({
                "version": TEST_VERSION,
                "dist": dist_with_provenance("https://slsa.dev/provenance/v1"),
            }));
        });

        let resolved =
            resolve_platform_package(TEST_VERSION, "darwin-arm64", Some(&server.base_url()))
                .await
                .unwrap();

        metadata_mock.assert();
        assert_eq!(resolved.version, TEST_VERSION);
        assert_eq!(resolved.platform_tarball_url, "https://registry.example.test/platform.tgz");
        assert_eq!(resolved.platform_integrity, "sha512-test");
        assert!(resolved.node_version.is_none());
    }

    #[tokio::test]
    async fn test_resolve_preview_without_provenance_from_custom_registry() {
        let version = "0.0.0-commit.0123456789abcdef0123456789abcdef01234567";
        let server = MockServer::start();
        let metadata = serde_json::json!({
            "version": version,
            "vpNodeVersion": "24.22.1",
            "dist": {
                "tarball": format!("{}/platform.tgz", server.base_url()),
                "integrity": "sha512-preview",
            },
        });
        let main_mock = server.mock(|when, then| {
            when.method(GET).path("/vite-plus/preview");
            then.status(200).json_body(metadata.clone());
        });
        let platform_mock = server.mock(|when, then| {
            when.method(GET).path(format!("/{TEST_PACKAGE_NAME}/{version}"));
            then.status(200).json_body(metadata);
        });

        let resolved =
            resolve_version("preview", "darwin-arm64", Some(&server.base_url())).await.unwrap();

        main_mock.assert();
        platform_mock.assert();
        assert_eq!(resolved.version, version);
        assert_eq!(resolved.platform_tarball_url, format!("{}/platform.tgz", server.base_url()));
        assert_eq!(resolved.platform_integrity, "sha512-preview");
        assert_eq!(resolved.node_version.as_deref(), Some("24.22.1"));
        assert!(resolved.node_engines.is_none());
    }

    #[tokio::test]
    async fn test_resolve_version_reads_node_engines_from_the_main_package() {
        let version = "0.0.0-commit.0123456789abcdef0123456789abcdef01234567";
        let server = MockServer::start();
        let dist = serde_json::json!({
            "tarball": format!("{}/platform.tgz", server.base_url()),
            "integrity": "sha512-preview",
        });
        server.mock(|when, then| {
            when.method(GET).path("/vite-plus/preview");
            then.status(200).json_body(serde_json::json!({
                "version": version,
                "engines": { "node": "^22.18.0 || >=24.11.0" },
                "dist": dist,
            }));
        });
        // The platform package declares a looser range, which must not be used.
        server.mock(|when, then| {
            when.method(GET).path(format!("/{TEST_PACKAGE_NAME}/{version}"));
            then.status(200).json_body(serde_json::json!({
                "version": version,
                "engines": { "node": ">=20.0.0" },
                "dist": dist,
            }));
        });

        let resolved =
            resolve_version("preview", "darwin-arm64", Some(&server.base_url())).await.unwrap();

        assert_eq!(resolved.node_engines.as_deref(), Some("^22.18.0 || >=24.11.0"));
    }

    #[tokio::test]
    async fn test_resolve_version_rejects_a_version_that_is_not_semver() {
        for version in ["../escape", "/tmp/escape", "current", "", "1.2.3/../.."] {
            let server = MockServer::start();
            server.mock(|when, then| {
                when.method(GET).path("/vite-plus/latest");
                then.status(200).json_body(serde_json::json!({
                    "version": version,
                    "dist": { "tarball": "", "integrity": "" },
                }));
            });
            let platform_mock = server.mock(|when, then| {
                when.method(GET).path_includes("/@voidzero-dev/");
                then.status(200);
            });

            let error = resolve_version("latest", "darwin-arm64", Some(&server.base_url()))
                .await
                .unwrap_err();

            assert_eq!(platform_mock.hits(), 0, "{version:?}");
            assert!(error.to_string().contains("Invalid version"), "{version:?}: {error}");
        }
    }

    #[tokio::test]
    async fn test_resolve_platform_package_rejects_before_returning_distribution() {
        let server = MockServer::start();
        let metadata_mock = server.mock(|when, then| {
            when.method(GET).path("/@voidzero-dev/vite-plus-cli-darwin-arm64/1.2.3");
            then.status(200).json_body(serde_json::json!({
                "version": TEST_VERSION,
                "dist": {
                    "tarball": format!("{}/platform.tgz", server.base_url()),
                    "integrity": "sha512-test",
                }
            }));
        });
        let tarball_mock = server.mock(|when, then| {
            when.method(GET).path("/platform.tgz");
            then.status(200).body("must not be downloaded");
        });

        let error =
            resolve_platform_package(TEST_VERSION, "darwin-arm64", Some(&server.base_url()))
                .await
                .unwrap_err();

        metadata_mock.assert();
        assert_eq!(tarball_mock.hits(), 0);
        assert!(matches!(error, Error::UnsupportedPlatformPackageProvenance { .. }));
        assert!(error.to_string().contains(TEST_PACKAGE_NAME));
        assert!(error.to_string().contains(TEST_VERSION));
    }

    /// A registry 404 means the platform package, or this version of it, does
    /// not exist.
    #[tokio::test]
    async fn test_resolve_platform_package_hints_at_the_platform_on_404() {
        let server = MockServer::start();
        let metadata_mock = server.mock(|when, then| {
            when.method(GET).path("/@voidzero-dev/vite-plus-cli-darwin-arm64/1.2.3");
            then.status(404);
        });

        let error =
            resolve_platform_package(TEST_VERSION, "darwin-arm64", Some(&server.base_url()))
                .await
                .unwrap_err()
                .to_string();

        metadata_mock.assert();
        assert!(error.contains("Your platform (darwin-arm64) may not be supported."), "{error}");
    }

    /// A registry outage, like a TLS or proxy failure, says nothing about the
    /// platform.
    #[tokio::test]
    async fn test_resolve_platform_package_omits_the_platform_hint_on_other_errors() {
        let server = MockServer::start();
        let metadata_mock = server.mock(|when, then| {
            when.method(GET).path("/@voidzero-dev/vite-plus-cli-darwin-arm64/1.2.3");
            then.status(500);
        });

        // The default client retries a 500 three times with a backoff of seconds.
        let client = HttpClient::with_config(0, 0);
        let error = resolve_platform_package_with(
            &client,
            TEST_VERSION,
            "darwin-arm64",
            Some(&server.base_url()),
        )
        .await
        .unwrap_err()
        .to_string();

        metadata_mock.assert();
        assert!(error.contains("Failed to fetch CLI package metadata"), "{error}");
        assert!(!error.contains("may not be supported"), "{error}");
    }
}
