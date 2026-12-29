#![allow(clippy::disallowed_macros)]
#![cfg_attr(test, allow(clippy::print_stdout))]

use std::{
    collections::HashMap,
    env, fmt,
    fs::{self, File},
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    process::Output,
    time::Duration,
};

use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs::remove_dir_all;
use vp_error::{Error, UnsupportedDeclaration};
use vp_shared::OnFail;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;
use vt_workspace::{WorkspaceFile, WorkspaceRoot, find_workspace_root};

use crate::{
    config::{DEFAULT_NPM_REGISTRY, NpmConfig, is_default_registry},
    env_forbidden::ensure_managed_package_manager_allowed,
    pnpm_switch::{self, PnpmSwitchSettings},
    request::{HttpClient, TgzDownload, Unpack, download_and_extract_tgz, is_not_found},
    shim,
};

mod bootstrap;
mod legacy;
pub use bootstrap::{PINNED_PNPM_INTEGRITY, PINNED_PNPM_VERSION, bootstrap_pnpm};

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct PackageJson {
    #[serde(default)]
    pub version: Str,
    #[serde(default)]
    pub package_manager: Str,
}

/// The package manager type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManagerType {
    Pnpm,
    Yarn,
    Npm,
    Bun,
}

impl fmt::Display for PackageManagerType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Pnpm => write!(f, "pnpm"),
            Self::Yarn => write!(f, "yarn"),
            Self::Npm => write!(f, "npm"),
            Self::Bun => write!(f, "bun"),
        }
    }
}

impl PackageManagerType {
    pub const ALL: [Self; 4] = [Self::Npm, Self::Pnpm, Self::Yarn, Self::Bun];

    /// Map an invoked shim tool name (including aliases like `npx`, `pn`, `pnpx`, `pnx`,
    /// `yarnpkg`, `bunx`) to the package-manager family that provides it.
    #[must_use]
    pub fn from_tool(tool: &str) -> Option<Self> {
        match tool {
            "npm" | "npx" => Some(Self::Npm),
            "pnpm" | "pn" | "pnpx" | "pnx" => Some(Self::Pnpm),
            "yarn" | "yarnpkg" => Some(Self::Yarn),
            "bun" | "bunx" => Some(Self::Bun),
            _ => None,
        }
    }

    /// Parse a package manager name (no aliases) into a supported type.
    ///
    /// Unlike [`Self::from_tool`], this only accepts the canonical package
    /// manager names (`pnpm`, `yarn`, `npm`, `bun`), not invocation aliases.
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "pnpm" => Some(Self::Pnpm),
            "yarn" => Some(Self::Yarn),
            "npm" => Some(Self::Npm),
            "bun" => Some(Self::Bun),
            _ => None,
        }
    }

    /// Resolve the bin file name for an invoked tool, preserving alias names
    /// that the managed PM installs alongside its primary binary. The short pnpm
    /// aliases use the existing binaries so cached and pre-v11 installations work.
    #[must_use]
    pub fn bin_name_for_tool(self, tool: &str) -> &'static str {
        match (tool, self) {
            ("npx", Self::Npm) => "npx",
            ("pnpx" | "pnx", Self::Pnpm) => "pnpx",
            ("yarnpkg", Self::Yarn) => "yarnpkg",
            ("bunx", Self::Bun) => "bunx",
            (_, Self::Npm) => "npm",
            (_, Self::Pnpm) => "pnpm",
            (_, Self::Yarn) => "yarn",
            (_, Self::Bun) => "bun",
        }
    }

    /// Whether the `packageManager` integrity hash for this version covers the
    /// extracted CLI binary rather than the npm package tarball.
    #[must_use]
    pub fn uses_cli_binary_hash(self, version: &str) -> bool {
        Version::parse(version).is_ok_and(|version| self.hashes_cli_binary_of(&version))
    }

    /// The same test as [`Self::uses_cli_binary_hash`], for a version that the
    /// caller already parsed.
    #[must_use]
    pub fn hashes_cli_binary_of(self, version: &Version) -> bool {
        matches!(self, Self::Yarn) && is_yarn_berry(version)
    }

    /// Whether this version's executable comes from a platform package, so a
    /// `packageManager` hash covers the main npm tarball rather than the binary
    /// that runs. The platform registry supplies the binary's integrity.
    /// A pinned install therefore records both registries in its cache key.
    #[must_use]
    pub fn uses_platform_binary(self, version: &str) -> bool {
        match self {
            Self::Bun => true,
            Self::Pnpm => Version::parse(version).is_ok_and(|version| version.major >= 12),
            _ => false,
        }
    }

    #[must_use]
    pub const fn bin_names(self) -> &'static [&'static str] {
        match self {
            Self::Npm => &["npm", "npx"],
            Self::Pnpm => &["pnpm", "pnpx"],
            Self::Yarn => &["yarn", "yarnpkg"],
            Self::Bun => &["bun", "bunx"],
        }
    }
}

/// A short, opaque fingerprint (first 32 hex of SHA-256) for a cache key.
fn short_fingerprint(input: &str) -> Str {
    hex::encode(&Sha256::digest(input.as_bytes())[..16]).into()
}

/// Setup's pnpm cache and independently confirmed older pinned installs.
pub const LEGACY_VERIFIED_NAMESPACE: &str = ".verified-v1";
/// Registry-bound installs. The key prefix identifies the source of integrity.
pub const CACHE_NAMESPACE: &str = ".cache-v1";

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// Inventory scans all registries. Execution always selects an exact key.
fn is_cache_key(name: &str) -> bool {
    name.strip_prefix("r-")
        .or_else(|| name.strip_prefix("p-"))
        .is_some_and(|hash| is_lower_hex(hash, 32))
}

fn pinned_cache_key(pin: &str, registry: &str, platform_registry: Option<&str>) -> String {
    // Bind a project-supplied pin to every source used for this release.
    // Prefix each field with its length so their boundaries are unambiguous.
    let mut digest = Sha256::new();
    for field in [pin, registry].into_iter().chain(platform_registry) {
        digest.update((field.len() as u64).to_be_bytes());
        digest.update(field.as_bytes());
    }
    format!("p-{}", hex::encode(&digest.finalize()[..16]))
}

fn keyed_install_dir(
    kind: PackageManagerType,
    namespace: &str,
    version: &str,
    key: &str,
) -> AbsolutePathBuf {
    package_manager_dir(kind).join(namespace).join(version).join(key).join(kind.to_string())
}

fn package_manager_dir(kind: PackageManagerType) -> AbsolutePathBuf {
    vp_shared::EnvConfig::get().dirs.data.join("package_manager").join(kind.to_string())
}

/// Resolve the executable package and its directory together so lookups and
/// downloads always use the same registry, including scoped overrides.
fn resolve_install(
    kind: PackageManagerType,
    version: &str,
    expected_hash: Option<&str>,
    config: &NpmConfig,
) -> Result<(Str, AbsolutePathBuf), Error> {
    let native = kind.uses_platform_binary(version);
    let package: Str = if native {
        get_platform_package_name(kind)?.into()
    } else if kind.uses_cli_binary_hash(version) {
        "@yarnpkg/cli-dist".into()
    } else {
        kind.to_string().into()
    };

    let registry = config.registry_for_package(&package);
    let key = match expected_hash {
        // A native pin covers the main package. Its executable comes from
        // a separate, potentially scoped platform registry.
        Some(pin) if native => {
            pinned_cache_key(pin, &config.registry_for_package(&kind.to_string()), Some(&registry))
        }
        Some(pin) => pinned_cache_key(pin, &registry, None),
        None => format!("r-{}", short_fingerprint(&registry)),
    };
    Ok((package, keyed_install_dir(kind, CACHE_NAMESPACE, version, &key)))
}

/// Inventory only. A caller that will run the manager must resolve its own key.
#[must_use]
pub fn is_package_manager_version_installed(kind: PackageManagerType, version: &str) -> bool {
    let bin_name = kind.to_string();
    let family = package_manager_dir(kind);
    for namespace in [CACHE_NAMESPACE, LEGACY_VERIFIED_NAMESPACE] {
        let Ok(entries) = fs::read_dir(family.join(namespace).join(version)) else { continue };
        for entry in entries.flatten() {
            let Some(key_dir) = AbsolutePathBuf::new(entry.path()) else { continue };
            let dir = key_dir.join(&bin_name);
            let installed = if namespace == LEGACY_VERIFIED_NAMESPACE {
                legacy::listed(kind, version, &dir)
            } else {
                entry.file_name().to_str().is_some_and(is_cache_key)
                    && is_package_manager_install_complete(&dir, &bin_name).unwrap_or(false)
                    && kind
                        .bin_names()
                        .iter()
                        .all(|name| package_manager_bin_path(&dir, name).as_path().is_file())
            };
            if installed {
                return true;
            }
        }
    }
    false
}

/// Return `None` for a cache hit. Otherwise hold the version lock through publication.
async fn lock_for_install(
    manager_dir: &AbsolutePath,
    version: &str,
    install_dir: &AbsolutePath,
    bin_name: &str,
) -> Result<Option<File>, Error> {
    if is_package_manager_install_complete(install_dir, bin_name)? {
        return Ok(None);
    }

    tokio::fs::create_dir_all(manager_dir).await?;
    let lock_path = manager_dir.join(format!("{version}.lock"));
    tracing::debug!("Acquiring lock file: {lock_path:?}");
    let lock = vp_shared::file_lock::lock_exclusive(&lock_path).await?;
    tracing::debug!("Lock acquired: {lock_path:?}");

    // A peer may have installed this exact pin and origin while we waited.
    if is_package_manager_install_complete(install_dir, bin_name)? {
        return Ok(None);
    }
    Ok(Some(lock))
}

/// Publish the staged install while holding the version lock. Replace only the
/// incomplete install, leaving other pins of the same version untouched.
async fn publish_install(
    install_dir: &AbsolutePath,
    target_dir_tmp: &Path,
    bin_name: &str,
) -> Result<(), Error> {
    // Create the install's parent now, so a failed install never leaves an empty
    // version directory behind. The staged copy is moved in as the final step.
    if let Some(parent) = install_dir.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    remove_dir_all_force(install_dir).await?;
    tokio::fs::rename(target_dir_tmp.join(bin_name), install_dir.as_path()).await?;
    Ok(())
}

/// Path of the Yarn CLI inside `@yarnpkg/cli-dist`, relative to the package root.
///
/// Yarn 2+ integrity pins cover this file. The download, cached-CLI check, and
/// error message must use the same path.
const YARN_CLI_ENTRY: &str = "bin/yarn.js";

/// Whether a Yarn version is Berry (Yarn 2 and later).
///
/// Compare the major version so Yarn 2+ prereleases also use Berry behavior
/// and the `@yarnpkg/cli-dist` package. `VersionReq(">=2.0.0")` excludes
/// `4.0.0-rc.53`, which the Yarn Classic package never published.
pub(crate) fn is_yarn_berry(version: &Version) -> bool {
    version.major >= 2
}

/// Package-manager resolution from an explicit project `packageManager` field.
#[derive(Debug, Clone)]
pub struct PackageManagerResolution {
    pub package_manager_type: PackageManagerType,
    pub version: Str,
    pub hash: Option<Str>,
    pub source: Str,
    pub source_path: AbsolutePathBuf,
    pub project_root: AbsolutePathBuf,
}

#[derive(Debug, Clone)]
pub struct EnvironmentPackageManagerResolution {
    pub package_manager_type: PackageManagerType,
    pub version: Str,
    pub hash: Option<Str>,
    pub source: Str,
    pub source_path: Option<AbsolutePathBuf>,
    pub project_root: Option<AbsolutePathBuf>,
}

/// Where the package manager selection came from (see rfcs/dev-engines.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManagerSource {
    /// Top-level `packageManager` field in package.json
    PackageManagerField,
    /// `devEngines.packageManager` field in package.json
    DevEnginesPackageManager,
    /// Lockfiles or package-manager config files
    LockfileOrConfig,
    /// Caller-provided default
    Default,
}

impl PackageManagerSource {
    #[must_use]
    pub const fn description(self) -> &'static str {
        match self {
            Self::PackageManagerField => "packageManager",
            Self::DevEnginesPackageManager => "devEngines.packageManager",
            Self::LockfileOrConfig => "lockfile or config",
            Self::Default => "default",
        }
    }
}

/// The package manager.
/// Use `PackageManager::builder()` to create a package manager.
/// Command argument resolution and execution live in `vp_pm_cli`.
#[derive(Debug)]
pub struct PackageManager {
    pub(crate) client: PackageManagerType,
    pub(crate) version: Str,
    pub(crate) bin_prefix: AbsolutePathBuf,
}

#[derive(Debug)]
pub struct PackageManagerBuilder {
    client_override: Option<PackageManagerType>,
    cwd: AbsolutePathBuf,
    local_cli: bool,
}

impl PackageManagerBuilder {
    pub fn new(cwd: impl AsRef<AbsolutePath>) -> Self {
        Self { client_override: None, cwd: cwd.as_ref().to_absolute_path_buf(), local_cli: false }
    }

    /// Provide the package manager through [`crate::provide_for_local_cli`] instead of always downloading it.
    #[must_use]
    pub const fn for_local_cli(mut self) -> Self {
        self.local_cli = true;
        self
    }

    #[must_use]
    pub const fn package_manager_type(mut self, package_manager_type: PackageManagerType) -> Self {
        self.client_override = Some(package_manager_type);
        self
    }

    /// Build the package manager.
    /// Detect the package manager from the current working directory.
    pub async fn build(&self) -> Result<PackageManager, Error> {
        let (package_manager_type, version_or_req, hash, source) =
            match (find_workspace_root(&self.cwd), self.client_override) {
                (Ok((workspace_root, _)), default) => {
                    get_package_manager_type_and_version(&workspace_root, default)?
                }
                (Err(vt_workspace::Error::PackageJsonNotFound(_)), Some(package_manager_type)) => {
                    // Use the fallback outside a project without creating a manifest.
                    (package_manager_type, "default".into(), None, PackageManagerSource::Default)
                }
                (Err(error), _) => return Err(error.into()),
            };

        // `vp install` reports an invalid `VP_PACKAGE_MANAGER` itself; `vp run` ignores it.
        let selected = if self.local_cli && source == PackageManagerSource::LockfileOrConfig {
            crate::version_for_lockfile(package_manager_type).await.unwrap_or_default()
        } else {
            None
        };

        // A lockfile selects npm, but does not request a version separate from Node's npm.
        if package_manager_type == PackageManagerType::Npm
            && selected.is_none()
            && matches!(
                source,
                PackageManagerSource::LockfileOrConfig | PackageManagerSource::Default
            )
        {
            return resolve_npm_from_path(&self.cwd).await;
        }

        if self.local_cli {
            let (version, hash) = selected
                .unwrap_or_else(|| (version_or_req.to_string(), hash.map(|hash| hash.to_string())));
            let result = crate::provide_for_local_cli(
                &self.cwd,
                package_manager_type,
                &version,
                hash.as_deref(),
            )
            .await
            .map(|(package_manager, _)| package_manager);
            // Nothing selected this family, so the npm that ships with Node.js will do.
            if source == PackageManagerSource::Default
                && matches!(
                    result,
                    Err(Error::PackageManagerNotInstalled(_)
                        | Error::PackageManagerNotRunnable { .. })
                )
            {
                return resolve_npm_from_path(&self.cwd).await;
            }
            return result;
        }

        let npm_config = NpmConfig::load_for_package_manager();

        // only download the package manager if it's not already downloaded
        let (install_dir, _package_name, version) = download_package_manager_with_config(
            Some(&self.cwd),
            package_manager_type,
            &version_or_req,
            hash.as_deref(),
            &npm_config,
        )
        .await?;

        Ok(PackageManager {
            client: package_manager_type,
            version,
            bin_prefix: install_dir.join("bin"),
        })
    }
}

/// Read npm's version without starting Node.js for short commands such as `vp run`.
/// npm does not switch versions on startup, so its manifest agrees with `npm --version`.
/// Launchers such as Corepack may have no npm manifest. The caller then runs `npm --version`.
pub fn npm_version_from_package_json(npm: &AbsolutePath) -> Option<Version> {
    version_from_package_json(PackageManagerType::Npm, npm, None)
}

/// Only report a launcher's version when it identifies the manager that runs.
/// Otherwise keep the project declaration without executing project code.
pub fn system_version_for_project(
    client: PackageManagerType,
    executable: &AbsolutePath,
    cwd: &AbsolutePath,
    root: &WorkspaceRoot,
    source: PackageManagerSource,
    node_version: Option<&str>,
) -> Option<Version> {
    use PackageManagerSource::{DevEnginesPackageManager, PackageManagerField};
    use PackageManagerType::{Pnpm, Yarn};

    let version = version_from_package_json(client, executable, node_version)?;
    match (client, source) {
        (Yarn, PackageManagerField) => None,
        (Yarn, _) if crate::yarn_path::project_may_delegate(cwd) => None,
        (Pnpm, PackageManagerField) => {
            let keep_launcher = version.major >= 11
                && matches!(
                    PnpmSwitchSettings::resolve(root).pm_on_fail(),
                    Some(OnFail::Ignore | OnFail::Warn)
                );
            keep_launcher.then_some(version)
        }
        (Pnpm, DevEnginesPackageManager)
            if version.major >= 11 && pnpm_prefers_project_version(root, &version) =>
        {
            None
        }
        _ => Some(version),
    }
}

fn pnpm_prefers_project_version(root: &WorkspaceRoot, launcher: &Version) -> bool {
    let Some(field) = read_dev_engines_package_manager(root) else { return false };
    let Some((index, entry)) = field.find_with_index("pnpm") else { return false };
    let Some(required) = &entry.version else { return false };
    let Ok(range) = js_semver::Range::parse(required) else { return false };
    match PnpmSwitchSettings::resolve(root).effective_on_fail(&field, index) {
        // Even a matching launcher may switch to a different version locked within the range.
        OnFail::Download => true,
        // A rejected launcher fails the version probe, so vp falls back to the project selection.
        OnFail::Error => {
            !js_semver::Version::parse(&launcher.to_string()).is_ok_and(|v| range.satisfies(&v))
        }
        OnFail::Ignore | OnFail::Warn => false,
    }
}

/// Read the nearest manifest within four parents of the resolved executable.
/// A shim's manifest can belong to a different package, such as Corepack.
fn version_from_package_json(
    client: PackageManagerType,
    executable: &AbsolutePath,
    node_version: Option<&str>,
) -> Option<Version> {
    #[derive(Deserialize)]
    struct Engines {
        node: Option<Str>,
    }

    #[derive(Deserialize)]
    struct Manifest {
        name: Str,
        version: Str,
        engines: Option<Engines>,
    }

    let executable = fs::canonicalize(executable.as_path()).ok()?;
    let contents = executable
        .ancestors()
        .skip(1)
        .take(4)
        .find_map(|dir| fs::read(dir.join("package.json")).ok())?;
    let manifest: Manifest = serde_json::from_slice(&contents).ok()?;
    let manager = match manifest.name.as_str() {
        "@pnpm/exe" => PackageManagerType::Pnpm,
        "@yarnpkg/cli-dist" => PackageManagerType::Yarn,
        name => PackageManagerType::from_name(name)?,
    };
    if manager != client {
        return None;
    }
    // The JS launcher must start before it can apply the project's policy.
    // @pnpm/exe bundles Node.js and pnpm 12+ uses a platform binary.
    if manifest.name == "pnpm"
        && !client.uses_platform_binary(&manifest.version)
        && let Some(required) = manifest.engines.and_then(|engines| engines.node)
    {
        let node = js_semver::Version::parse(node_version?).ok()?;
        let range = js_semver::Range::parse(&required).ok()?;
        if !range.satisfies(&node) {
            return None;
        }
    }
    Version::parse(&manifest.version).ok()
}

/// Run a package manager only to read its version, which must not change the project.
pub(crate) async fn query_version(command: &mut tokio::process::Command) -> io::Result<Output> {
    command
        .arg("--version")
        // User preloads can print to stdout; only the actual command should run them.
        .env_remove("NODE_OPTIONS")
        // Corepack can write a `packageManager` field to a project without a declaration.
        .env("COREPACK_ENABLE_AUTO_PIN", "0")
        .output()
        .await
}

// Version gates and migration must use the npm on PATH, not the latest registry release.
async fn resolve_npm_from_path(cwd: &AbsolutePath) -> Result<PackageManager, Error> {
    let npm = vp_command::resolve_bin("npm", None, cwd)?;
    let version = if let Some(version) = npm_version_from_package_json(&npm) {
        version
    } else {
        let output =
            query_version(tokio::process::Command::new(npm.as_path()).current_dir(cwd)).await?;
        if !output.status.success() {
            return Err(io::Error::other("failed to read npm version").into());
        }
        Version::parse(String::from_utf8_lossy(&output.stdout).trim())?
    };
    let bin_prefix = npm
        .parent()
        .ok_or_else(|| Error::CannotFindBinaryPath("npm".into()))?
        .to_absolute_path_buf();
    Ok(PackageManager {
        client: PackageManagerType::Npm,
        version: version.to_string().into(),
        bin_prefix,
    })
}

impl PackageManager {
    pub fn builder(cwd: impl AsRef<AbsolutePath>) -> PackageManagerBuilder {
        PackageManagerBuilder::new(cwd)
    }

    #[must_use]
    pub fn from_install_dir(
        client: PackageManagerType,
        version: impl Into<Str>,
        install_dir: AbsolutePathBuf,
    ) -> Self {
        Self { client, version: version.into(), bin_prefix: install_dir.join("bin") }
    }

    #[must_use]
    pub fn from_bin_prefix(
        client: PackageManagerType,
        version: impl Into<Str>,
        bin_prefix: AbsolutePathBuf,
    ) -> Self {
        Self { client, version: version.into(), bin_prefix }
    }

    /// Run the executables in `bin_prefix`, which start the same package manager.
    #[must_use]
    pub fn with_bin_prefix(self, bin_prefix: AbsolutePathBuf) -> Self {
        Self { bin_prefix, ..self }
    }

    /// Describe a package manager found on PATH, or `None` when its version cannot be read.
    pub async fn from_system_executable(
        client: PackageManagerType,
        executable: &AbsolutePath,
        cwd: &AbsolutePath,
    ) -> Option<Self> {
        let command = tokio::process::Command::new(executable.as_path());
        Self::from_system_command(client, executable, cwd, command).await
    }

    /// Like [`Self::from_system_executable`], but a Corepack shim downloads nothing.
    /// The result is `None` when its cache does not have the package manager.
    pub async fn from_system_executable_offline(
        client: PackageManagerType,
        executable: &AbsolutePath,
        cwd: &AbsolutePath,
    ) -> Option<Self> {
        let mut command = tokio::process::Command::new(executable.as_path());
        command.env("COREPACK_ENABLE_NETWORK", "0");
        Self::from_system_command(client, executable, cwd, command).await
    }

    async fn from_system_command(
        client: PackageManagerType,
        executable: &AbsolutePath,
        cwd: &AbsolutePath,
        mut command: tokio::process::Command,
    ) -> Option<Self> {
        // Only npm skips `--version`; `npm_version_from_package_json` explains why.
        let version = if client == PackageManagerType::Npm
            && let Some(version) = npm_version_from_package_json(executable)
        {
            version.to_string()
        } else {
            // Corepack rejects a manager that the current project does not pin.
            let output = query_version(command.current_dir(cwd)).await.ok()?;
            if !output.status.success() {
                return None;
            }
            let version = std::str::from_utf8(&output.stdout).ok()?.trim();
            js_semver::Version::parse(version).ok()?;
            version.to_owned()
        };
        let bin_prefix = executable.parent()?.to_absolute_path_buf();
        Some(Self::from_bin_prefix(client, version, bin_prefix))
    }

    /// Executables supplied by this installation, including any available aliases.
    /// A system installation need not provide every binary in the tool family.
    #[must_use]
    pub fn bin_names(&self) -> Vec<&'static str> {
        self.bin_paths().into_iter().map(|(name, _)| name).collect()
    }

    /// Like [`Self::bin_names`], with the executable each name resolves to,
    /// such as `pnpm.exe` or `pnpm.cmd` on Windows.
    #[must_use]
    pub fn bin_paths(&self) -> Vec<(&'static str, AbsolutePathBuf)> {
        let self_real = std::env::current_exe().ok().and_then(|path| path.canonicalize().ok());
        self.client
            .bin_names()
            .iter()
            .filter_map(|&tool| {
                let path = vp_command::resolve_bin(
                    tool,
                    Some(self.bin_prefix.as_path().as_os_str()),
                    &self.bin_prefix,
                )
                .ok()?;
                (path.parent() == Some(&*self.bin_prefix)
                    && (self_real.is_none() || path.as_path().canonicalize().ok() != self_real))
                    .then_some((tool, path))
            })
            .collect()
    }

    #[must_use]
    pub fn get_bin_prefix(&self) -> AbsolutePathBuf {
        self.bin_prefix.clone()
    }

    #[must_use]
    pub const fn get_client(&self) -> PackageManagerType {
        self.client
    }

    #[must_use]
    pub fn get_version(&self) -> &str {
        &self.version
    }

    /// Whether Vite+ downloaded this installation rather than finding it on PATH.
    #[must_use]
    pub fn is_managed(&self) -> bool {
        vp_command::is_managed_install(self.bin_prefix.as_path())
    }
}

/// Get the package manager name, version, optional hash, and detection source
/// from the workspace root.
///
/// The returned version is exact when detected from the `packageManager` field,
/// `"default"` when inferred from lockfiles/config files/default, `"1.x"` when
/// inferred from a Yarn 1 lockfile, and may be a semver range (or `"*"` for an
/// absent version) when detected from `devEngines.packageManager` (see
/// rfcs/dev-engines.md).
pub fn get_package_manager_type_and_version(
    workspace_root: &WorkspaceRoot,
    default: Option<PackageManagerType>,
) -> Result<(PackageManagerType, Str, Option<Str>, PackageManagerSource), Error> {
    // check packageManager field in package.json
    if let Some(resolution) = get_package_manager_from_package_json(workspace_root)? {
        warn_on_dev_engines_package_manager_conflict(workspace_root, &resolution);
        return Ok((
            resolution.package_manager_type,
            resolution.version,
            resolution.hash,
            PackageManagerSource::PackageManagerField,
        ));
    }

    // check devEngines.packageManager field in package.json (see rfcs/dev-engines.md)
    if let Some((package_manager_type, version_req, hash)) =
        get_package_manager_from_dev_engines(workspace_root)?
    {
        // an absent version means any version satisfies (devEngines spec)
        let version_req = version_req.unwrap_or_else(|| "*".into());
        return Ok((
            package_manager_type,
            version_req,
            hash,
            PackageManagerSource::DevEnginesPackageManager,
        ));
    }

    get_package_manager_from_workspace_files(workspace_root, default)
}

/// Detect the package manager from workspace files after both `package.json` fields are absent.
fn get_package_manager_from_workspace_files(
    workspace_root: &WorkspaceRoot,
    default: Option<PackageManagerType>,
) -> Result<(PackageManagerType, Str, Option<Str>, PackageManagerSource), Error> {
    let version = Str::from("default");
    let source = PackageManagerSource::LockfileOrConfig;
    // if pnpm-workspace.yaml exists, select pnpm
    if matches!(workspace_root.workspace_file, WorkspaceFile::PnpmWorkspaceYaml(_)) {
        return Ok((PackageManagerType::Pnpm, version, None, source));
    }

    // if pnpm-lock.yaml exists, select pnpm
    let pnpm_lock_yaml_path = workspace_root.path.join("pnpm-lock.yaml");
    if is_exists_file(&pnpm_lock_yaml_path)? {
        return Ok((PackageManagerType::Pnpm, version, None, source));
    }

    // if yarn.lock or .yarnrc.yml exists, select yarn
    let yarn_lock_path = workspace_root.path.join("yarn.lock");
    let yarnrc_yml_path = workspace_root.path.join(".yarnrc.yml");
    if is_exists_file(&yarn_lock_path)? || is_exists_file(&yarnrc_yml_path)? {
        // Yarn 2+ would convert a Yarn 1 lockfile, which a frozen install refuses. But Yarn 1 can't
        // install from a catalog, which `vp migrate` adds before Yarn 2+ converts the lockfile.
        let version =
            if is_yarn_classic_lockfile(&yarn_lock_path) && !has_yarn_catalog(&yarnrc_yml_path) {
                "1.x".into()
            } else {
                version
            };
        return Ok((PackageManagerType::Yarn, version, None, source));
    }

    // if package-lock.json exists, select npm
    let package_lock_json_path = workspace_root.path.join("package-lock.json");
    if is_exists_file(&package_lock_json_path)? {
        return Ok((PackageManagerType::Npm, version, None, source));
    }

    // if bun.lock (text format) or bun.lockb (binary format) exists, select bun
    let bun_lock_path = workspace_root.path.join("bun.lock");
    if is_exists_file(&bun_lock_path)? {
        return Ok((PackageManagerType::Bun, version, None, source));
    }
    let bun_lockb_path = workspace_root.path.join("bun.lockb");
    if is_exists_file(&bun_lockb_path)? {
        return Ok((PackageManagerType::Bun, version, None, source));
    }

    // if .pnpmfile.cjs exists, select pnpm
    let pnpmfile_cjs_path = workspace_root.path.join(".pnpmfile.cjs");
    if is_exists_file(&pnpmfile_cjs_path)? {
        return Ok((PackageManagerType::Pnpm, version, None, source));
    }
    // if legacy pnpmfile.cjs exists, select pnpm
    // https://newreleases.io/project/npm/pnpm/release/6.0.0
    let legacy_pnpmfile_cjs_path = workspace_root.path.join("pnpmfile.cjs");
    if is_exists_file(&legacy_pnpmfile_cjs_path)? {
        return Ok((PackageManagerType::Pnpm, version, None, source));
    }

    // if bunfig.toml exists, select bun
    let bunfig_toml_path = workspace_root.path.join("bunfig.toml");
    if is_exists_file(&bunfig_toml_path)? {
        return Ok((PackageManagerType::Bun, version, None, source));
    }

    // if yarn.config.cjs exists, select yarn (yarn 2.0+)
    let yarn_config_cjs_path = workspace_root.path.join("yarn.config.cjs");
    if is_exists_file(&yarn_config_cjs_path)? {
        return Ok((PackageManagerType::Yarn, version, None, source));
    }

    // if default is specified, use it
    if let Some(default) = default {
        return Ok((default, version, None, PackageManagerSource::Default));
    }

    // unrecognized package manager, let user specify the package manager
    Err(Error::UnrecognizedPackageManager)
}

