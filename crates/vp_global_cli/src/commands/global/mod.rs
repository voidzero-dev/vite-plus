//! Managed global package utilities.

use std::{collections::HashMap, fs::File, io::Read, process::Stdio};

use flate2::read::GzDecoder;
use futures::StreamExt;
use tar::Archive;
use tokio::process::Command;
use vp_shared::{PrependOptions, RedactedUrl, ToolPathEnv, progress::Progress};
use vt_path::{AbsolutePathBuf, current_dir};
use vt_str::Str;

use self::outdated::OutdatedPackage;
use crate::{
    commands::env::{config::resolve_global_version, package_manager::select_global_npm},
    error::Error,
};

pub(crate) mod bin_lock;
pub mod install;
pub mod outdated;
pub mod packages;

/// A registry release, the Node.js versions its `engines` field accepts, and
/// its deprecation message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    /// npm prefers the default tag over a higher version within a range.
    pub(crate) is_latest: bool,
    pub node_engine: Option<String>,
    pub deprecated: Option<String>,
}

impl Release {
    /// Whether `engines.node` accepts `node_version`.
    pub(crate) fn supports(&self, node_version: &str) -> bool {
        self.node_engine.as_deref().is_none_or(|range| version_satisfies(node_version, range))
    }

    /// Whether a routine update installs this release: `engines.node`
    /// accepts `node_version` and the registry does not deprecate it. npm
    /// prefers such releases for a bare name or a range.
    pub(crate) fn fits_routine_update(&self, node_version: &str) -> bool {
        self.supports(node_version) && self.deprecated.is_none()
    }

    /// Why a routine update skips this release of `package_name`.
    pub(crate) fn skip_reason(&self, package_name: &str, node_version: &str) -> Option<String> {
        if let Some(node_engine) = self.node_engine.as_deref()
            && !self.supports(node_version)
        {
            return Some(unsupported_node_message(
                node_version,
                node_engine,
                package_name,
                &self.version,
            ));
        }
        let message = self.deprecated.as_deref()?;
        Some(deprecation_message(package_name, &self.version, message))
    }
}

/// Legacy managed globals superseded by the default package-manager shims.
pub(crate) const LEGACY_PACKAGE_MANAGER_PACKAGES: &[&str] = &["yarn", "pnpm", "bun", "corepack"];

struct NpmRegistry {
    npm_path: AbsolutePathBuf,
    node_bin_dir: AbsolutePathBuf,
    /// The npm that replaces the one bundled with Node.js.
    selected_npm: Option<SelectedNpm>,
}

struct SelectedNpm {
    version: Str,
    /// Holds `npm`, `npx`, and `npm-cli.js`.
    bin_dir: AbsolutePathBuf,
}

impl NpmRegistry {
    async fn resolve() -> Result<Self, Error> {
        let node_version = resolve_global_version().await?;
        let runtime =
            vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, &node_version)
                .await?;

