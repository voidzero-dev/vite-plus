//! Managed global package utilities.

use std::{collections::HashMap, fs::File, io::Read, process::Stdio};

use flate2::read::GzDecoder;
use futures::{StreamExt, stream::FuturesUnordered};
use tar::Archive;
use tokio::process::Command;
use vp_shared::{PrependOptions, ToolPathEnv, progress::Progress};
use vt_path::{AbsolutePathBuf, current_dir};

use crate::{commands::env::config::resolve_version, error::Error};

pub(crate) mod bin_lock;
pub mod install;
pub mod outdated;
pub mod packages;

/// A registry release and the Node.js versions its `engines` field accepts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Release {
    pub version: String,
    pub node_engine: Option<String>,
}

/// An update from the installed version of the package `spec` installs to
/// the version the spec resolves to.
pub(crate) struct UpdateQuery<'a> {
    pub spec: &'a str,
    pub current: &'a str,
    pub wanted: &'a str,
}

/// Legacy managed globals superseded by the default package-manager shims.
pub(crate) const LEGACY_PACKAGE_MANAGER_PACKAGES: &[&str] = &["yarn", "pnpm", "bun", "corepack"];

#[derive(Debug)]
struct PackageVersion {
    package_spec: String,
    version: Result<String, Error>,
}

struct NpmRegistry {
    npm_path: AbsolutePathBuf,
    node_bin_dir: AbsolutePathBuf,
}

impl NpmRegistry {
    async fn resolve() -> Result<Self, Error> {
        let cwd = current_dir()?;
        let resolution = resolve_version(&cwd).await?;
        let runtime = vp_js_runtime::download_runtime(
            vp_js_runtime::JsRuntimeType::Node,
            &resolution.version,
        )
        .await?;

        let node_bin_dir = runtime.get_bin_prefix();
        let npm_path =
            if cfg!(windows) { node_bin_dir.join("npm.cmd") } else { node_bin_dir.join("npm") };

        Ok(Self { npm_path, node_bin_dir })
    }

    async fn latest_package_version(&self, package_spec: &str) -> Result<String, Error> {
        let output = npm_view(
            &self.npm_path,
            &self.node_bin_dir,
            &registry_query_spec(package_spec),
            &["version"],
        )
        .await?;

        parse_npm_view_version(&output)
    }

    async fn update_releases(&self, update: &UpdateQuery<'_>) -> Result<Vec<Release>, Error> {
        let query_spec = registry_query_spec(update.spec);
        let (registry_name, version_spec) = parse_package_spec(&query_spec)?;
        // `name` keeps one object per release: npm collapses the output to
        // bare versions when the first release has no `engines`.
        let output = npm_view(
            &self.npm_path,
            &self.node_bin_dir,
            &format!("{registry_name}@>{} <={}", update.current, update.wanted),
            &["name", "version", "engines"],
        )
        .await?;
        let mut releases = parse_npm_view_releases(&output)?;
        // Keep the releases of a range spec; a dist-tag spec has no range.
        if let Some(range) =
            version_spec.as_deref().and_then(|spec| js_semver::Range::parse(spec).ok())
        {
            releases.retain(|release| {
                js_semver::Version::parse(&release.version)
                    .is_ok_and(|version| range.satisfies(&version))
            });
        }
        Ok(releases)
    }
}

async fn npm_view(
    npm_path: &AbsolutePathBuf,
    node_bin_dir: &AbsolutePathBuf,
    package_spec: &str,
    fields: &[&str],
) -> Result<Vec<u8>, Error> {
    let mut env = ToolPathEnv::from_env();
    env.prepend(node_bin_dir, &["node", "npm", "npx"], PrependOptions::default())?;
    let output = Command::new(npm_path.as_path())
        .args(["view", "-g", package_spec])
        .args(fields)
        .arg("--json")
        .envs(env.into_envs())
        // The spinner's raw stdin would be restored by Node when npm exits.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(Error::Other(format!("npm view failed for {package_spec}: {stderr}").into()));
    }

    Ok(output.stdout)
}

