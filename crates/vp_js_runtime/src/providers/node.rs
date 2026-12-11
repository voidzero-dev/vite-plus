//! Node.js runtime provider implementation.

use std::time::{SystemTime, UNIX_EPOCH};

use js_semver::{Range, Version};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

// Only referenced on non-musl builds, where official releases are signed.
#[cfg(not(target_env = "musl"))]
use crate::provider::ShasumsSignature;
use crate::{
    Error, Platform,
    download::fetch_json_with_cache_headers,
    platform::Os,
    provider::{ArchiveFormat, DownloadInfo, HashVerification, JsRuntimeProvider},
};

/// Default Node.js distribution base URL
#[cfg(not(target_env = "musl"))]
const DEFAULT_NODE_DIST_URL: &str = "https://nodejs.org/dist";

/// Unofficial builds URL for musl (official nodejs.org only provides glibc binaries)
#[cfg(target_env = "musl")]
const DEFAULT_NODE_DIST_URL: &str = "https://unofficial-builds.nodejs.org/download/release";

/// Environment variable to override the Node.js distribution URL

/// Default cache TTL in seconds (1 hour)
const DEFAULT_CACHE_TTL_SECS: u64 = 3600;

/// A single entry from the Node.js version index
#[derive(Deserialize, Serialize, Debug, Clone)]
pub struct NodeVersionEntry {
    /// Version string (e.g., "v25.5.0")
    pub version: Str,
    /// LTS information
    #[serde(default)]
    pub lts: LtsInfo,
}

impl NodeVersionEntry {
    /// Check if this version is an LTS release.
    #[must_use]
    pub const fn is_lts(&self) -> bool {
        matches!(self.lts, LtsInfo::Codename(_))
    }
}

/// LTS field can be false or a codename string
#[derive(Deserialize, Serialize, Debug, Clone, Default)]
#[serde(untagged)]
pub enum LtsInfo {
    /// Not an LTS release
    #[default]
    NotLts,
    /// Boolean false (not LTS)
    Boolean(bool),
    /// LTS codename (e.g., "Jod")
    Codename(Str),
}

/// Cached version index with expiration
#[derive(Clone, Deserialize, Serialize, Debug)]
struct VersionIndexCache {
    /// Unix timestamp when cache expires
    expires_at: u64,
    /// `ETag` from HTTP response (for conditional requests)
    #[serde(default)]
    etag: Option<Str>,
    /// Fingerprint of the distribution URL the index came from, because another
    /// mirror can publish other versions. See [`source_fingerprint`].
    #[serde(default)]
    source_fingerprint: Option<Str>,
    /// Cached version entries
    versions: Vec<NodeVersionEntry>,
}

/// Node.js runtime provider
#[derive(Debug, Default)]
pub struct NodeProvider;

impl NodeProvider {
    /// Create a new `NodeProvider`
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    /// Check if a version string is an exact version (not a range).
    ///
    /// Returns `true` for exact versions like "20.18.0", "22.13.1".
    /// Returns `false` for ranges like "^20.18.0", "~20.18.0", ">=20 <22", "20.x".
    #[must_use]
    pub fn is_exact_version(version_str: &str) -> bool {
        Version::parse(version_str).is_ok()
    }

    /// Find a locally cached version that satisfies the version requirement.
    ///
    /// This checks the local cache directory for installed Node.js versions
    /// and returns a version that satisfies the semver range. Prefers LTS
    /// versions over non-LTS versions.
    ///
    /// # Arguments
    /// * `version_req` - A semver range requirement (e.g., "^20.18.0")
    /// * `cache_dir` - The cache directory path (e.g., `<DATA>/js_runtime`)
    ///
    /// # Returns
    /// The highest LTS cached version that satisfies the requirement, or the
    /// highest non-LTS version if no LTS version matches, or `None` if no
    /// cached version matches.
    ///
    /// # Errors
    /// Returns an error if the version requirement is invalid.
    pub async fn find_cached_version(
        &self,
        version_req: &str,
        cache_dir: &AbsolutePath,
    ) -> Result<Option<Str>, Error> {
        let matches = self.matching_installs(version_req, cache_dir).await?;
        match matches.as_slice() {
            [] => Ok(None),
            // A single match needs no LTS comparison, so it must not need the network.
            [version] => {
                crate::runtime::ensure_managed_node_allowed()?;
                Ok(Some(version.to_string().into()))
            }
            _ => {
                let index = self.fetch_version_index().await?;
                Ok(Self::preferred_install(&matches, &index))
            }
        }
    }

    /// Like `find_cached_version`, but never fetch the index to determine LTS status.
    /// A single matching install wins regardless of its LTS status.
    pub async fn find_cached_version_offline(&self, version_req: &str) -> Option<Str> {
        crate::runtime::ensure_managed_node_allowed().ok()?;
        let cache_dir = crate::cache::runtime_root();
        let matches = self.matching_installs(version_req, &cache_dir).await.ok()?;
        match matches.as_slice() {
            [] => None,
            [version] => Some(version.to_string().into()),
            _ => {
                let cache = load_cache(&index_cache_path()).await?;
                Self::preferred_install(&matches, &cache.versions)
            }
        }
    }

    /// Resolve `lts` or `latest` from the cached version index without fetching it.
    /// As in the offline fallback of [`Self::fetch_version_index`], any cached index answers.
    pub async fn resolve_cached_alias(&self, alias: &str) -> Option<Str> {
        crate::runtime::ensure_managed_node_allowed().ok()?;
        let cache = load_cache(&index_cache_path()).await?;
        if alias.eq_ignore_ascii_case("lts") {
            find_latest_lts_version(&cache.versions).ok()
        } else if Self::is_latest_alias(alias) {
            find_absolute_latest_version(&cache.versions).ok()
        } else {
            None
        }
    }

    async fn matching_installs(
        &self,
        version_req: &str,
        cache_dir: &AbsolutePath,
    ) -> Result<Vec<Version>, Error> {
        let node_cache = cache_dir.join("node");

        // List directories in cache
        let mut entries = match tokio::fs::read_dir(&node_cache).await {
            Ok(entries) => entries,
            Err(_) => return Ok(Vec::new()), // Cache dir doesn't exist
        };

        let range = Range::parse(version_req)?;
        let mut matching_versions: Vec<Version> = Vec::new();
        let platform = Platform::current();

        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().to_string();
            // Skip non-version entries (index_cache.json, .lock files)
            if let Ok(version) = Version::parse(&name) {
                // Check if binary exists (valid installation)
                let binary_path = node_cache.join(&name).join(self.binary_relative_path(platform));
                if tokio::fs::try_exists(&binary_path).await.unwrap_or(false)
                    && range.satisfies(&version)
                {
                    matching_versions.push(version);
                }
            }
        }