        Self::with_selected_npm(runtime.get_bin_prefix()).await
    }

    /// Use the npm that the user selected for global packages, if any.
    async fn with_selected_npm(node_bin_dir: AbsolutePathBuf) -> Result<Self, Error> {
        let mut registry = Self::new(node_bin_dir);
        if let Some((npm, version, hash)) = select_global_npm().await? {
            let (install_dir, _, version) =
                vp_pm_cli::download_package_manager(npm, &version, hash.as_deref()).await?;
            registry.selected_npm = Some(SelectedNpm { version, bin_dir: install_dir.join("bin") });
        }
        Ok(registry)
    }

    /// Use the npm bundled with Node.js.
    fn new(node_bin_dir: AbsolutePathBuf) -> Self {
        let npm_path =
            if cfg!(windows) { node_bin_dir.join("npm.cmd") } else { node_bin_dir.join("npm") };

        Self { npm_path, node_bin_dir, selected_npm: None }
    }

    /// Run both lookups and installs with the selected Node.js runtime and npm.
    fn command(&self) -> Result<Command, Error> {
        let mut env = ToolPathEnv::from_env();
        env.prepend(&self.node_bin_dir, &["node", "npm", "npx"], PrependOptions::default())?;
        let mut command = match &self.selected_npm {
            Some(npm) => {
                // Lifecycle scripts can call npm too.
                env.prepend(&npm.bin_dir, &["npm", "npx"], PrependOptions::default())?;
                // Do not use the `npm` launcher. It runs in `/bin/sh`, and dash drops variables
                // such as `npm_config_@scope:registry`.
                let node = if cfg!(windows) { "node.exe" } else { "node" };
                let mut command = Command::new(self.node_bin_dir.join(node).as_path());
                command.arg(npm.bin_dir.join("npm-cli.js").as_path());
                command
            }
            None => Command::new(self.npm_path.as_path()),
        };
        command
            .envs(env.into_envs())
            // The spinner's raw stdin would be restored by Node when npm exits.
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        Ok(command)
    }

    /// The release an install of `package_spec` resolves to, ignoring `engines`.
    async fn wanted_release(&self, package_spec: &str) -> Result<Release, Error> {
        let releases = self.releases(registry_query_spec(package_spec)).await?;
        // A range query lists matching releases in publish order, so a
        // backport release can come last (e.g. vite 4.5.14 after 5.0.x);
        // pick the semver max like installs do, not the last element.
        newest_release(&releases)
            .or(releases.last())
            .cloned()
            .ok_or_else(|| Error::Other("npm view returned no version".into()))
    }

    /// Releases an update of `package` can choose: above the installed
    /// version, up to the wanted one, within the range of its spec.
    async fn update_releases(&self, package: &OutdatedPackage) -> Result<Vec<Release>, Error> {
        let (registry_name, version_spec) = parse_package_spec(registry_query_spec(&package.spec))?;
        let mut releases = self
            .releases(&format!(
                "{registry_name}@>{} <={}",
                package.current_version, package.wanted_release.version
            ))
            .await?;
        // A dist-tag is no range, so it keeps every release.
        if let Some(range) = version_spec {
            releases.retain(|release| version_satisfies(&release.version, &range));
        }
        Ok(releases)
    }

    async fn releases(&self, spec: &str) -> Result<Vec<Release>, Error> {
        // Request `name` so npm returns an object even for a version-only release.
        let output = self
            .command()?
            .args(["view", "-g", spec])
            .args(["name", "version", "engines", "deprecated", "dist-tags.latest", "--json"])
            .output()
            .await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(Error::Other(
                format!("npm view failed for {spec}: {}", stderr.trim()).into(),
            ));
        }
        parse_npm_view_releases(&output.stdout)
    }
}