/// Registry releases each update can choose from: above the installed
/// version, up to the wanted one. Results keep the order of `updates`.
pub(crate) async fn update_releases(
    updates: &[UpdateQuery<'_>],
    concurrency: usize,
) -> Result<Vec<Result<Vec<Release>, Error>>, Error> {
    if updates.is_empty() {
        return Ok(Vec::new());
    }

    let registry = NpmRegistry::resolve().await?;
    let progress = Progress::counter("Checking Node.js support", updates.len() as u64);
    let releases = futures::stream::iter(updates)
        .map(|update| {
            let (registry, progress) = (&registry, &progress);
            async move {
                let releases = registry.update_releases(update).await;
                if let Some(progress) = progress {
                    progress.bar().inc(1);
                }
                releases
            }
        })
        .buffered(concurrency.max(1))
        .collect()
        .await;
    drop(progress);

    Ok(releases)
}

/// The newest release whose `engines.node` accepts `node_version`.
pub(crate) fn newest_supported_release<'a>(
    releases: &'a [Release],
    node_version: &str,
) -> Option<&'a Release> {
    releases
        .iter()
        .filter(|release| {
            release
                .node_engine
                .as_deref()
                .is_none_or(|constraint| node_version_satisfies(node_version, constraint))
        })
        .filter_map(|release| {
            js_semver::Version::parse(&release.version).ok().map(|version| (version, release))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, release)| release)
}

/// Whether `node_version` satisfies an `engines.node` constraint. An
/// unparsable constraint counts as satisfied.
pub(crate) fn node_version_satisfies(node_version: &str, constraint: &str) -> bool {
    let (Ok(version), Ok(range)) =
        (js_semver::Version::parse(node_version), js_semver::Range::parse(constraint))
    else {
        return true;
    };
    range.satisfies(&version)
}

pub(crate) async fn latest_package_versions(
    specs: &[String],
    concurrency: usize,
) -> Result<HashMap<String, Result<String, Error>>, Error> {
    if specs.is_empty() {
        return Ok(HashMap::new());
    }

    let registry = NpmRegistry::resolve().await?;
    let concurrency = concurrency.max(1);
    let mut package_specs = specs.iter();
    let mut versions = HashMap::with_capacity(specs.len());

    let progress = Progress::counter("Checking latest package versions", specs.len() as u64);

    let mut queries = FuturesUnordered::new();

    loop {
        while queries.len() < concurrency {
            let Some(package_spec) = package_specs.next() else { break };
            queries.push(async {
                let package_spec = package_spec.clone();
                let version = registry.latest_package_version(&package_spec).await;
                PackageVersion { package_spec, version }
            });
        }

        if queries.is_empty() {
            break;
        }

        if let Some(version) = queries.next().await {
            if let Some(progress) = &progress {
                progress.bar().inc(1);
            }
            versions.insert(version.package_spec, version.version);
        }
    }
    drop(progress);

    Ok(versions)
}

/// Return true for package specs that refer to local filesystem content.
pub(crate) fn is_local_package_spec(spec: &str) -> bool {
    spec == "."
        || spec == ".."
        || spec.starts_with("./")
        || spec.starts_with("../")
        || spec.starts_with('/')
        || spec.starts_with("file:")
        || (cfg!(windows)
            && spec.len() >= 3
            && spec.as_bytes()[1] == b':'
            && (spec.as_bytes()[2] == b'\\' || spec.as_bytes()[2] == b'/'))
}

/// Parse package spec into name and optional version.
/// For local packages, read package.json from a directory or package tarball.
///
/// It will never return an `Err()` if it is not a local package
pub(crate) fn parse_package_spec(spec: &str) -> Result<(String, Option<String>), Error> {
    if is_local_package_spec(spec) {
        let package_json = read_local_package_json(spec)?;
        let Some(package_name) = package_json.get("name").and_then(|name| name.as_str()) else {
            return Err(Error::Other(
                format!("Local package {spec} must have a string name in package.json").into(),
            ));
        };

        Ok((package_name.to_string(), None))
    } else {
        if spec.starts_with('@') {
            if let Some(idx) = spec[1..].find('@') {
                let idx = idx + 1;
                return Ok((spec[..idx].to_string(), Some(spec[idx + 1..].to_string())));
            }
            return Ok((spec.to_string(), None));
        }

        if let Some(idx) = spec.find('@') {
            return Ok((spec[..idx].to_string(), Some(spec[idx + 1..].to_string())));
        }

        Ok((spec.to_string(), None))
    }
}