        Ok(matching_versions)
    }

    fn preferred_install(
        matching_versions: &[Version],
        version_index: &[NodeVersionEntry],
    ) -> Option<Str> {
        let lts_versions: std::collections::HashSet<&str> = version_index
            .iter()
            .filter(|entry| entry.is_lts())
            .map(|entry| entry.version.strip_prefix('v').unwrap_or(&entry.version))
            .collect();

        // LTS status takes precedence over the version number.
        matching_versions
            .iter()
            .max_by_key(|&version| (lts_versions.contains(version.to_string().as_str()), version))
            .map(|version| version.to_string().into())
    }

    /// Get the archive format for a platform
    const fn archive_format(platform: Platform) -> ArchiveFormat {
        match platform.os {
            Os::Windows => ArchiveFormat::Zip,
            Os::Linux | Os::Android | Os::Darwin => ArchiveFormat::TarGz,
        }
    }

    /// Fetch the version index from nodejs.org/dist/index.json with HTTP caching.
    ///
    /// Uses ETag-based conditional requests to minimize bandwidth when cache expires.
    /// If a network error occurs and a local cache exists (even if expired), returns
    /// the cached version with a warning log instead of failing.
    ///
    /// # Errors
    ///
    /// Returns an error only if the download fails and no local cache exists.
    pub async fn fetch_version_index(&self) -> Result<Vec<NodeVersionEntry>, Error> {
        // VP_ENV_FORBIDDEN resolves no managed versions, even from the cache.
        crate::runtime::ensure_managed_node_allowed()?;
        let cache_path = index_cache_path();

        // Try to load from cache
        let Some(cache) = load_cache(&cache_path).await else {
            // No cache - must fetch
            return self.fetch_and_cache(&cache_path).await;
        };

        // Another mirror can publish other versions, so only this mirror's cache
        // may answer while fresh or revalidate with its `ETag`.
        if cache.from_current_mirror() {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();

            // If cache is still fresh, use it
            if now < cache.expires_at {
                tracing::debug!(
                    "Using cached version index (expires in {}s)",
                    cache.expires_at - now
                );
                return Ok(cache.versions);
            }

            // Cache expired - try conditional request with ETag if available
            if let Some(ref etag) = cache.etag {
                tracing::debug!("Cache expired, trying conditional request with ETag");
                match self.fetch_with_etag(etag, &cache, &cache_path).await {
                    Ok(versions) => return Ok(versions),
                    Err(e) => {
                        // Network error with ETag request - return cached version
                        tracing::warn!("Conditional request failed: {e}, using expired cache");
                        return Ok(cache.versions);
                    }
                }
            }
        }

        // Full fetch. When the mirror cannot answer, any cached list still resolves
        // installed runtimes, which beats failing.
        tracing::debug!("Fetching the version index without a usable cache entry");
        match self.fetch_and_cache(&cache_path).await {
            Ok(versions) => Ok(versions),
            Err(e) => {
                tracing::warn!("Failed to fetch version index: {e}, using the cached index");
                Ok(cache.versions)
            }
        }
    }

    /// Try conditional fetch with `ETag`, returns cached versions if 304
    async fn fetch_with_etag(
        &self,
        etag: &str,
        cache: &VersionIndexCache,
        cache_path: &AbsolutePathBuf,
    ) -> Result<Vec<NodeVersionEntry>, Error> {
        let base_url = get_dist_url();
        let index_url = vt_str::format!("{base_url}/index.json");

        let response =
            fetch_json_with_cache_headers::<Vec<NodeVersionEntry>>(&index_url, Some(etag)).await?;

        if response.not_modified {
            // Server confirmed data hasn't changed, refresh TTL
            tracing::debug!("Server returned 304 Not Modified, refreshing cache TTL");
            let new_cache = VersionIndexCache {
                expires_at: calculate_expires_at(response.max_age),
                ..cache.clone()
            };
            save_cache(cache_path, &new_cache).await;
            return Ok(new_cache.versions);
        }

        // Got new data
        let versions = response.body.ok_or_else(|| Error::VersionIndexParseFailed {
            reason: "Empty response body".into(),
        })?;

        let new_cache = VersionIndexCache {
            expires_at: calculate_expires_at(response.max_age),
            etag: response.etag,
            source_fingerprint: Some(source_fingerprint(&base_url)),
            versions: versions.clone(),
        };
        save_cache(cache_path, &new_cache).await;

        Ok(versions)
    }

    /// Fetch the version index and cache it.
    async fn fetch_and_cache(
        &self,
        cache_path: &AbsolutePathBuf,
    ) -> Result<Vec<NodeVersionEntry>, Error> {
        let base_url = get_dist_url();
        let index_url = vt_str::format!("{base_url}/index.json");

        let response =
            fetch_json_with_cache_headers::<Vec<NodeVersionEntry>>(&index_url, None).await?;

        let versions = response.body.ok_or_else(|| Error::VersionIndexParseFailed {
            reason: "Empty response body".into(),
        })?;

        let cache = VersionIndexCache {
            expires_at: calculate_expires_at(response.max_age),
            etag: response.etag,
            source_fingerprint: Some(source_fingerprint(&base_url)),
            versions: versions.clone(),
        };
        save_cache(cache_path, &cache).await;

        Ok(versions)
    }

    /// Resolve a version requirement (e.g., "^24.4.0") to an exact version.
    ///
    /// Returns the highest version that satisfies the semver range.
    /// Uses npm-compatible semver range parsing.
    ///
    /// # Errors
    ///
    /// Returns an error if no matching version is found or if the version requirement is invalid.
    pub async fn resolve_version(&self, version_req: &str) -> Result<Str, Error> {
        let versions = self.fetch_version_index().await?;
        resolve_version_from_list(version_req, &versions)
    }

    /// Get the latest LTS version with the highest version number.
    ///
    /// # Errors
    ///
    /// Returns an error if no LTS version is found or the version index cannot be fetched.
    pub async fn resolve_latest_version(&self) -> Result<Str, Error> {
        let versions = self.fetch_version_index().await?;
        find_latest_lts_version(&versions)
    }

    /// Get the absolute latest stable version, including non-LTS.
    ///
    /// Pre-release versions are excluded.
    ///
    /// # Errors
    ///
    /// Returns an error if no stable version is found or the version index cannot be fetched.
    pub async fn resolve_absolute_latest_version(&self) -> Result<Str, Error> {
        let versions = self.fetch_version_index().await?;
        find_absolute_latest_version(&versions)
    }

    /// Check if a version string is an LTS alias (e.g., `lts/*`, `lts/iron`, `lts/-1`).
    ///
    /// Returns `true` for LTS alias formats:
    /// - `lts/*` - Latest LTS version
    /// - `lts/<codename>` - Specific LTS line (e.g., `lts/iron`, `lts/jod`)
    /// - `lts/-n` - Nth-highest LTS line (e.g., `lts/-1` for second highest)
    #[must_use]
    pub fn is_lts_alias(version: &str) -> bool {
        version.starts_with("lts/")
    }

    /// Check if a version string is a "latest" alias.
    ///
    /// Returns `true` for:
    /// - `latest` - The absolute latest Node.js version (including non-LTS)
    #[must_use]
    pub const fn is_latest_alias(version: &str) -> bool {
        version.eq_ignore_ascii_case("latest")
    }

    /// Check if a version string is any kind of alias (lts/* or latest).
    #[must_use]
    pub fn is_version_alias(version: &str) -> bool {
        Self::is_lts_alias(version) || Self::is_latest_alias(version)
    }

    /// Resolve an LTS alias to an exact version.
    ///
    /// # Supported Formats
    ///
    /// - `lts/*` - Returns the latest LTS version
    /// - `lts/<codename>` - Returns the highest version for that LTS line (e.g., `lts/iron` → 20.x)
    /// - `lts/-n` - Returns the nth-highest LTS line (e.g., `lts/-1` → second highest)
    ///
    /// # Errors
    ///
    /// Returns an error if:
    /// - The alias format is invalid
    /// - The codename is not recognized
    /// - The offset is too large (not enough LTS lines)
    pub async fn resolve_lts_alias(&self, alias: &str) -> Result<Str, Error> {
        let suffix = alias
            .strip_prefix("lts/")
            .ok_or_else(|| Error::InvalidLtsAlias { alias: alias.into() })?;

        // lts/* - latest LTS
        if suffix == "*" {
            return self.resolve_latest_version().await;
        }

        // lts/-n - nth-highest LTS (e.g., lts/-1 = second highest)
        if suffix.starts_with('-')
            && let Ok(n) = suffix.parse::<i32>()
            && n < 0
        {
            return self.resolve_lts_by_offset(n).await;
        }

        // lts/<codename> - specific LTS line
        self.resolve_lts_by_codename(suffix).await
    }

    /// Resolve LTS by codename (e.g., "iron" → 20.x, "jod" → 22.x).
    async fn resolve_lts_by_codename(&self, codename: &str) -> Result<Str, Error> {
        let versions = self.fetch_version_index().await?;
        let target = codename.to_lowercase();

        // Find all versions matching the codename
        let matching: Vec<_> = versions
            .iter()
            .filter(|v| matches!(&v.lts, LtsInfo::Codename(name) if name.to_lowercase() == target))
            .collect();

        if matching.is_empty() {
            return Err(Error::UnknownLtsCodename { codename: codename.into() });
        }

        // Find the highest matching version
        let highest = matching
            .into_iter()
            .filter_map(|entry| {
                let version_str = entry.version.strip_prefix('v').unwrap_or(&entry.version);
                Version::parse(version_str).ok().map(|v| (v, version_str))
            })
            .max_by(|(a, _), (b, _)| a.cmp(b));

        highest
            .map(|(_, version_str)| version_str.into())
            .ok_or_else(|| Error::UnknownLtsCodename { codename: codename.into() })
    }

    /// Resolve LTS by offset (e.g., -1 = second highest LTS line).
    ///
    /// The offset is negative: lts/-1 means "one below the latest LTS line".
    async fn resolve_lts_by_offset(&self, offset: i32) -> Result<Str, Error> {
        let versions = self.fetch_version_index().await?;

        // Get unique LTS codenames ordered by highest version in each line
        let mut lts_lines: Vec<(String, u64)> = Vec::new();

        for entry in &versions {
            if let LtsInfo::Codename(name) = &entry.lts {
                let version_str = entry.version.strip_prefix('v').unwrap_or(&entry.version);
                if let Ok(ver) = Version::parse(version_str) {
                    let key = name.to_lowercase();
                    // Only add if we haven't seen this codename yet (keeping highest version)
                    if !lts_lines.iter().any(|(n, _)| n == &key) {
                        lts_lines.push((key, ver.major));
                    }
                }
            }
        }

        // Sort by major version descending (highest first)
        lts_lines.sort_by_key(|b| std::cmp::Reverse(b.1));

        // offset is negative, so lts/-1 = index 1 (second highest)
        let index = (-offset) as usize;

        let (codename, _) = lts_lines
            .get(index)
            .ok_or_else(|| Error::InvalidLtsOffset { offset, available: lts_lines.len() })?;

        self.resolve_lts_by_codename(codename).await
    }
}