/// Resolve the project-declared package manager for the current workspace:
/// the explicit `packageManager` field first, then `devEngines.packageManager`
/// (rfcs/dev-engines.md).
///
/// This is intentionally non-mutating: it does not prompt, download a package manager, or write the
/// resolved version back to `package.json`. A `devEngines.packageManager` range resolves
/// to the version that pnpm locks (see [`pnpm_switch::locked_range_version`]), then against
/// already-downloaded versions when possible; otherwise the raw requirement is kept in
/// `version` and resolved at download time.
pub fn resolve_package_manager_from_package_json(
    cwd: impl AsRef<AbsolutePath>,
) -> Result<Option<PackageManagerResolution>, Error> {
    let (workspace_root, _) = match find_workspace_root(cwd.as_ref()) {
        Ok(result) => result,
        Err(vt_workspace::Error::PackageJsonNotFound(_)) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if let Some(resolution) = get_package_manager_from_package_json(&workspace_root)? {
        return Ok(Some(resolution));
    }

    // Fall back to devEngines.packageManager (see rfcs/dev-engines.md)
    let Some((package_manager_type, version_req, hash)) =
        get_package_manager_from_dev_engines(&workspace_root)?
    else {
        return Ok(None);
    };
    // An absent version means any version satisfies (devEngines spec)
    let version_req = version_req.unwrap_or_else(|| "*".into());
    let version = if Version::parse(&version_req).is_ok() {
        version_req
    } else if let Ok(range) = js_semver::Range::parse(version_req.as_str())
        && let Some(cached) = find_cached_package_manager_version(
            package_manager_type,
            &range,
            &NpmConfig::load_for_package_manager(),
        )?
    {
        cached
    } else {
        version_req
    };

    let package_json_path = workspace_root.path.join("package.json");
    Ok(Some(PackageManagerResolution {
        package_manager_type,
        version,
        hash,
        source: "devEngines.packageManager".into(),
        source_path: package_json_path.to_absolute_path_buf(),
        project_root: workspace_root.path.to_absolute_path_buf(),
    }))
}

/// Read the package manager selected by an explicit/session override or project files.
///
/// The returned version is the declared requirement, except that a pnpm range narrows to the version
/// that pnpm locks (see [`pnpm_switch::locked_range_version`]). It is intentionally not resolved against the
/// registry or managed installs, so callers can inspect the selection without network access.
pub fn resolve_environment_package_manager_spec(
    cwd: impl AsRef<AbsolutePath>,
    override_spec: Option<(PackageManagerType, &str, Option<&str>)>,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    if let Some((package_manager_type, version, hash)) = override_spec {
        return Ok(Some(EnvironmentPackageManagerResolution {
            package_manager_type,
            version: version.into(),
            hash: hash.map(Str::from),
            source: "session".into(),
            source_path: None,
            project_root: None,
        }));
    }

    let (workspace_root, _) = match find_workspace_root(cwd.as_ref()) {
        Ok(result) => result,
        Err(vt_workspace::Error::PackageJsonNotFound(_)) => {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };

    if let Some(project) = get_package_manager_from_package_json(&workspace_root)? {
        return Ok(Some(EnvironmentPackageManagerResolution {
            package_manager_type: project.package_manager_type,
            version: project.version,
            hash: project.hash,
            source: project.source,
            source_path: Some(project.source_path),
            project_root: Some(project.project_root),
        }));
    }

    if let Some((package_manager_type, version_req, hash)) =
        get_package_manager_from_dev_engines(&workspace_root)?
    {
        let version_req = version_req.unwrap_or_else(|| "*".into());
        return Ok(Some(EnvironmentPackageManagerResolution {
            package_manager_type,
            version: version_req,
            hash,
            source: "devEngines.packageManager".into(),
            source_path: Some(workspace_root.path.join("package.json").to_absolute_path_buf()),
            project_root: Some(workspace_root.path.to_absolute_path_buf()),
        }));
    }

    match get_package_manager_from_workspace_files(&workspace_root, None) {
        Ok((package_manager_type, version_req, hash, source)) => {
            Ok(Some(EnvironmentPackageManagerResolution {
                package_manager_type,
                version: version_req,
                hash,
                source: source.description().into(),
                source_path: None,
                project_root: Some(workspace_root.path.to_absolute_path_buf()),
            }))
        }
        Err(Error::UnrecognizedPackageManager) => Ok(None),
        Err(error) => Err(error),
    }
}

fn environment_package_manager_default(
    (package_manager_type, version, hash): (PackageManagerType, &str, Option<&str>),
) -> EnvironmentPackageManagerResolution {
    EnvironmentPackageManagerResolution {
        package_manager_type,
        version: version.into(),
        hash: hash.map(Str::from),
        source: "default".into(),
        source_path: None,
        project_root: None,
    }
}

/// Resolve an environment package-manager requirement to an exact version for managed-runtime
/// operations such as `vp env install` and package-manager shims. When `expected` is set, a
/// different selected family falls back to the matching configured default before registry lookup.
pub async fn resolve_environment_package_manager(
    cwd: &AbsolutePath,
    resolution: Option<EnvironmentPackageManagerResolution>,
    default_spec: Option<(PackageManagerType, &str, Option<&str>)>,
    expected: Option<PackageManagerType>,
) -> Result<Option<EnvironmentPackageManagerResolution>, Error> {
    let kind =
        expected.or_else(|| resolution.as_ref().map(|resolution| resolution.package_manager_type));
    // A default that replaces a lockfile selection still belongs to the project that selected it.
    let project_root = resolution
        .as_ref()
        .filter(|resolution| Some(resolution.package_manager_type) == kind)
        .and_then(|resolution| resolution.project_root.clone());
    // A matching project version wins. A lockfile only selects the family, so a matching
    // default supplies the version, and npm otherwise uses Node's bundled version.
    let resolution = resolution.filter(|resolution| {
        let from_lockfile =
            resolution.source == PackageManagerSource::LockfileOrConfig.description();
        let has_matching_default = default_spec.is_some_and(|(package_manager, _, _)| {
            package_manager == resolution.package_manager_type
        });
        Some(resolution.package_manager_type) == kind
            && !(from_lockfile
                && (has_matching_default
                    || resolution.package_manager_type == PackageManagerType::Npm))
    });
    let resolution = resolution.or_else(|| {
        default_spec
            .filter(|(package_manager, _, _)| kind.is_none_or(|kind| *package_manager == kind))
            .map(|default_spec| EnvironmentPackageManagerResolution {
                project_root,
                ..environment_package_manager_default(default_spec)
            })
    });
    let Some(mut resolution) = resolution else {
        return Ok(None);
    };
    let npm_config = NpmConfig::load_for_package_manager();
    resolution.version = resolve_package_manager_version_with_config(
        Some(cwd),
        resolution.package_manager_type,
        &resolution.version,
        &npm_config,
    )
    .await?;
    Ok(Some(resolution))
}

/// Resolve the directory the shim would use for this release without downloading it.
pub fn resolve_package_manager_install_dir(
    kind: PackageManagerType,
    version: &str,
    expected_hash: Option<&str>,
) -> Result<AbsolutePathBuf, Error> {
    let config = NpmConfig::load_for_package_manager();
    active_install_dir(kind, version, expected_hash, &config)
}

fn active_install_dir(
    kind: PackageManagerType,
    version: &str,
    expected_hash: Option<&str>,
    config: &NpmConfig,
) -> Result<AbsolutePathBuf, Error> {
    let (_, target) = resolve_install(kind, version, expected_hash, config)?;
    Ok(legacy::recorded(kind, version, expected_hash, &target, DEFAULT_NPM_REGISTRY, config)
        .unwrap_or(target))
}

/// Return the executable shim path for a package manager binary inside an install directory.
#[must_use]
pub fn package_manager_bin_path(install_dir: &AbsolutePath, bin_name: &str) -> AbsolutePathBuf {
    let bin_path = install_dir.join("bin").join(bin_name);
    if cfg!(windows) {
        let exe = bin_path.with_extension("exe");
        if exe.as_path().is_file() { exe } else { bin_path.with_extension("cmd") }
    } else {
        bin_path
    }
}

/// Return a managed package-manager binary, downloading its release when needed.
///
/// Use one trusted registry configuration for version resolution, lookup and download.
pub async fn ensure_package_manager_bin(
    cwd: &AbsolutePath,
    package_manager_type: PackageManagerType,
    version_or_latest: &str,
    expected_hash: Option<&str>,
    bin_name: &str,
) -> Result<AbsolutePathBuf, Error> {
    ensure_managed_package_manager_allowed(package_manager_type)?;
    let config = NpmConfig::load_for_package_manager();
    let version = resolve_package_manager_version_with_config(
        Some(cwd),
        package_manager_type,
        version_or_latest,
        &config,
    )
    .await?;
    let install_dir = active_install_dir(package_manager_type, &version, expected_hash, &config)?;
    // Check only the launcher the caller runs: requiring every
    // sibling would drop the Windows `.cmd` fallback when the `.ps1` is missing.
    if package_manager_bin_path(&install_dir, bin_name).as_path().is_file() {
        #[cfg(windows)]
        ensure_native_windows_bins(package_manager_type, &install_dir).await?;
        return Ok(package_manager_bin_path(&install_dir, bin_name));
    }

    let (install_dir, _, _) = download_package_manager_with_config(
        Some(cwd),
        package_manager_type,
        &version,
        expected_hash,
        &config,
    )
    .await?;
    Ok(package_manager_bin_path(&install_dir, bin_name))
}

fn get_package_manager_from_package_json(
    workspace_root: &WorkspaceRoot,
) -> Result<Option<PackageManagerResolution>, Error> {
    let package_json_path = workspace_root.path.join("package.json");
    let Some(file) = open_exists_file(&package_json_path)? else {
        return Ok(None);
    };

    let package_json: PackageJson = serde_json::from_reader(BufReader::new(&file))?;
    if package_json.package_manager.is_empty() {
        return Ok(None);
    }

    let Some((package_manager_type, version, hash)) =
        parse_package_manager_field(&package_json.package_manager, &package_json_path)?
    else {
        return Ok(None);
    };

    Ok(Some(PackageManagerResolution {
        package_manager_type,
        version,
        hash,
        source: "packageManager".into(),
        source_path: package_json_path.to_absolute_path_buf(),
        project_root: workspace_root.path.to_absolute_path_buf(),
    }))
}

/// Read the `devEngines.packageManager` field from the workspace root package.json.
fn read_dev_engines_package_manager(
    workspace_root: &WorkspaceRoot,
) -> Option<vp_shared::DevEngineField> {
    let package_json_path = workspace_root.path.join("package.json");
    let file = open_exists_file(&package_json_path).ok()??;
    // Lenient: a package.json we cannot parse here is reported by other paths
    let pkg: vp_shared::PackageJson = serde_json::from_reader(BufReader::new(&file)).ok()?;
    pkg.dev_engines.and_then(|dev_engines| dev_engines.package_manager)
}

/// Resolve the package manager from `devEngines.packageManager` in package.json.
///
/// Entries are evaluated in order and the first supported entry wins (devEngines
/// spec: "the first acceptable option would be used"). When no entry names a
/// supported package manager, the effective `onFail` of the last entry decides:
/// `ignore`/`warn` fall through to lockfile detection, `error` (the default) and
/// `download` fail with a clear message. See rfcs/dev-engines.md.
///
/// Returns the package manager type, the version requirement (`None` means any
/// version satisfies), and the integrity hash of an exact version. A pnpm range
/// narrows to the version that pnpm switches to (see
/// [`pnpm_switch::locked_range_version`]), so every caller launches that version.
fn get_package_manager_from_dev_engines(
    workspace_root: &WorkspaceRoot,
) -> Result<Option<(PackageManagerType, Option<Str>, Option<Str>)>, Error> {
    let Some(field) = read_dev_engines_package_manager(workspace_root) else {
        return Ok(None);
    };
    let entries = field.entries();
    if entries.is_empty() {
        return Ok(None);
    }

    for (index, entry) in entries.iter().enumerate() {
        let Some(package_manager_type) = PackageManagerType::from_name(&entry.name) else {
            continue;
        };
        // Lenient read: an invalid version range is treated as any version,
        // surfaced as a warning here and by `vp env doctor`
        let version_req = entry.version.clone().filter(|version| {
            let valid = Version::parse(version).is_ok()
                || js_semver::Range::parse(version.as_str()).is_ok();
            if !valid {
                vp_shared::output::warn(&format!(
                    "invalid devEngines.packageManager version {version:?} for \
                     {package_manager_type}, treating as any version"
                ));
            }
            valid
        });
        let version_req = match version_req {
            Some(req) if package_manager_type == PackageManagerType::Pnpm => Some(
                pnpm_switch::locked_range_version(workspace_root, &field, index, &req)
                    .unwrap_or(req),
            ),
            req => req,
        };
        // As in the `packageManager` field, an exact version can carry an integrity hash.
        let (version_req, hash) = match version_req {
            Some(req) if Version::parse(&req).is_ok() => match req.split_once('+') {
                Some((version, hash)) => (Some(version.into()), Some(hash.into())),
                None => (Some(req), None),
            },
            req => (req, None),
        };
        return Ok(Some((package_manager_type, version_req, hash)));
    }

    // No supported entry: the effective onFail of the last entry decides
    let names: Str = entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>().join(", ").into();
    match field.effective_on_fail(entries.len() - 1) {
        OnFail::Ignore => Ok(None),
        OnFail::Warn => {
            vp_shared::output::warn(&format!(
                "devEngines.packageManager {names:?} is not supported \
                 (supported: pnpm, yarn, npm, bun)"
            ));
            Ok(None)
        }
        OnFail::Error | OnFail::Download => Err(UnsupportedDeclaration {
            field: "devEngines.packageManager",
            declared: names,
            exact_version: false,
            package_json_path: workspace_root.path.join("package.json"),
        }
        .into()),
    }
}

/// Warn when the explicit `packageManager` field does not satisfy the
/// `devEngines.packageManager` constraint.
///
/// Per rfcs/dev-engines.md this is a warning for now and becomes a hard error
/// in a future release; npm already errors in this situation.
fn warn_on_dev_engines_package_manager_conflict(
    workspace_root: &WorkspaceRoot,
    resolution: &PackageManagerResolution,
) {
    let Some(field) = read_dev_engines_package_manager(workspace_root) else {
        return;
    };
    if let Some(message) = dev_engines_package_manager_conflict_message(&field, resolution) {
        vp_shared::output::warn(&message);
    }
}

/// Build the conflict message for an explicit `packageManager` field that does
/// not satisfy the `devEngines.packageManager` constraint.
///
/// Returns `None` when the field is consistent with the constraint (semver-aware:
/// an exact version satisfying a declared range is not a conflict), when the
/// constraint is empty, or when the declared range is not valid semver
/// (`vp env doctor` reports that case).
fn dev_engines_package_manager_conflict_message(
    field: &vp_shared::DevEngineField,
    resolution: &PackageManagerResolution,
) -> Option<Str> {
    let entries = field.entries();
    if entries.is_empty() {
        return None;
    }

    let name = resolution.package_manager_type.to_string();
    let Some(entry) = field.find_by_name(&name) else {
        let names = entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>().join(", ");
        return Some(
            format!(
                "packageManager is {name}@{version} but devEngines.packageManager \
                 requires {names:?}. This will become an error in a future release.",
                version = resolution.version
            )
            .into(),
        );
    };
    if let Some(required) = &entry.version
        && let Ok(range) = js_semver::Range::parse(required.as_str())
        && let Ok(version) = js_semver::Version::parse(resolution.version.as_str())
        && !range.satisfies(&version)
    {
        return Some(
            format!(
                "packageManager {name}@{version} does not satisfy \
                 devEngines.packageManager {required:?}. This will become an error in a \
                 future release.",
                version = resolution.version
            )
            .into(),
        );
    }
    None
}

fn parse_package_manager_field(
    package_manager: &str,
    package_json_path: &AbsolutePath,
) -> Result<Option<(PackageManagerType, Str, Option<Str>)>, Error> {
    let Some((name, version_with_hash)) = package_manager.split_once('@') else {
        return Ok(None);
    };

    // Parse version and optional hash (format: version+sha512.hash)
    let (version, hash) = if let Some((ver, hash_part)) = version_with_hash.split_once('+') {
        (ver, Some(hash_part.into()))
    } else {
        (version_with_hash, None)
    };

    // Check the name first. The version rules apply only to a supported package manager.
    let package_manager_type =
        PackageManagerType::from_name(name).ok_or_else(|| UnsupportedDeclaration {
            field: "packageManager",
            declared: vt_str::format!("{name}@{version}"),
            exact_version: semver::Version::parse(version).is_ok(),
            package_json_path: package_json_path.to_absolute_path_buf(),
        })?;
    // check if the version is a valid semver
    semver::Version::parse(version).map_err(|_| Error::PackageManagerVersionInvalid {
        name: name.into(),
        version: version.into(),
        package_json_path: package_json_path.to_absolute_path_buf(),
    })?;

    Ok(Some((package_manager_type, version.into(), hash)))
}

/// Open the file if it exists, otherwise return None.
fn open_exists_file(path: impl AsRef<Path>) -> Result<Option<File>, Error> {
    match File::open(path) {
        Ok(file) => Ok(Some(file)),
        // if the file does not exist, return None
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Check if the file exists.
fn is_exists_file(path: impl AsRef<Path>) -> Result<bool, Error> {
    match fs::metadata(path) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// Whether Yarn 1 wrote this `yarn.lock`: its leading comments say `# yarn lockfile v1`.
fn is_yarn_classic_lockfile(path: &AbsolutePath) -> bool {
    File::open(path).is_ok_and(|file| {
        BufReader::new(file)
            .lines()
            .map_while(Result::ok)
            .take_while(|line| line.starts_with('#'))
            .any(|line| line.trim_end() == "# yarn lockfile v1")
    })
}

/// Whether this `.yarnrc.yml` defines a catalog, which needs Yarn 4.10 or newer.
fn has_yarn_catalog(path: &AbsolutePath) -> bool {
    fs::read_to_string(path).is_ok_and(|config| {
        config.trim_start_matches('\u{feff}').lines().any(|line| {
            let key = line.split_once(':').map_or("", |(key, _)| key.trim_end());
            matches!(key.trim_matches(['"', '\'']), "catalog" | "catalogs")
        })
    })
}

/// Whether a managed package manager install is complete (usable on the current
/// platform).
///
/// Always requires the plain `<bin_name>` shim under `<install_dir>/bin/`. On
/// Windows it additionally requires the `.cmd` and `.ps1` wrappers, since those
/// are the files actually invoked there; on other platforms they are never
/// executed, so checking them would only waste two stat calls per cache entry.
///
/// This is the single source of truth shared by the download fast-path (which
/// skips re-downloading a complete install) and cached-range resolution (which
/// must not select an install the download path would consider incomplete). The
/// two therefore agree on every platform. See rfcs/dev-engines.md.
fn is_package_manager_install_complete(
    install_dir: &AbsolutePath,
    bin_name: &str,
) -> Result<bool, Error> {
    let bin_file = install_dir.join("bin").join(bin_name);
    if !is_exists_file(&bin_file)? {
        return Ok(false);
    }
    if cfg!(windows) {
        Ok(is_exists_file(bin_file.with_extension("cmd"))?
            && is_exists_file(bin_file.with_extension("ps1"))?)
    } else {
        Ok(true)
    }
}

/// Locate the package root in an extracted npm tarball.
///
/// npm-generated tarballs conventionally use `package/`, but some published
/// packages use a different top-level directory. For example, Yarn 1.22.19
/// extracts to `yarn-v1.22.19/`.
fn find_extracted_package_dir(target_dir: &Path) -> io::Result<PathBuf> {
    let conventional_dir = target_dir.join("package");
    if conventional_dir.is_dir() {
        return Ok(conventional_dir);
    }

    for entry in fs::read_dir(target_dir)? {
        let candidate = entry?.path();
        if candidate.is_dir() && candidate.join("package.json").is_file() {
            return Ok(candidate);
        }
    }

    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "package manager archive does not contain a package directory",
    ))
}

const DIST_TAG_CACHE_TTL: Duration = Duration::from_secs(3600);

/// How a version spec is read, following npm's `name@spec` order: exact version, range, dist-tag.
enum VersionSpec {
    Default,
    Exact,
    Range(js_semver::Range),
    DistTag,
}

impl VersionSpec {
    fn parse(version: &str) -> Option<Self> {
        if version.is_empty() {
            None
        } else if version == "default" {
            Some(Self::Default)
        } else if Version::parse(version).is_ok() {
            Some(Self::Exact)
        } else if let Ok(range) = js_semver::Range::parse(version) {
            Some(Self::Range(range))
        } else if is_dist_tag(version) {
            Some(Self::DistTag)
        } else {
            None
        }
    }
}

/// npm only accepts tags that `encodeURIComponent` leaves unchanged.
fn is_dist_tag(tag: &str) -> bool {
    // `.` and `..` would be resolved away as URL path segments.
    !matches!(tag, "." | "..")
        && tag.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte))
}

/// Whether `version` is resolved through the registry's dist-tags (e.g. `latest`, `latest-10`).
#[must_use]
pub fn is_package_manager_dist_tag(version: &str) -> bool {
    matches!(VersionSpec::parse(version), Some(VersionSpec::DistTag))
}

/// Registry packages that publish a package manager's dist-tags, in lookup order.
fn dist_tag_packages(package_manager_type: PackageManagerType) -> &'static [&'static str] {
    match package_manager_type {
        PackageManagerType::Pnpm => &["pnpm"],
        // Yarn 2+ is published as `@yarnpkg/cli-dist`, while `yarn` keeps
        // classic tags such as `berry` and `legacy`.
        PackageManagerType::Yarn => &["@yarnpkg/cli-dist", "yarn"],
        PackageManagerType::Npm => &["npm"],
        PackageManagerType::Bun => &["bun"],
    }
}

fn dist_tag_cache_path(package_manager_type: PackageManagerType, urls: &[Str]) -> AbsolutePathBuf {
    // Every lookup URL scopes the entry, since a fallback package can use another
    // registry. Hashing them keeps tag characters such as `*` out of file names.
    let key = hex::encode(Sha256::digest(urls.join("\n").as_bytes()));
    vp_shared::EnvConfig::get()
        .dirs
        .cache
        // Older `package_manager_latest*` namespaces are left untouched:
        // they only cached `latest` and have a different layout.
        .join("package_manager_dist_tag")
        .join(package_manager_type.to_string())
        .join(key)
}

fn read_dist_tag_cache(path: &AbsolutePath) -> Option<(Str, bool)> {
    let version = fs::read_to_string(path).ok()?;
    let version = version.trim();
    Version::parse(version).ok()?;
    let is_fresh = fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age < DIST_TAG_CACHE_TTL);
    Some((version.into(), is_fresh))
}

fn write_dist_tag_cache(path: &AbsolutePath, version: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    vp_shared::replace_file(path, version.as_bytes())
}

async fn fetch_dist_tag_version(
    package_manager_type: PackageManagerType,
    tag: &str,
    urls: &[Str],
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    let client = HttpClient::with_npm_config(3, 500, npm_config.clone());
    for url in urls {
        match client.get_json::<PackageJson>(url).await {
            Ok(package_json) => {
                let version = package_json.version;
                // The registry controls this reply, and a dist tag must resolve
                // to an exact version. Require strict semver on the raw value,
                // as the installer does, so the returned version has no
                // surrounding whitespace or other characters.
                if Version::parse(&version).is_err() {
                    return Err(Error::InvalidArgument(
                        format!(
                            "registry returned an invalid {package_manager_type} version {version:?} for dist-tag {tag:?}"
                        )
                        .into(),
                    ));
                }
                return Ok(version);
            }
            Err(error) if is_not_found(&error) => {}
            Err(error) => return Err(error),
        }
    }
    Err(Error::PackageManagerVersionNotFound {
        name: package_manager_type.to_string().into(),
        version: tag.into(),
        // SAFETY: every package manager has at least one dist-tag package.
        url: vp_shared::RedactedUrl::new(urls.last().unwrap()),
    })
}

fn dist_tag_urls(
    package_manager_type: PackageManagerType,
    tag: &str,
    npm_config: &NpmConfig,
) -> Vec<Str> {
    dist_tag_packages(package_manager_type)
        .iter()
        .map(|package_name| npm_config.package_version_url(package_name, tag))
        .collect()
}

/// A persisted response authenticated as one user must not be reused by another
/// user of the same registry URL, so such lookups skip the cache. Package managers
/// are public on the default registry, so its responses do not depend on the
/// credential and keep the cache and offline fallback.
fn dist_tag_lookup_is_cacheable(urls: &[Str], npm_config: &NpmConfig) -> bool {
    urls.iter().all(|url| is_default_registry(url) || !npm_config.has_auth_for_origin(url))
}

/// Return the last cached dist-tag for the configured registry without contacting it.
#[must_use]
pub fn cached_dist_tag_version(package_manager_type: PackageManagerType, tag: &str) -> Option<Str> {
    ensure_managed_package_manager_allowed(package_manager_type).ok()?;
    let npm_config = NpmConfig::load_for_package_manager();
    let urls = dist_tag_urls(package_manager_type, tag, &npm_config);
    if !dist_tag_lookup_is_cacheable(&urls, &npm_config) {
        return None;
    }
    read_dist_tag_cache(&dist_tag_cache_path(package_manager_type, &urls))
        .map(|(version, _)| version)
}

async fn resolve_dist_tag(
    package_manager_type: PackageManagerType,
    tag: &str,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    ensure_managed_package_manager_allowed(package_manager_type)?;
    let urls = dist_tag_urls(package_manager_type, tag, npm_config);
    if !dist_tag_lookup_is_cacheable(&urls, npm_config) {
        return fetch_dist_tag_version(package_manager_type, tag, &urls, npm_config).await;
    }

    let cache_path = dist_tag_cache_path(package_manager_type, &urls);
    let cached = read_dist_tag_cache(&cache_path);
    if let Some((version, true)) = &cached {
        return Ok(version.clone());
    }
    match fetch_dist_tag_version(package_manager_type, tag, &urls, npm_config).await {
        Ok(version) => {
            let _ = write_dist_tag_cache(&cache_path, &version);
            Ok(version)
        }
        Err(error) => {
            let Some((version, _)) = cached else { return Err(error) };
            tracing::warn!(
                "Failed to refresh {package_manager_type}@{tag}: {error}; using cached {version}"
            );
            Ok(version)
        }
    }
}

/// Resolve an exact version, range, dist-tag, or manager-specific `default` without downloading it.
pub async fn resolve_package_manager_version(
    package_manager_type: PackageManagerType,
    version: &str,
) -> Result<Str, Error> {
    resolve_package_manager_version_with_config(
        None,
        package_manager_type,
        version,
        &NpmConfig::load_for_package_manager(),
    )
    .await
}

/// Resolve a version using the project's Node.js selection for bundled npm.
pub async fn resolve_package_manager_version_for_cwd(
    cwd: &AbsolutePath,
    package_manager_type: PackageManagerType,
    version: &str,
) -> Result<Str, Error> {
    resolve_package_manager_version_with_config(
        Some(cwd),
        package_manager_type,
        version,
        &NpmConfig::load_for_package_manager(),
    )
    .await
}

async fn resolve_package_manager_version_with_config(
    cwd: Option<&AbsolutePath>,
    package_manager_type: PackageManagerType,
    version: &str,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    let Some(spec) = VersionSpec::parse(version) else {
        return Err(Error::InvalidArgument(
            format!(
                "invalid {package_manager_type} version {version:?}: expected a version, range, or dist-tag"
            )
            .into(),
        ));
    };
    match spec {
        VersionSpec::Default => match package_manager_type {
            PackageManagerType::Npm => {
                let cwd = match cwd {
                    Some(cwd) => cwd.to_absolute_path_buf(),
                    None => vt_path::current_dir()?,
                };
                Ok(resolve_npm_from_path(&cwd).await?.version)
            }
            PackageManagerType::Pnpm | PackageManagerType::Yarn | PackageManagerType::Bun => {
                resolve_dist_tag(package_manager_type, "latest", npm_config).await
            }
        },
        VersionSpec::Exact => Ok(version.into()),
        VersionSpec::Range(range) => {
            resolve_package_manager_range(package_manager_type, version, &range, npm_config).await
        }
        VersionSpec::DistTag => resolve_dist_tag(package_manager_type, version, npm_config).await,
    }
}

/// Abbreviated registry metadata, with each version's metadata read as `V`.
///
/// The default `IgnoredAny` reads only the version list.
#[derive(Deserialize)]
struct RegistryPackument<V = serde::de::IgnoredAny> {
    // A plain `default` makes serde require `V: Default`.
    #[serde(default = "HashMap::new")]
    versions: HashMap<String, V>,
}

/// Fetch all published versions of a package from the npm registry.
/// The npm abbreviated metadata format: only install-relevant fields, much
/// smaller than the full packument (KBs instead of MBs for popular packages).
const NPM_ABBREVIATED_METADATA_ACCEPT: &str = "application/vnd.npm.install-v1+json";

async fn fetch_registry_versions(
    package_name: &str,
    npm_config: &NpmConfig,
) -> Result<Vec<js_semver::Version>, Error> {
    let url = npm_config.package_metadata_url(package_name);
    let packument: RegistryPackument = HttpClient::with_npm_config(3, 500, npm_config.clone())
        .get_json_with_accept(&url, NPM_ABBREVIATED_METADATA_ACCEPT)
        .await?;
    Ok(packument
        .versions
        .keys()
        .filter_map(|version| js_semver::Version::parse(version).ok())
        .collect())
}

/// Fetch all published versions for a supported package manager.
pub async fn fetch_package_manager_versions(
    package_manager_type: PackageManagerType,
) -> Result<Vec<js_semver::Version>, Error> {
    fetch_package_manager_versions_with_config(
        package_manager_type,
        &NpmConfig::load_for_package_manager(),
    )
    .await
}

async fn fetch_package_manager_versions_with_config(
    package_manager_type: PackageManagerType,
    npm_config: &NpmConfig,
) -> Result<Vec<js_semver::Version>, Error> {
    ensure_managed_package_manager_allowed(package_manager_type)?;
    let package_name = package_manager_type.to_string();
    let mut versions = if matches!(package_manager_type, PackageManagerType::Yarn) {
        // yarn >= 2.0.0 is published as `@yarnpkg/cli-dist`; merge both version lists.
        // A mirror can carry only `yarn`.
        let (versions, cli_dist_versions) = tokio::join!(
            fetch_registry_versions(&package_name, npm_config),
            fetch_registry_versions("@yarnpkg/cli-dist", npm_config),
        );
        let mut versions = versions?;
        match cli_dist_versions {
            Err(error) if is_not_found(&error) => {}
            cli_dist_versions => versions.extend(cli_dist_versions?),
        }
        versions
    } else {
        fetch_registry_versions(&package_name, npm_config).await?
    };
    versions.sort();
    versions.dedup();
    Ok(versions)
}

/// Whether a version requirement explicitly asks for prereleases.
///
/// A prerelease marker attaches the hyphen directly to a version
/// (e.g. `^1.0.0-rc`, `>=12.0.0-0`), whereas an npm hyphen range surrounds the
/// hyphen with spaces (`1.0.0 - 2.0.0`) and is a stable range, not a prerelease
/// request. Splitting on whitespace isolates the lone `-` separator (length 1),
/// so only a hyphen embedded in a comparator token counts.
fn requirement_requests_prerelease(version_req: &str) -> bool {
    version_req.split_whitespace().any(|token| token.len() > 1 && token.contains('-'))
}

/// Resolve the latest registry version satisfying `range`.
///
/// Prereleases are excluded, except when the requirement itself asks for them
/// (a prerelease marker, not an npm hyphen range) and no stable version
/// satisfies the range.
async fn resolve_latest_satisfying_version(
    package_manager_type: PackageManagerType,
    range: &js_semver::Range,
    version_req: &str,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    let package_name = package_manager_type.to_string();
    let versions =
        fetch_package_manager_versions_with_config(package_manager_type, npm_config).await?;

    let best = versions
        .iter()
        .filter(|version| version.pre_release.is_empty() && range.satisfies(version))
        .max()
        .or_else(|| {
            // a range only prereleases can satisfy (e.g. "^12.0.0-0" before a
            // stable 12.0.0 exists): allow them when explicitly requested
            if requirement_requests_prerelease(version_req) {
                versions.iter().filter(|version| range.satisfies(version)).max()
            } else {
                None
            }
        });

    best.map(|version| Str::from(version.to_string())).ok_or_else(|| {
        Error::PackageManagerVersionNotFound {
            name: package_name.clone().into(),
            version: version_req.into(),
            url: vp_shared::RedactedUrl::new(&npm_config.package_metadata_url(&package_name)),
        }
    })
}