/// Return the version part of a registry package spec that update flows
/// should keep resolving within: a dist-tag (e.g. `nightly` in
/// `some-pkg@nightly`), a range, an exact version, or an npm alias
/// (`npm:other` / `npm:other@^1`). The implicit `latest` tag and other
/// non-registry version parts (URLs, git, tarballs) yield `None`.
pub(crate) fn update_version_spec(spec: &str) -> Option<String> {
    if is_local_package_spec(spec) {
        return None;
    }
    let (_, version_spec) = parse_package_spec(spec).ok()?;
    let version_spec = version_spec?;
    // Keep the alias so updates reinstall the aliased package, not one named after the alias.
    if let Some(target) = version_spec.strip_prefix("npm:") {
        let target_name = alias_target(&version_spec)?;
        return Some(match update_version_spec(target) {
            Some(target_spec) => format!("npm:{target_name}@{target_spec}"),
            None => format!("npm:{target_name}"),
        });
    }
    if version_spec.is_empty()
        || version_spec == "latest"
        || version_spec.contains(':')
        || version_spec.contains('/')
        // npm treats tarball-suffixed spec parts as file installs.
        || version_spec.ends_with(".tgz")
        || version_spec.ends_with(".tar.gz")
        || version_spec.ends_with(".tar")
    {
        None
    } else {
        Some(version_spec)
    }
}

/// Package name behind an npm alias version part (`npm:<target>[@<spec>]`).
pub(crate) fn alias_target(version_spec: &str) -> Option<String> {
    let target = version_spec.strip_prefix("npm:")?;
    if is_local_package_spec(target) {
        return None;
    }
    parse_package_spec(target).ok().map(|(name, _)| name).filter(|name| !name.is_empty())
}

/// Registry spec that installs exactly `version` of the package `spec`
/// installs, keeping an npm alias.
pub(crate) fn exact_version_spec(package_name: &str, spec: &str, version: &str) -> String {
    match update_version_spec(spec).as_deref().and_then(alias_target) {
        Some(target) => format!("{package_name}@npm:{target}@{version}"),
        None => format!("{package_name}@{version}"),
    }
}

/// `npm view` rejects alias specs, so query the aliased package itself.
fn registry_query_spec(spec: &str) -> String {
    if !is_local_package_spec(spec)
        && let Ok((_, Some(version_spec))) = parse_package_spec(spec)
        && let Some(target) = version_spec.strip_prefix("npm:")
    {
        return target.to_string();
    }
    spec.to_string()
}

fn resolve_local_package_path(spec: &str) -> Result<AbsolutePathBuf, Error> {
    let path_spec = spec.strip_prefix("file:").unwrap_or(spec);
    let path = std::path::Path::new(path_spec);
    if path.is_absolute() {
        AbsolutePathBuf::new(path.to_path_buf())
            .ok_or_else(|| Error::Other(format!("Invalid local package path {spec}").into()))
    } else {
        Ok(current_dir()?.join(path))
    }
}

fn read_local_package_json(spec: &str) -> Result<serde_json::Value, Error> {
    let package_path = resolve_local_package_path(spec)?;
    if package_path.as_path().is_file() && is_package_tarball(package_path.as_path()) {
        return read_package_json_from_tarball(spec, &package_path);
    }

    let package_json_path = package_path.join("package.json");
    let package_json_content =
        std::fs::read_to_string(package_json_path.as_path()).map_err(|error| {
            Error::Other(
                format!(
                    "Failed to read package.json for local package {spec} at {}: {error}",
                    package_json_path.as_path().display()
                )
                .into(),
            )
        })?;
    serde_json::from_str(&package_json_content).map_err(Error::JsonError)
}

fn is_package_tarball(path: &std::path::Path) -> bool {
    let path = path.to_string_lossy();
    path.ends_with(".tgz") || path.ends_with(".tar.gz")
}

fn read_package_json_from_tarball(
    spec: &str,
    package_path: &AbsolutePathBuf,
) -> Result<serde_json::Value, Error> {
    let file = File::open(package_path.as_path()).map_err(|error| {
        Error::Other(
            format!(
                "Failed to read package tarball {spec} at {}: {error}",
                package_path.as_path().display()
            )
            .into(),
        )
    })?;
    let decoder = GzDecoder::new(file);
    let mut archive = Archive::new(decoder);

    for entry in archive.entries().map_err(|error| {
        Error::Other(format!("Failed to read package tarball {spec}: {error}").into())
    })? {
        let mut entry = entry.map_err(|error| {
            Error::Other(format!("Failed to read package tarball {spec}: {error}").into())
        })?;
        let path = entry.path().map_err(|error| {
            Error::Other(format!("Failed to read package tarball {spec}: {error}").into())
        })?;
        if path.as_ref() != std::path::Path::new("package/package.json") {
            continue;
        }

        let mut package_json_content = String::new();
        entry.read_to_string(&mut package_json_content).map_err(|error| {
            Error::Other(
                format!("Failed to read package.json from package tarball {spec}: {error}").into(),
            )
        })?;
        return serde_json::from_str(&package_json_content).map_err(Error::JsonError);
    }

    Err(Error::Other(format!("Package tarball {spec} must contain package/package.json").into()))
}