/// Find the LTS version with the highest version number from a list of versions.
///
/// # Errors
///
/// Returns an error if no LTS version is found in the list.
fn find_latest_lts_version(versions: &[NodeVersionEntry]) -> Result<Str, Error> {
    let latest_lts = versions
        .iter()
        .filter(|entry| entry.is_lts())
        .filter_map(|entry| {
            let version_str = entry.version.strip_prefix('v').unwrap_or(&entry.version);
            Version::parse(version_str).ok().map(|v| (v, version_str))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b));

    latest_lts.map(|(_, version_str)| version_str.into()).ok_or_else(|| {
        Error::VersionIndexParseFailed { reason: "No LTS version found in version index".into() }
    })
}

/// Find the absolute latest stable version, regardless of LTS status.
///
/// Pre-release versions (e.g. `v27.0.0-alpha.0.0.0`) are excluded even when
/// they appear first in the version index.
///
/// # Errors
///
/// Returns an error if the list contains no stable version.
pub fn find_absolute_latest_version(versions: &[NodeVersionEntry]) -> Result<Str, Error> {
    versions
        .iter()
        .filter_map(|entry| {
            let version_str = entry.version.strip_prefix('v').unwrap_or(&entry.version);
            Version::parse(version_str)
                .ok()
                .filter(|version| version.pre_release.is_empty())
                .map(|version| (version, version_str))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, version_str)| version_str.into())
        .ok_or_else(|| Error::VersionIndexParseFailed {
            reason: "No stable Node.js version found in version index".into(),
        })
}

/// Resolve a version requirement to a matching version from a list.
///
/// Prefers LTS versions over non-LTS versions. Returns the highest LTS version
/// that satisfies the range, or falls back to the highest non-LTS version if
/// no LTS version matches.
///
/// # Errors
///
/// Returns an error if no matching version is found or if the version requirement is invalid.
pub fn resolve_version_from_list(
    version_req: &str,
    versions: &[NodeVersionEntry],
) -> Result<Str, Error> {
    let range = Range::parse(version_req)?;

    // Collect all matching versions with their LTS status
    let matching_versions: Vec<(Version, &str, bool)> = versions
        .iter()
        .filter_map(|entry| {
            let version_str = entry.version.strip_prefix('v').unwrap_or(&entry.version);
            Version::parse(version_str)
                .ok()
                .filter(|v| range.satisfies(v))
                .map(|v| (v, version_str, entry.is_lts()))
        })
        .collect();

    // Prefer LTS versions: find highest LTS first
    let lts_max = matching_versions
        .iter()
        .filter(|(_, _, is_lts)| *is_lts)
        .max_by(|(a, _, _), (b, _, _)| a.cmp(b));

    if let Some((_, version_str, _)) = lts_max {
        return Ok((*version_str).into());
    }

    // Fallback to highest non-LTS version
    matching_versions
        .into_iter()
        .max_by(|(a, _, _), (b, _, _)| a.cmp(b))
        .map(|(_, version_str, _)| version_str.into())
        .ok_or_else(|| Error::NoMatchingVersion { version_req: version_req.into() })
}

/// Load cache from file.
fn index_cache_path() -> AbsolutePathBuf {
    crate::cache::runtime_root().join("node/index_cache.json")
}

async fn load_cache(cache_path: &AbsolutePathBuf) -> Option<VersionIndexCache> {
    let content = tokio::fs::read_to_string(cache_path).await.ok()?;
    serde_json::from_str(&content).ok()
}

impl VersionIndexCache {
    /// Whether the current distribution URL served this index. A cache from a
    /// release that did not record its source counts as another mirror's.
    fn from_current_mirror(&self) -> bool {
        self.source_fingerprint.as_deref() == Some(source_fingerprint(&get_dist_url()).as_str())
    }
}

/// An irreversible fingerprint of a distribution URL for the index cache.
///
/// A private mirror URL can carry credentials or an access token, so the cache
/// stores this hash instead of the URL.
fn source_fingerprint(url: &str) -> Str {
    vt_str::format!("sha256.{}", hex::encode(Sha256::digest(url.as_bytes())))
}

/// Save cache to file.
async fn save_cache(cache_path: &AbsolutePathBuf, cache: &VersionIndexCache) {
    // Ensure cache directory exists
    if let Some(parent) = cache_path.parent() {
        tokio::fs::create_dir_all(parent).await.ok();
    }

    // Write cache file (ignore errors)
    if let Ok(cache_json) = serde_json::to_vec(cache) {
        vp_shared::replace_file(cache_path, cache_json.as_slice()).ok();
    }
}

/// Calculate expiration timestamp from `max_age` or default TTL.
fn calculate_expires_at(max_age: Option<u64>) -> u64 {
    let ttl = max_age.unwrap_or(DEFAULT_CACHE_TTL_SECS);
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() + ttl
}

/// Get the Node.js distribution base URL
///
/// Returns the value of `VP_NODE_DIST_MIRROR` environment variable if set,
/// otherwise returns the default `https://nodejs.org/dist`.
fn get_dist_url() -> Str {
    vp_shared::EnvConfig::get().node_dist_mirror.as_deref().map_or_else(
        || DEFAULT_NODE_DIST_URL.into(),
        |url| Str::from(url.trim_end_matches('/').to_string()),
    )
}

/// Whether `base_url` points at the official `nodejs.org` distribution, which
/// always publishes the clearsigned `SHASUMS256.txt.asc`. Signature
/// verification is required for the official host (even when reached through
/// `VP_NODE_DIST_MIRROR`) and best-effort for any other mirror.
#[cfg(not(target_env = "musl"))]
fn is_official_dist_host(base_url: &str) -> bool {
    let authority =
        base_url.split_once("://").map_or(base_url, |(_, rest)| rest).split(['/', '?', '#']).next();
    let host = authority
        .unwrap_or_default()
        // Drop any `userinfo@` prefix and `:port` suffix, then a trailing dot.
        .rsplit('@')
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default()
        .trim_end_matches('.');
    host.eq_ignore_ascii_case("nodejs.org")
}