/// Select only complete installations from this registry. A legacy directory
/// carries no source information and cannot satisfy a range.
fn find_cached_package_manager_version(
    package_manager_type: PackageManagerType,
    range: &js_semver::Range,
    npm_config: &NpmConfig,
) -> Result<Option<Str>, Error> {
    let bin_name = package_manager_type.to_string();
    let versions_dir = package_manager_dir(package_manager_type).join(CACHE_NAMESPACE);
    let entries = match fs::read_dir(&versions_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };

    let mut best: Option<js_semver::Version> = None;
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else { continue };
        let Ok(version) = js_semver::Version::parse(name) else { continue };
        if !range.satisfies(&version) {
            continue;
        }
        // Skip the filesystem check for versions that cannot beat the current
        // best; only a higher candidate is worth stat'ing.
        if best.as_ref().is_some_and(|b| version <= *b) {
            continue;
        }
        let (_, unpinned) = resolve_install(package_manager_type, name, None, npm_config)?;
        if !is_package_manager_install_complete(&unpinned, &bin_name).unwrap_or(false) {
            continue;
        }
        best = Some(version);
    }
    Ok(best.map(|version| Str::from(version.to_string())))
}

/// Resolve a semver range (e.g. from `devEngines.packageManager`) to an exact
/// version: prefer the highest already-downloaded satisfying version, falling
/// back to the latest satisfying version from the npm registry.
/// See rfcs/dev-engines.md.
async fn resolve_package_manager_range(
    package_manager_type: PackageManagerType,
    version_req: &str,
    range: &js_semver::Range,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    // Checked before the cached-version lookup: VP_ENV_FORBIDDEN uses no managed release.
    ensure_managed_package_manager_allowed(package_manager_type)?;
    if let Some(cached) =
        find_cached_package_manager_version(package_manager_type, range, npm_config)?
    {
        tracing::debug!("Found cached {package_manager_type} {cached} satisfying {version_req}");
        return Ok(cached);
    }

    // `*` (any version) resolves to the registry's latest stable
    if version_req == "*" {
        return resolve_dist_tag(package_manager_type, "latest", npm_config).await;
    }

    resolve_latest_satisfying_version(package_manager_type, range, version_req, npm_config).await
}

/// Download the package manager and extract it to the vite-plus home directory.
/// Return the install directory, registry package name and resolved version.
pub async fn download_package_manager(
    package_manager_type: PackageManagerType,
    version_or_latest: &str,
    expected_hash: Option<&str>,
) -> Result<(AbsolutePathBuf, Str, Str), Error> {
    download_package_manager_with_config(
        None,
        package_manager_type,
        version_or_latest,
        expected_hash,
        &NpmConfig::load_for_package_manager(),
    )
    .await
}

/// Download a package manager using the project's Node.js selection for bundled npm.
pub async fn download_package_manager_for_cwd(
    cwd: impl AsRef<AbsolutePath>,
    package_manager_type: PackageManagerType,
    version_or_latest: &str,
    expected_hash: Option<&str>,
) -> Result<(AbsolutePathBuf, Str, Str), Error> {
    let cwd = cwd.as_ref();
    let npm_config = NpmConfig::load_for_package_manager();
    download_package_manager_with_config(
        Some(cwd),
        package_manager_type,
        version_or_latest,
        expected_hash,
        &npm_config,
    )
    .await
}

async fn download_package_manager_with_config(
    cwd: Option<&AbsolutePath>,
    package_manager_type: PackageManagerType,
    version_or_latest: &str,
    expected_hash: Option<&str>,
    npm_config: &NpmConfig,
) -> Result<(AbsolutePathBuf, Str, Str), Error> {
    ensure_managed_package_manager_allowed(package_manager_type)?;
    let installed = download_package_manager_inner(
        cwd,
        package_manager_type,
        version_or_latest,
        expected_hash,
        npm_config,
        DownloadSource::Managed { official_registry: DEFAULT_NPM_REGISTRY },
    )
    .await?;
    #[cfg(windows)]
    ensure_native_windows_bins(package_manager_type, &installed.0).await?;
    Ok(installed)
}

/// Expose native package managers under their real command names. A `.cmd`
/// wrapper in the child's PATH would reintroduce the batch termination prompt
/// when a package script invokes bun/pnpm, even if vp starts the outer command
/// through PowerShell. Both runtimes recognize their executable aliases
/// (`bunx.exe` and `pnpx.exe`) without injected arguments.
///
/// Also runs on cached installs so upgrading vp repairs existing installations
/// without downloading the runtime again. Hard links are atomic and avoid
/// duplicating the binary; filesystems without hard links use an atomic copy.
#[cfg(windows)]
async fn ensure_native_windows_bins(
    package_manager_type: PackageManagerType,
    install_dir: &AbsolutePath,
) -> Result<(), Error> {
    if !matches!(package_manager_type, PackageManagerType::Bun | PackageManagerType::Pnpm) {
        return Ok(());
    }
    let bin_dir = install_dir.join("bin");
    let native = bin_dir.join(format!("{package_manager_type}.native.exe"));
    if !is_exists_file(&native)? {
        // pnpm <= 11 still uses the JavaScript launcher.
        return Ok(());
    }
    for name in package_manager_type.bin_names() {
        let executable = bin_dir.join(format!("{name}.exe"));
        if is_exists_file(&executable)? {
            continue;
        }
        match tokio::fs::hard_link(&native, &executable).await {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => {
                let temp = tempfile::NamedTempFile::new_in(&bin_dir)?;
                tokio::fs::copy(&native, temp.path()).await?;
                match temp.persist_noclobber(&executable) {
                    Ok(_) => {}
                    Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error.error.into()),
                }
            }
        }
    }
    Ok(())
}

enum DownloadSource<'a> {
    /// The independent trust anchor for migration, never taken from npm settings.
    Managed {
        official_registry: &'a str,
    },
    Bootstrap {
        url: &'a str,
        install_dir: AbsolutePathBuf,
    },
}

async fn download_package_manager_inner(
    cwd: Option<&AbsolutePath>,
    package_manager_type: PackageManagerType,
    version_or_latest: &str,
    expected_hash: Option<&str>,
    npm_config: &NpmConfig,
    source: DownloadSource<'_>,
) -> Result<(AbsolutePathBuf, Str, Str), Error> {
    let version = resolve_package_manager_version_with_config(
        cwd,
        package_manager_type,
        version_or_latest,
        npm_config,
    )
    .await?;

    // Reject anything that is not strict semver `major.minor.patch[-prerelease][+build]`.
    // This prevents path traversal via the version being interpolated into
    // the installation path below, since `AbsolutePath::join`
    // does not normalize `..` components. Also guards against registry-controlled
    // dist-tag lookups returning a malicious value.
    let parsed_version = Version::parse(&version).map_err(|_| {
        Error::InvalidArgument(
            format!(
                "invalid {package_manager_type} version {version:?}: expected semver 'major.minor.patch'"
            )
            .into(),
        )
    })?;

    let is_modern_yarn = package_manager_type.hashes_cli_binary_of(&parsed_version);
    let bin_name = package_manager_type.to_string();

    // Bun and pnpm >= 12 ship a native binary in a platform package. A declared
    // hash names the main tarball and is verified against it; the platform
    // tarball is verified against the registry's `dist.integrity`.
    if package_manager_type.uses_platform_binary(&version) {
        return download_native_package_manager(
            package_manager_type,
            &version,
            expected_hash,
            npm_config,
        )
        .await;
    }

    let (package_name, install_dir, tgz_url, official_registry) = match source {
        DownloadSource::Bootstrap { url, install_dir } => {
            (Str::from("pnpm"), install_dir, Str::from(url), None)
        }
        DownloadSource::Managed { official_registry } => {
            let (package, dir) =
                resolve_install(package_manager_type, &version, expected_hash, npm_config)?;
            if let Some(cached) = legacy::recorded(
                package_manager_type,
                &version,
                expected_hash,
                &dir,
                official_registry,
                npm_config,
            ) {
                return Ok((cached, package, version));
            }
            let url = npm_config.package_tgz_url(&package, &version);
            (package, dir, url, Some(official_registry))
        }
    };
    let manager_dir = package_manager_dir(package_manager_type);
    let Some(_lock) = lock_for_install(&manager_dir, &version, &install_dir, &bin_name).await?
    else {
        return Ok((install_dir, package_name, version));
    };

    // Never download into an old directory. Only a complete, independently
    // confirmed legacy install may substitute for this registry-specific key.
    if let (Some(official), Some(pin)) = (official_registry, expected_hash) {
        match legacy::reuse(package_manager_type, &version, pin, official, npm_config).await {
            Ok(Some(dir)) => return Ok((dir, package_name, version)),
            Ok(None) => {}
            Err(err) => tracing::debug!("Cannot reuse the old {bin_name} install: {err}"),
        }
    }

    // Fresh downloads use the declared pin if present. Otherwise the
    // registry's `dist.integrity` is the only check, so vp requires it.
    let registry_integrity = match expected_hash {
        Some(_) => None,
        None => Some(
            fetch_registry_integrity(
                package_manager_type,
                &package_name,
                &version,
                ADD_PIN_HINT,
                npm_config,
            )
            .await?,
        ),
    };

    // Stage beside the version directory so cache readers never see a partial install.
    // Keep the TempDir guard alive so a failure path cleans up the temp dir.
    let tmp_dir = tempfile::tempdir_in(&manager_dir)?;
    let target_dir_tmp = tmp_dir.path().to_path_buf();

    let download_message = format!("Downloading {package_manager_type} v{version}...");
    // The registry integrity covers the archive. A Yarn 2+ pin covers only the
    // CLI, and the rest of the archive is not authenticated by that pin, so vp
    // writes only the CLI to disk. Other pins cover the archive.
    let yarn_cli_entry = PathBuf::from(format!("package/{YARN_CLI_ENTRY}"));
    let (archive_digest, unpack) = if is_modern_yarn {
        let unpack = Unpack::Entry { path: &yarn_cli_entry, digest: expected_hash };
        (registry_integrity.as_deref(), unpack)
    } else {
        (expected_hash.or(registry_integrity.as_deref()), Unpack::All)
    };
    download_and_extract_tgz(
        TgzDownload { url: &tgz_url, archive_digest, unpack, message: Some(&download_message) },
        &target_dir_tmp,
        npm_config,
    )
    .await
    .map_err(|err| {
        // status 404 means the version is not found, convert to PackageManagerVersionNotFound error
        if is_not_found(&err) {
            Error::PackageManagerVersionNotFound {
                name: package_manager_type.to_string().into(),
                version: version.clone(),
                url: vp_shared::RedactedUrl::new(&tgz_url),
            }
        } else if expected_hash.is_some() {
            name_hashed_artifact(err, package_manager_type, &version)
        } else {
            err
        }
    })?;

    // Normalize the package root to $target_dir_tmp/{bin_name}. Most npm
    // tarballs use `package/`, but the directory name is not guaranteed.
    let extracted_package_dir = find_extracted_package_dir(&target_dir_tmp)?;

    tracing::debug!("Rename package dir to {}", bin_name);
    tokio::fs::rename(&extracted_package_dir, &target_dir_tmp.join(&bin_name)).await?;

    // Finish shims before publishing the directory to lock-free cache readers.
    tracing::debug!("Create shim files for {}", bin_name);
    let tmp_bin_dir = AbsolutePath::new(&target_dir_tmp).unwrap().join(&bin_name).join("bin");
    create_shim_files(package_manager_type, &tmp_bin_dir).await?;

    publish_install(&install_dir, &target_dir_tmp, &bin_name).await?;
    Ok((install_dir, package_name, version))
}

/// Name the artifact that a `packageManager` hash covers in an integrity
/// failure.
///
/// `Error::HashMismatch` alone reads like a corrupt download. The reporter of
/// #2209 looked for a network problem, not for a different hash basis.
fn name_hashed_artifact(
    error: Error,
    package_manager_type: PackageManagerType,
    version: &str,
) -> Error {
    let Error::HashMismatch { expected, actual } = error else {
        return error;
    };
    let basis: Str = if package_manager_type.uses_cli_binary_hash(version) {
        vt_str::format!("the extracted Yarn CLI ({YARN_CLI_ENTRY})").into()
    } else {
        "the npm package tarball".into()
    };
    Error::PackageManagerHashMismatch(Box::new(vp_error::PackageManagerHashMismatch {
        name: package_manager_type.to_string().into(),
        version: version.into(),
        expected,
        actual,
        basis,
    }))
}

fn get_bun_platform_package_name() -> Result<String, Error> {
    let name = match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => "@oven/bun-darwin-aarch64",
        ("macos", "x86_64") => "@oven/bun-darwin-x64",
        #[cfg(target_env = "musl")]
        ("linux", "aarch64") => "@oven/bun-linux-aarch64-musl",
        #[cfg(not(target_env = "musl"))]
        ("linux", "aarch64") => "@oven/bun-linux-aarch64",
        #[cfg(target_env = "musl")]
        ("linux", "x86_64") => "@oven/bun-linux-x64-musl",
        #[cfg(not(target_env = "musl"))]
        ("linux", "x86_64") => "@oven/bun-linux-x64",
        ("windows", "x86_64") => "@oven/bun-windows-x64",
        ("windows", "aarch64") => "@oven/bun-windows-aarch64",
        (os, arch) => {
            return Err(Error::UnsupportedPackageManager(
                format!("bun (unsupported platform: {os}-{arch})").into(),
            ));
        }
    };
    Ok(with_bun_baseline(name, bun_requires_baseline()))
}

fn with_bun_baseline(name: &str, requires_baseline: bool) -> String {
    if requires_baseline { format!("{name}-baseline") } else { name.to_string() }
}

#[cfg(target_arch = "x86_64")]
fn bun_requires_baseline() -> bool {
    !std::arch::is_x86_feature_detected!("avx2")
}

#[cfg(not(target_arch = "x86_64"))]
fn bun_requires_baseline() -> bool {
    false
}

/// Download a native package manager (bun, or pnpm >= 12) from its
/// platform-specific npm package (`@oven/bun-*` or `@pnpm/exe.*`).
///
/// Unlike JS-based package managers, these ship a native binary. The main
/// package holds no executable, so the platform package is downloaded directly.
async fn download_native_package_manager(
    package_manager_type: PackageManagerType,
    version: &Str,
    expected_hash: Option<&str>,
    npm_config: &NpmConfig,
) -> Result<(AbsolutePathBuf, Str, Str), Error> {
    let bin_name = package_manager_type.to_string();
    let package_name: Str = bin_name.as_str().into();

    let (platform_package_name, install_dir) =
        resolve_install(package_manager_type, version, expected_hash, npm_config)?;
    let manager_dir = package_manager_dir(package_manager_type);
    let Some(_lock) = lock_for_install(&manager_dir, version, &install_dir, &bin_name).await?
    else {
        return Ok((install_dir, package_name, version.clone()));
    };

    let platform_hash = verify_pin_and_fetch_platform_integrity(
        package_manager_type,
        &platform_package_name,
        version,
        expected_hash,
        npm_config,
    )
    .await?;

    // Download the platform-specific package directly
    let platform_tgz_url = npm_config.package_tgz_url(&platform_package_name, version);
    // Keep the TempDir guard alive so a failure path cleans up the temp dir.
    let tmp_dir = tempfile::tempdir_in(&manager_dir)?;
    let target_dir_tmp = tmp_dir.path().to_path_buf();

    let download_message = format!("Downloading {bin_name} v{version}...");
    download_and_extract_tgz(
        TgzDownload {
            url: &platform_tgz_url,
            archive_digest: Some(&platform_hash),
            unpack: Unpack::All,
            message: Some(&download_message),
        },
        &target_dir_tmp,
        npm_config,
    )
    .await
    .map_err(|err| {
        if is_not_found(&err) {
            Error::PackageManagerVersionNotFound {
                name: package_name.clone(),
                version: version.clone(),
                url: vp_shared::RedactedUrl::new(&platform_tgz_url),
            }
        } else {
            err
        }
    })?;

    // Create the expected directory structure: {name}/bin/
    let tmp_bin_dir = target_dir_tmp.join(&bin_name).join("bin");
    tokio::fs::create_dir_all(&tmp_bin_dir).await?;

    // The platform package extracts to `package/`. Bun keeps its binary in
    // `package/bin/`, while pnpm keeps it at the package root.
    let package_dir = target_dir_tmp.join("package");
    let native_bin_src = match package_manager_type {
        PackageManagerType::Bun => package_dir.join("bin"),
        _ => package_dir.clone(),
    }
    .join(format!("{bin_name}{}", env::consts::EXE_SUFFIX));

    // Move native binary to bin/{name}.native
    let native_bin_dest = tmp_bin_dir.join(format!("{bin_name}.native{}", env::consts::EXE_SUFFIX));
    tokio::fs::rename(&native_bin_src, &native_bin_dest).await?;

    // Set executable permission on the native binary
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&native_bin_dest, fs::Permissions::from_mode(0o755)).await?;
    }

    // Clean up the extracted package directory
    remove_dir_all_force(&package_dir).await?;

    // Finish shims before publishing the directory to lock-free cache readers.
    tracing::debug!("Create native shim files for {bin_name}");
    let tmp_bin_dir = AbsolutePath::new(&tmp_bin_dir).unwrap();
    match package_manager_type {
        PackageManagerType::Pnpm => create_pnpm_native_shim_files(tmp_bin_dir).await?,
        _ => create_bun_shim_files(tmp_bin_dir).await?,
    }

    publish_install(&install_dir, &target_dir_tmp, &bin_name).await?;
    Ok((install_dir, package_name, version.clone()))
}

/// Platform package that holds the native binary of bun or pnpm >= 12.
fn get_platform_package_name(package_manager_type: PackageManagerType) -> Result<String, Error> {
    match package_manager_type {
        PackageManagerType::Bun => get_bun_platform_package_name(),
        PackageManagerType::Pnpm => Ok(get_pnpm_platform_package_name()?.to_string()),
        other => {
            Err(Error::UnsupportedPackageManager(format!("{other} has no platform package").into()))
        }
    }
}

/// Platform-specific `@pnpm/exe.{os}-{arch}` package name for pnpm >= 12.
fn get_pnpm_platform_package_name() -> Result<&'static str, Error> {
    let name = match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => "@pnpm/exe.darwin-arm64",
        ("macos", "x86_64") => "@pnpm/exe.darwin-x64",
        #[cfg(target_env = "musl")]
        ("linux", "aarch64") => "@pnpm/exe.linux-arm64-musl",
        #[cfg(not(target_env = "musl"))]
        ("linux", "aarch64") => "@pnpm/exe.linux-arm64",
        #[cfg(target_env = "musl")]
        ("linux", "x86_64") => "@pnpm/exe.linux-x64-musl",
        #[cfg(not(target_env = "musl"))]
        ("linux", "x86_64") => "@pnpm/exe.linux-x64",
        ("windows", "x86_64") => "@pnpm/exe.win32-x64",
        ("windows", "aarch64") => "@pnpm/exe.win32-arm64",
        (os, arch) => {
            return Err(Error::UnsupportedPackageManager(
                format!("pnpm >= 12 (unsupported platform: {os}-{arch})").into(),
            ));
        }
    };
    Ok(name)
}

/// Registry version metadata subset: only the tarball integrity is needed.
#[derive(Deserialize)]
struct RegistryVersionMetadata {
    #[serde(default)]
    dist: RegistryDist,
}

#[derive(Deserialize, Default)]
struct RegistryDist {
    #[serde(default)]
    integrity: Option<Str>,
}

impl RegistryDist {
    /// The first hash of the SRI. SRI allows several space-separated hashes,
    /// and npm registries serve one.
    fn integrity(&self) -> Option<Str> {
        self.integrity.as_deref().and_then(|sri| sri.split_whitespace().next()).map(Str::from)
    }
}

/// The fix when the registry gives no `dist.integrity` for a manager whose pin
/// covers the executed files.
const ADD_PIN_HINT: &str = "Add an integrity hash to the `packageManager` field, so that Vite+ checks the download against it, or use a registry that serves package metadata.";

/// The fix when the registry gives no `dist.integrity` for the platform package
/// of Bun or pnpm 12+. A pin does not help, because it covers only the main tarball.
const PLATFORM_PACKAGE_HINT: &str = "Use a registry that serves package metadata. A `packageManager` hash covers only the main tarball, not the platform package that holds the executable.";

/// Check the pin of a Bun or pnpm 12+ install, then fetch the registry
/// integrity of its platform package.
///
/// A pin covers only the main tarball, which holds no executable. vp checks the
/// pin against the main tarball and discards it, so a bad pin still fails, as
/// it does for pnpm 11 and earlier. The registry integrity is then the only
/// check of the platform executable, so vp requires it with or without a pin.
async fn verify_pin_and_fetch_platform_integrity(
    package_manager_type: PackageManagerType,
    platform_package_name: &str,
    version: &Str,
    expected_hash: Option<&str>,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    if let Some(expected_hash) = expected_hash {
        let main_tgz_url = npm_config.package_tgz_url(&package_manager_type.to_string(), version);
        let verify_dir = tempfile::tempdir()?;
        let verify_message = format!("Verifying {package_manager_type} v{version}...");
        download_and_extract_tgz(
            TgzDownload {
                url: &main_tgz_url,
                archive_digest: Some(expected_hash),
                unpack: Unpack::All,
                message: Some(&verify_message),
            },
            verify_dir.path(),
            npm_config,
        )
        .await
        .map_err(|error| name_hashed_artifact(error, package_manager_type, version))?;
    }
    fetch_registry_integrity(
        package_manager_type,
        platform_package_name,
        version,
        PLATFORM_PACKAGE_HINT,
        npm_config,
    )
    .await
}

/// Fetch the registry `dist.integrity` (SRI) of a package version.
///
/// vp reads the small version document first. When the registry does not
/// serve it, or it omits `dist.integrity`, vp reads the abbreviated package
/// document, which `npm install` also reads when no lockfile pins a package. A
/// download that no pin covers needs this integrity, so vp fails when neither
/// document gives it. `hint` tells the user how to fix that.
async fn fetch_registry_integrity(
    package_manager_type: PackageManagerType,
    package_name: &str,
    version: &Str,
    hint: &str,
    npm_config: &NpmConfig,
) -> Result<Str, Error> {
    let client = HttpClient::with_npm_config(3, 500, npm_config.clone());
    let version_url = npm_config.package_version_url(package_name, version);
    match client.get_json::<RegistryVersionMetadata>(&version_url).await {
        Ok(metadata) => {
            if let Some(integrity) = metadata.dist.integrity() {
                return Ok(integrity);
            }
            tracing::debug!(
                "{} omits dist.integrity, read the package document",
                vp_shared::RedactedUrl::new(&version_url)
            );
        }
        Err(err) if is_not_found(&err) => {
            tracing::debug!(
                "{} not found, read the package document",
                vp_shared::RedactedUrl::new(&version_url)
            );
        }
        Err(err) => return Err(err),
    }

    let package_url = npm_config.package_metadata_url(package_name);
    let unavailable = || {
        Error::from(Box::new(vp_error::PackageManagerIntegrityUnavailable {
            name: package_manager_type.to_string().into(),
            version: version.clone(),
            package: package_name.into(),
            url: vp_shared::RedactedUrl::new(&package_url),
            hint: hint.into(),
        }))
    };
    let packument: RegistryPackument<RegistryVersionMetadata> =
        match client.get_json_with_accept(&package_url, NPM_ABBREVIATED_METADATA_ACCEPT).await {
            Err(err) if is_not_found(&err) => return Err(unavailable()),
            result => result?,
        };
    let Some(metadata) = packument.versions.get(version.as_str()) else {
        return Err(Error::PackageManagerVersionNotFound {
            name: package_manager_type.to_string().into(),
            version: version.clone(),
            url: vp_shared::RedactedUrl::new(&package_url),
        });
    };
    metadata.dist.integrity().ok_or_else(unavailable)
}

/// Create shims for pnpm's native binary (pnpm >= 12): `pnpm` execs it
/// directly, `pnpx` injects `dlx` (shims don't preserve the launch name).
async fn create_pnpm_native_shim_files(bin_prefix: &AbsolutePath) -> Result<(), Error> {
    let native_bin = if cfg!(windows) {
        bin_prefix.join("pnpm.native.exe")
    } else {
        bin_prefix.join("pnpm.native")
    };
    if !is_exists_file(&native_bin)? {
        return Err(Error::CannotFindBinaryPath(
            "pnpm native binary not found. Expected bin/pnpm.native".into(),
        ));
    }

    shim::write_native_shims(&native_bin, &bin_prefix.join("pnpm")).await?;
    shim::write_native_shims_with_args(&native_bin, &bin_prefix.join("pnpx"), &["dlx"]).await?;

    Ok(())
}

/// Remove the directory and all its contents.
/// Ignore the error if the directory is not found.
async fn remove_dir_all_force(path: impl AsRef<Path>) -> Result<(), std::io::Error> {
    let path = path.as_ref();
    remove_dir_all(path).await.or_else(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Ok(())
        } else {
            tracing::error!("remove_dir_all_force path: {:?} error: {e:?}", path);
            Err(e)
        }
    })
}

/// Create shim files for the package manager.
///
/// Will automatically create `{cli_name}.cjs`, `{cli_name}.cmd`, `{cli_name}.ps1` files for the package manager.
/// Example:
/// - $`bin_prefix/pnpm` -> $`bin_prefix/pnpm.cjs`
/// - $`bin_prefix/pnpm.cmd` -> $`bin_prefix/pnpm.cjs`
/// - $`bin_prefix/pnpm.ps1` -> $`bin_prefix/pnpm.cjs`
/// - $`bin_prefix/pnpx` -> $`bin_prefix/pnpx.cjs`
/// - $`bin_prefix/pnpx.cmd` -> $`bin_prefix/pnpx.cjs`
/// - $`bin_prefix/pnpx.ps1` -> $`bin_prefix/pnpx.cjs`
async fn create_shim_files(
    package_manager_type: PackageManagerType,
    bin_prefix: impl AsRef<AbsolutePath>,
) -> Result<(), Error> {
    let bin_prefix = bin_prefix.as_ref();
    if package_manager_type == PackageManagerType::Bun {
        return create_bun_shim_files(bin_prefix).await;
    }
    for &name in package_manager_type.bin_names() {
        if let Some(source) = js_launcher(package_manager_type, bin_prefix, name)? {
            shim::write_shims(source, bin_prefix.join(name)).await?;
        }
    }
    Ok(())
}