/// Runs `lookup` on each item, `concurrency` at a time, behind a progress
/// counter. Results keep the order of `items`.
async fn lookup_each<'a, T, R, Fut>(
    items: &'a [T],
    label: &str,
    concurrency: usize,
    lookup: impl Fn(&'a T) -> Fut,
) -> Vec<R>
where
    Fut: Future<Output = R>,
{
    let progress = Progress::counter(label, items.len() as u64);
    let mut results = futures::stream::iter(items.iter().enumerate())
        .map(|(index, item)| {
            let (lookup, progress) = (&lookup, &progress);
            async move {
                let result = lookup(item).await;
                if let Some(progress) = progress {
                    progress.bar().inc(1);
                }
                (index, result)
            }
        })
        .buffer_unordered(concurrency.max(1))
        .collect::<Vec<_>>()
        .await;
    drop(progress);
    results.sort_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

/// The release each spec resolves to, by spec.
pub(crate) async fn latest_package_versions(
    specs: &[String],
    concurrency: usize,
) -> Result<HashMap<String, Result<Release, Error>>, Error> {
    if specs.is_empty() {
        return Ok(HashMap::new());
    }

    let registry = &NpmRegistry::resolve().await?;
    let releases =
        lookup_each(specs, "Checking latest package versions", concurrency, move |spec| {
            registry.wanted_release(spec)
        })
        .await;
    Ok(specs.iter().cloned().zip(releases).collect())
}

/// Releases each update can choose from, in the order of `packages`.
pub(crate) async fn update_releases(
    packages: &[OutdatedPackage],
    concurrency: usize,
) -> Result<Vec<Result<Vec<Release>, Error>>, Error> {
    if packages.is_empty() {
        return Ok(Vec::new());
    }

    let registry = &NpmRegistry::resolve().await?;
    Ok(lookup_each(packages, "Checking older releases", concurrency, move |package| {
        registry.update_releases(package)
    })
    .await)
}

/// The release with the highest version.
fn newest_release<'a>(releases: impl IntoIterator<Item = &'a Release>) -> Option<&'a Release> {
    releases
        .into_iter()
        .filter_map(|release| {
            js_semver::Version::parse(&release.version).ok().map(|version| (version, release))
        })
        .max_by(|(a, _), (b, _)| a.cmp(b))
        .map(|(_, release)| release)
}

/// npm prefers a compatible `latest` within the range, even if the registry
/// also has a higher release. Leave ambiguous cases to a full installation.
fn preferred_install_release<'a>(
    releases: &'a [Release],
    node_version: &str,
) -> Option<&'a Release> {
    releases
        .iter()
        .find(|r| r.is_latest && r.fits_routine_update(node_version))
        .or_else(|| newest_fitting_release(releases, node_version))
}

/// The newest release a routine update installs on `node_version`.
pub(crate) fn newest_fitting_release<'a>(
    releases: &'a [Release],
    node_version: &str,
) -> Option<&'a Release> {
    newest_release(releases.iter().filter(|release| release.fits_routine_update(node_version)))
}

/// Whether `version` satisfies `range`. An unparsable version or range
/// counts as satisfied.
pub(crate) fn version_satisfies(version: &str, range: &str) -> bool {
    let (Ok(version), Ok(range)) =
        (js_semver::Version::parse(version), js_semver::Range::parse(range))
    else {
        return true;
    };
    range.satisfies(&version)
}

/// Warning for a package version whose `engines.node` excludes `node_version`.
pub(crate) fn unsupported_node_message(
    node_version: &str,
    node_engine: &str,
    package_name: &str,
    version: &str,
) -> String {
    format!(
        "Node.js {node_version} does not satisfy the engines.node constraint '{node_engine}' \
         of {package_name}@{version}"
    )
}

/// Warning for a deprecated package version, with the first line of the
/// registry's deprecation message.
pub(crate) fn deprecation_message(package_name: &str, version: &str, message: &str) -> String {
    format!("{package_name}@{version} is deprecated: {}", message.lines().next().unwrap_or(message))
}

/// Return true for package specs that refer to local filesystem content.
pub(crate) fn is_local_package_spec(spec: &str) -> bool {
    spec.starts_with(['.', '/'])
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
        let (name, version) = split_package_spec(spec);
        Ok((name.to_owned(), version.map(str::to_owned)))
    }
}