impl JsRuntimeProvider for NodeProvider {
    fn name(&self) -> &'static str {
        "node"
    }

    fn platform_string(&self, platform: Platform) -> Result<Str, Error> {
        let os = match platform.os {
            Os::Linux => "linux",
            Os::Darwin => "darwin",
            Os::Windows => "win",
            Os::Android => {
                return Err(Error::UnsupportedPlatform {
                    platform: platform.to_string().into(),
                    runtime: self.name().into(),
                });
            }
        };
        let arch = match platform.arch {
            crate::platform::Arch::X64 => "x64",
            crate::platform::Arch::Arm64 => "arm64",
        };
        // On musl targets, append "-musl" to match unofficial-builds filename pattern
        // e.g. "linux-x64-musl" instead of "linux-x64"
        #[cfg(target_env = "musl")]
        if platform.os == Os::Linux {
            return Ok(vt_str::format!("{os}-{arch}-musl"));
        }
        Ok(vt_str::format!("{os}-{arch}"))
    }

    fn get_download_info(&self, version: &str, platform: Platform) -> Result<DownloadInfo, Error> {
        let platform_str = self.platform_string(platform)?;
        let base_url = get_dist_url();
        let format = Self::archive_format(platform);
        let ext = format.extension();

        let archive_filename: Str = vt_str::format!("node-v{version}-{platform_str}.{ext}");
        let archive_url = vt_str::format!("{base_url}/v{version}/{archive_filename}");
        let shasums_url = vt_str::format!("{base_url}/v{version}/SHASUMS256.txt");
        let extracted_dir_name = vt_str::format!("node-v{version}-{platform_str}");

        // Official nodejs.org releases publish a clearsigned SHASUMS256.txt.asc
        // signed by a Node.js releaser; verify it. The unofficial musl builds
        // (unofficial-builds.nodejs.org) publish no signature, so fall back to
        // the plain SHASUMS256.txt there.
        #[cfg(not(target_env = "musl"))]
        let signature = Some(ShasumsSignature {
            url: vt_str::format!("{base_url}/v{version}/SHASUMS256.txt.asc"),
            detached_url: vt_str::format!("{base_url}/v{version}/SHASUMS256.txt.sig"),
            // Require the signature based on the resolved host: official
            // nodejs.org always ships it (including when VP_NODE_DIST_MIRROR
            // points back at nodejs.org). A custom mirror (e.g. an internal
            // Artifactory) may publish only the archives and SHASUMS256.txt, so
            // there the signature is best-effort.
            required: is_official_dist_host(&base_url),
        });
        #[cfg(target_env = "musl")]
        let signature = None;

        Ok(DownloadInfo {
            archive_url,
            archive_filename,
            archive_format: format,
            hash_verification: HashVerification::ShasumsFile { url: shasums_url, signature },
            extracted_dir_name,
        })
    }

    fn binary_relative_path(&self, platform: Platform) -> Str {
        match platform.os {
            Os::Windows => "node.exe".into(),
            Os::Linux | Os::Android | Os::Darwin => "bin/node".into(),
        }
    }

    fn bin_dir_relative_path(&self, platform: Platform) -> Str {
        match platform.os {
            Os::Windows => "".into(),
            Os::Linux | Os::Android | Os::Darwin => "bin".into(),
        }
    }

    fn parse_shasums(&self, shasums_content: &str, filename: &str) -> Result<Str, Error> {
        // Node.js SHASUMS256.txt format: "<hash>  <filename>" (two spaces between)
        for line in shasums_content.lines() {
            let parts: Vec<&str> = line.splitn(2, "  ").collect();
            if parts.len() == 2 {
                let hash = parts[0].trim();
                let file = parts[1].trim();
                if file == filename {
                    return Ok(hash.into());
                }
            }
        }

        Err(Error::HashNotFound { filename: filename.into() })
    }
}

#[cfg(test)]
mod tests {
    use vp_shared::env_vars;

    use super::*;
    use crate::platform::{Arch, Os};