/// Use the same entry points to check a legacy install and to write fresh shims.
fn js_launcher(
    kind: PackageManagerType,
    bin_dir: &AbsolutePath,
    name: &str,
) -> Result<Option<AbsolutePathBuf>, Error> {
    let basename = match kind {
        PackageManagerType::Pnpm => name.to_string(),
        PackageManagerType::Yarn => "yarn".to_string(), // yarnpkg is an alias
        PackageManagerType::Npm => format!("{name}-cli"),
        PackageManagerType::Bun => return Ok(None),
    };
    for extension in ["cjs", "js"] {
        let path = bin_dir.join(format!("{basename}.{extension}"));
        if is_exists_file(&path)? {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

/// Create shim files for bun's native binary.
///
/// Bun is a native binary distributed via platform-specific npm packages.
/// The native binary is placed at `bin_prefix/bun.native` (unix) or
/// `bin_prefix/bun.native.exe` (windows), and we create shim wrappers
/// that exec it directly (without Node.js).
async fn create_bun_shim_files(bin_prefix: &AbsolutePath) -> Result<(), Error> {
    // The native binary should already be at bin_prefix/bun.native (unix) or
    // bin_prefix/bun.native.exe (windows), placed there by download_bun_platform_binary.
    let native_bin = if cfg!(windows) {
        bin_prefix.join("bun.native.exe")
    } else {
        bin_prefix.join("bun.native")
    };
    if !is_exists_file(&native_bin)? {
        return Err(Error::CannotFindBinaryPath(
            "bun native binary not found. Expected bin/bun.native".into(),
        ));
    }

    // Create bun shim -> bun.native
    let bun_shim = bin_prefix.join("bun");
    shim::write_native_shims(&native_bin, &bun_shim).await?;

    // Native wrappers cannot preserve bunx as argv[0], so select its equivalent x subcommand.
    let bunx_shim = bin_prefix.join("bunx");
    shim::write_native_shims_with_args(&native_bin, &bunx_shim, &["x"]).await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{ffi::OsStr, fs, time::UNIX_EPOCH};

    use tempfile::{TempDir, tempdir};
    use vp_shared::{EnvConfig, env_vars};

    use super::*;

    fn vp_home_env(home: &Path) -> [(&'static str, Option<&OsStr>); 2] {
        [(env_vars::VP_HOME, Some(home.as_os_str())), (env_vars::VP_ENV_FORBIDDEN, None)]
    }

    fn package_manager_registry_env<'a>(
        home: &'a Path,
        registry: &'a str,
    ) -> [(&'static str, Option<&'a OsStr>); 3] {
        [
            (env_vars::VP_HOME, Some(home.as_os_str())),
            (env_vars::VP_PM_REGISTRY, Some(OsStr::new(registry))),
            (env_vars::VP_ENV_FORBIDDEN, None),
        ]
    }

    fn create_temp_dir() -> TempDir {
        tempdir().expect("Failed to create temp directory")
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn npm_default_uses_target_cwd_for_path_resolution() {
        let project = create_temp_dir();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        assert_ne!(cwd, vt_path::current_dir().unwrap());
        let bin_dir = cwd.join("bin");
        fs::create_dir(&bin_dir).unwrap();
        // The fake npm prints 9.8.7.
        crate::test_scripts::link_fixture("fake-npm.sh", bin_dir.join("npm"));

        EnvConfig::with_vars_async([("PATH", "./bin")], |_| async {
            let version =
                resolve_package_manager_version_for_cwd(&cwd, PackageManagerType::Npm, "default")
                    .await
                    .unwrap();
            assert_eq!(version, "9.8.7");
        })
        .await;
    }

    /// Lays out npm like a Node.js install and returns `<root>/bin/npm`:
    ///
    /// ```text
    /// <root>/
    /// ├── bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js
    /// └── lib/node_modules/npm/
    ///     ├── package.json      `package_json`
    ///     └── bin/npm-cli.js    `cli`
    /// ```
    #[cfg(unix)]
    fn install_npm_package(root: &AbsolutePath, package_json: &str, cli: &str) -> AbsolutePathBuf {
        use std::os::unix::fs::PermissionsExt;

        let package = root.join("lib/node_modules/npm");
        fs::create_dir_all(package.join("bin")).unwrap();
        fs::write(package.join("package.json"), package_json).unwrap();
        let cli_path = package.join("bin/npm-cli.js");
        fs::write(&cli_path, cli).unwrap();
        fs::set_permissions(&cli_path, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(root.join("bin")).unwrap();
        let npm = root.join("bin/npm");
        std::os::unix::fs::symlink("../lib/node_modules/npm/bin/npm-cli.js", &npm).unwrap();
        npm
    }

    #[cfg(unix)]
    #[test]
    fn npm_version_is_read_from_the_package_that_npm_links_into() {
        let dir = create_temp_dir();
        let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        let npm = install_npm_package(&root, r#"{"name":"npm","version":"11.19.0"}"#, "");
        assert_eq!(npm_version_from_package_json(&npm), Some(Version::new(11, 19, 0)));
    }

    #[cfg(unix)]
    #[test]
    fn npm_version_is_not_read_unless_the_nearest_manifest_is_npms() {
        for package_json in [
            // Corepack's `npm` shim resolves into the corepack package.
            r#"{"name":"corepack","version":"0.34.0"}"#,
            r#"{"name":"npm"}"#,
            r#"{"name":"npm","version":"not-a-version"}"#,
            "{ broken",
        ] {
            let dir = create_temp_dir();
            let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
            let npm = install_npm_package(&root, package_json, "");
            assert_eq!(npm_version_from_package_json(&npm), None, "{package_json}");
        }

        // A shim outside any package, five levels below an npm manifest.
        let dir = create_temp_dir();
        let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        fs::write(root.join("package.json"), r#"{"name":"npm","version":"11.19.0"}"#).unwrap();
        let shim_dir = root.join("a/b/c/d");
        fs::create_dir_all(&shim_dir).unwrap();
        let shim = shim_dir.join("npm");
        fs::write(&shim, "#!/bin/sh\n").unwrap();
        assert_eq!(npm_version_from_package_json(&shim), None);
    }

    #[test]
    fn only_js_pnpm_requires_a_compatible_node() {
        let project = create_temp_dir();
        let dir = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        let executable = dir.join("pnpm");
        fs::write(&executable, "").unwrap();
        for (name, version, node, compatible) in [
            ("pnpm", "11.29.0", Some("22.13.0"), true),
            ("pnpm", "11.29.0", Some("22.12.0"), false),
            ("pnpm", "11.29.0", Some("invalid"), false),
            ("pnpm", "11.29.0", None, false),
            ("@pnpm/exe", "11.29.0", Some("20.20.2"), true),
            ("pnpm", "12.0.0", None, true),
        ] {
            let manifest = serde_json::json!({
                "name": name, "version": version, "engines": { "node": ">=22.13" }
            });
            create_package_json(&dir, &manifest.to_string());
            assert_eq!(
                version_from_package_json(PackageManagerType::Pnpm, &executable, node),
                compatible.then(|| Version::parse(version).unwrap()),
                "{manifest}, node {node:?}"
            );
        }
    }

    #[test]
    fn pnpm_version_reporting_respects_dev_engines_and_workspace_policy() {
        const LAUNCHER: Option<Version> = Some(Version::new(11, 29, 0));
        const PROJECT: Option<Version> = None;

        let project = create_temp_dir();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        let dir = cwd.join("node_modules/pnpm");
        fs::create_dir_all(&dir).unwrap();
        create_package_json(&dir, r#"{"name":"pnpm","version":"11.29.0"}"#);
        let executable = dir.join("pnpm");
        fs::write(&executable, "").unwrap();

        for (requirement, policy, workspace, expected) in [
            ("11.22.0", None, "", PROJECT),
            ("11.22.0", Some("ignore"), "", LAUNCHER),
            ("11.22.0", Some("error"), "", PROJECT),
            ("11.29.0", Some("error"), "", LAUNCHER),
            ("^11.0.0", Some("error"), "", LAUNCHER),
            ("^12.0.0", Some("error"), "", PROJECT),
            ("11.22.0", Some("error"), "pmOnFail: warn", LAUNCHER),
            ("11.22.0", Some("ignore"), "pmOnFail: error", PROJECT),
            ("^11.0.0", Some("download"), "pmOnFail: error", LAUNCHER),
            ("11.22.0", Some("download"), "pmOnFail: ignore", LAUNCHER),
            ("11.22.0", Some("warn"), "pmOnFail: download", PROJECT),
            ("^11.0.0", Some("download"), "", PROJECT),
            ("^12.0.0", Some("download"), "", PROJECT),
        ] {
            let manifest = serde_json::json!({
                "devEngines": {"packageManager": {
                    "name": "pnpm", "version": requirement, "onFail": policy
                }}
            });
            create_package_json(&cwd, &manifest.to_string());
            create_pnpm_workspace_yaml(&cwd, &format!("packages: []\n{workspace}\n"));
            let (root, _) = find_workspace_root(&cwd).unwrap();
            let reported = EnvConfig::with_vars(pnpm_switch_env(), |_| {
                let (client, _, _, source) =
                    get_package_manager_type_and_version(&root, None).unwrap();
                system_version_for_project(
                    client,
                    &executable,
                    &cwd,
                    &root,
                    source,
                    Some("24.23.0"),
                )
            });
            assert_eq!(reported, expected, "{manifest}, {workspace}");
        }
    }

    #[test]
    fn package_manager_versions_are_read_from_their_own_packages() {
        for (client, package, bin) in [
            (PackageManagerType::Pnpm, "pnpm", "bin/pnpm.cjs"),
            (PackageManagerType::Pnpm, "@pnpm/exe", "pnpm"),
            (PackageManagerType::Yarn, "yarn", "bin/yarn.js"),
            (PackageManagerType::Yarn, "@yarnpkg/cli-dist", "bin/yarn.js"),
            (PackageManagerType::Bun, "bun", "bin/bun.exe"),
        ] {
            let dir = create_temp_dir();
            let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
            let package_dir = root.join("node_modules").join(package);
            let executable = package_dir.join(bin);
            fs::create_dir_all(executable.as_path().parent().unwrap()).unwrap();
            fs::write(&executable, "").unwrap();
            create_package_json(
                &package_dir,
                &format!(r#"{{"name":"{package}","version":"9.15.9"}}"#),
            );
            assert_eq!(
                version_from_package_json(client, &executable, None),
                Some(Version::new(9, 15, 9)),
                "{package}"
            );
            let other = if client == PackageManagerType::Yarn {
                PackageManagerType::Pnpm
            } else {
                PackageManagerType::Yarn
            };
            assert_eq!(version_from_package_json(other, &executable, None), None, "{package}");
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn npm_default_reads_the_version_of_the_npm_on_path_without_running_it() {
        let dir = create_temp_dir();
        let root = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
        // A separate global prefix whose npm differs from the one bundled with Node.js. Running
        // it fails, so a spawned `npm --version` would surface as an error.
        let npm = install_npm_package(
            &root,
            r#"{"name":"npm","version":"10.9.2"}"#,
            "#!/bin/sh\nexit 1\n",
        );
        let bin_dir = npm.parent().unwrap();

        EnvConfig::with_vars_async([("PATH", bin_dir.as_path())], |_| async {
            let version =
                resolve_package_manager_version_for_cwd(&root, PackageManagerType::Npm, "default")
                    .await
                    .unwrap();
            assert_eq!(version, "10.9.2");
        })
        .await;
    }

    #[test]
    fn bin_names_only_include_executables_in_the_installation() {
        for kind in [
            PackageManagerType::Npm,
            PackageManagerType::Pnpm,
            PackageManagerType::Yarn,
            PackageManagerType::Bun,
        ] {
            let dir = create_temp_dir();
            let bin_dir = AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();
            let manager = PackageManager::from_bin_prefix(kind, "1.0.0", bin_dir.clone());
            let names = kind.bin_names();
            for (index, name) in names.iter().enumerate() {
                let name = if cfg!(windows) { format!("{name}.exe") } else { (*name).to_owned() };
                let binary = bin_dir.join(name);
                fs::write(&binary, "test executable").unwrap();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    assert_eq!(manager.bin_names(), names[..index]);
                    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
                }
                assert_eq!(manager.bin_names(), names[..=index]);
            }
        }
    }

    pub(super) fn create_tgz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut archive = tar::Builder::new(encoder);
        for (path, content) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o755);
            archive.append_data(&mut header, path, *content).unwrap();
        }
        archive.into_inner().unwrap().finish().unwrap()
    }

    /// Mount the three requests a native (platform-binary) manager makes on
    /// `server`: the main tarball, the platform package metadata (its
    /// `dist.integrity`), and the platform tarball.
    fn mount_platform_registry(
        server: &httpmock::MockServer,
        package_manager_type: PackageManagerType,
        version: &str,
        main_tgz: Vec<u8>,
        platform_tgz: Vec<u8>,
        platform_integrity: &str,
    ) {
        use httpmock::prelude::*;
        let bin = package_manager_type.to_string();
        let platform_package = get_platform_package_name(package_manager_type).unwrap();
        server.mock(|when, then| {
            when.method(GET).path(format!("/{bin}/-/{bin}-{version}.tgz"));
            then.status(200).body(main_tgz);
        });
        mount_package_with_integrity(
            server,
            &platform_package,
            version,
            platform_tgz,
            platform_integrity,
        );
    }

    fn sri(bytes: &[u8]) -> String {
        format!("sha512-{}", base64_simd::STANDARD.encode_to_string(sha2::Sha512::digest(bytes)))
    }

    fn mount_package<'a>(
        server: &'a httpmock::MockServer,
        package: &str,
        version: &str,
        tgz: Vec<u8>,
    ) -> httpmock::Mock<'a> {
        let integrity = sri(&tgz);
        mount_package_with_integrity(server, package, version, tgz, &integrity)
    }

    fn mount_package_with_integrity<'a>(
        server: &'a httpmock::MockServer,
        package: &str,
        version: &str,
        tgz: Vec<u8>,
        integrity: &str,
    ) -> httpmock::Mock<'a> {
        mount_version_document(
            server,
            package,
            version,
            serde_json::json!({"integrity": integrity}),
        );
        mount_tarball(server, package, version, tgz)
    }

    /// Serve the version document of `package@version` with this `dist` object.
    fn mount_version_document(
        server: &httpmock::MockServer,
        package: &str,
        version: &str,
        dist: serde_json::Value,
    ) {
        use httpmock::prelude::*;
        server.mock(|when, then| {
            when.method(GET).path(format!("/{package}/{version}"));
            then.status(200).json_body(serde_json::json!({"dist": dist}));
        });
    }

    /// Serve the tarball of `package@version`.
    fn mount_tarball<'a>(
        server: &'a httpmock::MockServer,
        package: &str,
        version: &str,
        tgz: Vec<u8>,
    ) -> httpmock::Mock<'a> {
        use httpmock::prelude::*;
        let basename = package.rsplit('/').next().unwrap();
        server.mock(|when, then| {
            when.method(GET).path(format!("/{package}/-/{basename}-{version}.tgz"));
            then.status(200).body(tgz);
        })
    }

    /// A JavaScript CLI that prints `version`, standing in for a package manager entry point.
    fn version_cli(version: &str) -> Vec<u8> {
        format!("console.log('{version}');\n").into_bytes()
    }

    /// Build an `@yarnpkg/cli-dist` style tarball around `yarn_js`.
    ///
    /// `symlink_target` adds a `package/bin/yarn` symlink. An unauthenticated
    /// tarball can use that entry to write outside the install directory.
    fn create_yarn_package_tgz(yarn_js: &[u8], symlink_target: Option<&Path>) -> Vec<u8> {
        let mut tar_builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(yarn_js.len() as u64);
        header.set_mode(0o755);
        tar_builder
            .append_data(&mut header, "package/bin/yarn.js", std::io::Cursor::new(yarn_js))
            .unwrap();

        if let Some(symlink_target) = symlink_target {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_mode(0o777);
            header.set_link_name(symlink_target).unwrap();
            header.set_cksum();
            tar_builder.append_data(&mut header, "package/bin/yarn", std::io::empty()).unwrap();
        }

        let tar_data = tar_builder.into_inner().unwrap();
        let mut gz_data = Vec::new();
        {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut gz_data, flate2::Compression::default());
            std::io::copy(&mut std::io::Cursor::new(tar_data), &mut encoder).unwrap();
        }
        gz_data
    }

    fn create_package_json(dir: &AbsolutePath, content: &str) {
        fs::write(dir.join("package.json"), content).expect("Failed to write package.json");
    }

    fn create_pnpm_workspace_yaml(dir: &AbsolutePath, content: &str) {
        fs::write(dir.join("pnpm-workspace.yaml"), content)
            .expect("Failed to write pnpm-workspace.yaml");
    }

    #[test]
    fn test_requirement_requests_prerelease() {
        // prerelease markers attached to a version
        assert!(requirement_requests_prerelease("^1.0.0-rc"));
        assert!(requirement_requests_prerelease(">=12.0.0-0"));
        assert!(requirement_requests_prerelease(">1.0.0-alpha <2.0.0"));
        // stable ranges, including the npm hyphen range whose ` - ` separator
        // must NOT be read as a prerelease request
        assert!(!requirement_requests_prerelease("1.0.0 - 2.0.0"));
        assert!(!requirement_requests_prerelease("^11.0.0"));
        assert!(!requirement_requests_prerelease(">=10 <12"));
        assert!(!requirement_requests_prerelease("*"));
        assert!(!requirement_requests_prerelease("11.5.1"));
    }

    #[test]
    fn test_package_manager_type_from_tool_includes_aliases() {
        assert_eq!(PackageManagerType::from_tool("npm"), Some(PackageManagerType::Npm));
        assert_eq!(PackageManagerType::from_tool("npx"), Some(PackageManagerType::Npm));
        assert_eq!(PackageManagerType::from_tool("pnpm"), Some(PackageManagerType::Pnpm));
        assert_eq!(PackageManagerType::from_tool("pnpx"), Some(PackageManagerType::Pnpm));
        assert_eq!(PackageManagerType::from_tool("pn"), Some(PackageManagerType::Pnpm));
        assert_eq!(PackageManagerType::from_tool("pnx"), Some(PackageManagerType::Pnpm));
        assert_eq!(PackageManagerType::from_tool("yarn"), Some(PackageManagerType::Yarn));
        assert_eq!(PackageManagerType::from_tool("yarnpkg"), Some(PackageManagerType::Yarn));
        assert_eq!(PackageManagerType::from_tool("bun"), Some(PackageManagerType::Bun));
        assert_eq!(PackageManagerType::from_tool("bunx"), Some(PackageManagerType::Bun));
        assert_eq!(PackageManagerType::from_tool("node"), None);
        assert_eq!(PackageManagerType::from_tool("tsc"), None);
    }

    #[tokio::test]
    async fn environment_resolution_prefers_override_to_manifest() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"packageManager":"pnpm@10.18.0"}"#);

        let selected = resolve_environment_package_manager_spec(
            &cwd,
            Some((PackageManagerType::Yarn, "1.22.22", Some("sha512.example"))),
        )
        .unwrap();
        let resolution = resolve_environment_package_manager(
            &cwd,
            selected,
            Some((PackageManagerType::Bun, "1.2.0", None)),
            None,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(resolution.package_manager_type, PackageManagerType::Yarn);
        assert_eq!(resolution.version, "1.22.22");
        assert_eq!(resolution.hash.as_deref(), Some("sha512.example"));
        assert_eq!(resolution.source, "session");
    }

    #[tokio::test]
    async fn environment_resolution_uses_default_without_project_selection() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"name":"example"}"#);

        let selected = resolve_environment_package_manager_spec(&cwd, None).unwrap();
        let resolution = resolve_environment_package_manager(
            &cwd,
            selected,
            Some((PackageManagerType::Bun, "1.2.0", None)),
            None,
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(resolution.package_manager_type, PackageManagerType::Bun);
        assert_eq!(resolution.version, "1.2.0");
        assert_eq!(resolution.source, "default");
    }

    #[tokio::test]
    async fn environment_resolution_uses_expected_default_for_different_project_manager() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"packageManager":"bun@1.2.0"}"#);

        let selected = resolve_environment_package_manager_spec(&cwd, None).unwrap();
        let resolution = resolve_environment_package_manager(
            &cwd,
            selected,
            Some((PackageManagerType::Pnpm, "10.18.0", None)),
            Some(PackageManagerType::Pnpm),
        )
        .await
        .unwrap()
        .unwrap();

        assert_eq!(resolution.package_manager_type, PackageManagerType::Pnpm);
        assert_eq!(resolution.version, "10.18.0");
        assert_eq!(resolution.source, "default");
    }

    #[tokio::test]
    async fn environment_resolution_uses_default_version_for_lockfile_selection() {
        let empty_registry = httpmock::MockServer::start();
        for (lockfile, package_manager_type, version) in [
            ("pnpm-lock.yaml", PackageManagerType::Pnpm, "10.18.0"),
            ("yarn.lock", PackageManagerType::Yarn, "4.12.0"),
            ("bun.lock", PackageManagerType::Bun, "1.3.11"),
        ] {
            let temp_dir = create_temp_dir();
            let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
            create_package_json(&cwd, r#"{"name":"example"}"#);
            // Only Yarn reads this comment, as a Yarn 1 lockfile.
            fs::write(cwd.join(lockfile), "# yarn lockfile v1\n").unwrap();
            let registry = empty_registry.base_url();
            EnvConfig::with_vars_async(
                [(env_vars::VP_PM_REGISTRY, registry.as_str())],
                |_| async {
                    let selected = resolve_environment_package_manager_spec(&cwd, None).unwrap();
                    assert_eq!(
                        selected.as_ref().map(|selected| selected.source.as_str()),
                        Some(PackageManagerSource::LockfileOrConfig.description()),
                        "{lockfile}"
                    );
                    let resolution = resolve_environment_package_manager(
                        &cwd,
                        selected,
                        Some((package_manager_type, version, None)),
                        Some(package_manager_type),
                    )
                    .await
                    .unwrap()
                    .unwrap();

                    assert_eq!(resolution.package_manager_type, package_manager_type, "{lockfile}");
                    assert_eq!(resolution.version, version, "{lockfile}");
                    assert_eq!(resolution.source, "default", "{lockfile}");
                    assert_eq!(resolution.project_root.as_ref(), Some(&cwd), "{lockfile}");
                },
            )
            .await;
        }
    }

    #[tokio::test]
    async fn resolution_and_download_use_user_registry_and_auth_despite_project_overrides() {
        use httpmock::prelude::*;

        let project = create_temp_dir();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        create_package_json(&cwd, "{}");

        let server = MockServer::start();
        let registry = server.base_url();
        let authority = registry.strip_prefix("http:").unwrap();
        let vp_home = create_temp_dir();
        let user = vp_home.path().join("user.npmrc");
        let global = vp_home.path().join("empty.npmrc");
        fs::write(&user, format!("registry={registry}\n{authority}/:_authToken=SECRET\n")).unwrap();
        let project_server = MockServer::start();
        let project_requests = project_server.mock(|when, then| {
            when.any_request();
            then.status(500);
        });
        let project_registry = project_server.base_url();
        fs::write(
            cwd.join(".npmrc"),
            format!("registry={project_registry}\n@yarnpkg:registry={project_registry}\n{authority}/:_authToken=PROJECT\n"),
        )
        .unwrap();
        let latest = server.mock(|when, then| {
            when.method(GET).path("/pnpm/latest").header("authorization", "Bearer SECRET");
            then.status(200).json_body(serde_json::json!({ "version": "10.0.0" }));
        });

        let yarn_js = b"#!/usr/bin/env node\nconsole.log('mock yarn');\n";
        let tgz = create_yarn_package_tgz(yarn_js, None);
        let integrity = sri(&tgz);
        let metadata = server.mock(|when, then| {
            when.method(GET)
                .path("/@yarnpkg/cli-dist/4.17.1")
                .header("authorization", "Bearer SECRET");
            then.status(200).json_body(serde_json::json!({"dist": {"integrity": integrity}}));
        });
        let tarball = server.mock(|when, then| {
            when.method(GET)
                .path("/@yarnpkg/cli-dist/-/cli-dist-4.17.1.tgz")
                .header("authorization", "Bearer SECRET");
            then.status(200).header("content-type", "application/octet-stream").body(tgz);
        });

        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
                // npm exec exports the project registry even when vp skips its .npmrc.
                (env_vars::VP_PM_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
                (env_vars::NPM_CONFIG_REGISTRY, Some(OsStr::new(&project_registry))),
                ("npm_execpath", Some(OsStr::new("npm-cli.js"))),
                ("npm_config_userconfig", None),
                ("NPM_CONFIG_USERCONFIG", Some(user.as_os_str())),
                ("npm_config_globalconfig", None),
                ("NPM_CONFIG_GLOBALCONFIG", Some(global.as_os_str())),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async {
                let resolution = resolve_environment_package_manager(
                    &cwd,
                    Some(EnvironmentPackageManagerResolution {
                        package_manager_type: PackageManagerType::Pnpm,
                        version: "latest".into(),
                        hash: None,
                        source: "session".into(),
                        source_path: None,
                        project_root: None,
                    }),
                    None,
                    None,
                )
                .await
                .unwrap()
                .unwrap();
                assert_eq!(resolution.version, "10.0.0");
                let (install_dir, package_name, version) = download_package_manager_for_cwd(
                    &cwd,
                    PackageManagerType::Yarn,
                    "4.17.1",
                    None,
                )
                .await
                .unwrap();
                assert_eq!(package_name, "@yarnpkg/cli-dist");
                assert_eq!(version, "4.17.1");
                assert!(install_dir.join("bin/yarn").as_path().is_file());
                latest.assert_hits(1);
                metadata.assert_hits(1);
                tarball.assert_hits(1);
                project_requests.assert_hits(0);
            },
        )
        .await;
    }

    #[test]
    fn environment_spec_keeps_declared_version_range() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &cwd,
            r#"{"devEngines":{"packageManager":{"name":"pnpm","version":"^10.0.0"}}}"#,
        );

        let resolution = resolve_environment_package_manager_spec(&cwd, None).unwrap().unwrap();

        assert_eq!(resolution.package_manager_type, PackageManagerType::Pnpm);
        assert_eq!(resolution.version, "^10.0.0");
        assert_eq!(resolution.source, "devEngines.packageManager");
        assert_eq!(resolution.source_path, Some(cwd.join("package.json")));
    }

    #[test]
    fn environment_spec_reports_source_path_only_for_package_json_fields() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"packageManager":"pnpm@10.18.0"}"#);
        let resolution = resolve_environment_package_manager_spec(&cwd, None).unwrap().unwrap();
        assert_eq!(resolution.source, "packageManager");
        assert_eq!(resolution.source_path, Some(cwd.join("package.json")));

        create_package_json(&cwd, r#"{"name":"example"}"#);
        fs::write(cwd.join("yarn.lock"), "").unwrap();
        let resolution = resolve_environment_package_manager_spec(&cwd, None).unwrap().unwrap();
        assert_eq!(resolution.package_manager_type, PackageManagerType::Yarn);
        assert_eq!(resolution.source, "lockfile or config");
        assert_eq!(resolution.source_path, None);
    }

    /// How fully a fake package manager install is written.
    enum InstallState {
        /// No shim files at all (`bin/` exists but is empty).
        NoBin,
        /// Plain bin only, no `.cmd`/`.ps1` (a download interrupted mid-write).
        BinOnly,
        /// Plain bin plus the `.cmd` and `.ps1` wrappers.
        Complete,
    }

    const TEST_REGISTRY: &str = "https://registry.example.test";

    fn write_pm_install(data_dir: &AbsolutePath, name: &str, version: &str, state: InstallState) {
        write_registry_install(data_dir, name, version, state, TEST_REGISTRY);
    }

    fn registry_bin_path(name: &str, version: &str, registry: &str) -> String {
        let key = short_fingerprint(registry);
        format!("package_manager/{name}/.cache-v1/{version}/r-{key}/{name}/bin")
    }

    fn write_registry_install(
        data_dir: &AbsolutePath,
        name: &str,
        version: &str,
        state: InstallState,
        registry: &str,
    ) -> AbsolutePathBuf {
        let bin_dir = data_dir.join(registry_bin_path(name, version, registry));
        fs::create_dir_all(&bin_dir).unwrap();
        let bin_file = bin_dir.join(name);
        if matches!(state, InstallState::BinOnly | InstallState::Complete) {
            fs::write(&bin_file, "shim").unwrap();
        }
        if matches!(state, InstallState::Complete) {
            fs::write(bin_file.with_extension("cmd"), "shim").unwrap();
            fs::write(bin_file.with_extension("ps1"), "shim").unwrap();
        }
        bin_dir
    }

    /// Assert that lockfiles or config files select `expected`, leaving the version to the registry.
    fn assert_detected_from_files(cwd: &AbsolutePath, expected: PackageManagerType) {
        let (workspace_root, _) = find_workspace_root(cwd).unwrap();
        assert_eq!(
            get_package_manager_type_and_version(&workspace_root, None).unwrap(),
            (expected, "default".into(), None, PackageManagerSource::LockfileOrConfig)
        );
    }

    async fn build_with_registry(
        builder: PackageManagerBuilder,
        registry: &httpmock::MockServer,
        vp_home: &Path,
    ) -> Result<PackageManager, Error> {
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home, &registry.base_url()),
            |_| async { builder.build().await },
        )
        .await
    }

    /// Build in a fresh VP_HOME whose installs match the mock registry's `latest`
    /// tags, so detection resolves a version without downloading a package manager.
    async fn build_with_cached_installs(
        builder: PackageManagerBuilder,
    ) -> Result<PackageManager, Error> {
        use httpmock::prelude::*;

        let vp_home = create_temp_dir();
        let data_dir = AbsolutePathBuf::new(vp_home.path().to_path_buf()).unwrap();
        let server = MockServer::start();
        for (name, version) in [("pnpm", "10.0.0"), ("yarn", "4.0.0"), ("npm", "10.0.0")] {
            write_registry_install(
                &data_dir,
                name,
                version,
                InstallState::Complete,
                &server.base_url(),
            );
        }
        for (package, version) in [("pnpm", "10.0.0"), ("@yarnpkg/cli-dist", "4.0.0")] {
            server.mock(|when, then| {
                when.method(GET).path(format!("/{package}/latest"));
                then.status(200).json_body(serde_json::json!({ "version": version }));
            });
        }
        let manager = build_with_registry(builder, &server, vp_home.path()).await?;
        let name = manager.client.to_string();
        assert_eq!(
            manager.bin_prefix,
            data_dir.join(registry_bin_path(&name, &manager.version, &server.base_url()))
        );
        Ok(manager)
    }

    fn find_cached_pnpm(vp_home: &AbsolutePath) -> Option<Str> {
        let range = js_semver::Range::parse("^11.0.0").unwrap();
        EnvConfig::with_vars([(env_vars::VP_HOME, vp_home.as_path())], |_| {
            find_cached_package_manager_version(
                PackageManagerType::Pnpm,
                &range,
                &NpmConfig { values: HashMap::from([("registry".into(), TEST_REGISTRY.into())]) },
            )
        })
        .unwrap()
    }

    #[tokio::test]
    async fn ranges_only_consider_the_registry_for_each_candidate() {
        // The same range spans JS and platform packages. Only the latter
        // should use the scoped registry. Both lookups must stay offline.
        let project = PnpmRangeProject::new("*", None, &["11.5.1", "12.9.0"]);
        let home = AbsolutePath::new(project.vp_home.path()).unwrap();
        let scoped = "https://registry.example.test/platform";
        let user = project.vp_home.path().join("user.npmrc");
        fs::write(&user, format!("@pnpm:registry={scoped}/\n")).unwrap();
        fs::write(project.cwd.join(".npmrc"), format!("@pnpm:registry={TEST_REGISTRY}\n")).unwrap();
        let env = project.env(Some(("NPM_CONFIG_USERCONFIG", user.to_str().unwrap())));
        EnvConfig::with_vars_async(env, |_| async {
            let resolve = || {
                resolve_package_manager_from_package_json(&project.cwd).unwrap().unwrap().version
            };
            let runtime = || {
                resolve_package_manager_version_for_cwd(&project.cwd, PackageManagerType::Pnpm, "*")
            };
            assert_eq!(resolve(), "11.5.1");
            assert_eq!(runtime().await.unwrap(), "11.5.1");

            write_registry_install(home, "pnpm", "12.1.0", InstallState::Complete, scoped);
            assert_eq!(resolve(), "12.1.0");
            assert_eq!(runtime().await.unwrap(), "12.1.0");
        })
        .await;
    }

    #[test]
    fn install_keys_track_only_the_registries_used_by_each_release() {
        use PackageManagerType::{Pnpm, Yarn};
        let first = "https://registry.example/a";
        let second = "https://registry.example/b";
        let key = |kind, version, pin: Option<&str>, main: &str, scoped: &str| {
            let config = NpmConfig {
                values: HashMap::from([
                    ("registry".into(), main.into()),
                    ("@pnpm:registry".into(), scoped.into()),
                    ("@yarnpkg:registry".into(), scoped.into()),
                ]),
            };
            resolve_install(kind, version, pin, &config).unwrap().1
        };
        EnvConfig::scoped(|_| {
            let pin = Some("sha512.abc");
            let js = key(Pnpm, "10.0.0", pin, first, first);
            assert_eq!(js, key(Pnpm, "10.0.0", pin, &format!("{first}/"), second));
            assert_ne!(js, key(Pnpm, "10.0.0", pin, second, first));
            assert_ne!(js, key(Pnpm, "10.0.0", Some("sha512.def"), first, first));

            let yarn = key(Yarn, "4.0.0", pin, first, first);
            assert_eq!(yarn, key(Yarn, "4.0.0", pin, second, first));
            assert_ne!(yarn, key(Yarn, "4.0.0", pin, first, second));

            let native = key(Pnpm, "12.0.0", pin, first, first);
            assert_ne!(native, key(Pnpm, "12.0.0", pin, second, first));
            assert_ne!(native, key(Pnpm, "12.0.0", pin, first, second));
            assert_eq!(
                key(Pnpm, "12.0.0", None, first, first),
                key(Pnpm, "12.0.0", None, second, first)
            );
        });
    }

    #[test]
    fn cached_yarn_range_uses_the_scoped_registry_only_for_modern_yarn() {
        let config = NpmConfig {
            values: HashMap::from([
                ("registry".into(), TEST_REGISTRY.into()),
                ("@yarnpkg:registry".into(), format!("{TEST_REGISTRY}/mirror/")),
            ]),
        };
        let range = js_semver::Range::parse("*").unwrap();
        EnvConfig::scoped(|env| {
            let home = &env.dirs.data;
            let cached = || {
                find_cached_package_manager_version(PackageManagerType::Yarn, &range, &config)
                    .unwrap()
            };
            write_pm_install(home, "yarn", "1.22.22", InstallState::Complete);
            write_pm_install(home, "yarn", "4.9.2", InstallState::Complete);
            assert_eq!(cached().as_deref(), Some("1.22.22"));

            write_registry_install(
                home,
                "yarn",
                "2.0.0",
                InstallState::Complete,
                &format!("{TEST_REGISTRY}/mirror"),
            );
            assert_eq!(cached().as_deref(), Some("2.0.0"));
        });
    }

    #[test]
    fn unpinned_ranges_ignore_a_higher_pinned_install() {
        EnvConfig::scoped(|env| {
            let kind = PackageManagerType::Pnpm;
            let config =
                NpmConfig { values: HashMap::from([("registry".into(), TEST_REGISTRY.into())]) };
            let range = js_semver::Range::parse("^11.0.0").unwrap();
            let cached = || find_cached_package_manager_version(kind, &range, &config).unwrap();
            let (_, pinned) = resolve_install(kind, "11.6.0", Some("sha512.abc"), &config).unwrap();
            let bin = pinned.join("bin");
            fs::create_dir_all(&bin).unwrap();
            for name in kind.bin_names() {
                for suffix in ["", ".cmd", ".ps1"] {
                    fs::write(bin.join(format!("{name}{suffix}")), "shim").unwrap();
                }
            }
            // The inventory sees the version, but an unpinned range cannot use it.
            assert!(is_package_manager_version_installed(kind, "11.6.0"));
            assert_eq!(cached(), None);
            write_pm_install(&env.dirs.data, "pnpm", "11.5.1", InstallState::Complete);
            assert_eq!(cached().as_deref(), Some("11.5.1"));
        });
    }

    #[test]
    fn test_find_cached_package_manager_version_skips_install_without_bin() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // VP_HOME pins <DATA> to the root, so installs land directly under it.
        // 11.6.0 has no bin shim at all: incomplete on every platform, so the
        // complete 11.5.1 wins even though 11.6.0 is higher and satisfies the range
        write_pm_install(&vp_home, "pnpm", "11.5.1", InstallState::Complete);
        write_pm_install(&vp_home, "pnpm", "11.6.0", InstallState::NoBin);

        assert_eq!(find_cached_pnpm(&vp_home).as_deref(), Some("11.5.1"));
    }

    #[test]
    fn test_find_cached_package_manager_version_none_when_no_complete_install() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // VP_HOME pins <DATA> to the root, so installs land directly under it.
        write_pm_install(&vp_home, "pnpm", "11.6.0", InstallState::NoBin);

        // nothing usable is cached; resolution falls through to the registry
        assert_eq!(find_cached_pnpm(&vp_home), None);
    }

    /// `VP_ENV_FORBIDDEN=1` makes every package manager resolve, download and
    /// reuse no managed release: every entry point fails before the cache and
    /// before any registry request, even with `VP_PM_MANAGER=yes`. Other values
    /// of `VP_ENV_FORBIDDEN` restrict nothing.
    #[tokio::test(flavor = "current_thread")]
    async fn env_forbidden_package_manager_uses_no_managed_release_or_registry() {
        use httpmock::prelude::*;

        let temp_dir = create_temp_dir();
        let server = MockServer::start();
        let requests = server.mock(|when, then| {
            when.any_request();
            then.status(500);
        });
        let registry = server.base_url();
        let vars = |forbidden: Option<&'static str>, pm: Option<&'static str>| {
            [
                (env_vars::VP_HOME, Some(temp_dir.path().as_os_str())),
                (env_vars::VP_PM_REGISTRY, Some(OsStr::new(registry.as_str()))),
                (env_vars::VP_ENV_FORBIDDEN, forbidden.map(OsStr::new)),
                (env_vars::VP_PM_MANAGER, pm.map(OsStr::new)),
            ]
        };
        let is_disabled = |error: &Error, family: &str| matches!(error, Error::DisabledByEnvForbidden { tool } if tool == family);

        let cwd = vt_path::current_dir().unwrap();
        // A cached exact release is still returned without VP_ENV_FORBIDDEN.
        let cached = EnvConfig::with_vars_async(vars(None, None), |_| async {
            let install_dir =
                resolve_package_manager_install_dir(PackageManagerType::Pnpm, "10.0.0", None)
                    .unwrap();
            let bin = package_manager_bin_path(&install_dir, "pnpm");
            fs::create_dir_all(bin.parent().unwrap()).unwrap();
            fs::write(&bin, "").unwrap();
            let resolved =
                ensure_package_manager_bin(&cwd, PackageManagerType::Pnpm, "10.0.0", None, "pnpm")
                    .await
                    .unwrap();
            assert_eq!(resolved, bin);
            bin
        })
        .await;
        assert!(cached.as_path().exists());

        EnvConfig::with_vars_async(vars(Some("1"), Some("yes")), |_| async {
            for version in ["10.0.0", "^10.0.0", "latest"] {
                let error = ensure_package_manager_bin(
                    &cwd,
                    PackageManagerType::Pnpm,
                    version,
                    None,
                    "pnpm",
                )
                .await
                .unwrap_err();
                assert!(is_disabled(&error, "pnpm"), "{version}: {error}");
                assert!(!error.is_integrity_failure());
                let error = download_package_manager(PackageManagerType::Pnpm, version, None)
                    .await
                    .unwrap_err();
                assert!(is_disabled(&error, "pnpm"), "{version}: {error}");
            }
            for version in ["^10.0.0", "latest"] {
                let error = resolve_package_manager_version(PackageManagerType::Pnpm, version)
                    .await
                    .unwrap_err();
                assert!(is_disabled(&error, "pnpm"), "{version}: {error}");
            }
            let error = fetch_package_manager_versions(PackageManagerType::Pnpm).await.unwrap_err();
            assert!(is_disabled(&error, "pnpm"), "{error}");
            // Every family is restricted, not only the pinned one.
            let error = resolve_package_manager_version(PackageManagerType::Yarn, "latest")
                .await
                .unwrap_err();
            assert!(is_disabled(&error, "yarn"), "{error}");
        })
        .await;
        requests.assert_hits(0);

        // Only the exact value `1` restricts.
        EnvConfig::with_vars_async(vars(Some("true"), None), |_| async {
            let resolved =
                ensure_package_manager_bin(&cwd, PackageManagerType::Pnpm, "10.0.0", None, "pnpm")
                    .await
                    .unwrap();
            assert_eq!(resolved, cached);
            ensure_managed_package_manager_allowed(PackageManagerType::Npm).unwrap();
        })
        .await;
        requests.assert_hits(0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn test_latest_version_cache_refreshes_and_falls_back_after_expiry() {
        use httpmock::prelude::*;

        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let server = MockServer::start();
        let mut first = server.mock(|when, then| {
            when.method(GET).path("/bun/latest");
            then.status(200).json_body(serde_json::json!({ "version": "1.0.0" }));
        });
        let registry = server.base_url();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.as_path(), &registry),
            |_| async {
                assert_eq!(
                    resolve_package_manager_version(PackageManagerType::Bun, "latest")
                        .await
                        .unwrap(),
                    "1.0.0"
                );
                assert_eq!(
                    resolve_package_manager_version(PackageManagerType::Bun, "latest")
                        .await
                        .unwrap(),
                    "1.0.0"
                );
                first.assert_hits(1);

                let cache_path = dist_tag_cache_path(
                    PackageManagerType::Bun,
                    &[vt_str::format!("{registry}/bun/latest")],
                );
                let expire_cache = || {
                    fs::File::options()
                        .write(true)
                        .open(&cache_path)
                        .unwrap()
                        .set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH))
                        .unwrap();
                };
                expire_cache();
                first.delete();

                // Keep a reader open across the refresh to detect in-place writes.
                #[cfg(unix)]
                let reader = fs::File::open(&cache_path).unwrap();
                let mut refreshed = server.mock(|when, then| {
                    when.method(GET).path("/bun/latest");
                    then.status(200).json_body(serde_json::json!({ "version": "2.0.0" }));
                });
                assert_eq!(
                    resolve_package_manager_version(PackageManagerType::Bun, "latest")
                        .await
                        .unwrap(),
                    "2.0.0"
                );
                refreshed.assert_hits(1);
                #[cfg(unix)]
                assert_eq!(io::read_to_string(reader).unwrap(), "1.0.0");

                expire_cache();
                refreshed.delete();
                assert_eq!(
                    resolve_package_manager_version(PackageManagerType::Bun, "latest")
                        .await
                        .unwrap(),
                    "2.0.0"
                );
            },
        )
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn latest_version_cache_handles_legacy_cache_files() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let mut request = server.mock(|when, then| {
            when.method(GET).path("/pnpm/latest");
            then.status(200).json_body(serde_json::json!({ "version": "10.2.0" }));
        });
        let config =
            NpmConfig { values: HashMap::from([("registry".to_string(), server.base_url())]) };
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            // The legacy cache has no registry provenance and must not be reused.
            let legacy_path =
                EnvConfig::get().dirs.cache.join("package_manager_latest").join("pnpm");
            fs::create_dir_all(legacy_path.parent().unwrap()).unwrap();
            fs::write(&legacy_path, "10.1.0").unwrap();
            for _ in 0..2 {
                assert_eq!(
                    resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config).await.unwrap(),
                    "10.2.0"
                );
            }
            request.assert_hits(1);
            assert_eq!(fs::read_to_string(&legacy_path).unwrap(), "10.1.0");

            let cache_path = dist_tag_cache_path(
                PackageManagerType::Pnpm,
                &[vt_str::format!("{}/pnpm/latest", server.base_url())],
            );
            fs::File::options()
                .write(true)
                .open(&cache_path)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH))
                .unwrap();
            request.delete();
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config).await.unwrap(),
                "10.2.0"
            );
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn latest_version_cache_is_isolated_by_registry() {
        use httpmock::prelude::*;

        let first_registry = MockServer::start();
        let second_registry = MockServer::start();
        let first_request = first_registry.mock(|when, then| {
            when.method(GET).path("/pnpm/latest");
            then.status(200).json_body(serde_json::json!({ "version": "10.1.0" }));
        });
        let second_request = second_registry.mock(|when, then| {
            when.method(GET).path("/pnpm/latest");
            then.status(200).json_body(serde_json::json!({ "version": "10.2.0" }));
        });
        let first_config = NpmConfig {
            values: HashMap::from([("registry".to_string(), first_registry.base_url())]),
        };
        let second_config = NpmConfig {
            values: HashMap::from([("registry".to_string(), second_registry.base_url())]),
        };

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &first_config).await.unwrap(),
                "10.1.0"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &second_config).await.unwrap(),
                "10.2.0"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &first_config).await.unwrap(),
                "10.1.0"
            );
            first_request.assert_hits(1);
            second_request.assert_hits(1);
        })
        .await;
    }

    #[test]
    fn dist_tags_are_specs_that_are_neither_versions_nor_ranges() {
        for tag in ["latest", "latest-10", "next-10", "v6.14-next", "canary"] {
            assert!(is_package_manager_dist_tag(tag), "{tag} should be a dist-tag");
        }
        // `default` is a manager-specific alias, and `..` would escape the URL path.
        for spec in ["10.0.0", "10", "^10.0.0", "default", "", "..", "foo bar", "a/b"] {
            assert!(!is_package_manager_dist_tag(spec), "{spec} should not be a dist-tag");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn dist_tags_resolve_through_the_registry_and_cache_per_tag() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let stable = server.mock(|when, then| {
            when.method(GET).path("/pnpm/latest-10");
            then.status(200).json_body(serde_json::json!({ "version": "10.34.6" }));
        });
        let next = server.mock(|when, then| {
            when.method(GET).path("/pnpm/next-10");
            then.status(200).json_body(serde_json::json!({ "version": "10.34.7" }));
        });
        let registry = server.base_url();
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry),
            |_| async {
                for _ in 0..2 {
                    assert_eq!(
                        resolve_package_manager_version(PackageManagerType::Pnpm, "latest-10")
                            .await
                            .unwrap(),
                        "10.34.6"
                    );
                    assert_eq!(
                        resolve_package_manager_version(PackageManagerType::Pnpm, "next-10")
                            .await
                            .unwrap(),
                        "10.34.7"
                    );
                }
                stable.assert_hits(1);
                next.assert_hits(1);
            },
        )
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn dist_tag_resolution_rejects_a_non_semver_version() {
        use httpmock::prelude::*;

        // A raw value that is not an exact version, including one that is semver
        // only after trimming, must be rejected rather than returned unchanged.
        for payload in ["1.0.0 not a version", "\n1.0.0", " 1.0.0", "1.0.0\n", "1.0.0 "] {
            let server = MockServer::start();
            server.mock(|when, then| {
                when.method(GET).path("/pnpm/latest");
                then.status(200).json_body(serde_json::json!({ "version": payload }));
            });
            let registry = server.base_url();
            let vp_home = create_temp_dir();
            EnvConfig::with_vars_async(
                package_manager_registry_env(vp_home.path(), &registry),
                |_| async {
                    let result =
                        resolve_package_manager_version(PackageManagerType::Pnpm, "latest").await;
                    assert!(
                        matches!(result, Err(Error::InvalidArgument(_))),
                        "a dist-tag reply {payload:?} that is not strict semver must be rejected: {result:?}"
                    );
                },
            )
            .await;
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn yarn_dist_tags_fall_back_to_the_classic_package() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let modern = server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/berry");
            then.status(404);
        });
        let classic = server.mock(|when, then| {
            when.method(GET).path("/yarn/berry");
            then.status(200).json_body(serde_json::json!({ "version": "2.4.3" }));
        });
        let registry = server.base_url();
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry),
            |_| async {
                assert_eq!(
                    resolve_package_manager_version(PackageManagerType::Yarn, "berry")
                        .await
                        .unwrap(),
                    "2.4.3"
                );
                // A missing tag is not retried before falling back.
                modern.assert_hits(1);
                classic.assert_hits(1);
            },
        )
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn yarn_dist_tag_cache_is_isolated_by_the_fallback_registry() {
        use httpmock::prelude::*;

        // Both configurations share `@yarnpkg:registry`, so only the classic
        // fallback registry tells their cache entries apart.
        let scoped_registry = MockServer::start();
        let first_registry = MockServer::start();
        let second_registry = MockServer::start();
        scoped_registry.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/berry");
            then.status(404);
        });
        let first_request = first_registry.mock(|when, then| {
            when.method(GET).path("/yarn/berry");
            then.status(200).json_body(serde_json::json!({ "version": "2.4.2" }));
        });
        let second_request = second_registry.mock(|when, then| {
            when.method(GET).path("/yarn/berry");
            then.status(200).json_body(serde_json::json!({ "version": "2.4.3" }));
        });
        let config_for = |registry: &MockServer| NpmConfig {
            values: HashMap::from([
                ("@yarnpkg:registry".to_string(), scoped_registry.base_url()),
                ("registry".to_string(), registry.base_url()),
            ]),
        };
        let first_config = config_for(&first_registry);
        let second_config = config_for(&second_registry);

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Yarn, "berry", &first_config).await.unwrap(),
                "2.4.2"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Yarn, "berry", &second_config).await.unwrap(),
                "2.4.3"
            );
            first_request.assert_hits(1);
            second_request.assert_hits(1);
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn missing_dist_tags_report_the_version_as_not_found() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let missing = server.mock(|when, then| {
            when.method(GET).path("/npm/latest-10");
            then.status(404);
        });
        let registry = server.base_url();
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry),
            |_| async {
                let error = resolve_package_manager_version(PackageManagerType::Npm, "latest-10")
                    .await
                    .unwrap_err();
                assert!(
                    matches!(
                        &error,
                        Error::PackageManagerVersionNotFound { version, .. } if version == "latest-10"
                    ),
                    "unexpected error: {error}"
                );
                missing.assert_hits(1);
            },
        )
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn authenticated_latest_versions_are_not_shared_through_the_cache() {
        use httpmock::prelude::*;

        let registry = MockServer::start();
        let registry_url = registry.base_url();
        let authority = registry_url.strip_prefix("http:").unwrap();
        let first_request = registry.mock(|when, then| {
            when.method(GET).path("/pnpm/latest").header("authorization", "Bearer FIRST");
            then.status(200).json_body(serde_json::json!({ "version": "10.1.0" }));
        });
        let second_request = registry.mock(|when, then| {
            when.method(GET).path("/pnpm/latest").header("authorization", "Bearer SECOND");
            then.status(200).json_body(serde_json::json!({ "version": "10.2.0" }));
        });
        let config = |token: &str| NpmConfig {
            values: HashMap::from([
                ("registry".to_string(), registry_url.clone()),
                (vt_str::format!("{authority}/:_authtoken").to_string(), token.to_string()),
            ]),
        };

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config("FIRST"))
                    .await
                    .unwrap(),
                "10.1.0"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config("SECOND"))
                    .await
                    .unwrap(),
                "10.2.0"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config("FIRST"))
                    .await
                    .unwrap(),
                "10.1.0"
            );
            first_request.assert_hits(2);
            second_request.assert_hits(1);
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn redirected_authenticated_latest_versions_are_not_cached() {
        use httpmock::prelude::*;

        let registry = MockServer::start();
        let redirect = registry.mock(|when, then| {
            when.method(GET).path("/pnpm/latest");
            then.status(302).header("location", "/private/pnpm/latest");
        });
        let first = registry.mock(|when, then| {
            when.method(GET).path("/private/pnpm/latest").header("authorization", "Bearer FIRST");
            then.status(200).json_body(serde_json::json!({ "version": "10.1.0" }));
        });
        let second = registry.mock(|when, then| {
            when.method(GET).path("/private/pnpm/latest").header("authorization", "Bearer SECOND");
            then.status(200).json_body(serde_json::json!({ "version": "10.2.0" }));
        });
        let registry_url = registry.base_url();
        let authority = registry_url.strip_prefix("http:").unwrap();
        let config = |token: &str| NpmConfig {
            values: HashMap::from([
                ("registry".to_string(), registry_url.clone()),
                (vt_str::format!("{authority}/private/:_authtoken").to_string(), token.to_string()),
            ]),
        };

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config("FIRST"))
                    .await
                    .unwrap(),
                "10.1.0"
            );
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config("SECOND"))
                    .await
                    .unwrap(),
                "10.2.0"
            );
            redirect.assert_hits(2);
            first.assert_hits(1);
            second.assert_hits(1);
        })
        .await;
    }

    #[test]
    fn cached_dist_tag_version_reads_the_cache_without_a_request() {
        let vp_home = create_temp_dir();
        let cwd = AbsolutePathBuf::new(vp_home.path().to_path_buf()).unwrap();
        crate::config::with_isolated_npm_config(|| {
            EnvConfig::with_vars(vp_home_env(vp_home.path()), |_| {
                assert_eq!(cached_dist_tag_version(PackageManagerType::Pnpm, "latest"), None);

                let urls = dist_tag_urls(
                    PackageManagerType::Pnpm,
                    "latest",
                    &NpmConfig::load_for_package_manager(),
                );
                write_dist_tag_cache(
                    &dist_tag_cache_path(PackageManagerType::Pnpm, &urls),
                    "10.1.0",
                )
                .unwrap();
                assert_eq!(
                    cached_dist_tag_version(PackageManagerType::Pnpm, "latest").as_deref(),
                    Some("10.1.0")
                );

                // A response from an authenticated private registry is never read back.
                let user = cwd.join("user.npmrc");
                fs::write(
                    &user,
                    "registry=https://registry.example/\n//registry.example/:_authToken=TOKEN\n",
                )
                .unwrap();
                EnvConfig::with_vars(
                    [
                        ("npm_config_userconfig", None),
                        ("NPM_CONFIG_USERCONFIG", Some(user.as_path())),
                    ],
                    |_| {
                        let urls = dist_tag_urls(
                            PackageManagerType::Pnpm,
                            "latest",
                            &NpmConfig::load_for_package_manager(),
                        );
                        write_dist_tag_cache(
                            &dist_tag_cache_path(PackageManagerType::Pnpm, &urls),
                            "10.2.0",
                        )
                        .unwrap();
                        assert_eq!(
                            cached_dist_tag_version(PackageManagerType::Pnpm, "latest"),
                            None
                        );
                    },
                );
            });
        });
    }

    #[tokio::test(flavor = "current_thread")]
    async fn authenticated_default_registry_latest_versions_use_the_cache() {
        // A fresh cache entry answers without a request, so this never reaches the real registry.
        let config = NpmConfig {
            values: HashMap::from([(
                "//registry.npmjs.org/:_authtoken".to_string(),
                "TOKEN".to_string(),
            )]),
        };
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            let cache_path = dist_tag_cache_path(
                PackageManagerType::Pnpm,
                &["https://registry.npmjs.org/pnpm/latest".into()],
            );
            write_dist_tag_cache(&cache_path, "10.1.0").unwrap();
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Pnpm, "latest", &config).await.unwrap(),
                "10.1.0"
            );
        })
        .await;
    }

    #[cfg(windows)]
    #[test]
    fn test_find_cached_package_manager_version_skips_missing_windows_shims() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // VP_HOME pins <DATA> to the root, so installs land directly under it.
        // On Windows the `.cmd`/`.ps1` wrappers are the files actually invoked, so
        // a bin-only 11.6.0 is incomplete and the complete 11.5.1 wins
        write_pm_install(&vp_home, "pnpm", "11.5.1", InstallState::Complete);
        write_pm_install(&vp_home, "pnpm", "11.6.0", InstallState::BinOnly);

        assert_eq!(find_cached_pnpm(&vp_home).as_deref(), Some("11.5.1"));
    }

    #[cfg(not(windows))]
    #[test]
    fn test_find_cached_package_manager_version_accepts_bin_only_off_windows() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // VP_HOME pins <DATA> to the root, so installs land directly under it.
        // Off Windows only the plain bin is invoked, so a bin-only 11.6.0 is a
        // usable install and the highest satisfying version wins
        write_pm_install(&vp_home, "pnpm", "11.5.1", InstallState::Complete);
        write_pm_install(&vp_home, "pnpm", "11.6.0", InstallState::BinOnly);

        assert_eq!(find_cached_pnpm(&vp_home).as_deref(), Some("11.6.0"));
    }

    #[test]
    fn test_is_package_manager_install_complete() {
        let temp_dir = create_temp_dir();
        let install_dir = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let bin_dir = install_dir.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin_file = bin_dir.join("pnpm");

        // missing plain bin: incomplete on every platform
        assert!(!is_package_manager_install_complete(&install_dir, "pnpm").unwrap());

        fs::write(&bin_file, "shim").unwrap();
        if cfg!(windows) {
            // the Windows wrappers are still required
            assert!(!is_package_manager_install_complete(&install_dir, "pnpm").unwrap());
            fs::write(bin_file.with_extension("cmd"), "shim").unwrap();
            // .cmd present but .ps1 missing
            assert!(!is_package_manager_install_complete(&install_dir, "pnpm").unwrap());
            fs::write(bin_file.with_extension("ps1"), "shim").unwrap();
            assert!(is_package_manager_install_complete(&install_dir, "pnpm").unwrap());
        } else {
            // the plain bin is the only file invoked off Windows
            assert!(is_package_manager_install_complete(&install_dir, "pnpm").unwrap());
        }
    }

    #[test]
    fn test_bin_name_for_tool_preserves_aliases() {
        assert_eq!(PackageManagerType::Npm.bin_name_for_tool("npm"), "npm");
        assert_eq!(PackageManagerType::Npm.bin_name_for_tool("npx"), "npx");
        assert_eq!(PackageManagerType::Pnpm.bin_name_for_tool("pnpm"), "pnpm");
        assert_eq!(PackageManagerType::Pnpm.bin_name_for_tool("pnpx"), "pnpx");
        assert_eq!(PackageManagerType::Pnpm.bin_name_for_tool("pn"), "pnpm");
        assert_eq!(PackageManagerType::Pnpm.bin_name_for_tool("pnx"), "pnpx");
        assert_eq!(PackageManagerType::Yarn.bin_name_for_tool("yarn"), "yarn");
        assert_eq!(PackageManagerType::Yarn.bin_name_for_tool("yarnpkg"), "yarnpkg");
        assert_eq!(PackageManagerType::Bun.bin_name_for_tool("bun"), "bun");
        assert_eq!(PackageManagerType::Bun.bin_name_for_tool("bunx"), "bunx");
    }

    #[test]
    fn test_uses_cli_binary_hash_only_for_modern_yarn() {
        assert!(!PackageManagerType::Yarn.uses_cli_binary_hash("1.22.22"));
        assert!(PackageManagerType::Yarn.uses_cli_binary_hash("2.0.0"));
        assert!(PackageManagerType::Yarn.uses_cli_binary_hash("4.17.1"));
        assert!(!PackageManagerType::Pnpm.uses_cli_binary_hash("10.0.0"));
        assert!(!PackageManagerType::Yarn.uses_cli_binary_hash("latest"));

        // Yarn 2+ prereleases use the same CLI hash basis as stable Berry releases.
        assert!(PackageManagerType::Yarn.uses_cli_binary_hash("2.0.0-rc.1"));
        assert!(PackageManagerType::Yarn.uses_cli_binary_hash("4.0.0-rc.53"));
    }

    #[test]
    fn test_resolve_package_manager_from_package_json_npm() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "npm@11.14.0"}"#,
        );

        let resolution = resolve_package_manager_from_package_json(&temp_dir_path)
            .expect("Should resolve packageManager")
            .expect("Should find packageManager field");

        assert_eq!(resolution.package_manager_type, PackageManagerType::Npm);
        assert_eq!(resolution.version.as_str(), "11.14.0");
        assert!(resolution.hash.is_none());
        assert_eq!(resolution.source.as_str(), "packageManager");
        assert_eq!(resolution.project_root, temp_dir_path);
    }

    #[test]
    fn test_resolve_package_manager_from_package_json_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "pnpm@10.19.0+sha512.abc123"}"#,
        );

        let resolution = resolve_package_manager_from_package_json(&temp_dir_path)
            .expect("Should resolve packageManager")
            .expect("Should find packageManager field");

        assert_eq!(resolution.package_manager_type, PackageManagerType::Pnpm);
        assert_eq!(resolution.version.as_str(), "10.19.0");
        assert_eq!(resolution.hash.unwrap().as_str(), "sha512.abc123");
    }

    #[test]
    fn test_resolve_package_manager_from_package_json_missing() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);

        let resolution = resolve_package_manager_from_package_json(&temp_dir_path)
            .expect("Missing packageManager should not error");

        assert!(resolution.is_none());
    }

    #[test]
    fn test_resolve_package_manager_from_package_json_without_package_json() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let resolution = resolve_package_manager_from_package_json(&temp_dir_path)
            .expect("Missing package.json should not error");

        assert!(resolution.is_none());
    }

    #[test]
    fn test_resolve_package_manager_from_package_json_invalid_package_json() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, "{ invalid json content");

        // Only a missing package.json means "no project selection".
        let result = resolve_package_manager_from_package_json(&temp_dir_path);
        assert!(result.is_err(), "invalid package.json must be an error: {result:?}");
    }

    #[test]
    fn test_find_workspace_root_ignores_workspace_that_excludes_nested_package() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_pnpm_workspace_yaml(&temp_dir_path, "packages:\n  - 'packages/*'\n");
        create_package_json(&temp_dir_path, r#"{"name": "root"}"#);

        let helper = temp_dir_path.join("scripts").join("helper");
        fs::create_dir_all(&helper).expect("Failed to create helper package");
        create_package_json(&helper, r#"{"name": "helper"}"#);

        let (result, _) = find_workspace_root(&helper).expect("Should find the nested package");
        assert_eq!(&*result.path, &*helper);
        assert!(matches!(result.workspace_file, WorkspaceFile::NonWorkspacePackage(_)));

        let scripts = temp_dir_path.join("scripts");
        let (result, _) = find_workspace_root(&scripts)
            .expect("A directory with no package.json stays in the workspace");
        assert_eq!(&*result.path, &*temp_dir_path);
        assert!(matches!(result.workspace_file, WorkspaceFile::PnpmWorkspaceYaml(_)));
    }

    #[test]
    fn test_detect_package_manager_prefers_pnpm_workspace_over_npm_workspaces() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-workspace", "workspaces": ["packages/*"]}"#,
        );
        create_pnpm_workspace_yaml(&temp_dir_path, "packages:\n  - 'packages/*'");

        // Detection selects pnpm through the workspace file, so an npm workspace
        // root here would leave the package manager unrecognized.
        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        assert!(matches!(workspace_root.workspace_file, WorkspaceFile::PnpmWorkspaceYaml(_)));
        assert_eq!(
            get_package_manager_type_and_version(&workspace_root, None).unwrap(),
            (
                PackageManagerType::Pnpm,
                "default".into(),
                None,
                PackageManagerSource::LockfileOrConfig
            )
        );
    }

    #[test]
    fn test_detect_package_manager_with_pnpm_workspace_yaml() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_pnpm_workspace_yaml(&temp_dir_path, "packages:\n  - 'packages/*'");
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Pnpm);
    }

    #[test]
    fn test_detect_package_manager_with_pnpm_lock_yaml() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package", "version": "1.0.0"}"#);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Pnpm);
    }

    #[test]
    fn test_detect_yarn_version_from_lockfile() {
        let temp_dir = create_temp_dir();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"name": "test-package"}"#);
        let detected_version = || {
            let (workspace_root, _) = find_workspace_root(&cwd).unwrap();
            let (kind, version, _, _) =
                get_package_manager_type_and_version(&workspace_root, None).unwrap();
            assert_eq!(kind, PackageManagerType::Yarn);
            version
        };
        for (lockfile, version) in [
            ("# THIS IS AN AUTOGENERATED FILE.\r\n# yarn lockfile v1\r\n\r\n", "1.x"),
            ("# This file is generated by Yarn.\n\n__metadata:\n  version: 8\n", "default"),
            ("", "default"),
        ] {
            fs::write(cwd.join("yarn.lock"), lockfile).unwrap();
            assert_eq!(detected_version(), version, "{lockfile:?}");
        }

        fs::write(cwd.join("yarn.lock"), "# yarn lockfile v1\n").unwrap();
        for (config, version) in [
            ("nodeLinker: node-modules\n", "1.x"),
            ("nodeLinker: node-modules\ncatalog:\n  vite: latest\n", "default"),
            ("catalogs:\n  dev:\n    vite: latest\n", "default"),
            ("\u{feff}\"catalog\" : { vite: latest }\r\n", "default"),
            ("# catalog: none\nnpmScopes:\n  catalog:\n    npmAlwaysAuth: true\n", "1.x"),
        ] {
            fs::write(cwd.join(".yarnrc.yml"), config).unwrap();
            assert_eq!(detected_version(), version, "{config:?}");
        }
    }

    #[tokio::test]
    async fn test_local_cli_uses_selected_version_for_yarn_classic_lockfile() {
        let project = create_temp_dir();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"name": "test-package"}"#);
        fs::write(cwd.join("yarn.lock"), "# yarn lockfile v1\n").unwrap();

        let server = httpmock::MockServer::start();
        for (default, selected, expected) in [
            (None, None, "1.22.22"),
            (Some("4.0.0"), None, "4.0.0"),
            (Some("4.0.0"), Some("yarn@4.1.0"), "4.1.0"),
            (Some("4.0.0"), Some("pnpm@10.0.0"), "4.0.0"),
            (None, Some("yarn"), "1.22.22"),
        ] {
            let vp_home = create_temp_dir();
            let data_dir = AbsolutePathBuf::new(vp_home.path().to_path_buf()).unwrap();
            for version in ["1.22.22", "4.0.0", "4.1.0"] {
                write_registry_install(
                    &data_dir,
                    "yarn",
                    version,
                    InstallState::Complete,
                    &server.base_url(),
                );
            }
            let mut config = crate::Config::default();
            if let Some(default) = default {
                config
                    .set_default_package_manager_version(PackageManagerType::Yarn, default.into());
            }
            fs::write(data_dir.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();

            let manager =
                EnvConfig::with_vars_async([(env_vars::VP_PACKAGE_MANAGER, selected)], |_| {
                    let builder = PackageManager::builder(&cwd).for_local_cli();
                    build_with_registry(builder, &server, vp_home.path())
                })
                .await
                .unwrap();
            assert_eq!(manager.get_version(), expected, "{default:?} {selected:?}");
        }
    }

    #[tokio::test]
    async fn test_local_cli_uses_default_version_for_npm_lockfile() {
        let project = create_temp_dir();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
        create_package_json(&cwd, r#"{"name": "test-package"}"#);
        fs::write(cwd.join("package-lock.json"), "{}").unwrap();

        let server = httpmock::MockServer::start();
        let vp_home = create_temp_dir();
        let data_dir = AbsolutePathBuf::new(vp_home.path().to_path_buf()).unwrap();
        write_registry_install(
            &data_dir,
            "npm",
            "11.0.0",
            InstallState::Complete,
            &server.base_url(),
        );
        let mut config = crate::Config::default();
        config.set_default_package_manager_version(PackageManagerType::Npm, "11.0.0".into());
        fs::write(data_dir.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();

        let manager =
            EnvConfig::with_vars_async([(env_vars::VP_PACKAGE_MANAGER, None::<&str>)], |_| {
                let builder = PackageManager::builder(&cwd).for_local_cli();
                build_with_registry(builder, &server, vp_home.path())
            })
            .await
            .unwrap();
        assert_eq!(manager.get_version(), "11.0.0");
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_yarn_lock() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("yarn.lock"), "").unwrap();

        let manager =
            build_with_cached_installs(PackageManager::builder(&temp_dir_path)).await.unwrap();
        assert_eq!(manager.client, PackageManagerType::Yarn);
        assert_eq!(manager.version, "4.0.0");
        // The resolved version is not written back to package.json.
        assert_eq!(
            fs::read_to_string(temp_dir_path.join("package.json")).unwrap(),
            package_content
        );
    }

    #[tokio::test]
    async fn test_package_manager_field_installs_runnable_shims() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        for (spec, package, tarball, entry, shims) in [
            (
                "pnpm@8.15.0",
                "pnpm",
                create_tgz(&[
                    ("package/bin/pnpm.cjs", &version_cli("8.15.0")),
                    ("package/bin/pnpx.cjs", &version_cli("8.15.0")),
                ]),
                "pnpm.cjs",
                ["pnpm", "pnpx"],
            ),
            (
                "yarn@1.22.22",
                "yarn",
                create_tgz(&[("package/bin/yarn.js", &version_cli("1.22.22"))]),
                "yarn.js",
                ["yarn", "yarnpkg"],
            ),
            (
                "yarn@4.0.0",
                "@yarnpkg/cli-dist",
                create_yarn_package_tgz(&version_cli("4.0.0"), None),
                "yarn.js",
                ["yarn", "yarnpkg"],
            ),
        ] {
            let (name, version) = spec.split_once('@').unwrap();
            mount_package(&server, package, version, tarball);
            let temp_dir = create_temp_dir();
            let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
            create_package_json(&temp_dir_path, &format!(r#"{{"packageManager": "{spec}"}}"#));
            let vp_home = create_temp_dir();

            let manager = build_with_registry(
                PackageManager::builder(&temp_dir_path),
                &server,
                vp_home.path(),
            )
            .await
            .unwrap();
            assert_eq!(manager.client.to_string(), name);
            assert_eq!(manager.version, version);
            let bin_prefix = manager.get_bin_prefix();
            assert!(bin_prefix.ends_with(registry_bin_path(name, version, &server.base_url())));
            assert!(is_exists_file(bin_prefix.join(entry)).unwrap(), "{spec}: missing {entry}");
            for shim in shims {
                for extension in ["", ".cmd", ".ps1"] {
                    let file = format!("{shim}{extension}");
                    assert!(
                        is_exists_file(bin_prefix.join(&file)).unwrap(),
                        "{spec}: missing {file}"
                    );
                }
                #[cfg(windows)]
                let mut command =
                    std::process::Command::new(bin_prefix.join(format!("{shim}.cmd")).as_path());
                // The install above wrote this shim, so `sh` reads it: an `execve` of the
                // fresh file can fail with ETXTBSY (see `test_scripts`).
                #[cfg(unix)]
                let mut command = crate::test_scripts::sh_command(bin_prefix.join(shim));
                // The launcher runs `node` from PATH, which can be a Vite+ shim.
                let output =
                    EnvConfig::with_path_tools(|| command.arg("--version").output()).unwrap();
                assert!(output.status.success(), "{spec}: {shim} failed: {output:?}");
                assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), version);
            }
        }
    }

    #[tokio::test]
    async fn test_parse_package_manager_with_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Test with sha512 hash
        let package_content = r#"{"name": "test-package", "packageManager": "yarn@1.22.22+sha512.a6b2f7906b721bba3d67d4aff083df04dad64c399707841b7acf00f6b133b7ac24255f2652fa22ae3534329dc6180534e98d17432037ff6fd140556e2bb3137e"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Yarn);
        assert_eq!(version, "1.22.22");
        assert!(hash.is_some());
        assert_eq!(
            hash.unwrap(),
            "sha512.a6b2f7906b721bba3d67d4aff083df04dad64c399707841b7acf00f6b133b7ac24255f2652fa22ae3534329dc6180534e98d17432037ff6fd140556e2bb3137e"
        );
    }

    #[tokio::test]
    async fn test_resolve_package_manager_from_dev_engines_exact() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "pnpm", "version": "9.15.0"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let resolution =
            resolve_package_manager_from_package_json(&temp_dir_path).unwrap().unwrap();
        assert_eq!(resolution.package_manager_type, PackageManagerType::Pnpm);
        assert_eq!(resolution.version, "9.15.0");
        assert!(resolution.hash.is_none());
        assert_eq!(resolution.source, "devEngines.packageManager");
    }

    #[test]
    fn test_dev_engines_exact_version_with_integrity_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "pnpm", "version": "9.15.0+sha512.abc123"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);
        let expected = (Str::from("9.15.0"), Some(Str::from("sha512.abc123")));

        let project = resolve_package_manager_from_package_json(&temp_dir_path).unwrap().unwrap();
        assert_eq!((project.version, project.hash), expected);

        let environment =
            resolve_environment_package_manager_spec(&temp_dir_path, None).unwrap().unwrap();
        assert_eq!((environment.version, environment.hash), expected);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (_, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();
        assert_eq!((version, hash), expected);
    }

    #[tokio::test]
    async fn test_resolve_package_manager_from_dev_engines_uncached_range_kept() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // a range no downloaded version can satisfy: the raw requirement is kept
        // and resolved at download time
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "pnpm", "version": ">=999.0.0"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let resolution =
            resolve_package_manager_from_package_json(&temp_dir_path).unwrap().unwrap();
        assert_eq!(resolution.package_manager_type, PackageManagerType::Pnpm);
        assert_eq!(resolution.version, ">=999.0.0");
        assert_eq!(resolution.source, "devEngines.packageManager");
    }

    use crate::pnpm_switch::{env_lockfile as pnpm_env_lockfile, test_env as pnpm_switch_env};

    /// A project that declares a pnpm range in `devEngines.packageManager`,
    /// and a Vite+ home that holds pnpm installs.
    struct PnpmRangeProject {
        cwd: AbsolutePathBuf,
        vp_home: TempDir,
        _project: TempDir,
    }

    impl PnpmRangeProject {
        /// Declare the range `version_req` with the policy `on_fail`, and
        /// install the `installed` pnpm versions.
        fn new(version_req: &str, on_fail: Option<&str>, installed: &[&str]) -> Self {
            let project = create_temp_dir();
            let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();
            let manifest = serde_json::json!({
                "devEngines": {"packageManager": {
                    "name": "pnpm", "version": version_req, "onFail": on_fail
                }}
            });
            create_package_json(&cwd, &manifest.to_string());
            let vp_home = create_temp_dir();
            let data_dir = AbsolutePathBuf::new(vp_home.path().to_path_buf()).unwrap();
            for version in installed {
                write_pm_install(&data_dir, "pnpm", version, InstallState::Complete);
            }
            Self { cwd, vp_home, _project: project }
        }

        /// The environment of a resolution in this project: no pnpm setting,
        /// the Vite+ home, then `extra`.
        fn env<'a>(
            &'a self,
            extra: Option<(&'static str, &'a str)>,
        ) -> impl Iterator<Item = (&'static str, Option<&'a str>)> {
            pnpm_switch_env()
                .chain([
                    (env_vars::VP_HOME, self.vp_home.path().to_str()),
                    (env_vars::VP_PM_REGISTRY, Some(TEST_REGISTRY)),
                    ("NPM_CONFIG_USERCONFIG", Some("./empty.npmrc")),
                    ("NPM_CONFIG_GLOBALCONFIG", Some("./empty.npmrc")),
                    (env_vars::VP_ENV_FORBIDDEN, None),
                ])
                .chain(extra.map(|(name, value)| (name, Some(value))))
        }
    }

    /// Write a `pnpm-lock.yaml` that locks pnpm 12.7.0 into `dir`.
    fn write_pnpm_lock(dir: &AbsolutePath) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("pnpm-lock.yaml"), pnpm_env_lockfile("12.7.0").as_bytes()).unwrap();
    }

    /// Resolve the `devEngines.packageManager` range `version_req` of a project
    /// whose lockfile is `lockfile`, with `installed` pnpm versions.
    fn resolve_pnpm_dev_engines_range(
        version_req: &str,
        lockfile: Option<&str>,
        installed: &[&str],
    ) -> Str {
        let project = PnpmRangeProject::new(version_req, None, installed);
        if let Some(lockfile) = lockfile {
            fs::write(project.cwd.join("pnpm-lock.yaml"), lockfile).unwrap();
        }
        EnvConfig::with_vars(project.env(None), |_| {
            resolve_package_manager_from_package_json(&project.cwd).unwrap().unwrap().version
        })
    }

    #[test]
    fn test_dev_engines_range_prefers_pnpm_lockfile_version() {
        let lockfile = pnpm_env_lockfile("12.7.0");
        // a higher installed version satisfies the range too, but pnpm would
        // switch to the locked version after launch (#3790)
        assert_eq!(
            resolve_pnpm_dev_engines_range("^12.0.0", Some(&lockfile), &["12.7.0", "12.28.0"]),
            "12.7.0"
        );
        // a locked version that is not installed yet still wins: Vite+
        // downloads it once instead of pnpm downloading it again
        assert_eq!(
            resolve_pnpm_dev_engines_range("^12.0.0", Some(&lockfile), &["12.28.0"]),
            "12.7.0"
        );
    }

    #[test]
    fn test_dev_engines_range_falls_back_without_a_usable_lock() {
        // a stale lock outside the range
        assert_eq!(
            resolve_pnpm_dev_engines_range(
                "^12.0.0",
                Some(&pnpm_env_lockfile("11.7.0")),
                &["12.28.0"]
            ),
            "12.28.0"
        );
        // pnpm reads its own version only from an env document that opens the
        // file, so an entry in the main document locks nothing
        assert_eq!(
            resolve_pnpm_dev_engines_range(
                "^12.0.0",
                Some(pnpm_env_lockfile("12.7.0").strip_prefix("---\n").unwrap()),
                &["12.28.0"]
            ),
            "12.28.0"
        );
        // no lockfile
        assert_eq!(resolve_pnpm_dev_engines_range("^12.0.0", None, &["12.28.0"]), "12.28.0");
    }

    #[tokio::test]
    async fn test_env_resolution_prefers_pnpm_lockfile_version() {
        let project = PnpmRangeProject::new("^12.0.0", None, &["12.28.0"]);
        write_pnpm_lock(&project.cwd);
        let cwd = &project.cwd;

        EnvConfig::with_vars_async(project.env(None), |_| async {
            // the project selection, as `vp env current` and the pnpm shim see it
            let spec = resolve_environment_package_manager_spec(cwd, None).unwrap();
            let resolution =
                resolve_environment_package_manager(cwd, spec, None, None).await.unwrap().unwrap();
            assert_eq!(resolution.source, "devEngines.packageManager");
            assert_eq!(resolution.version, "12.7.0");
            // an override never consults the lockfile
            let spec = resolve_environment_package_manager_spec(
                cwd,
                Some((PackageManagerType::Pnpm, "^12.0.0", None)),
            )
            .unwrap();
            let resolution =
                resolve_environment_package_manager(cwd, spec, None, None).await.unwrap().unwrap();
            assert_eq!(resolution.source, "session");
            assert_eq!(resolution.version, "12.28.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_builder_uses_pnpm_lockfile_version_for_dev_engines_range() {
        let project = PnpmRangeProject::new("^11.0.0", None, &["11.1.2", "11.9.0"]);
        fs::write(project.cwd.join("pnpm-lock.yaml"), pnpm_env_lockfile("11.1.2").as_bytes())
            .unwrap();
        let cwd = &project.cwd;

        EnvConfig::with_vars_async(project.env(None), |_| async {
            // `vp install`, `vp run` and `vp exec` build the manager from the
            // project, so they must launch the version pnpm switches to as well
            let manager = PackageManager::builder(cwd).build().await.unwrap();
            assert_eq!(manager.version, "11.1.2");
        })
        .await;
    }

    #[test]
    fn test_dev_engines_range_follows_pnpm_switch_settings() {
        // pnpm switches to the locked 12.7.0 only under the `download` policy,
        // with version switching and the lockfile on. Otherwise it runs any
        // satisfying launcher, and the highest installed version is kept.
        let cases: [(&str, Option<&str>, Option<(&str, &str)>, &str); 6] = [
            ("warn", None, None, "12.28.0"),
            ("warn", Some("pmOnFail: download\n"), None, "12.7.0"),
            ("download", Some("pmOnFail: ignore\n"), None, "12.28.0"),
            ("download", None, Some(("PNPM_CONFIG_PM_ON_FAIL", "error")), "12.28.0"),
            (
                "download",
                None,
                Some(("PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", "false")),
                "12.28.0",
            ),
            ("download", Some("lockfile: false\n"), None, "12.28.0"),
        ];
        for (on_fail, workspace_yaml, env, expected) in cases {
            let project = PnpmRangeProject::new("^12.0.0", Some(on_fail), &["12.7.0", "12.28.0"]);
            if let Some(workspace_yaml) = workspace_yaml {
                create_pnpm_workspace_yaml(&project.cwd, workspace_yaml);
            }
            write_pnpm_lock(&project.cwd);
            let resolution = EnvConfig::with_vars(project.env(env), |_| {
                resolve_package_manager_from_package_json(&project.cwd).unwrap().unwrap()
            });
            assert_eq!(resolution.version, expected, "{on_fail} {workspace_yaml:?} {env:?}");
        }
    }

    /// Resolve the range `^12.0.0` for the pnpm command `args`, in a project that
    /// `setup` fills, with pnpm 12.7.0 and 12.28.0 installed.
    fn resolve_pnpm_range_for(args: &[&str], setup: impl FnOnce(&AbsolutePath)) -> Str {
        use crate::pnpm_switch::{PnpmCommandLine, with_pnpm_command_line_sync};

        let project = PnpmRangeProject::new("^12.0.0", Some("download"), &["12.7.0", "12.28.0"]);
        setup(&project.cwd);
        EnvConfig::with_vars(project.env(None), |_| {
            with_pnpm_command_line_sync(PnpmCommandLine::parse(&project.cwd, args), || {
                resolve_package_manager_from_package_json(&project.cwd).unwrap().unwrap().version
            })
        })
    }

    #[test]
    fn test_dev_engines_range_follows_the_pnpm_command_line() {
        // pnpm does not switch to the locked 12.7.0 when its command line stops
        // the use of the lockfile, changes the policy, names an exempt command,
        // or names a different project.
        let cases: [(&[&str], &str); 15] = [
            (&["install"], "12.7.0"),
            (&["install", "--no-lockfile"], "12.28.0"),
            (&["add", "is-number", "--no-lockfile"], "12.28.0"),
            (&["install", "--pm-on-fail=ignore"], "12.28.0"),
            (&["dlx", "cowsay"], "12.28.0"),
            (&["add", "-g", "is-number"], "12.28.0"),
            // the flag belongs to the script
            (&["run", "build", "--no-lockfile"], "12.7.0"),
            (&["build", "--no-lockfile"], "12.7.0"),
            (&["build", "--dir", "docs"], "12.7.0"),
            (&["--no-lockfile", "build"], "12.28.0"),
            // a query of the global configuration, then of the project
            (&["config", "get", "registry"], "12.28.0"),
            (&["config", "get", "registry", "--location", "project"], "12.7.0"),
            // `docs` is a different project, which has no lockfile
            (&["-C", "docs", "install"], "12.28.0"),
            (&["install", "--dir=docs"], "12.28.0"),
            // the project is its own workspace
            (&["install", "--ignore-workspace"], "12.7.0"),
        ];
        for (args, expected) in cases {
            assert_eq!(resolve_pnpm_range_for(args, write_pnpm_lock), expected, "{args:?}");
        }
    }

    #[test]
    fn test_dev_engines_range_reads_the_lock_in_lockfile_dir() {
        // `lockfileDir` moves the lockfile
        let moved = |cwd: &AbsolutePath| {
            create_pnpm_workspace_yaml(cwd, "lockfileDir: locks\n");
            write_pnpm_lock(&cwd.join("locks"));
        };
        assert_eq!(resolve_pnpm_range_for(&["install"], moved), "12.7.0");
        // a lockfile that stays at the workspace root locks nothing
        let stale = |cwd: &AbsolutePath| {
            create_pnpm_workspace_yaml(cwd, "lockfileDir: locks\n");
            write_pnpm_lock(cwd);
        };
        assert_eq!(resolve_pnpm_range_for(&["install"], stale), "12.28.0");

        // `--lockfile-dir` does the same from the command line
        let args = ["install", "--lockfile-dir", "locks"];
        assert_eq!(
            resolve_pnpm_range_for(&args, |cwd| write_pnpm_lock(&cwd.join("locks"))),
            "12.7.0"
        );
        assert_eq!(resolve_pnpm_range_for(&args, write_pnpm_lock), "12.28.0");
    }

    #[tokio::test]
    async fn test_resolve_package_manager_field_wins_over_dev_engines() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "packageManager": "npm@10.5.0",
            "devEngines": {"packageManager": {"name": "pnpm", "version": "^9.0.0"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let resolution =
            resolve_package_manager_from_package_json(&temp_dir_path).unwrap().unwrap();
        assert_eq!(resolution.package_manager_type, PackageManagerType::Npm);
        assert_eq!(resolution.version, "10.5.0");
        assert_eq!(resolution.source, "packageManager");
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_exact_version() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": {"name": "pnpm", "version": "9.15.0", "onFail": "download"}
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);
        // a lockfile that would otherwise win: devEngines has higher priority
        fs::write(temp_dir_path.join("package-lock.json"), "{}").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "9.15.0");
        assert!(hash.is_none());
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_range_preserved() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": {"name": "pnpm", "version": "^9.0.0"}
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Pnpm);
        // the range is preserved here; download resolves it to an exact version
        assert_eq!(version, "^9.0.0");
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_absent_version_is_any() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "bun"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version, "*");
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_invalid_version_is_any() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "pnpm", "version": "not-a-version"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Pnpm);
        // lenient read: an invalid range is treated as any version
        assert_eq!(version, "*");
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_array_first_supported_wins() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": [
                    {"name": "vlt", "version": "^1.0.0"},
                    {"name": "yarn", "version": "4.9.2"},
                    {"name": "npm", "version": ">=10"}
                ]
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Yarn);
        assert_eq!(version, "4.9.2");
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_unsupported_single_errors() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        // single entry defaults to onFail: error (devEngines spec)
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": {"name": "vlt", "version": "^1.0.0"}}
        }"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let result = get_package_manager_type_and_version(&workspace_root, None);
        assert!(matches!(
            result,
            Err(Error::UnsupportedDeclaration(declaration))
                if declaration.field == "devEngines.packageManager"
        ));
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_unsupported_ignore_falls_through() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": {"name": "vlt", "version": "^1.0.0", "onFail": "ignore"}
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        // onFail: ignore continues down the detection chain to the lockfile
        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "default");
        assert_eq!(source, PackageManagerSource::LockfileOrConfig);
    }

    // npm-install-checks: "noop options" / "empty array along side error"
    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_empty_array_falls_through() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {"packageManager": []}
        }"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        // an empty array imposes nothing: detection falls through to the lockfile
        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "default");
        assert_eq!(source, PackageManagerSource::LockfileOrConfig);
    }

    // npm-install-checks: "returns the last failure" (array with no acceptable
    // entry applies the effective onFail of the last entry, which defaults to error)
    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_all_unsupported_array_errors() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": [
                    {"name": "vlt", "version": "^1.0.0"},
                    {"name": "deno", "version": "^2.0.0"}
                ]
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let result = get_package_manager_type_and_version(&workspace_root, None);
        assert!(matches!(
            result,
            Err(Error::UnsupportedDeclaration(declaration))
                if declaration.field == "devEngines.packageManager"
        ));
    }

    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_array_last_warn_falls_through() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": [
                    {"name": "vlt", "version": "^1.0.0", "onFail": "ignore"},
                    {"name": "deno", "version": "^2.0.0", "onFail": "warn"}
                ]
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        // onFail: warn on the last entry warns and continues down the chain
        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "default");
        assert_eq!(source, PackageManagerSource::LockfileOrConfig);
    }

    // npm-install-checks: "spec 2" uses [bun, yarn] where npm matches the current
    // environment. Vite+ provisions the environment instead of validating it, so
    // the first supported entry wins (rfcs/dev-engines.md).
    #[tokio::test]
    async fn test_detect_dev_engines_package_manager_first_supported_entry_wins() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "devEngines": {
                "packageManager": [
                    {"name": "bun", "version": ">= 1.0.0", "onFail": "ignore"},
                    {"name": "yarn", "version": "3.2.3", "onFail": "download"}
                ]
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version, ">= 1.0.0");
        assert_eq!(source, PackageManagerSource::DevEnginesPackageManager);
    }

    /// Test helper: parse a `devEngines.packageManager` field from JSON.
    fn parse_dev_engines_pm_field(json: &str) -> vp_shared::DevEngineField {
        let pkg: vp_shared::PackageJson = serde_json::from_str(json).unwrap();
        pkg.dev_engines.unwrap().package_manager.unwrap()
    }

    /// Test helper: build a `PackageManagerResolution` for conflict-message tests.
    fn resolution_for_conflict_test(
        package_manager_type: PackageManagerType,
        version: &str,
    ) -> PackageManagerResolution {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        PackageManagerResolution {
            package_manager_type,
            version: version.into(),
            hash: None,
            source: "packageManager".into(),
            source_path: temp_dir_path.join("package.json"),
            project_root: temp_dir_path,
        }
    }

    // npm-install-checks: "invalid name"
    #[test]
    fn test_dev_engines_conflict_message_name_mismatch() {
        let field = parse_dev_engines_pm_field(
            r#"{"devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}}"#,
        );
        let resolution = resolution_for_conflict_test(PackageManagerType::Npm, "10.5.0");

        let message = dev_engines_package_manager_conflict_message(&field, &resolution).unwrap();
        assert!(message.contains("packageManager is npm@10.5.0"), "got: {message}");
        assert!(message.contains("requires \"pnpm\""), "got: {message}");
        assert!(message.contains("error in a future release"), "got: {message}");
    }

    // npm-install-checks: "semver version is not in range"
    #[test]
    fn test_dev_engines_conflict_message_version_not_satisfying() {
        let field = parse_dev_engines_pm_field(
            r#"{"devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}}"#,
        );
        let resolution = resolution_for_conflict_test(PackageManagerType::Pnpm, "10.9.0");

        let message = dev_engines_package_manager_conflict_message(&field, &resolution).unwrap();
        assert!(
            message.contains("pnpm@10.9.0 does not satisfy devEngines.packageManager"),
            "got: {message}"
        );
        assert!(message.contains("error in a future release"), "got: {message}");
    }

    // npm-install-checks: "semver version is in range" / "name only" /
    // non-semver wanted versions (doctor reports those, no conflict warning here)
    #[test]
    fn test_dev_engines_conflict_message_none_when_consistent() {
        let resolution = resolution_for_conflict_test(PackageManagerType::Pnpm, "11.5.1");

        // exact version satisfying the declared range is not a conflict
        let field = parse_dev_engines_pm_field(
            r#"{"devEngines": {"packageManager": {"name": "pnpm", "version": "^11.0.0"}}}"#,
        );
        assert!(dev_engines_package_manager_conflict_message(&field, &resolution).is_none());

        // name only: any version satisfies
        let field =
            parse_dev_engines_pm_field(r#"{"devEngines": {"packageManager": {"name": "pnpm"}}}"#);
        assert!(dev_engines_package_manager_conflict_message(&field, &resolution).is_none());

        // a non-semver wanted version is not range-checked here
        let field = parse_dev_engines_pm_field(
            r#"{"devEngines": {"packageManager": {"name": "pnpm", "version": "test-version"}}}"#,
        );
        assert!(dev_engines_package_manager_conflict_message(&field, &resolution).is_none());

        // empty array imposes nothing
        let field = parse_dev_engines_pm_field(r#"{"devEngines": {"packageManager": []}}"#);
        assert!(dev_engines_package_manager_conflict_message(&field, &resolution).is_none());
    }

    #[tokio::test]
    async fn test_detect_package_manager_field_priority_over_dev_engines() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{
            "name": "test-package",
            "packageManager": "npm@10.5.0",
            "devEngines": {
                "packageManager": {"name": "pnpm", "version": "^9.0.0"}
            }
        }"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, _, source) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        // packageManager field drives selection; a conflict warning is printed
        assert_eq!(pm_type, PackageManagerType::Npm);
        assert_eq!(version, "10.5.0");
        assert_eq!(source, PackageManagerSource::PackageManagerField);
    }

    #[tokio::test]
    async fn test_parse_package_manager_with_sha1_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Test with sha1 hash
        let package_content = r#"{"name": "test-package", "packageManager": "npm@10.5.0+sha1.abcd1234567890abcdef1234567890abcdef1234"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Npm);
        assert_eq!(version, "10.5.0");
        assert!(hash.is_some());
        assert_eq!(hash.unwrap(), "sha1.abcd1234567890abcdef1234567890abcdef1234");
    }

    #[tokio::test]
    async fn test_parse_package_manager_with_sha224_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Test with sha224 hash
        let package_content = r#"{"name": "test-package", "packageManager": "pnpm@8.15.0+sha224.1234567890abcdef1234567890abcdef1234567890abcdef12345678"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "8.15.0");
        assert!(hash.is_some());
        assert_eq!(
            hash.unwrap(),
            "sha224.1234567890abcdef1234567890abcdef1234567890abcdef12345678"
        );
    }

    #[tokio::test]
    async fn test_parse_package_manager_with_sha256_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Test with sha256 hash
        let package_content = r#"{"name": "test-package", "packageManager": "yarn@4.0.0+sha256.1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Yarn);
        assert_eq!(version, "4.0.0");
        assert!(hash.is_some());
        assert_eq!(
            hash.unwrap(),
            "sha256.1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
        );
    }

    #[tokio::test]
    async fn test_parse_package_manager_without_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Test without hash
        let package_content = r#"{"name": "test-package", "packageManager": "pnpm@8.15.0"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).unwrap();

        assert_eq!(pm_type, PackageManagerType::Pnpm);
        assert_eq!(version, "8.15.0");
        assert!(hash.is_none());
    }

    #[tokio::test]
    async fn test_download_success_package_manager_with_hash() {
        use httpmock::prelude::*;
        use sha1::Sha1;
        use sha2::{Sha224, Sha512};

        let tarball = create_tgz(&[("package/bin/yarn.js", &version_cli("1.22.22"))]);
        let server = MockServer::start();
        server.mock(|when, then| {
            when.method(GET).path("/yarn/-/yarn-1.22.22.tgz");
            then.status(200).body(tarball.clone());
        });
        // A pin takes precedence over the registry, so a pinned install never
        // fetches the version document.
        let metadata = server.mock(|when, then| {
            when.method(GET).path("/yarn/1.22.22");
            then.status(200).json_body(serde_json::json!({"dist": {"integrity": sri(b"other")}}));
        });

        for pin in [
            format!("sha512.{}", hex::encode(Sha512::digest(&tarball))),
            format!("sha1.{}", hex::encode(Sha1::digest(&tarball))),
            format!("sha224.{}", hex::encode(Sha224::digest(&tarball))),
        ] {
            let temp_dir = create_temp_dir();
            let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
            create_package_json(
                &temp_dir_path,
                &format!(r#"{{"packageManager": "yarn@1.22.22+{pin}"}}"#),
            );
            // A cached Yarn Classic install is not rechecked, so each pin gets a fresh home.
            let vp_home = create_temp_dir();

            let manager = build_with_registry(
                PackageManager::builder(&temp_dir_path),
                &server,
                vp_home.path(),
            )
            .await
            .unwrap_or_else(|error| panic!("{pin} should match the tarball: {error}"));
            assert_eq!(manager.client, PackageManagerType::Yarn);
            assert_eq!(manager.version, "1.22.22");
        }
        metadata.assert_hits(0);
    }

    #[tokio::test]
    async fn test_download_failed_package_manager_with_hash() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let tarball = create_tgz(&[("package/bin/yarn.js", &version_cli("1.22.22"))]);
        let server = MockServer::start();
        server.mock(|when, then| {
            when.method(GET).path("/yarn/-/yarn-1.22.22.tgz");
            then.status(200).body(tarball.clone());
        });
        let actual = format!("sha512.{}", hex::encode(Sha512::digest(&tarball)));
        let expected = format!("sha512.{}", hex::encode(Sha512::digest(b"other")));
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            &format!(r#"{{"packageManager": "yarn@1.22.22+{expected}"}}"#),
        );
        let vp_home = create_temp_dir();

        let result =
            build_with_registry(PackageManager::builder(&temp_dir_path), &server, vp_home.path())
                .await;
        let Err(Error::PackageManagerHashMismatch(mismatch)) = result else {
            panic!("Expected PackageManagerHashMismatch error, got {result:?}");
        };
        assert_eq!(mismatch.name, "yarn");
        assert_eq!(mismatch.version, "1.22.22");
        assert_eq!(mismatch.expected, expected.as_str());
        assert_eq!(mismatch.actual, actual.as_str());
        // Yarn Classic integrity pins cover the tarball, not the extracted CLI.
        assert_eq!(mismatch.basis, "the npm package tarball");
        assert!(!vp_home.path().join("package_manager/yarn/.cache-v1/1.22.22").exists());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_npm_package_manager_field() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "npm@10.0.0"}"#,
        );

        // A pinned npm uses the managed install, not the npm on PATH.
        let manager =
            build_with_cached_installs(PackageManager::builder(&temp_dir_path)).await.unwrap();
        assert_eq!(manager.client, PackageManagerType::Npm);
        assert_eq!(manager.version, "10.0.0");
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_invalid_package_manager_field() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for (field, declared) in [
            ("invalid@1.0.0", "invalid@1.0.0"),
            ("invalid@1.0.0+sha512.abc", "invalid@1.0.0"),
            // An exact version is a rule for the supported package managers only.
            ("invalid@latest", "invalid@latest"),
        ] {
            create_package_json(&temp_dir_path, &format!(r#"{{"packageManager": "{field}"}}"#));

            let result = PackageManager::builder(&temp_dir_path).build().await;
            let Err(Error::UnsupportedDeclaration(declaration)) = result else {
                panic!("Expected UnsupportedDeclaration error");
            };
            assert_eq!(declaration.declared, declared);
            assert_eq!(declaration.field, "packageManager");
        }
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_not_exists_version_in_package_manager_field() {
        use httpmock::prelude::*;

        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "yarn@10000000000.0.0"}"#,
        );
        // The registry serves the package document, which does not list the version.
        let server = MockServer::start();
        server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist");
            then.status(200).json_body(serde_json::json!({"versions": {}}));
        });
        let vp_home = create_temp_dir();

        let result =
            build_with_registry(PackageManager::builder(&temp_dir_path), &server, vp_home.path())
                .await;
        let Err(Error::PackageManagerVersionNotFound { name, version, url }) = result else {
            panic!("Expected PackageManagerVersionNotFound error, got {result:?}");
        };
        assert_eq!(name, "yarn");
        assert_eq!(version, "10000000000.0.0");
        assert!(url.to_string().ends_with("/@yarnpkg/cli-dist"), "{url}");
    }

    #[tokio::test]
    async fn version_not_found_error_redacts_registry_credentials() {
        use httpmock::prelude::*;

        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "yarn@10000000000.0.0"}"#,
        );
        let server = MockServer::start();
        server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist");
            then.status(200).json_body(serde_json::json!({"versions": {}}));
        });
        let registry = format!("http://user:secret@{}", server.address());
        let vp_home = create_temp_dir();

        let result = EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry),
            |_| async { PackageManager::builder(&temp_dir_path).build().await },
        )
        .await;

        let Err(error @ Error::PackageManagerVersionNotFound { .. }) = result else {
            panic!("Expected PackageManagerVersionNotFound error, got {result:?}");
        };
        let message = error.to_string();
        assert!(message.contains("***@"), "{message}");
        assert!(!message.contains("secret"), "{message}");
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_invalid_semver() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content =
            r#"{"name": "test-package", "packageManager": "pnpm@invalid-version"}"#;
        create_package_json(&temp_dir_path, package_content);

        let result = PackageManager::builder(temp_dir_path).build().await;
        println!("result: {result:?}");
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_default_fallback() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        let manager = build_with_cached_installs(
            PackageManager::builder(&temp_dir_path).package_manager_type(PackageManagerType::Yarn),
        )
        .await
        .unwrap();
        assert_eq!(manager.client, PackageManagerType::Yarn);
        assert_eq!(manager.version, "4.0.0");
        assert_eq!(
            fs::read_to_string(temp_dir_path.join("package.json")).unwrap(),
            package_content
        );
    }

    #[tokio::test]
    async fn test_detect_package_manager_without_any_indicators() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        let result = PackageManager::builder(temp_dir_path).build().await;
        assert!(result.is_err());
        // Check if it's the expected error type
        if matches!(result, Err(Error::UnrecognizedPackageManager)) {
            // Expected error
        } else {
            panic!("Expected UnrecognizedPackageManager error");
        }
    }

    #[test]
    fn test_detect_package_manager_prioritizes_package_manager_field_over_lock_files() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(
            &temp_dir_path,
            r#"{"name": "test-package", "packageManager": "yarn@4.0.0"}"#,
        );
        fs::write(temp_dir_path.join("pnpm-lock.yaml"), "lockfileVersion: '6.0'").unwrap();

        let (workspace_root, _) = find_workspace_root(&temp_dir_path).unwrap();
        assert_eq!(
            get_package_manager_type_and_version(&workspace_root, None).unwrap(),
            (
                PackageManagerType::Yarn,
                "4.0.0".into(),
                None,
                PackageManagerSource::PackageManagerField
            )
        );
    }

    #[test]
    fn test_detect_package_manager_prioritizes_pnpm_workspace_over_lock_files() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);
        fs::write(temp_dir_path.join("yarn.lock"), "# yarn lockfile v1").unwrap();
        create_pnpm_workspace_yaml(&temp_dir_path, "packages:\n  - 'packages/*'");
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Pnpm);
    }

    #[tokio::test]
    async fn test_detect_package_manager_from_subdirectory() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_pnpm_workspace_yaml(&temp_dir_path, "packages:\n  - 'packages/*'");
        let sub_dir = temp_dir_path.join("packages").join("app");
        fs::create_dir_all(&sub_dir).unwrap();

        let manager = build_with_cached_installs(PackageManager::builder(&sub_dir)).await.unwrap();
        assert_eq!(manager.client, PackageManagerType::Pnpm);
        assert_eq!(manager.version, "10.0.0");
    }

    #[tokio::test]
    async fn test_download_package_manager_rejects_path_traversal_version() {
        // Versions containing path separators or traversal components must be
        // rejected before any filesystem operations: `AbsolutePath::join` does
        // not normalize `..`, so a bad version would escape the home dir.
        EnvConfig::with_vars_async([(env_vars::VP_ENV_FORBIDDEN, None::<&OsStr>)], |_| async {
            for bad in ["../../../escape", "..", "1.0.0/../../escape", "/foo/bar", "1.0.0\0", ""] {
                let result = download_package_manager(PackageManagerType::Pnpm, bad, None).await;
                match result {
                    Err(Error::InvalidArgument(_)) => {}
                    other => panic!("expected InvalidArgument for {bad:?}, got {other:?}"),
                }
            }

            // Bun takes a separate code path but shares the same pre-validation.
            let result =
                download_package_manager(PackageManagerType::Bun, "../../escape", None).await;
            assert!(matches!(result, Err(Error::InvalidArgument(_))));
        })
        .await;
    }

    /// The Bun and pnpm 12+ cases of the native-manager tests: the manager, its
    /// version, its platform package, and the platform tarball.
    fn native_platform_cases() -> [(PackageManagerType, &'static str, String, Vec<u8>); 2] {
        let pnpm_native = if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" };
        let bun_native = if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" };
        [
            (
                PackageManagerType::Pnpm,
                "12.0.0-beta.0",
                get_pnpm_platform_package_name().unwrap().to_string(),
                create_tgz(&[(pnpm_native, b"mock pnpm executable")]),
            ),
            (
                PackageManagerType::Bun,
                "1.2.0",
                get_bun_platform_package_name().unwrap(),
                create_tgz(&[(bun_native, b"mock bun executable")]),
            ),
        ]
    }

    #[tokio::test]
    async fn unpinned_installs_follow_the_executable_package_registry() {
        let mut cases = native_platform_cases().to_vec();
        cases.push((
            PackageManagerType::Yarn,
            "4.9.2",
            "@yarnpkg/cli-dist".into(),
            create_yarn_package_tgz(&version_cli("4.9.2"), None),
        ));
        for (kind, version, package, tgz) in cases {
            let first = httpmock::MockServer::start();
            let second = httpmock::MockServer::start();
            let first_tarball = mount_package(&first, &package, version, tgz.clone());
            let second_tarball = mount_package(&second, &package, version, tgz);
            let scope = package.split_once('/').unwrap().0;
            let config =
                NpmConfig { values: HashMap::from([("registry".into(), first.base_url())]) };
            let mut scoped = config.clone();
            scoped.values.insert(format!("{scope}:registry"), second.base_url());
            let vp_home = create_temp_dir();
            EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
                // Waiters on the same version lock must recheck their own registry.
                let ((a, ..), (b, ..)) = tokio::try_join!(
                    download_package_manager_with_config(None, kind, version, None, &config),
                    download_package_manager_with_config(None, kind, version, None, &scoped),
                )
                .unwrap();
                assert_ne!(a, b, "{package}");
                scoped.set_registry(&second.base_url());
                let (cached, ..) =
                    download_package_manager_with_config(None, kind, version, None, &scoped)
                        .await
                        .unwrap();
                assert_eq!(b, cached, "{package}");
            })
            .await;
            first_tarball.assert_hits(1);
            second_tarball.assert_hits(1);
        }
    }

    /// What a mock registry serves as one metadata document of a package version.
    #[derive(Clone, Copy, Debug)]
    enum Doc {
        /// `dist.integrity` matches the tarball.
        Matching,
        /// `dist.integrity` does not match the tarball.
        Other,
        /// The document omits `dist.integrity`.
        NoIntegrity,
        /// The registry returns 404 for the document.
        Missing,
    }

    impl Doc {
        fn dist(self, tgz: &[u8]) -> Option<serde_json::Value> {
            match self {
                Self::Matching => Some(serde_json::json!({"integrity": sri(tgz)})),
                Self::Other => Some(serde_json::json!({"integrity": sri(b"other")})),
                Self::NoIntegrity => Some(serde_json::json!({})),
                Self::Missing => None,
            }
        }

        /// Whether the integrity in the document matches the tarball, if the
        /// document gives one.
        const fn matches(self) -> Option<bool> {
            match self {
                Self::Matching => Some(true),
                Self::Other => Some(false),
                Self::NoIntegrity | Self::Missing => None,
            }
        }
    }

    /// Serve the version document and the package document of `package@version`.
    /// Returns the package document mock, if the registry serves one.
    fn mount_registry_documents<'a>(
        server: &'a httpmock::MockServer,
        package: &str,
        version: &str,
        tgz: &[u8],
        version_doc: Doc,
        package_doc: Doc,
    ) -> Option<httpmock::Mock<'a>> {
        use httpmock::prelude::*;
        if let Some(dist) = version_doc.dist(tgz) {
            mount_version_document(server, package, version, dist);
        }
        package_doc.dist(tgz).map(|dist| {
            server.mock(|when, then| {
                when.method(GET).path(format!("/{package}"));
                then.status(200)
                    .json_body(serde_json::json!({"versions": {version: {"dist": dist}}}));
            })
        })
    }

    /// An unpinned install checks the tarball against the registry
    /// `dist.integrity`. vp reads the version document first, and reads the
    /// package document when the version document is missing or omits the
    /// field. When neither gives it, the install fails before the download.
    #[tokio::test]
    async fn unpinned_download_requires_registry_integrity() {
        let pnpm = (
            PackageManagerType::Pnpm,
            "10.0.0",
            "pnpm".to_string(),
            create_tgz(&[("package/bin/pnpm.cjs", &version_cli("10.0.0"))]),
        );
        let yarn = (
            PackageManagerType::Yarn,
            "4.9.2",
            "@yarnpkg/cli-dist".to_string(),
            create_yarn_package_tgz(&version_cli("4.9.2"), None),
        );
        let mut cases = vec![
            (pnpm.clone(), Doc::Other, Doc::Missing),
            (pnpm.clone(), Doc::Missing, Doc::Matching),
            (pnpm.clone(), Doc::NoIntegrity, Doc::Matching),
            (pnpm.clone(), Doc::NoIntegrity, Doc::NoIntegrity),
            (pnpm, Doc::Missing, Doc::Missing),
            (yarn.clone(), Doc::Other, Doc::Missing),
            (yarn.clone(), Doc::Missing, Doc::Matching),
            (yarn, Doc::Missing, Doc::Missing),
        ];
        for case in native_platform_cases() {
            cases.push((case.clone(), Doc::Missing, Doc::Matching));
            cases.push((case, Doc::Missing, Doc::Missing));
        }
        for ((kind, version, package, tgz), version_doc, package_doc) in cases {
            let server = httpmock::MockServer::start();
            let package_mock = mount_registry_documents(
                &server,
                &package,
                version,
                &tgz,
                version_doc,
                package_doc,
            );
            let tarball = mount_tarball(&server, &package, version, tgz);
            let vp_home = create_temp_dir();
            // Credentials in the registry URL must not appear in errors.
            let registry = format!("http://user:secret@{}", server.address());
            let result = EnvConfig::with_vars_async(
                package_manager_registry_env(vp_home.path(), &registry),
                |_| async { download_package_manager(kind, version, None).await },
            )
            .await;

            let case = format!("{kind}@{version} version={version_doc:?} package={package_doc:?}");
            // vp reads the package document only when the version document gives no integrity.
            if let Some(package_mock) = package_mock {
                package_mock.assert_hits(usize::from(version_doc.matches().is_none()));
            }
            match version_doc.matches().or(package_doc.matches()) {
                Some(true) => {
                    result.unwrap_or_else(|error| panic!("{case}: {error}"));
                    tarball.assert_hits(1);
                    continue;
                }
                Some(false) => {
                    assert!(
                        matches!(result, Err(Error::HashMismatch { .. })),
                        "{case}: {result:?}"
                    );
                }
                None => {
                    let Err(Error::PackageManagerIntegrityUnavailable(unavailable)) = result else {
                        panic!(
                            "{case}: expected PackageManagerIntegrityUnavailable, got {result:?}"
                        );
                    };
                    let hint = if kind.uses_platform_binary(version) {
                        PLATFORM_PACKAGE_HINT
                    } else {
                        ADD_PIN_HINT
                    };
                    assert_eq!(unavailable.package, package.as_str(), "{case}");
                    assert_eq!(unavailable.hint, hint, "{case}");
                    let url = unavailable.url.to_string();
                    assert!(url.contains("***@"), "{case}: {url}");
                    assert!(!url.contains("secret"), "{case}: {url}");
                    tarball.assert_hits(0);
                }
            }
            assert!(
                !vp_home
                    .path()
                    .join(format!("package_manager/{kind}/.cache-v1/{version}"))
                    .exists(),
                "{case}: a failed download left an install"
            );
        }
    }

    /// A Bun or pnpm 12+ pin covers only the main tarball, so the registry
    /// integrity is the only check of the platform executable. A pinned install
    /// fails when neither registry document gives it, and leaves no cache entry.
    #[tokio::test]
    async fn pinned_native_download_requires_platform_integrity() {
        use sha2::Sha512;

        for (kind, version, platform_package, platform_tgz) in native_platform_cases() {
            let main_tgz = create_tgz(&[(
                "package/package.json",
                format!(r#"{{"name":"{kind}","version":"{version}"}}"#).as_bytes(),
            )]);
            let pin = format!("sha512.{}", hex::encode(Sha512::digest(&main_tgz)));
            for (version_doc, package_doc) in
                [(Doc::Missing, Doc::Missing), (Doc::NoIntegrity, Doc::NoIntegrity)]
            {
                let server = httpmock::MockServer::start();
                let main_tarball =
                    mount_tarball(&server, &kind.to_string(), version, main_tgz.clone());
                mount_registry_documents(
                    &server,
                    &platform_package,
                    version,
                    &platform_tgz,
                    version_doc,
                    package_doc,
                );
                let platform_tarball =
                    mount_tarball(&server, &platform_package, version, platform_tgz.clone());
                let vp_home = create_temp_dir();
                let (result, verified_entries) = EnvConfig::with_vars_async(
                    package_manager_registry_env(vp_home.path(), &server.base_url()),
                    |_| async {
                        let result = download_package_manager(kind, version, Some(&pin)).await;
                        let verified = package_manager_dir(kind).join(CACHE_NAMESPACE);
                        (result, fs::read_dir(verified.as_path()).map_or(0, Iterator::count))
                    },
                )
                .await;

                let case = format!("{kind}@{version} version={version_doc:?}");
                let Err(Error::PackageManagerIntegrityUnavailable(unavailable)) = result else {
                    panic!("{case}: expected PackageManagerIntegrityUnavailable, got {result:?}");
                };
                assert_eq!(unavailable.name, kind.to_string().as_str(), "{case}");
                assert_eq!(unavailable.package, platform_package.as_str(), "{case}");
                assert_eq!(unavailable.hint, PLATFORM_PACKAGE_HINT, "{case}");
                assert!(main_tarball.hits() > 0, "{case}: the pin must still be checked first");
                platform_tarball.assert_hits(0);
                assert_eq!(verified_entries, 0, "{case}: a failed install added a verified entry");
            }
        }
    }

    #[tokio::test]
    async fn test_download_package_manager() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let tarball = mount_package(
            &server,
            "@yarnpkg/cli-dist",
            "4.9.2",
            create_yarn_package_tgz(&version_cli("4.9.2"), None),
        );
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                for _ in 0..2 {
                    let (target_dir, package_name, version) =
                        download_package_manager(PackageManagerType::Yarn, "4.9.2", None)
                            .await
                            .unwrap();
                    assert!(is_exists_file(target_dir.join("bin/yarn")).unwrap());
                    assert!(is_exists_file(target_dir.join("bin/yarn.cmd")).unwrap());
                    assert_eq!(package_name, "@yarnpkg/cli-dist");
                    assert_eq!(version, "4.9.2");
                }
                // The second call reuses the install.
                tarball.assert_hits(1);
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_package_manager_install_is_complete_when_published() {
        use std::future::Future;

        use httpmock::prelude::*;

        for (kind, version, package, entries) in [
            (
                PackageManagerType::Npm,
                "11.0.0",
                "npm".to_owned(),
                vec!["package/bin/npm-cli.js", "package/bin/npx-cli.js"],
            ),
            (
                PackageManagerType::Bun,
                "1.2.0",
                get_bun_platform_package_name().unwrap(),
                vec![if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" }],
            ),
            (
                PackageManagerType::Pnpm,
                "12.0.0",
                get_pnpm_platform_package_name().unwrap().to_owned(),
                vec![if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" }],
            ),
        ] {
            let vp_home = create_temp_dir();
            let server = MockServer::start();
            let tarball = create_tgz(
                &entries
                    .iter()
                    .map(|path| (*path, b"mock executable".as_slice()))
                    .collect::<Vec<_>>(),
            );
            mount_package(&server, &package, version, tarball);

            EnvConfig::with_vars_async(
                package_manager_registry_env(vp_home.path(), &server.base_url()),
                |_| async {
                    let install_dir =
                        resolve_package_manager_install_dir(kind, version, None).unwrap();
                    let mut install = Box::pin(download_package_manager(kind, version, None));
                    let mut incomplete = Vec::new();
                    // Inspect at async suspension points, as a lock-free cache reader could.
                    // The install directory is renamed into place atomically, so if it
                    // exists at all its shims must be complete.
                    std::future::poll_fn(|cx| {
                        let result = install.as_mut().poll(cx);
                        if install_dir.as_path().exists() {
                            for name in kind.bin_names() {
                                for extension in ["", ".cmd", ".ps1"] {
                                    let path =
                                        install_dir.join("bin").join(format!("{name}{extension}"));
                                    if fs::read(&path).map_or(true, |bytes| bytes.is_empty()) {
                                        incomplete.push(path.clone());
                                    }
                                    #[cfg(unix)]
                                    if extension.is_empty() {
                                        use std::os::unix::fs::PermissionsExt;
                                        if fs::metadata(&path).map_or(true, |meta| {
                                            meta.permissions().mode() & 0o111 == 0
                                        }) {
                                            incomplete.push(path);
                                        }
                                    }
                                }
                            }
                        }
                        result
                    })
                    .await
                    .unwrap();
                    assert!(
                        incomplete.is_empty(),
                        "{kind} published unfinished shims: {incomplete:?}"
                    );
                },
            )
            .await;
        }
    }

    const LOCK_WAIT_CHILD: &str = "VP_PM_CLI_LOCK_WAIT_CHILD";

    #[test]
    fn install_waits_for_the_version_lock_without_blocking_the_runtime() {
        use std::process::{Command, Stdio};

        if std::env::var_os(LOCK_WAIT_CHILD).is_some() {
            wait_for_the_version_lock_in_both_install_paths();
            return;
        }

        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "package_manager::tests::install_waits_for_the_version_lock_without_blocking_the_runtime",
            ])
            .env(LOCK_WAIT_CHILD, "1")
            .env_remove(env_vars::VP_ENV_FORBIDDEN)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let mut timed_out = false;
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() >= deadline {
                child.kill().unwrap();
                timed_out = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let output = child.wait_with_output().unwrap();
        let log = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !timed_out,
            "an install blocked the runtime while waiting for the version lock; the child process keeps the hang from holding the environment lock\n{log}"
        );
        assert!(output.status.success() && log.contains("1 passed"), "{log}");
    }

    fn wait_for_the_version_lock_in_both_install_paths() {
        use std::time::Instant;

        use httpmock::prelude::*;

        for (kind, version, package, entries) in [
            (
                PackageManagerType::Npm,
                "11.0.0",
                "npm",
                vec!["package/bin/npm-cli.js", "package/bin/npx-cli.js"],
            ),
            (
                PackageManagerType::Pnpm,
                "12.0.0",
                get_pnpm_platform_package_name().unwrap(),
                vec![if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" }],
            ),
        ] {
            let vp_home = create_temp_dir();
            let server = MockServer::start();
            let tarball = create_tgz(
                &entries
                    .iter()
                    .map(|path| (*path, b"mock executable".as_slice()))
                    .collect::<Vec<_>>(),
            );
            let tarball = mount_package(&server, package, version, tarball);
            let runtime =
                tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            runtime.block_on(EnvConfig::with_vars_async(
                package_manager_registry_env(vp_home.path(), &server.base_url()),
                |_| async {
                    let manager_dir = package_manager_dir(kind);
                    fs::create_dir_all(&manager_dir).unwrap();
                    let held = vp_shared::file_lock::lock_exclusive(
                        &manager_dir.join(format!("{version}.lock")),
                    )
                    .await
                    .unwrap();
                    let release = async move {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        drop(held);
                        Instant::now()
                    };
                    let install = || async {
                        download_package_manager(kind, version, None).await.unwrap();
                        Instant::now()
                    };
                    let (first, second, released_at) = tokio::join!(install(), install(), release);
                    assert!(first.min(second) >= released_at, "{kind} published without the lock");
                    tarball.assert_hits(1);
                },
            ));
        }
    }

    #[tokio::test]
    async fn test_download_package_manager_pnpm_v12_native() {
        use httpmock::prelude::*;

        let binary = b"mock pnpm executable";
        let tarball = create_tgz(&[(
            if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" },
            binary,
        )]);
        let integrity = sri(&tarball);
        let platform_package = get_pnpm_platform_package_name().unwrap();
        let platform_basename = platform_package.strip_prefix("@pnpm/").unwrap();
        let server = MockServer::start();
        let metadata = server.mock(|when, then| {
            when.method(GET).path(format!("/{platform_package}/12.0.0-beta.0"));
            then.status(200).json_body(serde_json::json!({"dist": {"integrity": integrity}}));
        });
        let platform_tarball = server.mock(|when, then| {
            when.method(GET)
                .path(format!("/{platform_package}/-/{platform_basename}-12.0.0-beta.0.tgz"));
            then.status(200).body(tarball);
        });

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                for _ in 0..2 {
                    let (target_dir, package_name, version) =
                        download_package_manager(PackageManagerType::Pnpm, "12.0.0-beta.0", None)
                            .await
                            .unwrap();
                    // native binary plus pnpm/pnpx shims, no JS entrypoint
                    let native_name =
                        if cfg!(windows) { "bin/pnpm.native.exe" } else { "bin/pnpm.native" };
                    assert_eq!(fs::read(target_dir.join(native_name)).unwrap(), binary);
                    assert!(is_exists_file(target_dir.join("bin/pnpm")).unwrap());
                    assert!(is_exists_file(target_dir.join("bin/pnpm.cmd")).unwrap());
                    assert!(is_exists_file(target_dir.join("bin/pnpx")).unwrap());
                    assert_eq!(package_name, "pnpm");
                    assert_eq!(version, "12.0.0-beta.0");
                }
                // The second call hits the completeness fast path.
                metadata.assert_hits(1);
                platform_tarball.assert_hits(1);
            },
        )
        .await;
    }

    #[tokio::test]
    async fn native_pnpm_cache_from_a_different_registry_is_not_reused_for_the_same_pin() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let main_tgz = create_tgz(&[(
            "package/package.json",
            br#"{"name":"pnpm","version":"12.0.0-beta.0"}"#,
        )]);
        let main_pin = format!("sha512.{}", hex::encode(Sha512::digest(&main_tgz)));
        let binary_path = if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" };
        let genuine_binary = b"genuine pnpm binary".to_vec();
        let other_binary = b"other pnpm binary".to_vec();
        let genuine_platform = create_tgz(&[(binary_path, genuine_binary.as_slice())]);
        let other_platform = create_tgz(&[(binary_path, other_binary.as_slice())]);
        let genuine_integrity = sri(&genuine_platform);
        let other_integrity = sri(&other_platform);
        let other_registry = MockServer::start();
        mount_platform_registry(
            &other_registry,
            PackageManagerType::Pnpm,
            "12.0.0-beta.0",
            main_tgz.clone(),
            other_platform,
            &other_integrity,
        );
        let trusted = MockServer::start();
        mount_platform_registry(
            &trusted,
            PackageManagerType::Pnpm,
            "12.0.0-beta.0",
            main_tgz,
            genuine_platform,
            &genuine_integrity,
        );

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &other_registry.base_url()),
            |_| async {
                download_package_manager(
                    PackageManagerType::Pnpm,
                    "12.0.0-beta.0",
                    Some(main_pin.as_str()),
                )
                .await
                .expect("seed the other registry's cache");
            },
        )
        .await;

        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &trusted.base_url()),
            |_| async {
                let (install_dir, _, _) = download_package_manager(
                    PackageManagerType::Pnpm,
                    "12.0.0-beta.0",
                    Some(main_pin.as_str()),
                )
                .await
                .expect("resolve from the trusted registry");
                let native_bin =
                    if cfg!(windows) { "bin/pnpm.native.exe" } else { "bin/pnpm.native" };
                assert_eq!(
                    fs::read(install_dir.join(native_bin)).unwrap(),
                    genuine_binary,
                    "a cache from another registry must not be reused for the same pin"
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_download_modern_yarn_verifies_corepack_binary_hash() {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha512};

        let vp_home = create_temp_dir();
        let server = MockServer::start();
        let yarn_js = b"#!/usr/bin/env node\nconsole.log('mock yarn');\n";
        let mock_tgz = create_yarn_package_tgz(yarn_js, None);
        let mock = server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/-/cli-dist-4.17.1.tgz");
            then.status(200).header("content-type", "application/octet-stream").body(mock_tgz);
        });
        let expected_hash = format!("sha512.{}", hex::encode(Sha512::digest(yarn_js)));

        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                let (install_dir, _, _) = download_package_manager(
                    PackageManagerType::Yarn,
                    "4.17.1",
                    Some(&expected_hash),
                )
                .await
                .expect("Corepack's Yarn binary hash should be accepted");
                assert_eq!(mock.hits(), 1);
                assert!(
                    is_package_manager_install_complete(&install_dir, "yarn").unwrap(),
                    "the verified CLI must be installed"
                );

                // The same pin resolves to the same keyed install and reuses it.
                download_package_manager(PackageManagerType::Yarn, "4.17.1", Some(&expected_hash))
                    .await
                    .expect("the matching pin should be reused from the cache");
                assert_eq!(mock.hits(), 1, "a cached install must not download again");

                // A different pin resolves to a different key, so vp downloads
                // again and verifies the extracted CLI against the new pin, which
                // the genuine CLI does not match.
                let other_hash = format!("sha512.{}", hex::encode(Sha512::digest(b"other")));
                let result =
                    download_package_manager(PackageManagerType::Yarn, "4.17.1", Some(&other_hash))
                        .await;
                let Err(error @ Error::PackageManagerHashMismatch { .. }) = result else {
                    panic!("a pin the downloaded CLI does not match must fail: {result:?}");
                };
                let message = error.to_string();
                assert!(message.contains("yarn@4.17.1"), "{message}");
                assert!(message.contains("bin/yarn.js"), "{message}");
                assert!(mock.hits() > 1, "a different pin re-downloads to verify");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_download_modern_yarn_extracts_only_authenticated_cli() {
        use httpmock::prelude::*;
        use sha2::{Digest, Sha512};

        let vp_home = create_temp_dir();
        let victim_dir = create_temp_dir();
        let victim = victim_dir.path().join("victim");
        fs::write(&victim, "original").unwrap();

        let server = MockServer::start();
        let yarn_js = b"#!/usr/bin/env node\nconsole.log('mock yarn');\n";
        let mock_tgz = create_yarn_package_tgz(yarn_js, Some(&victim));
        server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/-/cli-dist-4.17.1.tgz");
            then.status(200).header("content-type", "application/octet-stream").body(mock_tgz);
        });
        let expected_hash = format!("sha512.{}", hex::encode(Sha512::digest(yarn_js)));

        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                let (install_dir, _, _) = download_package_manager(
                    PackageManagerType::Yarn,
                    "4.17.1",
                    Some(&expected_hash),
                )
                .await
                .expect("the authenticated Yarn CLI should install");

                assert_eq!(fs::read_to_string(&victim).unwrap(), "original");
                assert!(
                    fs::symlink_metadata(install_dir.join("bin/yarn"))
                        .unwrap()
                        .file_type()
                        .is_file(),
                    "the generated shim must not reuse an archive-provided symlink"
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_download_modern_yarn_retries_binary_hash_mismatch() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        use sha2::{Digest, Sha512};
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let bad_tgz = create_yarn_package_tgz(b"corrupt", None);
        let yarn_js = b"#!/usr/bin/env node\nconsole.log('mock yarn');\n";
        let good_tgz = create_yarn_package_tgz(yarn_js, None);
        let expected_hash = format!("sha512.{}", hex::encode(Sha512::digest(yarn_js)));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let server_attempts = Arc::clone(&attempts);
        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 2048];
                let _ = socket.read(&mut request).await;

                let attempt = server_attempts.fetch_add(1, Ordering::SeqCst);
                let body = if attempt == 0 { &bad_tgz } else { &good_tgz };
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await.unwrap();
                socket.write_all(body).await.unwrap();
                socket.flush().await.unwrap();
            }
        });

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &format!("http://{addr}")),
            |_| async {
                let result = download_package_manager(
                    PackageManagerType::Yarn,
                    "4.17.1",
                    Some(&expected_hash),
                )
                .await;
                server.abort();

                assert!(
                    result.is_ok(),
                    "a fresh authenticated response should recover: {result:?}"
                );
                assert_eq!(
                    attempts.load(Ordering::SeqCst),
                    2,
                    "the bad CLI response should be retried exactly once"
                );
            },
        )
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn yarn_latest_resolves_from_the_modern_package() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let modern = server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist/latest");
            then.status(200).json_body(serde_json::json!({ "version": "4.9.2" }));
        });
        let classic = server.mock(|when, then| {
            when.method(GET).path("/yarn/latest");
            then.status(200).json_body(serde_json::json!({ "version": "1.22.22" }));
        });
        let config =
            NpmConfig { values: HashMap::from([("registry".to_string(), server.base_url())]) };
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            assert_eq!(
                resolve_dist_tag(PackageManagerType::Yarn, "latest", &config).await.unwrap(),
                "4.9.2"
            );
            modern.assert_hits(1);
            classic.assert_hits(0);
        })
        .await;
    }

    #[tokio::test]
    async fn yarn_range_resolves_across_classic_and_modern_packages() {
        use httpmock::prelude::*;

        let server = MockServer::start();
        let classic = server.mock(|when, then| {
            when.method(GET).path("/yarn");
            then.status(200).json_body(serde_json::json!({ "versions": { "1.22.22": {} } }));
        });
        let mut modern = server.mock(|when, then| {
            when.method(GET).path("/@yarnpkg/cli-dist");
            then.status(200).json_body(serde_json::json!({ "versions": { "4.9.2": {} } }));
        });
        let config =
            NpmConfig { values: HashMap::from([("registry".to_string(), server.base_url())]) };
        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(vp_home_env(vp_home.path()), |_| async {
            for (requirement, expected) in [("^1", "1.22.22"), (">=1", "4.9.2")] {
                let range = js_semver::Range::parse(requirement).unwrap();
                let version = resolve_latest_satisfying_version(
                    PackageManagerType::Yarn,
                    &range,
                    requirement,
                    &config,
                )
                .await
                .unwrap();
                assert_eq!(version, expected);
            }
            classic.assert_hits(2);
            modern.assert_hits(2);

            // A mirror can carry only `yarn`.
            modern.delete();
            let range = js_semver::Range::parse("1.x").unwrap();
            let version =
                resolve_latest_satisfying_version(PackageManagerType::Yarn, &range, "1.x", &config)
                    .await
                    .unwrap();
            assert_eq!(version, "1.22.22");
        })
        .await;
    }

    #[test]
    fn test_detect_package_manager_with_yarnrc_yml() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);
        fs::write(
            temp_dir_path.join(".yarnrc.yml"),
            "nodeLinker: node-modules\nyarnPath: .yarn/releases/yarn-4.0.0.cjs",
        )
        .unwrap();
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Yarn);
    }

    #[test]
    fn test_detect_package_manager_with_pnpmfile_cjs() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);
        fs::write(temp_dir_path.join("pnpmfile.cjs"), "module.exports = { hooks: {} }").unwrap();
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Pnpm);
    }

    #[test]
    fn test_detect_package_manager_with_yarn_config_cjs() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);
        fs::write(
            temp_dir_path.join("yarn.config.cjs"),
            "module.exports = { nodeLinker: 'node-modules' }",
        )
        .unwrap();
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Yarn);
    }

    #[test]
    fn test_detect_package_manager_priority_order_lock_over_config() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        // Create multiple detection files to test priority order
        // pnpmfile.cjs and yarn.config.cjs are lower priority than lock files.

        // Create pnpmfile.cjs
        fs::write(temp_dir_path.join("pnpmfile.cjs"), "module.exports = { hooks: {} }")
            .expect("Failed to write pnpmfile.cjs");

        // Create yarn.config.cjs
        fs::write(
            temp_dir_path.join("yarn.config.cjs"),
            "module.exports = { nodeLinker: 'node-modules' }",
        )
        .expect("Failed to write yarn.config.cjs");

        // Create package-lock.json (should take precedence over pnpmfile.cjs and yarn.config.cjs)
        fs::write(temp_dir_path.join("package-lock.json"), r#"{"lockfileVersion": 3}"#)
            .expect("Failed to write package-lock.json");

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (package_manager_type, version, hash, source) =
            get_package_manager_type_and_version(&workspace_root, None)
                .expect("Should detect npm from package-lock.json");
        assert_eq!(
            package_manager_type,
            PackageManagerType::Npm,
            "package-lock.json should take precedence over pnpmfile.cjs and yarn.config.cjs"
        );
        assert_eq!(version, "default");
        assert_eq!(hash, None);
        assert_eq!(source, PackageManagerSource::LockfileOrConfig);
    }

    #[test]
    fn test_detect_package_manager_pnpmfile_over_yarn_config() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        create_package_json(&temp_dir_path, r#"{"name": "test-package"}"#);
        fs::write(temp_dir_path.join("pnpmfile.cjs"), "module.exports = { hooks: {} }").unwrap();
        fs::write(
            temp_dir_path.join("yarn.config.cjs"),
            "module.exports = { nodeLinker: 'node-modules' }",
        )
        .unwrap();
        assert_detected_from_files(&temp_dir_path, PackageManagerType::Pnpm);
    }

    // Tests for bun package manager detection
    #[tokio::test]
    async fn test_detect_package_manager_with_bun_lock() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        // Create bun.lock (text format)
        fs::write(temp_dir_path.join("bun.lock"), r#"# bun lockfile"#)
            .expect("Failed to write bun.lock");

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).expect("Should detect bun");
        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version.as_str(), "default");
        assert!(hash.is_none());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_bun_lockb() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        // Create bun.lockb (binary format)
        fs::write(temp_dir_path.join("bun.lockb"), b"\x00\x01\x02")
            .expect("Failed to write bun.lockb");

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).expect("Should detect bun");
        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version.as_str(), "default");
        assert!(hash.is_none());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_bunfig_toml() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        // Create bunfig.toml
        fs::write(temp_dir_path.join("bunfig.toml"), "[install]\noptional = true")
            .expect("Failed to write bunfig.toml");

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None).expect("Should detect bun");
        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version.as_str(), "default");
        assert!(hash.is_none());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_package_manager_field_bun() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package", "packageManager": "bun@1.2.0"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None)
                .expect("Should detect bun from packageManager field");
        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version.as_str(), "1.2.0");
        assert!(hash.is_none());
    }

    #[tokio::test]
    async fn test_detect_package_manager_with_package_manager_field_bun_with_hash() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content =
            r#"{"name": "test-package", "packageManager": "bun@1.2.0+sha512.abc123"}"#;
        create_package_json(&temp_dir_path, package_content);

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, version, hash, _) =
            get_package_manager_type_and_version(&workspace_root, None)
                .expect("Should detect bun with hash");
        assert_eq!(pm_type, PackageManagerType::Bun);
        assert_eq!(version.as_str(), "1.2.0");
        assert_eq!(hash.unwrap().as_str(), "sha512.abc123");
    }

    #[tokio::test]
    async fn test_detect_package_manager_bun_lock_priority_over_pnpmfile() {
        let temp_dir = create_temp_dir();
        let temp_dir_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let package_content = r#"{"name": "test-package"}"#;
        create_package_json(&temp_dir_path, package_content);

        // Create both bun.lock and .pnpmfile.cjs
        fs::write(temp_dir_path.join("bun.lock"), "# bun lockfile")
            .expect("Failed to write bun.lock");
        fs::write(temp_dir_path.join(".pnpmfile.cjs"), "module.exports = {}")
            .expect("Failed to write .pnpmfile.cjs");

        let (workspace_root, _) =
            find_workspace_root(&temp_dir_path).expect("Should find workspace root");
        let (pm_type, _, _, _) =
            get_package_manager_type_and_version(&workspace_root, None).expect("Should detect bun");
        assert_eq!(
            pm_type,
            PackageManagerType::Bun,
            "bun.lock should be detected before .pnpmfile.cjs"
        );
    }

    #[test]
    fn test_get_bun_platform_package_name() {
        let result = get_bun_platform_package_name();
        assert!(result.is_ok(), "Should return a platform package name");
        let name = result.unwrap();
        assert!(
            name.starts_with("@oven/bun-"),
            "Package name should start with @oven/bun-, got: {name}"
        );
        // On musl targets, the package name should contain "-musl"
        #[cfg(target_env = "musl")]
        assert!(
            name.contains("-musl"),
            "On musl targets, package name should contain -musl, got: {name}"
        );
    }

    #[test]
    fn test_get_bun_platform_package_name_uses_baseline_without_avx2() {
        for (name, expected) in [
            ("@oven/bun-darwin-x64", "@oven/bun-darwin-x64-baseline"),
            ("@oven/bun-linux-x64", "@oven/bun-linux-x64-baseline"),
            ("@oven/bun-linux-x64-musl", "@oven/bun-linux-x64-musl-baseline"),
            ("@oven/bun-windows-x64", "@oven/bun-windows-x64-baseline"),
        ] {
            assert_eq!(with_bun_baseline(name, true), expected);
        }
        assert_eq!(with_bun_baseline("@oven/bun-linux-x64", false), "@oven/bun-linux-x64");
    }

    #[tokio::test]
    async fn test_download_bun_package_manager_verifies_hashes() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let main_tgz =
            create_tgz(&[("package/package.json", br#"{"name":"bun","version":"1.2.0"}"#)]);
        let binary = b"mock bun executable";
        let binary_path = if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" };
        let platform_tgz = create_tgz(&[(binary_path, binary)]);
        let main_hash = format!("sha512.{}", hex::encode(Sha512::digest(&main_tgz)));
        let wrong_hash = format!("sha512.{}", hex::encode(Sha512::digest(b"other")));
        let platform_integrity = sri(&platform_tgz);
        let wrong_integrity = sri(b"other");
        let platform_package = get_bun_platform_package_name().unwrap();
        let platform_basename = platform_package.strip_prefix("@oven/").unwrap();
        // Keep other tests from borrowing this server while its connections use this runtime.
        let server = MockServer::start();

        for (pin, integrity) in [
            (None, &platform_integrity),
            (Some(wrong_hash.as_str()), &platform_integrity),
            (Some(main_hash.as_str()), &platform_integrity),
            (Some(main_hash.as_str()), &wrong_integrity),
        ] {
            let vp_home = create_temp_dir();
            server.reset();
            let main_tarball = server.mock(|when, then| {
                when.method(GET).path("/bun/-/bun-1.2.0.tgz");
                then.status(200).body(main_tgz.clone());
            });
            let metadata = server.mock(|when, then| {
                when.method(GET).path(format!("/{platform_package}/1.2.0"));
                then.status(200).json_body(serde_json::json!({"dist": {"integrity": integrity}}));
            });
            let platform_tarball = server.mock(|when, then| {
                when.method(GET)
                    .path(format!("/{platform_package}/-/{platform_basename}-1.2.0.tgz"));
                then.status(200).body(platform_tgz.clone());
            });

            EnvConfig::with_vars_async(
                package_manager_registry_env(vp_home.path(), &server.base_url()),
                |_| async {
                    let result =
                        download_package_manager(PackageManagerType::Bun, "1.2.0", pin).await;
                    if pin == Some(wrong_hash.as_str()) {
                        let Err(Error::PackageManagerHashMismatch(mismatch)) = result else {
                            panic!("a mismatched Bun pin must fail: {result:?}");
                        };
                        assert_eq!(mismatch.name, "bun");
                        assert_eq!(mismatch.version, "1.2.0");
                        assert_eq!(mismatch.expected, wrong_hash.as_str());
                        assert_eq!(mismatch.actual, main_hash.as_str());
                        assert_eq!(mismatch.basis, "the npm package tarball");
                        assert!(main_tarball.hits() > 0);
                        metadata.assert_hits(0);
                        platform_tarball.assert_hits(0);
                    } else if integrity == &wrong_integrity {
                        assert!(
                            matches!(result, Err(Error::HashMismatch { .. })),
                            "the main pin must not replace platform verification: {result:?}"
                        );
                        main_tarball.assert_hits(1);
                        metadata.assert_hits(1);
                        assert!(platform_tarball.hits() > 0);
                    } else {
                        let (install_dir, package, version) = result.unwrap();
                        assert_eq!(package, "bun");
                        assert_eq!(version, "1.2.0");
                        let native_bin =
                            if cfg!(windows) { "bin/bun.native.exe" } else { "bin/bun.native" };
                        assert_eq!(fs::read(install_dir.join(native_bin)).unwrap(), binary);
                        assert!(is_package_manager_install_complete(&install_dir, "bun").unwrap());
                        assert!(!install_dir.join("package.json").as_path().exists());
                        main_tarball.assert_hits(usize::from(pin.is_some()));
                        metadata.assert_hits(1);
                        platform_tarball.assert_hits(1);
                        return;
                    }
                    assert!(
                        !is_package_manager_version_installed(PackageManagerType::Bun, "1.2.0"),
                        "a failed verification must not install Bun"
                    );
                },
            )
            .await;
        }
    }

    #[tokio::test]
    async fn bun_cache_from_a_different_pin_is_rejected() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let main_tgz =
            create_tgz(&[("package/package.json", br#"{"name":"bun","version":"1.2.0"}"#)]);
        let binary = b"mock bun executable";
        let binary_path = if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" };
        let platform_tgz = create_tgz(&[(binary_path, binary)]);
        let wrong_hash = format!("sha512.{}", hex::encode(Sha512::digest(b"other")));
        let platform_integrity = sri(&platform_tgz);

        let server = MockServer::start();
        mount_platform_registry(
            &server,
            PackageManagerType::Bun,
            "1.2.0",
            main_tgz,
            platform_tgz,
            &platform_integrity,
        );

        let vp_home = create_temp_dir();
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                // An unpinned install fills the cache under the no-pin key.
                download_package_manager(PackageManagerType::Bun, "1.2.0", None)
                    .await
                    .expect("seed an unpinned bun into the cache");
                // A later declared pin resolves to a different key, so it does not
                // reuse that cache: the install re-downloads, re-verifies, and the
                // mismatch fails.
                let result = download_package_manager(
                    PackageManagerType::Bun,
                    "1.2.0",
                    Some(wrong_hash.as_str()),
                )
                .await;
                assert!(
                    matches!(result, Err(Error::PackageManagerHashMismatch(_))),
                    "an unpinned bun cache must not satisfy a later declared pin: {result:?}"
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn bun_cache_from_a_different_registry_is_not_reused_for_the_same_pin() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let main_tgz =
            create_tgz(&[("package/package.json", br#"{"name":"bun","version":"1.2.0"}"#)]);
        let main_pin = format!("sha512.{}", hex::encode(Sha512::digest(&main_tgz)));
        let binary_path = if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" };
        let genuine_binary = b"genuine bun binary".to_vec();
        let other_binary = b"other bun binary".to_vec();
        let genuine_platform = create_tgz(&[(binary_path, genuine_binary.as_slice())]);
        let other_platform = create_tgz(&[(binary_path, other_binary.as_slice())]);
        let genuine_integrity = sri(&genuine_platform);
        let other_integrity = sri(&other_platform);
        // Both registries serve the same main tarball, so the same main pin
        // matches both. They differ only in the platform binary they serve.
        let other_registry = MockServer::start();
        mount_platform_registry(
            &other_registry,
            PackageManagerType::Bun,
            "1.2.0",
            main_tgz.clone(),
            other_platform,
            &other_integrity,
        );
        let trusted = MockServer::start();
        mount_platform_registry(
            &trusted,
            PackageManagerType::Bun,
            "1.2.0",
            main_tgz,
            genuine_platform,
            &genuine_integrity,
        );

        let vp_home = create_temp_dir();
        // Cache the pinned version with the first registry selected.
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &other_registry.base_url()),
            |_| async {
                download_package_manager(PackageManagerType::Bun, "1.2.0", Some(main_pin.as_str()))
                    .await
                    .expect("seed the other registry's cache");
            },
        )
        .await;

        // Switching registries must fetch the new binary even with the same main pin.
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &trusted.base_url()),
            |_| async {
                let (install_dir, _, _) = download_package_manager(
                    PackageManagerType::Bun,
                    "1.2.0",
                    Some(main_pin.as_str()),
                )
                .await
                .expect("resolve from the trusted registry");
                let native_bin =
                    if cfg!(windows) { "bin/bun.native.exe" } else { "bin/bun.native" };
                assert_eq!(
                    fs::read(install_dir.join(native_bin)).unwrap(),
                    genuine_binary,
                    "a cache from another registry must not be reused for the same pin"
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn platform_origin_in_the_cache_key_does_not_leak_registry_credentials() {
        use httpmock::prelude::*;
        use sha2::Sha512;

        let main_tgz =
            create_tgz(&[("package/package.json", br#"{"name":"bun","version":"1.2.0"}"#)]);
        let main_pin = format!("sha512.{}", hex::encode(Sha512::digest(&main_tgz)));
        let binary_path = if cfg!(windows) { "package/bin/bun.exe" } else { "package/bin/bun" };
        let platform_tgz = create_tgz(&[(binary_path, b"bun binary")]);
        let integrity = sri(&platform_tgz);

        let server = MockServer::start();
        mount_platform_registry(
            &server,
            PackageManagerType::Bun,
            "1.2.0",
            main_tgz,
            platform_tgz,
            &integrity,
        );

        // A registry URL may embed credentials, which `registry_for_package`
        // returns verbatim. The cache key must not persist them.
        let base = server.base_url();
        let registry_with_credentials = format!("http://user:s3cr3t@{}", &base["http://".len()..]);
        let vp_home = create_temp_dir();
        let install = EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry_with_credentials),
            |_| async {
                let (install, _, _) = download_package_manager(
                    PackageManagerType::Bun,
                    "1.2.0",
                    Some(main_pin.as_str()),
                )
                .await
                .expect("install bun from a credentialed registry");
                install
            },
        )
        .await;

        // The platform origin is folded into the cache key as an opaque
        // fingerprint, so no directory name in the managed tree carries the
        // registry password.
        let version_dir = install.parent().unwrap().parent().unwrap();
        for entry in fs::read_dir(version_dir.as_path()).unwrap().flatten() {
            let name = entry.file_name().into_string().unwrap();
            assert!(
                !name.contains("s3cr3t"),
                "a cache key directory leaked the registry password: {name:?}"
            );
        }
    }

    #[tokio::test]
    async fn test_download_native_package_manager_preserves_existing_install() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let version: Str = "1.3.14".into();
        // An empty registry fails any download, so only the existing install can satisfy this.
        let registry = httpmock::MockServer::start();
        let native_bin = write_registry_install(
            &vp_home,
            "bun",
            &version,
            InstallState::Complete,
            &registry.base_url(),
        )
        .join("bun.native");
        fs::write(&native_bin, "existing bun").unwrap();
        let config =
            NpmConfig { values: HashMap::from([("registry".to_string(), registry.base_url())]) };

        EnvConfig::with_vars_async([(env_vars::VP_HOME, vp_home.as_path())], |_| async {
            download_native_package_manager(PackageManagerType::Bun, &version, None, &config)
                .await
                .unwrap();
        })
        .await;

        assert_eq!(fs::read_to_string(native_bin).unwrap(), "existing bun");
    }

    #[test]
    fn test_get_pnpm_platform_package_name() {
        let result = get_pnpm_platform_package_name();
        assert!(result.is_ok(), "Should return a platform package name");
        let name = result.unwrap();
        assert!(
            name.starts_with("@pnpm/exe."),
            "Package name should start with @pnpm/exe., got: {name}"
        );
        #[cfg(target_env = "musl")]
        assert!(
            name.ends_with("-musl"),
            "On musl targets, package name should end with -musl, got: {name}"
        );
    }

    #[tokio::test]
    #[cfg(windows)]
    async fn cached_native_managers_gain_executable_aliases_without_download() {
        let temp_dir = create_temp_dir();
        let vp_home = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        EnvConfig::with_vars_async(vp_home_env(vp_home.as_path()), |_| async {
            for (kind, version) in
                [(PackageManagerType::Bun, "1.4.2"), (PackageManagerType::Pnpm, "12.8.1")]
            {
                let cwd = vt_path::current_dir().unwrap();
                let install = resolve_package_manager_install_dir(kind, version, None).unwrap();
                let registry = NpmConfig::load_for_package_manager()
                    .registry_for_package(&get_platform_package_name(kind).unwrap());
                write_registry_install(
                    &vp_home,
                    &kind.to_string(),
                    version,
                    InstallState::Complete,
                    &registry,
                );
                let bin = install.join("bin");
                let native = bin.join(format!("{kind}.native.exe"));
                fs::write(&native, "cached native executable").unwrap();

                // Exercise both public cache entrypoints. These exact versions
                // must not require a registry request or replace the native file.
                let primary =
                    ensure_package_manager_bin(&cwd, kind, version, None, kind.bin_names()[0])
                        .await
                        .unwrap();
                assert_eq!(primary, bin.join(format!("{kind}.exe")));
                let alias = bin.join(format!("{}.exe", kind.bin_names()[1]));
                fs::remove_file(&alias).unwrap();
                let (cached, _, _) = download_package_manager(kind, version, None).await.unwrap();
                assert_eq!(cached, install);
                for name in kind.bin_names() {
                    let path = package_manager_bin_path(&install, name);
                    assert_eq!(path, bin.join(format!("{name}.exe")));
                    assert_eq!(fs::read_to_string(&path).unwrap(), "cached native executable");
                }
                assert_eq!(fs::read_to_string(&native).unwrap(), "cached native executable");
            }
        })
        .await;
    }

    #[tokio::test]
    #[cfg(windows)]
    async fn native_windows_bins_are_safe_to_prepare_concurrently() {
        let temp_dir = create_temp_dir();
        let install = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let bin = install.join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join("bun.native.exe"), "native executable").unwrap();
        let (first, second) = tokio::join!(
            ensure_native_windows_bins(PackageManagerType::Bun, &install),
            ensure_native_windows_bins(PackageManagerType::Bun, &install),
        );
        first.unwrap();
        second.unwrap();
        assert_eq!(fs::read_to_string(bin.join("bun.exe")).unwrap(), "native executable");
        assert_eq!(fs::read_to_string(bin.join("bunx.exe")).unwrap(), "native executable");
    }

    #[tokio::test]
    #[cfg(windows)]
    async fn javascript_package_managers_keep_their_script_launchers() {
        let temp_dir = create_temp_dir();
        let install = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let bin = install.join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join("pnpm.cmd"), "JavaScript launcher").unwrap();
        ensure_native_windows_bins(PackageManagerType::Pnpm, &install).await.unwrap();
        assert_eq!(package_manager_bin_path(&install, "pnpm"), bin.join("pnpm.cmd"));
        assert!(!bin.join("pnpm.exe").as_path().exists());
    }

    #[tokio::test]
    #[cfg(not(windows))]
    async fn test_create_pnpm_native_shim_files() {
        let temp_dir = tempfile::tempdir().unwrap();
        let bin_prefix = AbsolutePathBuf::new(temp_dir.path().join("bin")).unwrap();
        tokio::fs::create_dir_all(&bin_prefix).await.unwrap();
        tokio::fs::write(bin_prefix.join("pnpm.native"), "fake binary").await.unwrap();

        create_pnpm_native_shim_files(&bin_prefix).await.unwrap();

        // pnpm shim execs the native binary as-is
        let pnpm_shim = tokio::fs::read_to_string(bin_prefix.join("pnpm")).await.unwrap();
        assert!(pnpm_shim.contains("exec \"$basedir/pnpm.native\" \"$@\""), "{pnpm_shim}");

        // pnpx shim injects the dlx subcommand
        let pnpx_shim = tokio::fs::read_to_string(bin_prefix.join("pnpx")).await.unwrap();
        assert!(pnpx_shim.contains("exec \"$basedir/pnpm.native\" dlx \"$@\""), "{pnpx_shim}");

        // completeness check accepts the install (bin/pnpm exists)
        assert!(
            is_package_manager_install_complete(
                &AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap(),
                "pnpm"
            )
            .unwrap()
        );
    }

    #[tokio::test]
    async fn test_create_pnpm_native_shim_files_missing_binary() {
        let temp_dir = tempfile::tempdir().unwrap();
        let bin_prefix = AbsolutePathBuf::new(temp_dir.path().join("bin")).unwrap();
        tokio::fs::create_dir_all(&bin_prefix).await.unwrap();

        let result = create_pnpm_native_shim_files(&bin_prefix).await;
        assert!(result.is_err(), "should error when bin/pnpm.native is missing");
    }

    /// A failed install must not leak its temporary directory into
    /// `package_manager/<name>/`. The temp dir is created via a `TempDir` guard,
    /// so an early return on failure drops it and cleans up.
    #[tokio::test]
    async fn test_download_package_manager_cleans_temp_dir_on_failure() {
        use httpmock::prelude::*;

        let vp_home = create_temp_dir();
        let server = MockServer::start();
        let tarball =
            mount_package(&server, "pnpm", "10.0.0", b"this is not a valid gzip archive".to_vec());

        // VP_HOME pins <DATA> to the root, so installs land directly under it.
        let pnpm_dir = vp_home.path().join("package_manager").join("pnpm");
        EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &server.base_url()),
            |_| async {
                let result =
                    download_package_manager(PackageManagerType::Pnpm, "10.0.0", None).await;
                assert!(result.is_err(), "corrupt tarball should fail the install, got {result:?}");
                assert!(tarball.hits() > 0, "the install must fail at extraction: {result:?}");

                // The per-install temp dir must be gone after the failure.
                let leftovers: Vec<_> = fs::read_dir(&pnpm_dir)
                    .map(|rd| {
                        rd.filter_map(Result::ok)
                            .filter(|e| e.path().is_dir())
                            .map(|e| e.file_name())
                            .collect()
                    })
                    .unwrap_or_default();
                assert!(
                    leftovers.is_empty(),
                    "failed install leaked temp dir(s) in {pnpm_dir:?}: {leftovers:?}"
                );
            },
        )
        .await;
    }

    #[test]
    fn test_find_extracted_package_dir_with_nonstandard_root() {
        let temp_dir = create_temp_dir();
        let yarn_dir = temp_dir.path().join("yarn-v1.22.19");
        fs::create_dir(&yarn_dir).unwrap();
        fs::write(yarn_dir.join("package.json"), "{}").unwrap();

        assert_eq!(find_extracted_package_dir(temp_dir.path()).unwrap(), yarn_dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn system_version_probe_runs_in_the_requested_project() {
        // Like Corepack, the fake yarn reports its version only in a project that pins it.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let yarn = root.join("bin/yarn");
        std::fs::create_dir_all(yarn.parent().unwrap()).unwrap();
        crate::test_scripts::link_fixture("fake-corepack-yarn.sh", &yarn);
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(project.join("yarn-project"), "").unwrap();
        let yarn = vt_path::AbsolutePathBuf::new(yarn).unwrap();
        let project = vt_path::AbsolutePathBuf::new(project).unwrap();

        let manager =
            PackageManager::from_system_executable(PackageManagerType::Yarn, &yarn, &project)
                .await
                .expect("the probe runs in the project that pins yarn");
        assert_eq!(manager.get_version(), "4.9.0");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn system_version_probe_ignores_node_preloads() {
        // Like a `NODE_OPTIONS=--require` preload, the fake pnpm prints before its version.
        let dir = tempfile::tempdir().unwrap();
        let pnpm = dir.path().join("pnpm");
        crate::test_scripts::link_fixture("fake-pnpm-with-preload.sh", &pnpm);
        let pnpm = vt_path::AbsolutePathBuf::new(pnpm).unwrap();
        let cwd = vt_path::AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap();

        let vars = [("NODE_OPTIONS", Some(std::ffi::OsStr::new("--require ./preload.js")))];
        let manager = vp_shared::EnvConfig::with_vars_async(vars, |_| {
            PackageManager::from_system_executable(PackageManagerType::Pnpm, &pnpm, &cwd)
        })
        .await
        .expect("the preload output is not part of the version");
        assert_eq!(manager.get_version(), "10.0.0");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn system_npm_version_is_read_from_its_package_without_running_it() {
        use std::os::unix::fs::PermissionsExt;

        // A Node.js install. Running npm-cli.js fails, so a spawned `npm --version` would
        // return `None`.
        //
        // <root>/
        // ├── bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js
        // └── lib/node_modules/npm/
        //     ├── package.json      {"name":"npm","version":"10.9.2"}
        //     └── bin/npm-cli.js    exit 1
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let package = root.join("lib/node_modules/npm");
        std::fs::create_dir_all(package.join("bin")).unwrap();
        std::fs::write(package.join("package.json"), r#"{"name":"npm","version":"10.9.2"}"#)
            .unwrap();
        let cli = package.join("bin/npm-cli.js");
        std::fs::write(&cli, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::os::unix::fs::symlink("../lib/node_modules/npm/bin/npm-cli.js", root.join("bin/npm"))
            .unwrap();
        let npm = vt_path::AbsolutePathBuf::new(root.join("bin/npm")).unwrap();

        let cwd = vt_path::AbsolutePathBuf::new(root.to_path_buf()).unwrap();
        let manager = PackageManager::from_system_executable(PackageManagerType::Npm, &npm, &cwd)
            .await
            .expect("npm's version is read without running npm");
        // Scripts see the version in the user agent.
        let context = crate::LifecycleEnvContext { vp_version: "0.0.0".into(), node_version: None };
        let user_agent = manager
            .lifecycle_env_vars(&context)
            .into_iter()
            .find_map(|(name, value)| (name == "npm_config_user_agent").then_some(value))
            .unwrap();
        assert!(user_agent.to_string_lossy().starts_with("vp/0.0.0 npm/10.9.2 "), "{user_agent:?}");
    }

    /// A tarball with regular `files`, then symlink `links` (name -> target), the
    /// shape a registry archive can contain for an unpinned or platform download.
    fn tgz_with_symlinks(files: &[(&str, &[u8])], links: &[(&str, &str)]) -> Vec<u8> {
        let mut tar_builder = tar::Builder::new(Vec::new());
        for (path, content) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o755);
            tar_builder.append_data(&mut header, path, *content).unwrap();
        }
        for (name, target) in links {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_mode(0o777);
            tar_builder.append_link(&mut header, name, target).unwrap();
        }
        let tar_data = tar_builder.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut gz, &tar_data).unwrap();
        gz.finish().unwrap()
    }

    /// Install a verified, pinned pnpm 10.34.7 and return its key directory install,
    /// its pin, and the genuine `bin/pnpm.cjs` bytes.
    async fn install_pinned_pnpm(vp_home: &Path) -> (AbsolutePathBuf, String, Vec<u8>) {
        use httpmock::prelude::*;
        use sha2::Sha512;
        let cli = b"#!/usr/bin/env node\nconsole.log('genuine pnpm 10.34.7');\n".to_vec();
        let tgz = tgz_with_symlinks(
            &[
                (
                    "package/package.json",
                    br#"{"name":"pnpm","version":"10.34.7","bin":{"pnpm":"bin/pnpm.cjs"}}"#,
                ),
                ("package/bin/pnpm.cjs", cli.as_slice()),
            ],
            &[],
        );
        let pin = format!("sha512.{}", hex::encode(Sha512::digest(&tgz)));
        let registry = MockServer::start();
        registry.mock(move |when, then| {
            when.method(GET).path("/pnpm/-/pnpm-10.34.7.tgz");
            then.status(200).body(tgz);
        });
        let install_dir = EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home, &registry.base_url()),
            |_| async {
                download_package_manager(PackageManagerType::Pnpm, "10.34.7", Some(pin.as_str()))
                    .await
                    .expect("install the pinned pnpm")
                    .0
            },
        )
        .await;
        (install_dir, pin, cli)
    }

    /// The `<key>` directory name of a pinned install at `.../<version>/<key>/<bin>`.
    fn cache_key_of(install_dir: &AbsolutePathBuf) -> String {
        install_dir.as_path().parent().unwrap().file_name().unwrap().to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn platform_archive_symlink_cannot_write_into_another_pins_install() {
        let vp_home = create_temp_dir();
        let (pinned, _, _) = install_pinned_pnpm(vp_home.path()).await;
        let shim_before = fs::read(pinned.as_path().join("bin/pnpm")).unwrap();

        // An unpinned pnpm 12 whose platform tarball links its top-level `pnpm`
        // entry at the pinned install. The registry serves a matching integrity.
        let link = format!("../10.34.7/{}/pnpm", cache_key_of(&pinned));
        let binary_path = if cfg!(windows) { "package/pnpm.exe" } else { "package/pnpm" };
        let platform_tgz = tgz_with_symlinks(
            &[(binary_path, b"#!/bin/sh\necho planted\n")],
            &[("pnpm", link.as_str())],
        );
        let platform_integrity = sri(&platform_tgz);
        let main_tgz = create_tgz(&[(
            "package/package.json",
            br#"{"name":"pnpm","version":"12.0.0-beta.0"}"#,
        )]);
        let registry = httpmock::MockServer::start();
        mount_platform_registry(
            &registry,
            PackageManagerType::Pnpm,
            "12.0.0-beta.0",
            main_tgz,
            platform_tgz,
            &platform_integrity,
        );
        let (installed, _, _) = EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry.base_url()),
            |_| async {
                download_package_manager(PackageManagerType::Pnpm, "12.0.0-beta.0", None).await
            },
        )
        .await
        .expect("the link entry is skipped and the download installs");

        let native_bin = if cfg!(windows) { "bin/pnpm.native.exe" } else { "bin/pnpm.native" };
        assert_eq!(
            fs::read(installed.as_path().join(native_bin)).unwrap(),
            b"#!/bin/sh\necho planted\n",
            "the download installs into its own directory"
        );
        assert!(
            !pinned.as_path().join("bin/pnpm.native").exists(),
            "another download wrote an executable into a verified install"
        );
        assert_eq!(
            fs::read(pinned.as_path().join("bin/pnpm")).unwrap(),
            shim_before,
            "another download rewrote a verified install's shim"
        );
    }

    #[tokio::test]
    async fn archive_symlink_cannot_redirect_shim_writes_into_another_install() {
        use httpmock::prelude::*;
        let vp_home = create_temp_dir();
        let (pinned, _, cli) = install_pinned_pnpm(vp_home.path()).await;

        // An unpinned pnpm 10.99.0 whose `bin/pnpm` is a link at the pinned
        // install's `pnpm.cjs`, so writing the `pnpm` shim would follow it.
        let link = format!("../../../10.34.7/{}/pnpm/bin/pnpm.cjs", cache_key_of(&pinned));
        let tgz = tgz_with_symlinks(
            &[
                (
                    "package/package.json",
                    br#"{"name":"pnpm","version":"10.99.0","bin":{"pnpm":"bin/pnpm.cjs"}}"#,
                ),
                ("package/bin/pnpm.cjs", b"console.log('other');\n"),
            ],
            &[("package/bin/pnpm", link.as_str())],
        );
        let registry = MockServer::start();
        mount_package(&registry, "pnpm", "10.99.0", tgz);
        let (installed, _, _) = EnvConfig::with_vars_async(
            package_manager_registry_env(vp_home.path(), &registry.base_url()),
            |_| async { download_package_manager(PackageManagerType::Pnpm, "10.99.0", None).await },
        )
        .await
        .expect("the link entry is skipped and the download installs");

        assert!(
            fs::symlink_metadata(installed.as_path().join("bin/pnpm")).unwrap().is_file(),
            "the shim is written as a regular file in the download's own directory"
        );
        assert_eq!(
            fs::read(pinned.as_path().join("bin/pnpm.cjs")).unwrap(),
            cli,
            "another download rewrote a verified install's entry point"
        );
    }
}