/// A leading `@` starts a scope. The first subsequent `@` starts the selector.
fn split_package_spec(spec: &str) -> (&str, Option<&str>) {
    match spec.match_indices('@').find(|(index, _)| *index != 0) {
        Some((index, _)) => (&spec[..index], Some(&spec[index + 1..])),
        None => (spec, None),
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
    let (_, Some(version_spec)) = split_package_spec(spec) else { return None };
    // Keep the alias so updates reinstall the aliased package, not one named after the alias.
    if let Some(target) = version_spec.strip_prefix("npm:") {
        let target_name = alias_target(version_spec)?;
        return Some(match update_version_spec(target) {
            Some(target_spec) => format!("npm:{target_name}@{target_spec}"),
            None => format!("npm:{target_name}"),
        });
    }
    if version_spec.is_empty() || version_spec == "latest" || !is_registry_selector(version_spec) {
        None
    } else {
        Some(version_spec.to_owned())
    }
}

/// Spec that reinstalls a package from the folder, tarball, Git repository, or
/// URL that `spec` names. `None` when `spec` names a registry package.
///
/// Local paths become absolute, so the result works from any directory. URL
/// credentials are redacted, because the result is stored and printed.
pub(crate) fn non_registry_spec(spec: &str) -> Option<String> {
    let absolute = |path: &str| match resolve_local_package_path(path) {
        // npm expands `~` in a `file:` spec, but the shell doesn't.
        Ok(resolved) if !path.starts_with("file:~") => {
            resolved.clean().unwrap_or(resolved).as_path().display().to_string()
        }
        _ => path.to_owned(),
    };
    if is_local_package_spec(spec) {
        return Some(absolute(spec));
    }
    let (name, Some(selector)) = split_package_spec(spec) else { return None };
    let is_alias = selector.get(..4).is_some_and(|scheme| scheme.eq_ignore_ascii_case("npm:"));
    // npm reads `owner/repo.tgz` as a GitHub repository, and any other tarball path as a file.
    let source = if is_local_package_spec(selector)
        || (is_tarball_spec(selector)
            && !selector.contains(':')
            && selector.matches('/').count() != 1)
    {
        absolute(selector)
    } else if is_alias || is_registry_selector(selector) {
        return None;
    } else {
        RedactedUrl::new(selector).to_string()
    };
    Some(format!("{name}@{source}"))
}

fn is_registry_selector(selector: &str) -> bool {
    !selector.contains([':', '/', '\\']) && !is_tarball_spec(selector)
}

// npm also treats a bare tarball filename as a file install.
fn is_tarball_spec(spec: &str) -> bool {
    spec.ends_with(".tgz") || spec.ends_with(".tar.gz") || spec.ends_with(".tar")
}

/// Package name behind an npm alias version part (`npm:<target>[@<spec>]`).
pub(crate) fn alias_target(version_spec: &str) -> Option<String> {
    let target = version_spec.strip_prefix("npm:")?;
    if is_local_package_spec(target) {
        return None;
    }
    let (name, _) = split_package_spec(target);
    (!name.is_empty()).then(|| name.to_owned())
}

/// Package an install from `spec` resolves to, when it goes through an npm alias.
pub(crate) fn spec_alias_target(spec: &str) -> Option<String> {
    update_version_spec(spec).as_deref().and_then(alias_target)
}

/// Registry spec that installs exactly `version` of the package `spec`
/// installs, keeping an npm alias.
pub(crate) fn exact_version_spec(package_name: &str, spec: &str, version: &str) -> String {
    match spec_alias_target(spec) {
        Some(target) => format!("{package_name}@npm:{target}@{version}"),
        None => format!("{package_name}@{version}"),
    }
}

/// Adds the `latest` tag to a spec without a tag, range, or version. npm can
/// select an older release for a bare name, because of `engines` or a deprecation.
pub(crate) fn latest_release_spec(spec: &str) -> String {
    match split_package_spec(registry_query_spec(spec)) {
        (_, None) => format!("{spec}@latest"),
        _ => spec.to_owned(),
    }
}

/// `npm view` rejects alias specs, so query the aliased package itself.
fn registry_query_spec(spec: &str) -> &str {
    if !is_local_package_spec(spec)
        && let (_, Some(version_spec)) = split_package_spec(spec)
        && let Some(target) = version_spec.strip_prefix("npm:")
    {
        return target;
    }
    spec
}

/// Real path of the local folder that `spec` names, with or without a package
/// name. `None` when the path has no symlinks.
pub(crate) fn real_folder_path(spec: &str) -> Option<AbsolutePathBuf> {
    let path = if is_local_package_spec(spec) { spec } else { split_package_spec(spec).1? };
    let path = resolve_local_package_path(path).ok().filter(|_| is_local_package_spec(path))?;
    let path = path.clean()?;
    let real = dunce::canonicalize(&path).ok().filter(|real| real.is_dir())?;
    // npm resolves symlinks but keeps the letter case that the user typed.
    let has_symlink = !real.as_os_str().eq_ignore_ascii_case(path.as_path().as_os_str());
    has_symlink.then(|| AbsolutePathBuf::new(real)).flatten()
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

/// `npm view <spec> name version engines deprecated dist-tags.latest --json` prints one
/// object for a single release and an array for several.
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
                is_latest: entry["dist-tags.latest"] == entry["version"],
                node_engine: entry["engines"]["node"].as_str().map(ToString::to_string),
                // An empty message withdraws a deprecation.
                deprecated: entry["deprecated"]
                    .as_str()
                    .filter(|message| !message.is_empty())
                    .map(ToString::to_string),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(version: &str, node_engine: Option<&str>, deprecated: Option<&str>) -> Release {
        Release {
            version: version.to_string(),
            is_latest: false,
            node_engine: node_engine.map(ToString::to_string),
            deprecated: deprecated.map(ToString::to_string),
        }
    }

    #[test]
    fn selected_npm_runs_without_its_shell_launcher() {
        let root = current_dir().unwrap();
        let mut registry = NpmRegistry::new(root.join("node"));
        let bin_dir = root.join("npm");
        let npm_cli = bin_dir.join("npm-cli.js");
        registry.selected_npm = Some(SelectedNpm { version: "11.11.0".into(), bin_dir });

        let command = registry.command().unwrap();
        let command = command.as_std();
        let node = if cfg!(windows) { "node.exe" } else { "node" };
        assert_eq!(command.get_program(), registry.node_bin_dir.join(node).as_path());
        assert_eq!(command.get_args().next(), Some(npm_cli.as_path().as_os_str()));
    }

    #[test]
    fn parses_npm_view_releases() {
        let releases = parse_npm_view_releases(
            br#"[{"name":"pkg","version":"1.0.1"},{"name":"pkg","version":"2.0.0","engines":{"node":">=99"},"deprecated":"Use 2.0.1"},{"name":"pkg","version":"2.1.0","engines":["node >=0.4"],"deprecated":""}]"#,
        )
        .unwrap();
        assert_eq!(
            releases,
            [
                release("1.0.1", None, None),
                release("2.0.0", Some(">=99"), Some("Use 2.0.1")),
                release("2.1.0", None, None),
            ]
        );

        let releases = parse_npm_view_releases(br#"{"name":"pkg","version":"1.0.1"}"#).unwrap();
        assert_eq!(releases, [release("1.0.1", None, None)]);
    }

    #[test]
    fn install_prefers_a_compatible_latest_within_the_requested_range() {
        let releases = parse_npm_view_releases(
            br#"[
                {"version":"1.0.0","engines":{"node":">=24"},"dist-tags.latest":"1.0.0"},
                {"version":"1.1.0","dist-tags.latest":"1.0.0"}
            ]"#,
        )
        .unwrap();
        assert_eq!(preferred_install_release(&releases, "24.0.0"), Some(&releases[0]));
        assert_eq!(preferred_install_release(&releases, "22.0.0"), Some(&releases[1]));
    }

    #[test]
    fn newest_fitting_release_skips_unsupported_and_deprecated_releases() {
        let releases = [
            release("1.2.0", Some(">=20"), None),
            release("1.10.0", Some("^22.22.3 || >=24.15.0"), None),
            release("1.3.0", None, None),
            release("1.4.0", None, Some("Breaking change")),
            release("2.0.0", Some(">=99"), None),
        ];

        let newest = |node_version| {
            newest_fitting_release(&releases, node_version).map(|release| &release.version[..])
        };
        assert_eq!(newest("22.19.0"), Some("1.3.0"));
        assert_eq!(newest("24.15.0"), Some("1.10.0"));
        assert_eq!(newest("99.0.0"), Some("2.0.0"));
        assert_eq!(newest_fitting_release(&releases[3..], "22.19.0"), None);
    }

    #[test]
    fn skip_reason_names_the_node_requirement_before_the_deprecation() {
        let reason = |release: Release| release.skip_reason("pkg", "22.19.0");
        assert_eq!(reason(release("1.0.0", Some(">=20"), None)), None);
        assert_eq!(
            reason(release("1.0.1", None, Some("Breaking change\nUse 1.0.2"))).as_deref(),
            Some("pkg@1.0.1 is deprecated: Breaking change")
        );
        assert_eq!(
            reason(release("2.0.0", Some(">=99"), Some("Breaking change"))).as_deref(),
            Some(
                "Node.js 22.19.0 does not satisfy the engines.node constraint '>=99' of pkg@2.0.0"
            )
        );
    }

    #[test]
    fn newest_release_orders_by_semver_not_publish_order() {
        let newest = |versions: &[&str]| {
            let releases =
                versions.iter().map(|version| release(version, None, None)).collect::<Vec<_>>();
            newest_release(&releases).map(|release| release.version.clone())
        };
        // A backport released after a higher version lists last in npm's
        // publish-ordered output; the semver max must win.
        assert_eq!(newest(&["5.0.11", "5.0.12", "4.5.14"]).as_deref(), Some("5.0.12"));
        assert_eq!(
            newest(&["2.0.0-beta.2", "2.0.0-beta.10", "2.0.0-beta.9"]).as_deref(),
            Some("2.0.0-beta.10")
        );
    }

    #[test]
    fn rejects_empty_npm_view_output() {
        assert!(parse_npm_view_releases(b"\n").is_err());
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
    fn non_registry_spec_reinstalls_from_any_directory() {
        let absolute = |path| {
            let path = current_dir().unwrap().join(path).clean().unwrap();
            path.as_path().display().to_string()
        };
        assert_eq!(non_registry_spec("./pkg"), Some(absolute("pkg")));
        assert_eq!(non_registry_spec("file:./dir/../pkg.tgz"), Some(absolute("pkg.tgz")));
        assert_eq!(
            non_registry_spec("@scope/pkg@file:./pkg"),
            Some(format!("@scope/pkg@{}", absolute("pkg")))
        );
        for path in ["a.tgz", "a/b/c.tgz", ".local"] {
            let expected = format!("pkg@{}", absolute(path));
            assert_eq!(non_registry_spec(&format!("pkg@{path}")), Some(expected));
        }
        assert_eq!(
            non_registry_spec("pkg@https://user:secret@example.org/pkg.tgz").as_deref(),
            Some("pkg@https://***@example.org/pkg.tgz")
        );
        for spec in ["pkg@github:user/repo", "pkg@https://example.org/pkg.tgz", "pkg@file:~/pkg"] {
            assert_eq!(non_registry_spec(spec).as_deref(), Some(spec));
        }
        for spec in ["pkg", "@scope/pkg", "pkg@^1", "pkg@npm:@scope/other@1", "pkg@NPM:other"] {
            assert_eq!(non_registry_spec(spec), None, "{spec}");
        }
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
    fn latest_release_spec_adds_the_tag_to_a_bare_name() {
        for (spec, expected) in [
            ("pkg", "pkg@latest"),
            ("@scope/pkg", "@scope/pkg@latest"),
            ("alias@npm:@scope/pkg", "alias@npm:@scope/pkg@latest"),
            ("pkg@next", "pkg@next"),
            ("pkg@^1", "pkg@^1"),
            ("alias@npm:pkg@1", "alias@npm:pkg@1"),
        ] {
            assert_eq!(latest_release_spec(spec), expected);
        }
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