fn parse_npm_view_version(stdout: &[u8]) -> Result<String, Error> {
    let raw = String::from_utf8_lossy(stdout);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Error::Other("npm view returned an empty version".into()));
    }

    match serde_json::from_str::<serde_json::Value>(trimmed) {
        Ok(serde_json::Value::String(version)) => Ok(version),
        Ok(serde_json::Value::Array(versions)) => {
            // A range query lists matching versions in publish order, so a
            // backport release can come last (e.g. vite 4.5.14 after 5.0.x);
            // pick the semver max like installs do, not the last element.
            let max = versions
                .iter()
                .filter_map(|version| version.as_str())
                .filter_map(|version| {
                    js_semver::Version::parse(version).ok().map(|parsed| (parsed, version))
                })
                .max_by(|(a, _), (b, _)| a.cmp(b))
                .map(|(_, version)| version)
                .or_else(|| versions.iter().rev().find_map(|version| version.as_str()));
            let Some(version) = max else {
                return Err(Error::Other("npm view returned an empty version list".into()));
            };
            Ok(version.to_string())
        }
        _ => Ok(trimmed.to_string()),
    }
}

/// `npm view <range> name version engines --json` prints one object for a
/// single release and an array for several.
fn parse_npm_view_releases(stdout: &[u8]) -> Result<Vec<Release>, Error> {
    let value = serde_json::from_slice::<serde_json::Value>(stdout)
        .map_err(|error| Error::Other(format!("Invalid npm view output: {error}").into()))?;
    let entries = match value {
        serde_json::Value::Array(entries) => entries,
        entry => vec![entry],
    };
    Ok(entries
        .iter()
        .filter_map(|entry| {
            Some(Release {
                version: entry["version"].as_str()?.to_string(),
                node_engine: entry["engines"]["node"].as_str().map(ToString::to_string),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_npm_view_releases() {
        let releases = parse_npm_view_releases(
            br#"[{"name":"pkg","version":"1.0.1"},{"name":"pkg","version":"2.0.0","engines":{"node":">=99"}},{"name":"pkg","version":"2.1.0","engines":["node >=0.4"]}]"#,
        )
        .unwrap();
        assert_eq!(
            releases,
            [
                Release { version: "1.0.1".to_string(), node_engine: None },
                Release { version: "2.0.0".to_string(), node_engine: Some(">=99".to_string()) },
                Release { version: "2.1.0".to_string(), node_engine: None },
            ]
        );

        let release = parse_npm_view_releases(br#"{"name":"pkg","version":"1.0.1"}"#).unwrap();
        assert_eq!(release, [Release { version: "1.0.1".to_string(), node_engine: None }]);
    }

    #[test]
    fn newest_supported_release_skips_unsupported_releases() {
        let release = |version: &str, node_engine: Option<&str>| Release {
            version: version.to_string(),
            node_engine: node_engine.map(ToString::to_string),
        };
        let releases = [
            release("1.2.0", Some(">=20")),
            release("1.10.0", Some("^22.22.3 || >=24.15.0")),
            release("1.3.0", None),
            release("2.0.0", Some(">=99")),
        ];

        let newest = |node_version| {
            newest_supported_release(&releases, node_version).map(|release| &release.version[..])
        };
        assert_eq!(newest("22.19.0"), Some("1.3.0"));
        assert_eq!(newest("24.15.0"), Some("1.10.0"));
        assert_eq!(newest("99.0.0"), Some("2.0.0"));
        assert_eq!(newest_supported_release(&releases[3..], "22.19.0"), None);
    }

    #[test]
    fn parses_json_string_version() {
        let version = parse_npm_view_version(br#""5.0.0""#).unwrap();
        assert_eq!(version, "5.0.0");
    }

    #[test]
    fn parses_json_array_version() {
        let version = parse_npm_view_version(br#"["4.9.5","5.0.0"]"#).unwrap();
        assert_eq!(version, "5.0.0");
    }

    #[test]
    fn parses_json_array_version_by_semver_not_publish_order() {
        // A backport released after a higher version lists last in npm's
        // publish-ordered output; the semver max must win.
        let version = parse_npm_view_version(br#"["5.0.11","5.0.12","4.5.14"]"#).unwrap();
        assert_eq!(version, "5.0.12");

        let version =
            parse_npm_view_version(br#"["2.0.0-beta.2","2.0.0-beta.10","2.0.0-beta.9"]"#).unwrap();
        assert_eq!(version, "2.0.0-beta.10");
    }

    #[test]
    fn parses_plain_version() {
        let version = parse_npm_view_version(b"5.0.0").unwrap();
        assert_eq!(version, "5.0.0");
    }

    #[test]
    fn rejects_empty_output() {
        let error = parse_npm_view_version(b"\n").unwrap_err();
        assert!(error.to_string().contains("empty version"));
    }

    #[test]
    fn update_version_spec_keeps_dist_tags() {
        assert_eq!(update_version_spec("some-pkg@nightly"), Some("nightly".to_string()));
        assert_eq!(update_version_spec("some-pkg@beta"), Some("beta".to_string()));
        assert_eq!(update_version_spec("@scope/pkg@canary"), Some("canary".to_string()));
    }

    #[test]
    fn update_version_spec_keeps_versions_and_ranges() {
        assert_eq!(update_version_spec("some-pkg@1.2.3"), Some("1.2.3".to_string()));
        assert_eq!(
            update_version_spec("some-pkg@1.2.3-nightly.0"),
            Some("1.2.3-nightly.0".to_string())
        );
        assert_eq!(update_version_spec("some-pkg@^1.0.0"), Some("^1.0.0".to_string()));
        assert_eq!(update_version_spec("some-pkg@>=2"), Some(">=2".to_string()));
    }

    #[test]
    fn update_version_spec_ignores_bare_names_and_latest() {
        assert_eq!(update_version_spec("some-pkg"), None);
        assert_eq!(update_version_spec("@scope/pkg"), None);
        assert_eq!(update_version_spec("some-pkg@latest"), None);
        assert_eq!(update_version_spec("some-pkg@"), None);
    }

    #[test]
    fn update_version_spec_ignores_non_registry_specs() {
        assert_eq!(update_version_spec("./local-pkg"), None);
        assert_eq!(update_version_spec("file:../pkg"), None);
        assert_eq!(update_version_spec("some-pkg@github:user/repo"), None);
        assert_eq!(update_version_spec("some-pkg@archive.tgz"), None);
        assert_eq!(update_version_spec("some-pkg@archive.tar.gz"), None);
        assert_eq!(update_version_spec("some-pkg@archive.tar"), None);
    }

    #[test]
    fn update_version_spec_keeps_npm_aliases() {
        assert_eq!(update_version_spec("typescript@npm:cowsay"), Some("npm:cowsay".to_string()));
        assert_eq!(
            update_version_spec("typescript@npm:cowsay@latest"),
            Some("npm:cowsay".to_string())
        );
        assert_eq!(
            update_version_spec("typescript@npm:cowsay@^1.5"),
            Some("npm:cowsay@^1.5".to_string())
        );
        assert_eq!(
            update_version_spec("@scope/alias@npm:@types/node@20"),
            Some("npm:@types/node@20".to_string())
        );
        assert_eq!(update_version_spec("some-pkg@npm:"), None);
        assert_eq!(update_version_spec("some-pkg@npm:./local"), None);
    }

    #[test]
    fn exact_version_spec_pins_the_installed_package() {
        assert_eq!(exact_version_spec("some-pkg", "some-pkg", "2.0.0"), "some-pkg@2.0.0");
        assert_eq!(exact_version_spec("some-pkg", "some-pkg@^1.0.0", "1.2.0"), "some-pkg@1.2.0");
        assert_eq!(
            exact_version_spec("@scope/pkg", "@scope/pkg@next", "3.0.0-beta.1"),
            "@scope/pkg@3.0.0-beta.1"
        );
        assert_eq!(
            exact_version_spec("typescript", "typescript@npm:cowsay", "1.6.0"),
            "typescript@npm:cowsay@1.6.0"
        );
        assert_eq!(
            exact_version_spec("alias", "alias@npm:@types/node@^20", "20.1.0"),
            "alias@npm:@types/node@20.1.0"
        );
    }

    #[test]
    fn registry_query_spec_resolves_npm_aliases() {
        assert_eq!(registry_query_spec("typescript@npm:cowsay"), "cowsay");
        assert_eq!(registry_query_spec("typescript@npm:cowsay@^1.5"), "cowsay@^1.5");
        assert_eq!(registry_query_spec("@scope/alias@npm:@types/node@20"), "@types/node@20");
        assert_eq!(registry_query_spec("typescript@^5"), "typescript@^5");
        assert_eq!(registry_query_spec("typescript"), "typescript");
    }
}