    /// A fixed version index, so alias resolution doesn't move with new Node.js releases.
    const NODE_INDEX: &str = r#"[
        {"version": "v25.1.0", "lts": false},
        {"version": "v24.11.0", "lts": "Krypton"},
        {"version": "v24.10.0", "lts": false},
        {"version": "v22.21.0", "lts": "Jod"},
        {"version": "v22.20.0", "lts": "Jod"},
        {"version": "v21.0.0", "lts": false},
        {"version": "v20.19.0", "lts": "Iron"},
        {"version": "v20.18.0", "lts": "Iron"},
        {"version": "v20.17.0", "lts": "Iron"}
    ]"#;

    /// Run `test` against a local mirror serving [`NODE_INDEX`] with an empty `VP_HOME`.
    /// The index cache must absorb repeated lookups, so the mirror expects one request.
    async fn with_mock_index<Fut: Future<Output = ()>>(test: impl FnOnce(NodeProvider) -> Fut) {
        use httpmock::prelude::*;

        let vp_home = tempfile::TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        let index = server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200).body(NODE_INDEX);
            })
            .await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
            ],
            |_| test(NodeProvider::new()),
        )
        .await;
        index.assert_hits_async(1).await;
    }

    #[test]
    fn test_platform_string() {
        let provider = NodeProvider::new();

        #[cfg(not(target_env = "musl"))]
        let cases = [
            (Platform { os: Os::Linux, arch: Arch::X64 }, "linux-x64"),
            (Platform { os: Os::Linux, arch: Arch::Arm64 }, "linux-arm64"),
            (Platform { os: Os::Darwin, arch: Arch::X64 }, "darwin-x64"),
            (Platform { os: Os::Darwin, arch: Arch::Arm64 }, "darwin-arm64"),
            (Platform { os: Os::Windows, arch: Arch::X64 }, "win-x64"),
            (Platform { os: Os::Windows, arch: Arch::Arm64 }, "win-arm64"),
        ];
        #[cfg(target_env = "musl")]
        let cases = [
            (Platform { os: Os::Linux, arch: Arch::X64 }, "linux-x64-musl"),
            (Platform { os: Os::Linux, arch: Arch::Arm64 }, "linux-arm64-musl"),
            (Platform { os: Os::Darwin, arch: Arch::X64 }, "darwin-x64"),
            (Platform { os: Os::Darwin, arch: Arch::Arm64 }, "darwin-arm64"),
            (Platform { os: Os::Windows, arch: Arch::X64 }, "win-x64"),
            (Platform { os: Os::Windows, arch: Arch::Arm64 }, "win-arm64"),
        ];

        for (platform, expected) in cases {
            assert_eq!(provider.platform_string(platform).unwrap(), expected);
        }

        for (arch, expected) in [(Arch::X64, "android-x64"), (Arch::Arm64, "android-arm64")] {
            let platform = Platform { os: Os::Android, arch };
            let err = provider.platform_string(platform).unwrap_err();
            assert!(
                matches!(
                    err,
                    Error::UnsupportedPlatform { ref platform, ref runtime }
                        if platform == expected && runtime == "node"
                ),
                "unexpected error: {err:?}"
            );
        }
    }

    #[test]
    fn test_get_download_info_rejects_android() {
        let provider = NodeProvider::new();
        let platform = Platform { os: Os::Android, arch: Arch::Arm64 };
        let err = provider.get_download_info("22.13.1", platform).unwrap_err();
        assert!(
            matches!(
                err,
                Error::UnsupportedPlatform { ref platform, ref runtime }
                    if platform == "android-arm64" && runtime == "node"
            ),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn test_get_download_info() {
        let provider = NodeProvider::new();
        let platform = Platform { os: Os::Linux, arch: Arch::X64 };

        // Clear VP_NODE_DIST_MIRROR so this exercises the
        // official (default) source where signature verification is required.
        let info = vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, Some(std::env::temp_dir().as_os_str())),
                (env_vars::VP_NODE_DIST_MIRROR, None),
            ],
            |_| provider.get_download_info("22.13.1", platform).unwrap(),
        );

        #[cfg(not(target_env = "musl"))]
        {
            assert_eq!(info.archive_filename, "node-v22.13.1-linux-x64.tar.gz");
            assert_eq!(
                info.archive_url,
                "https://nodejs.org/dist/v22.13.1/node-v22.13.1-linux-x64.tar.gz"
            );
            assert_eq!(info.extracted_dir_name, "node-v22.13.1-linux-x64");
            if let HashVerification::ShasumsFile { url, signature } = &info.hash_verification {
                assert_eq!(url, "https://nodejs.org/dist/v22.13.1/SHASUMS256.txt");
                let signature = signature.as_ref().expect("official builds are signature-verified");
                assert_eq!(signature.url, "https://nodejs.org/dist/v22.13.1/SHASUMS256.txt.asc");
                assert_eq!(
                    signature.detached_url,
                    "https://nodejs.org/dist/v22.13.1/SHASUMS256.txt.sig"
                );
                assert!(signature.required, "official builds must require signature verification");
            } else {
                panic!("Expected ShasumsFile verification");
            }
        }
        #[cfg(target_env = "musl")]
        {
            assert_eq!(info.archive_filename, "node-v22.13.1-linux-x64-musl.tar.gz");
            assert_eq!(
                info.archive_url,
                "https://unofficial-builds.nodejs.org/download/release/v22.13.1/node-v22.13.1-linux-x64-musl.tar.gz"
            );
            assert_eq!(info.extracted_dir_name, "node-v22.13.1-linux-x64-musl");
            if let HashVerification::ShasumsFile { url, signature } = &info.hash_verification {
                assert_eq!(
                    url,
                    "https://unofficial-builds.nodejs.org/download/release/v22.13.1/SHASUMS256.txt"
                );
                // Unofficial musl builds publish no PGP signature.
                assert!(signature.is_none(), "musl builds have no signature to verify");
            } else {
                panic!("Expected ShasumsFile verification");
            }
        }
        assert_eq!(info.archive_format, ArchiveFormat::TarGz);
    }

    // A custom mirror (VP_NODE_DIST_MIRROR) may publish only the archives and
    // plain SHASUMS256.txt, so signature verification there is best-effort.
    #[cfg(not(target_env = "musl"))]
    #[test]
    fn test_get_download_info_custom_mirror_signature_optional() {
        let provider = NodeProvider::new();
        let platform = Platform { os: Os::Linux, arch: Arch::X64 };

        let info = vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (
                    env_vars::VP_NODE_DIST_MIRROR,
                    std::ffi::OsStr::new("https://mirror.example/node"),
                ),
            ],
            |_| provider.get_download_info("22.13.1", platform).unwrap(),
        );

        if let HashVerification::ShasumsFile { url, signature } = &info.hash_verification {
            assert_eq!(url, "https://mirror.example/node/v22.13.1/SHASUMS256.txt");
            let signature =
                signature.as_ref().expect("signature URL is still provided for mirrors");
            assert_eq!(signature.url, "https://mirror.example/node/v22.13.1/SHASUMS256.txt.asc");
            assert!(!signature.required, "custom mirror signature must be best-effort");
        } else {
            panic!("Expected ShasumsFile verification");
        }
    }

    // A mirror pointed back at the official nodejs.org host must still require
    // the signature (required is based on the resolved host, not merely whether
    // VP_NODE_DIST_MIRROR is set).
    #[cfg(not(target_env = "musl"))]
    #[test]
    fn test_get_download_info_official_mirror_requires_signature() {
        let provider = NodeProvider::new();
        let platform = Platform { os: Os::Linux, arch: Arch::X64 };

        let info = vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (
                    env_vars::VP_NODE_DIST_MIRROR,
                    std::ffi::OsStr::new("https://nodejs.org/download/release"),
                ),
            ],
            |_| provider.get_download_info("22.13.1", platform).unwrap(),
        );

        if let HashVerification::ShasumsFile { signature, .. } = &info.hash_verification {
            let signature = signature.as_ref().expect("official host is signature-verified");
            assert!(
                signature.required,
                "an official nodejs.org mirror URL must still require the signature"
            );
        } else {
            panic!("Expected ShasumsFile verification");
        }
    }

    #[cfg(not(target_env = "musl"))]
    #[test]
    fn test_is_official_dist_host() {
        assert!(is_official_dist_host("https://nodejs.org/dist"));
        assert!(is_official_dist_host("https://nodejs.org/download/release"));
        assert!(is_official_dist_host("https://NODEJS.ORG/dist"));
        // Official host reached via userinfo, port, or a trailing dot still counts.
        assert!(is_official_dist_host("https://user@nodejs.org/dist"));
        assert!(is_official_dist_host("https://nodejs.org:443/dist"));
        assert!(is_official_dist_host("https://nodejs.org./dist"));
        assert!(!is_official_dist_host("https://npmmirror.com/mirrors/node"));
        assert!(!is_official_dist_host("https://unofficial-builds.nodejs.org/download/release"));
        assert!(!is_official_dist_host("https://artifactory.internal/node"));
        // A look-alike host must not be mistaken for the official one.
        assert!(!is_official_dist_host("https://nodejs.org.evil.com/dist"));
        assert!(!is_official_dist_host("https://evil.com/nodejs.org"));
    }

    #[test]
    fn test_get_download_info_windows() {
        let provider = NodeProvider::new();
        let platform = Platform { os: Os::Windows, arch: Arch::X64 };

        let info = provider.get_download_info("22.13.1", platform).unwrap();

        assert_eq!(info.archive_filename, "node-v22.13.1-win-x64.zip");
        assert_eq!(info.archive_format, ArchiveFormat::Zip);
    }

    #[test]
    fn test_binary_relative_path() {
        let provider = NodeProvider::new();

        assert_eq!(
            provider.binary_relative_path(Platform { os: Os::Linux, arch: Arch::X64 }),
            "bin/node"
        );
        assert_eq!(
            provider.binary_relative_path(Platform { os: Os::Android, arch: Arch::Arm64 }),
            "bin/node"
        );
        assert_eq!(
            provider.binary_relative_path(Platform { os: Os::Darwin, arch: Arch::Arm64 }),
            "bin/node"
        );
        assert_eq!(
            provider.binary_relative_path(Platform { os: Os::Windows, arch: Arch::X64 }),
            "node.exe"
        );
    }

    #[test]
    fn test_bin_dir_relative_path() {
        let provider = NodeProvider::new();

        assert_eq!(
            provider.bin_dir_relative_path(Platform { os: Os::Linux, arch: Arch::X64 }),
            "bin"
        );
        assert_eq!(
            provider.bin_dir_relative_path(Platform { os: Os::Android, arch: Arch::Arm64 }),
            "bin"
        );
        assert_eq!(
            provider.bin_dir_relative_path(Platform { os: Os::Windows, arch: Arch::X64 }),
            ""
        );
    }

    #[test]
    fn test_parse_shasums() {
        let provider = NodeProvider::new();

        let content = r"abc123def456  node-v22.13.1-linux-x64.tar.gz
789xyz000111  node-v22.13.1-darwin-arm64.tar.gz
fedcba987654  node-v22.13.1-win-x64.zip";

        assert_eq!(
            provider.parse_shasums(content, "node-v22.13.1-linux-x64.tar.gz").unwrap(),
            "abc123def456"
        );
        assert_eq!(
            provider.parse_shasums(content, "node-v22.13.1-darwin-arm64.tar.gz").unwrap(),
            "789xyz000111"
        );
        assert_eq!(
            provider.parse_shasums(content, "node-v22.13.1-win-x64.zip").unwrap(),
            "fedcba987654"
        );

        // Test missing filename
        let result = provider.parse_shasums(content, "nonexistent.tar.gz");
        assert!(result.is_err());
    }

    #[test]
    fn test_get_dist_url_default() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, Some(std::env::temp_dir().as_os_str())),
                (env_vars::VP_NODE_DIST_MIRROR, None),
            ],
            |_| assert_eq!(get_dist_url(), DEFAULT_NODE_DIST_URL),
        );
    }

    #[test]
    fn test_get_dist_url_with_mirror() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new("https://nodejs.org/dist")),
            ],
            |_| assert_eq!(get_dist_url(), "https://nodejs.org/dist"),
        );
    }

    #[test]
    fn test_get_dist_url_trims_trailing_slash() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new("https://nodejs.org/dist/")),
            ],
            |_| assert_eq!(get_dist_url(), "https://nodejs.org/dist"),
        );
    }

    #[test]
    fn test_parse_lts_info() {
        // Test parsing different LTS formats
        let json_not_lts = r#"{"version": "v23.0.0", "lts": false}"#;
        let entry: NodeVersionEntry = serde_json::from_str(json_not_lts).unwrap();
        assert!(matches!(entry.lts, LtsInfo::Boolean(false)));

        let json_lts_codename = r#"{"version": "v22.12.0", "lts": "Jod"}"#;
        let entry: NodeVersionEntry = serde_json::from_str(json_lts_codename).unwrap();
        assert!(matches!(entry.lts, LtsInfo::Codename(_)));

        let json_no_lts = r#"{"version": "v23.0.0"}"#;
        let entry: NodeVersionEntry = serde_json::from_str(json_no_lts).unwrap();
        assert!(matches!(entry.lts, LtsInfo::NotLts));
    }

    #[tokio::test]
    async fn test_fetch_version_index() {
        with_mock_index(|provider| async move {
            let versions = provider.fetch_version_index().await.unwrap();
            assert_eq!(versions.len(), 9);
            assert_eq!(&*versions[0].version, "v25.1.0");
            assert!(matches!(&versions[1].lts, LtsInfo::Codename(name) if name == "Krypton"));

            // The second call is served from the index cache.
            let cached = provider.fetch_version_index().await.unwrap();
            assert_eq!(cached.len(), versions.len());
        })
        .await;
    }

    #[test]
    fn test_resolve_version_from_list_caret() {
        use super::resolve_version_from_list;

        // Mock version data in random order
        let versions = vec![
            NodeVersionEntry { version: "v20.17.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v21.0.0".into(), lts: LtsInfo::Boolean(false) },
            NodeVersionEntry { version: "v20.20.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // ^20.18.0 should match highest 20.x.x >= 20.18.0
        let result = resolve_version_from_list("^20.18.0", &versions).unwrap();
        assert_eq!(result, "20.20.0");
    }

    #[test]
    fn test_resolve_version_from_list_tilde() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.3".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.1".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.5".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // ~20.18.0 should match highest 20.18.x
        let result = resolve_version_from_list("~20.18.0", &versions).unwrap();
        assert_eq!(result, "20.18.5");
    }

    #[test]
    fn test_resolve_version_from_list_exact() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v20.17.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // Exact version should return that specific version
        let result = resolve_version_from_list("20.18.0", &versions).unwrap();
        assert_eq!(result, "20.18.0");
    }

    #[test]
    fn test_resolve_version_from_list_range() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry {
                version: "v18.20.0".into(),
                lts: LtsInfo::Codename("Hydrogen".into()),
            },
            NodeVersionEntry { version: "v20.15.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v22.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v22.10.0".into(), lts: LtsInfo::Codename("Jod".into()) },
        ];

        // >=20.0.0 <22.0.0 should match highest in range (20.18.0)
        let result = resolve_version_from_list(">=20.0.0 <22.0.0", &versions).unwrap();
        assert_eq!(result, "20.18.0");
    }

    #[test]
    fn test_resolve_version_from_list_no_match() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v22.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
        ];

        // Version that doesn't exist
        let result = resolve_version_from_list("^999.0.0", &versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_resolve_version_from_list_empty() {
        use super::resolve_version_from_list;

        let versions: Vec<NodeVersionEntry> = vec![];
        let result = resolve_version_from_list("^20.0.0", &versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_resolve_version_from_list_invalid_range() {
        use super::resolve_version_from_list;

        let versions = vec![NodeVersionEntry {
            version: "v20.18.0".into(),
            lts: LtsInfo::Codename("Iron".into()),
        }];

        // Invalid semver range
        let result = resolve_version_from_list("invalid-range", &versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_resolve_version_from_list_unordered_finds_max() {
        use super::resolve_version_from_list;

        // Versions in completely random order - the key test case
        let versions = vec![
            NodeVersionEntry { version: "v20.15.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.20.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.10.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.12.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // Should find the maximum (20.20.0), not the first (20.15.0)
        let result = resolve_version_from_list("^20.0.0", &versions).unwrap();
        assert_eq!(result, "20.20.0");
    }

    #[test]
    fn test_find_latest_lts_version() {
        use super::find_latest_lts_version;

        // Mock version data simulating Node.js index.json structure
        // Note: The index is typically sorted by version descending, but our logic
        // should find the highest LTS version regardless of order
        let versions = vec![
            // Latest non-LTS (Current)
            NodeVersionEntry { version: "v23.5.0".into(), lts: LtsInfo::Boolean(false) },
            NodeVersionEntry { version: "v23.4.0".into(), lts: LtsInfo::Boolean(false) },
            // Latest LTS line (Jod) - v22.x
            NodeVersionEntry { version: "v22.13.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v22.12.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            // Older LTS line (Iron) - v20.x
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v20.17.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            // Even older LTS
            NodeVersionEntry {
                version: "v18.20.0".into(),
                lts: LtsInfo::Codename("Hydrogen".into()),
            },
        ];

        let result = find_latest_lts_version(&versions).unwrap();

        // Should return v22.13.0 - the highest version that is LTS
        assert_eq!(result, "22.13.0");
    }

    #[test]
    fn test_find_latest_lts_version_unordered() {
        use super::find_latest_lts_version;

        // Test with versions in random order to ensure we find max, not first
        let versions = vec![
            NodeVersionEntry { version: "v20.18.0".into(), lts: LtsInfo::Codename("Iron".into()) },
            NodeVersionEntry { version: "v23.5.0".into(), lts: LtsInfo::Boolean(false) },
            NodeVersionEntry { version: "v22.12.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry {
                version: "v18.20.0".into(),
                lts: LtsInfo::Codename("Hydrogen".into()),
            },
            NodeVersionEntry { version: "v22.13.0".into(), lts: LtsInfo::Codename("Jod".into()) },
        ];

        let result = find_latest_lts_version(&versions).unwrap();

        // Should still return v22.13.0 - the highest LTS version
        assert_eq!(result, "22.13.0");
    }

    #[test]
    fn test_find_latest_lts_version_no_lts() {
        use super::find_latest_lts_version;

        // Test with no LTS versions
        let versions = vec![
            NodeVersionEntry { version: "v23.5.0".into(), lts: LtsInfo::Boolean(false) },
            NodeVersionEntry { version: "v23.4.0".into(), lts: LtsInfo::Boolean(false) },
            NodeVersionEntry { version: "v23.3.0".into(), lts: LtsInfo::NotLts },
        ];

        let result = find_latest_lts_version(&versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_find_latest_lts_version_empty() {
        use super::find_latest_lts_version;

        let versions: Vec<NodeVersionEntry> = vec![];
        let result = find_latest_lts_version(&versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_is_lts() {
        let lts_entry: NodeVersionEntry =
            serde_json::from_str(r#"{"version": "v22.12.0", "lts": "Jod"}"#).unwrap();
        assert!(lts_entry.is_lts());

        let non_lts_entry: NodeVersionEntry =
            serde_json::from_str(r#"{"version": "v23.0.0", "lts": false}"#).unwrap();
        assert!(!non_lts_entry.is_lts());

        let no_lts_field: NodeVersionEntry =
            serde_json::from_str(r#"{"version": "v23.0.0"}"#).unwrap();
        assert!(!no_lts_field.is_lts());
    }

    #[test]
    fn test_is_exact_version() {
        // Exact versions should return true
        assert!(NodeProvider::is_exact_version("20.18.0"));
        assert!(NodeProvider::is_exact_version("22.13.1"));
        assert!(NodeProvider::is_exact_version("18.20.5"));
        assert!(NodeProvider::is_exact_version("0.0.1"));
        assert!(NodeProvider::is_exact_version("v20.18.0")); // With 'v' prefix is also exact

        // Ranges and partial versions should return false
        assert!(!NodeProvider::is_exact_version("^20.18.0"));
        assert!(!NodeProvider::is_exact_version("~20.18.0"));
        assert!(!NodeProvider::is_exact_version(">=20.0.0"));
        assert!(!NodeProvider::is_exact_version(">=20 <22"));
        assert!(!NodeProvider::is_exact_version("20.x"));
        assert!(!NodeProvider::is_exact_version("20.*"));
        assert!(!NodeProvider::is_exact_version(">20.18.0"));
        assert!(!NodeProvider::is_exact_version("<22.0.0"));
        assert!(!NodeProvider::is_exact_version("20")); // Major only
        assert!(!NodeProvider::is_exact_version("20.18")); // Major.minor only

        // Invalid versions should return false
        assert!(!NodeProvider::is_exact_version("invalid"));
        assert!(!NodeProvider::is_exact_version(""));
    }

    #[tokio::test]
    async fn cached_alias_resolution_reads_only_the_local_index() {
        with_mock_index(|provider| async move {
            assert_eq!(provider.resolve_cached_alias("lts").await, None);

            let lts = provider.resolve_latest_version().await.unwrap();
            let latest = provider.resolve_absolute_latest_version().await.unwrap();
            assert_eq!(provider.resolve_cached_alias("lts").await, Some(lts));
            assert_eq!(provider.resolve_cached_alias("LATEST").await, Some(latest));
            assert_eq!(provider.resolve_cached_alias("22").await, None);
        })
        .await;
    }

    #[tokio::test]
    async fn offline_lookup_uses_only_installed_versions_and_local_lts_metadata() {
        with_mock_index(|provider| async move {
            let dir = crate::cache::runtime_root().join("node");
            let binary = provider.binary_relative_path(Platform::current());
            for version in ["24.11.0", "25.1.0"] {
                let path = dir.join(version).join(&binary);
                tokio::fs::create_dir_all(path.parent().unwrap()).await.unwrap();
                tokio::fs::write(path, "node").await.unwrap();
            }
            assert_eq!(provider.find_cached_version_offline("22.x").await, None);
            assert_eq!(
                provider.find_cached_version_offline("25.x").await.as_deref(),
                Some("25.1.0")
            );
            // Without the index, we cannot tell which matching version is LTS.
            assert_eq!(provider.find_cached_version_offline(">=24").await, None);
            assert!(!dir.join("index_cache.json").as_path().exists());

            provider.fetch_version_index().await.unwrap();
            assert_eq!(
                provider.find_cached_version_offline(">=24").await.as_deref(),
                Some("24.11.0")
            );
        })
        .await;
    }

    #[tokio::test]
    async fn single_installed_match_resolves_without_the_index() {
        use httpmock::prelude::*;

        let vp_home = tempfile::TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        let index = server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(500);
            })
            .await;
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, vp_home.path().as_os_str()),
                (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&server.base_url())),
            ],
            |_| async {
                let provider = NodeProvider::new();
                let root = crate::cache::runtime_root();
                let binary = root
                    .join("node/22.12.0")
                    .join(provider.binary_relative_path(Platform::current()));
                tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
                tokio::fs::write(binary, "node").await.unwrap();

                let found = provider.find_cached_version("^22", &root).await.unwrap();
                assert_eq!(found.as_deref(), Some("22.12.0"));
            },
        )
        .await;
        index.assert_hits_async(0).await;
    }

    #[tokio::test]
    async fn version_index_cache_belongs_to_its_mirror() {
        use httpmock::prelude::*;

        let vp_home = tempfile::TempDir::new().unwrap();
        let first = MockServer::start_async().await;
        let second = MockServer::start_async().await;
        let first_index = first
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200).body(NODE_INDEX);
            })
            .await;
        let second_index = second
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200).body(r#"[{"version": "v20.17.0", "lts": "Iron"}]"#);
            })
            .await;
        let resolve_with = |mirror: String| {
            let vp_home = vp_home.path().as_os_str().to_owned();
            async move {
                vp_shared::EnvConfig::with_vars_async(
                    [
                        (env_vars::VP_HOME, vp_home.as_os_str()),
                        (env_vars::VP_NODE_DIST_MIRROR, std::ffi::OsStr::new(&mirror)),
                    ],
                    |_| async {
                        let resolved = NodeProvider::new().resolve_version("*").await.unwrap();
                        let cache_path = crate::cache::runtime_root().join("node/index_cache.json");
                        let cache = tokio::fs::read_to_string(cache_path).await.unwrap();
                        // A private mirror URL can carry credentials, so only its hash is stored.
                        assert!(!cache.contains(&mirror), "{cache}");
                        resolved
                    },
                )
                .await
            }
        };

        assert_eq!(resolve_with(first.base_url()).await, "24.11.0");
        assert_eq!(resolve_with(second.base_url()).await, "20.17.0");
        first_index.assert_hits_async(1).await;
        second_index.assert_hits_async(1).await;

        // An unreachable mirror falls back to the index another mirror cached.
        let unreachable = MockServer::start_async().await;
        let unreachable_index = unreachable
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(500);
            })
            .await;
        assert_eq!(resolve_with(unreachable.base_url()).await, "20.17.0");
        // The client retries a failing mirror, so only require that it was tried.
        assert!(unreachable_index.hits_async().await > 0);
    }

    #[tokio::test]
    async fn version_index_cache_without_source_is_refetched() {
        with_mock_index(|provider| async move {
            let cache_path = crate::cache::runtime_root().join("node/index_cache.json");
            tokio::fs::create_dir_all(cache_path.parent().unwrap()).await.unwrap();
            let legacy = serde_json::json!({
                "expires_at": u64::MAX,
                "versions": [{ "version": "v20.17.0", "lts": "Iron" }],
            });
            tokio::fs::write(&cache_path, legacy.to_string()).await.unwrap();

            assert_eq!(provider.resolve_version("*").await.unwrap(), "24.11.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_find_cached_version() {
        use tempfile::TempDir;
        use vt_path::AbsolutePathBuf;

        let temp_dir = TempDir::new().unwrap();
        let cache_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        with_mock_index(|provider| async move {
            // Initially, no cache exists
            let result = provider.find_cached_version("^20.18.0", &cache_dir).await.unwrap();
            assert!(result.is_none());

            // Create mock cached versions
            let node_cache = cache_dir.join("node");
            tokio::fs::create_dir_all(&node_cache).await.unwrap();

            // Create version directories with mock binary
            let platform = Platform::current();
            let binary_path = provider.binary_relative_path(platform);

            for version in ["20.17.0", "20.18.0", "20.19.0", "21.0.0"] {
                let version_dir = node_cache.join(version);
                let binary_full_path = version_dir.join(&binary_path);
                tokio::fs::create_dir_all(binary_full_path.parent().unwrap()).await.unwrap();
                tokio::fs::write(&binary_full_path, "mock binary").await.unwrap();
            }

            // Create incomplete installation (no binary)
            let incomplete_dir = node_cache.join("20.20.0");
            tokio::fs::create_dir_all(&incomplete_dir).await.unwrap();

            // Test: ^20.18.0 should find highest matching version (20.19.0)
            let result = provider.find_cached_version("^20.18.0", &cache_dir).await.unwrap();
            assert_eq!(result, Some("20.19.0".into()));

            // Test: ~20.18.0 should find highest 20.18.x (only 20.18.0)
            let result = provider.find_cached_version("~20.18.0", &cache_dir).await.unwrap();
            assert_eq!(result, Some("20.18.0".into()));

            // Test: ^21.0.0 should find 21.0.0
            let result = provider.find_cached_version("^21.0.0", &cache_dir).await.unwrap();
            assert_eq!(result, Some("21.0.0".into()));

            // Test: ^22.0.0 should find nothing
            let result = provider.find_cached_version("^22.0.0", &cache_dir).await.unwrap();
            assert!(result.is_none());

            // Test: ^20.20.0 should find nothing (20.20.0 exists but no binary)
            let result = provider.find_cached_version("^20.20.0", &cache_dir).await.unwrap();
            assert!(result.is_none());
        })
        .await;
    }

    #[test]
    fn test_resolve_version_from_list_prefers_lts() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v25.5.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry { version: "v24.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v22.15.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // Should prefer highest LTS (v24.5.0) over non-LTS (v25.5.0)
        let result = resolve_version_from_list(">=20.0.0", &versions).unwrap();
        assert_eq!(result, "24.5.0");
    }

    #[test]
    fn test_resolve_version_from_list_falls_back_to_non_lts() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v25.5.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry { version: "v25.4.0".into(), lts: LtsInfo::NotLts },
        ];

        // No LTS matches, should return highest non-LTS
        let result = resolve_version_from_list(">24.9999.0", &versions).unwrap();
        assert_eq!(result, "25.5.0");
    }

    #[test]
    fn test_resolve_version_from_list_complex_range_prefers_lts() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v25.5.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry {
                version: "v24.16.0".into(),
                lts: LtsInfo::Codename("Krypton".into()),
            },
            NodeVersionEntry { version: "v22.18.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // ^22.18.0 || >=24.11.0 should prefer v24.16.0 (highest LTS) over v25.5.0
        let result = resolve_version_from_list("^22.18.0 || >=24.11.0", &versions).unwrap();
        assert_eq!(result, "24.16.0");
    }

    #[test]
    fn test_resolve_version_from_list_only_matches_in_range_lts() {
        use super::resolve_version_from_list;

        let versions = vec![
            NodeVersionEntry { version: "v25.5.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry { version: "v24.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // ^20.18.0 should return 20.19.0 (the only LTS in range)
        let result = resolve_version_from_list("^20.18.0", &versions).unwrap();
        assert_eq!(result, "20.19.0");
    }

    // ========================================================================
    // Absolute Latest Version Tests
    // ========================================================================

    #[test]
    fn test_find_absolute_latest_version() {
        use super::find_absolute_latest_version;

        let versions = vec![
            NodeVersionEntry { version: "v25.5.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry { version: "v24.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v22.15.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v20.19.0".into(), lts: LtsInfo::Codename("Iron".into()) },
        ];

        // Should return the absolute highest version, not LTS
        let result = find_absolute_latest_version(&versions).unwrap();
        assert_eq!(result, "25.5.0");
    }

    #[test]
    fn test_find_absolute_latest_version_all_lts() {
        use super::find_absolute_latest_version;

        let versions = vec![
            NodeVersionEntry { version: "v24.5.0".into(), lts: LtsInfo::Codename("Jod".into()) },
            NodeVersionEntry { version: "v22.15.0".into(), lts: LtsInfo::Codename("Jod".into()) },
        ];

        // When all versions are LTS, return the highest
        let result = find_absolute_latest_version(&versions).unwrap();
        assert_eq!(result, "24.5.0");
    }

    #[test]
    fn test_find_absolute_latest_version_empty() {
        use super::find_absolute_latest_version;

        let versions: Vec<NodeVersionEntry> = vec![];
        let result = find_absolute_latest_version(&versions);
        assert!(result.is_err());
    }

    #[test]
    fn test_find_absolute_latest_version_skips_prerelease() {
        use super::find_absolute_latest_version;

        let versions = vec![
            NodeVersionEntry { version: "v27.0.0-alpha.0.0.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry {
                version: "v26.13.0".into(),
                lts: LtsInfo::Codename("Lithium".into()),
            },
            NodeVersionEntry { version: "v26.12.1".into(), lts: LtsInfo::NotLts },
        ];

        // Should skip the pre-release at the top of the index.
        let result = find_absolute_latest_version(&versions).unwrap();
        assert_eq!(result, "26.13.0");
    }

    #[test]
    fn test_find_absolute_latest_version_only_prerelease() {
        use super::find_absolute_latest_version;

        let versions = vec![
            NodeVersionEntry { version: "v27.0.0-alpha.0.0.0".into(), lts: LtsInfo::NotLts },
            NodeVersionEntry { version: "v27.0.0-nightly".into(), lts: LtsInfo::NotLts },
        ];

        let result = find_absolute_latest_version(&versions);
        assert!(result.is_err());
    }

    // ========================================================================
    // LTS Alias Tests
    // ========================================================================

    #[test]
    fn test_is_lts_alias() {
        // Valid LTS aliases
        assert!(NodeProvider::is_lts_alias("lts/*"));
        assert!(NodeProvider::is_lts_alias("lts/iron"));
        assert!(NodeProvider::is_lts_alias("lts/jod"));
        assert!(NodeProvider::is_lts_alias("lts/Iron")); // Case-insensitive for codename
        assert!(NodeProvider::is_lts_alias("lts/Jod"));
        assert!(NodeProvider::is_lts_alias("lts/hydrogen"));
        assert!(NodeProvider::is_lts_alias("lts/-1")); // Offset format
        assert!(NodeProvider::is_lts_alias("lts/-2"));

        // Not LTS aliases
        assert!(!NodeProvider::is_lts_alias("20.18.0")); // Exact version
        assert!(!NodeProvider::is_lts_alias("^20.0.0")); // Semver range
        assert!(!NodeProvider::is_lts_alias("20")); // Partial version
        assert!(!NodeProvider::is_lts_alias("iron")); // Codename without lts/ prefix
        assert!(!NodeProvider::is_lts_alias("Lts/*")); // Wrong case for prefix
        assert!(!NodeProvider::is_lts_alias("LTS/*")); // All caps prefix
        assert!(!NodeProvider::is_lts_alias("")); // Empty
        assert!(!NodeProvider::is_lts_alias("latest")); // Different alias
        assert!(!NodeProvider::is_lts_alias("lts")); // No suffix
    }

    #[test]
    fn test_is_latest_alias() {
        // Valid "latest" aliases (case-insensitive)
        assert!(NodeProvider::is_latest_alias("latest"));
        assert!(NodeProvider::is_latest_alias("Latest"));
        assert!(NodeProvider::is_latest_alias("LATEST"));

        // Not "latest" aliases
        assert!(!NodeProvider::is_latest_alias("lts/*"));
        assert!(!NodeProvider::is_latest_alias("20.18.0"));
        assert!(!NodeProvider::is_latest_alias("^20.0.0"));
        assert!(!NodeProvider::is_latest_alias(""));
        assert!(!NodeProvider::is_latest_alias("late"));
        assert!(!NodeProvider::is_latest_alias("latestversion"));
    }

    #[test]
    fn test_is_version_alias() {
        // LTS aliases
        assert!(NodeProvider::is_version_alias("lts/*"));
        assert!(NodeProvider::is_version_alias("lts/iron"));

        // "latest" alias
        assert!(NodeProvider::is_version_alias("latest"));
        assert!(NodeProvider::is_version_alias("LATEST"));

        // Not aliases
        assert!(!NodeProvider::is_version_alias("20.18.0"));
        assert!(!NodeProvider::is_version_alias("^20.0.0"));
        assert!(!NodeProvider::is_version_alias(""));
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_latest() {
        with_mock_index(|provider| async move {
            // The newest LTS line wins over newer non-LTS releases.
            assert_eq!(&*provider.resolve_lts_alias("lts/*").await.unwrap(), "24.11.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_codename_iron() {
        with_mock_index(|provider| async move {
            assert_eq!(&*provider.resolve_lts_alias("lts/iron").await.unwrap(), "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_codename_jod() {
        with_mock_index(|provider| async move {
            assert_eq!(&*provider.resolve_lts_alias("lts/jod").await.unwrap(), "22.21.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_codename_case_insensitive() {
        with_mock_index(|provider| async move {
            assert_eq!(&*provider.resolve_lts_alias("lts/Iron").await.unwrap(), "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_offset() {
        with_mock_index(|provider| async move {
            assert_eq!(&*provider.resolve_lts_alias("lts/-1").await.unwrap(), "22.21.0");
            assert_eq!(&*provider.resolve_lts_alias("lts/-2").await.unwrap(), "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_unknown_codename() {
        with_mock_index(|provider| async move {
            let result = provider.resolve_lts_alias("lts/unknown").await;
            assert!(matches!(result, Err(Error::UnknownLtsCodename { .. })), "{result:?}");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_lts_alias_invalid_offset() {
        with_mock_index(|provider| async move {
            let result = provider.resolve_lts_alias("lts/-3").await;
            assert!(
                matches!(result, Err(Error::InvalidLtsOffset { offset: -3, available: 3 })),
                "{result:?}"
            );
        })
        .await;
    }

    /// `VP_ENV_FORBIDDEN=1` neither queries the mirror nor reads the index cache.
    #[tokio::test]
    async fn test_env_forbidden_rejects_version_index_without_network() {
        use httpmock::prelude::*;

        let vp_home = tempfile::TempDir::new().unwrap();
        let server = MockServer::start_async().await;
        let index = server
            .mock_async(|when, then| {
                when.method(GET).path("/index.json");
                then.status(200).body(NODE_INDEX);
            })
            .await;
        let mirror = server.base_url();
        let vars = |forbidden: Option<&'static str>| {
            [
                (env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
                (env_vars::VP_NODE_DIST_MIRROR, Some(std::ffi::OsStr::new(mirror.as_str()))),
                (env_vars::VP_ENV_FORBIDDEN, forbidden.map(std::ffi::OsStr::new)),
            ]
        };

        // Without a cache, the lookup fails before any request.
        vp_shared::EnvConfig::with_vars_async(vars(Some("1")), |_| async {
            let error = NodeProvider::new().fetch_version_index().await.unwrap_err();
            assert!(matches!(error, Error::DisabledByEnvForbidden));
        })
        .await;
        index.assert_hits_async(0).await;

        // A fresh cache is not used either.
        vp_shared::EnvConfig::with_vars_async(vars(None), |_| async {
            NodeProvider::new().fetch_version_index().await.unwrap();
        })
        .await;
        vp_shared::EnvConfig::with_vars_async(vars(Some("1")), |_| async {
            assert!(NodeProvider::new().fetch_version_index().await.is_err());
        })
        .await;
        index.assert_hits_async(1).await;
    }
}
