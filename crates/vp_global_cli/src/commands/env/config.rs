//! Configuration and version resolution for the env command.
//!
//! This module provides:
//! - Directory helpers over `EnvConfig::dirs`
//! - Version resolution with priority order
//! - Config file management

use vp_js_runtime::{
    NodeProvider, NodeVersionEntry, ProjectNodeVersion, select_project_node_version,
};
use vp_pm_cli::PackageManagerType;
pub use vp_pm_cli::{Config, ShimMode, VpxDownload, get_config_path, load_config, save_config};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use crate::{error::Error, shim::system_node};

/// Version resolution result
#[derive(Debug)]
pub struct VersionResolution {
    /// The resolved version string (e.g., "20.18.0")
    pub version: String,
    /// The project version requirement before resolving it to an exact version.
    pub project_version_spec: Option<String>,
    /// The index used for the project selector, if any. Doctor checks other
    /// declarations against these same releases, even after an offline fallback.
    pub(super) project_index: Option<Vec<NodeVersionEntry>>,
    /// The source of the version (e.g., ".node-version", "engines.node", "default")
    pub source: String,
    /// Path to the source file (if applicable)
    pub source_path: Option<AbsolutePathBuf>,
    /// Project root directory (if version came from a project file)
    pub project_root: Option<AbsolutePathBuf>,
    /// Whether the original version spec was a range (e.g., "20", "^20.0.0", "lts/*")
    /// Range versions should use time-based cache expiry instead of mtime-only validation
    pub is_range: bool,
}

/// Get the bin directory path (`<BIN>`).
pub fn get_bin_dir() -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.bin.clone())
}

/// Get the packages directory path (`<DATA>/packages`).
pub fn get_packages_dir() -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.data.join("packages"))
}

/// Get the node_modules directory path for a package.
///
/// npm uses different layouts on Unix vs Windows:
/// - Unix: `<prefix>/lib/node_modules/<package>`
/// - Windows: `<prefix>/node_modules/<package>`
///
/// This function probes both paths and returns the one that exists,
/// falling back to the platform default if neither exists.
pub fn get_node_modules_dir(prefix: &AbsolutePath, package_name: &str) -> AbsolutePathBuf {
    // Try Unix layout first (lib/node_modules)
    let unix_path = prefix.join("lib").join("node_modules").join(package_name);
    if unix_path.as_path().exists() {
        return unix_path;
    }

    // Try Windows layout (node_modules)
    let win_path = prefix.join("node_modules").join(package_name);
    if win_path.as_path().exists() {
        return win_path;
    }

    // Neither exists - return platform default (for pre-creation checks)
    #[cfg(windows)]
    {
        win_path
    }
    #[cfg(not(windows))]
    {
        unix_path
    }
}

/// Returns the package that npm linked this global command for, and the file of the
/// package that the command launches.
pub(crate) fn npm_command_target(
    command: &std::path::Path,
) -> Option<(String, std::path::PathBuf)> {
    #[cfg(windows)]
    let (node_modules, file) = {
        let shim =
            (command.extension()? == "cmd").then(|| std::fs::read_to_string(command))?.ok()?;
        let (file, _) = shim.split_once(r"\node_modules\")?.1.split_once('"')?;
        ("node_modules", file.replace('\\', "/"))
    };
    #[cfg(not(windows))]
    let (node_modules, file) = {
        let link = std::fs::read_link(command).ok()?;
        let file = link.to_str()?.strip_prefix("../lib/node_modules/")?;
        ("../lib/node_modules", file.to_owned())
    };
    let (end, _) = file.match_indices('/').nth(usize::from(file.starts_with('@')))?;
    let path = command.parent()?.join(node_modules).join(&file);
    Some((file[..end].to_owned(), path))
}

/// Environment variable for per-shell session Node.js version override.
/// Set by `vp env use` command.
pub const VERSION_ENV_VAR: &str = vp_shared::env_vars::VP_NODE_VERSION;

/// Environment variable selecting the package manager for vp commands.
pub const PACKAGE_MANAGER_ENV_VAR: &str = vp_shared::env_vars::VP_PACKAGE_MANAGER;

/// Session version file name, written by `vp env use` so shims work without the shell eval wrapper.
pub const SESSION_VERSION_FILE: &str = ".session-node-version";

/// Get the path to the session version file (`<STATE>/.session-node-version`).
pub fn get_session_version_path() -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.state.join(SESSION_VERSION_FILE))
}

pub fn get_session_package_manager_path(
    kind: PackageManagerType,
) -> Result<AbsolutePathBuf, Error> {
    Ok(vp_shared::EnvConfig::get().dirs.state.join(format!(".session-{kind}-version")))
}

/// Read the session version file. Returns `None` if the file is missing or empty.
pub async fn read_session_version() -> Option<String> {
    let path = get_session_version_path().ok()?;
    let content = tokio::fs::read_to_string(&path).await.ok()?;
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

/// The session version from `VP_NODE_VERSION` or the session file, as written.
pub(super) async fn read_session_override() -> Option<String> {
    let environment = vp_shared::EnvConfig::get().node_version.clone();
    current_override(read_session_version().await, environment)
}

/// The value of a session variable, or of its session file if the variable is blank.
pub(super) fn current_override(
    session: Option<String>,
    environment: Option<String>,
) -> Option<String> {
    environment.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()).or(session)
}

pub async fn read_session_package_manager(kind: PackageManagerType) -> Option<String> {
    let path = get_session_package_manager_path(kind).ok()?;
    let content = tokio::fs::read_to_string(path).await.ok()?;
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

/// Read the session version file synchronously. Returns `None` if the file is missing or empty.
pub fn read_session_version_sync() -> Option<String> {
    let path = get_session_version_path().ok()?;
    let content = std::fs::read_to_string(path.as_path()).ok()?;
    let trimmed = content.trim().to_string();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

/// Write the resolved version to the session version file.
pub async fn write_session_version(version: &str) -> Result<(), Error> {
    let path = get_session_version_path()?;
    // Ensure parent directory exists
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(&path, version).await?;
    Ok(())
}

pub async fn write_session_package_manager(
    kind: PackageManagerType,
    version: &str,
) -> Result<(), Error> {
    let path = get_session_package_manager_path(kind)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::write(path, version).await?;
    Ok(())
}

/// Delete the session version file. Ignores "not found" errors.
pub async fn delete_session_version() -> Result<(), Error> {
    let path = get_session_version_path()?;
    match tokio::fs::remove_file(&path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub async fn delete_session_package_manager(kind: PackageManagerType) -> Result<(), Error> {
    let path = get_session_package_manager_path(kind)?;
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Resolve Node.js version for a directory.
///
/// Resolution order:
/// 0. `VP_NODE_VERSION` env var (session override from `vp env use`)
/// 1. `.session-node-version` file (session override written by `vp env use` for shell-wrapper-less environments)
/// 2. `.node-version` file in current or parent directories
/// 3. `package.json#devEngines.runtime` in current or parent directories
/// 4. `package.json#engines.node` in current or parent directories
/// 5. `.nvmrc` file in current or parent directories
/// 6. User default from config.json
/// 7. Latest LTS version
pub async fn resolve_version(cwd: &AbsolutePath) -> Result<VersionResolution, Error> {
    if let Some(session) = resolve_session_version().await? {
        return Ok(session);
    }
    resolve_version_from_files(cwd).await
}

/// Resolve the Node.js version that global packages use.
///
/// Global packages belong to no project, so this skips project files:
/// the session override wins, then the user default, then the latest LTS.
pub async fn resolve_global_version() -> Result<String, Error> {
    if let Some(session) = resolve_session_version().await? {
        return Ok(session.version);
    }
    Ok(resolve_default_version(&NodeProvider::new()).await?.version)
}

/// Resolve the session override set by `vp env use`, if any.
///
/// The `VP_NODE_VERSION` env var takes precedence over the
/// `.session-node-version` file, which `vp env use` writes for
/// shell-wrapper-less environments.
pub async fn resolve_session_version() -> Result<Option<VersionResolution>, Error> {
    if let Some(env_version) = vp_shared::EnvConfig::get().node_version.as_deref() {
        let env_version = env_version.trim();
        if !env_version.is_empty() {
            let version = resolve_version_alias(env_version, &NodeProvider::new()).await?;
            return Ok(Some(VersionResolution {
                version,
                project_version_spec: None,
                project_index: None,
                source: VERSION_ENV_VAR.into(),
                source_path: None,
                project_root: None,
                is_range: false,
            }));
        }
    }

    Ok(read_session_version().await.map(|version| VersionResolution {
        version,
        project_version_spec: None,
        project_index: None,
        source: SESSION_VERSION_FILE.into(),
        source_path: get_session_version_path().ok(),
        project_root: None,
        is_range: false,
    }))
}

/// Resolve the effective project-file Node.js version source.
///
/// The selection is [`select_project_node_version`], the same one that
/// `download_runtime_for_project` uses. `warn_invalid` controls whether invalid
/// version specs print user-facing warnings. Use `true` for env commands, and
/// `false` for shim cache validation so wrapped tool output stays quiet.
pub(crate) async fn resolve_project_version_source(
    cwd: &AbsolutePath,
    warn_invalid: bool,
) -> Result<Option<ProjectNodeVersion>, Error> {
    // A configuration error, not the download failure that `?` would report
    // through `Error::RuntimeDownload`
    select_project_node_version(cwd, warn_invalid)
        .await
        .map_err(|error| Error::ConfigError(error.to_string().into()))
}

/// Resolve Node.js version from project files only (skipping session overrides).
///
/// This is used by `vp env use` without arguments to revert to file-based resolution.
pub async fn resolve_version_from_files(cwd: &AbsolutePath) -> Result<VersionResolution, Error> {
    let provider = NodeProvider::new();
    let directory = pin_directory(cwd).await;

    if let Some(project_source) = resolve_project_version_source(directory, true).await? {
        let spec = &project_source.version;
        let is_range = !NodeProvider::is_exact_version(spec);
        let (version, project_index) = if is_range && !NodeProvider::is_version_alias(spec) {
            let (version, index) = provider.resolve_project_range(spec).await?;
            (version.to_string(), index)
        } else {
            resolve_version_string(spec, &provider).await?
        };
        return Ok(VersionResolution {
            version,
            project_version_spec: Some(spec.to_string()),
            is_range,
            project_index,
            source: project_source.source.to_string(),
            source_path: Some(project_source.source_path),
            project_root: Some(project_source.project_root),
        });
    }

    resolve_default_version(&provider).await
}

/// The value of `defaultNodeVersion` that selects the system Node.js.
pub(crate) const SYSTEM_DEFAULT: &str = "system";

/// Whether a default or a selector means the system Node.js, not a version.
pub(crate) fn is_system_default(version: &str) -> bool {
    version.eq_ignore_ascii_case(SYSTEM_DEFAULT)
}

pub(super) fn has_system_default(config: &Config) -> bool {
    config.default_node_version.as_deref().is_some_and(is_system_default)
}

/// Whether the managed `node` shim uses the system Node.js without a pin.
pub(super) fn has_managed_system_default(config: &Config) -> bool {
    config.node_shim_mode == ShimMode::Managed && has_system_default(config)
}

/// The directory whose files select the Node.js version for `cwd`.
///
/// With the default `system`, a package in `node_modules` belongs to the project
/// around it. Other defaults also read the files of the package.
pub(crate) async fn pin_directory(cwd: &AbsolutePath) -> &AbsolutePath {
    let project = system_node::project_directory(cwd);
    if project == cwd || !load_config().await.is_ok_and(|config| has_system_default(&config)) {
        return cwd;
    }
    project
}

/// The configured default, unless it is `system`, which names no managed version.
pub(crate) fn default_managed_version(config: &Config) -> Option<&str> {
    config.default_node_version.as_deref().filter(|version| !is_system_default(version))
}

/// Whether the default `system` applies in `cwd`: managed mode, no pin, and no
/// session version.
pub(crate) async fn uses_system_default(
    config: &Config,
    cwd: &AbsolutePath,
) -> Result<bool, Error> {
    // Every call of the `node` shim gets here, so read the session file only for
    // this default.
    if !has_managed_system_default(config) {
        return Ok(false);
    }
    // A session version also applies where the project files are not valid.
    Ok(read_session_override().await.is_none() && files_use_system_default(config, cwd).await?)
}

/// Like [`uses_system_default`], but without the session version.
pub(crate) async fn files_use_system_default(
    config: &Config,
    cwd: &AbsolutePath,
) -> Result<bool, Error> {
    // In system-first mode, a shim runs only after the search on PATH failed.
    // `VP_ENV_FORBIDDEN=1` lets no command search past the shims.
    if !has_managed_system_default(config) || vp_shared::EnvConfig::get().env_forbidden {
        return Ok(false);
    }
    let project = system_node::project_directory(cwd);
    Ok(resolve_project_version_source(project, false).await?.is_none())
}

/// The system Node.js that commands use in `cwd`, or `None` for a managed one.
pub(crate) async fn select_system_node(
    config: &Config,
    cwd: &AbsolutePath,
) -> Result<Option<AbsolutePathBuf>, Error> {
    if config.node_shim_mode == ShimMode::SystemFirst {
        return Ok(crate::shim::find_system_tool("node"));
    }
    select_default_system_node(config, cwd).await
}

/// The system Node.js that the default `system` selects in `cwd`, if any.
pub(crate) async fn find_default_system_node(
    config: &Config,
    cwd: &AbsolutePath,
) -> Result<Option<AbsolutePathBuf>, Error> {
    if uses_system_default(config, cwd).await? { system_node::resolve(cwd).await } else { Ok(None) }
}

/// Like [`find_default_system_node`], for a command that reports ignored versions.
pub(crate) async fn select_default_system_node(
    config: &Config,
    cwd: &AbsolutePath,
) -> Result<Option<AbsolutePathBuf>, Error> {
    let node = find_default_system_node(config, cwd).await?;
    if node.is_some() {
        // Warn about an invalid version in a project file, as for the latest LTS.
        resolve_project_version_source(system_node::project_directory(cwd), true).await?;
    }
    Ok(node)
}

/// The managed version that is current in `cwd`, or `None` when the default
/// `system` selects a system Node.js, or when the resolution fails.
pub(super) async fn resolve_managed_version(config: &Config, cwd: &AbsolutePath) -> Option<String> {
    match select_default_system_node(config, cwd).await {
        Ok(None) => resolve_version(cwd).await.ok().map(|resolution| resolution.version),
        _ => None,
    }
}

/// Resolve the user default, or the latest LTS when none is set.
///
/// The default `system` also resolves to the latest LTS here. Callers that can
/// use a system Node.js check [`select_system_node`] first.
async fn resolve_default_version(provider: &NodeProvider) -> Result<VersionResolution, Error> {
    // CLI-specific: Check user default from config
    let config = load_config().await?;
    if let Some(default_version) = default_managed_version(&config) {
        let resolved = resolve_version_alias(default_version, provider).await?;
        let is_alias = default_version.eq_ignore_ascii_case("lts")
            || NodeProvider::is_latest_alias(default_version);
        return Ok(VersionResolution {
            version: resolved,
            project_version_spec: None,
            project_index: None,
            source: "default".into(),
            // Don't set source_path for aliases (lts, latest) so cache can refresh
            source_path: if is_alias { None } else { Some(get_config_path()?) },
            project_root: None,
            is_range: !NodeProvider::is_exact_version(default_version),
        });
    }

    // CLI-specific: Fall back to latest LTS
    let version = provider.resolve_latest_version().await?;
    Ok(VersionResolution {
        version: version.to_string(),
        project_version_spec: None,
        project_index: None,
        source: "lts".into(),
        source_path: None,
        project_root: None,
        is_range: true, // LTS fallback is always a range (re-resolve periodically)
    })
}

/// Return the exact version and the index used to resolve a range or alias.
async fn resolve_version_string(
    version: &str,
    provider: &NodeProvider,
) -> Result<(String, Option<Vec<NodeVersionEntry>>), Error> {
    if NodeProvider::is_exact_version(version) {
        let normalized = version.strip_prefix('v').unwrap_or(version);
        return Ok((normalized.to_string(), None));
    }

    let index = provider.fetch_version_index().await?;
    let resolved = if NodeProvider::is_lts_alias(version) {
        NodeProvider::resolve_lts_alias_from_list(version, &index)?
    } else if NodeProvider::is_latest_alias(version) {
        vp_js_runtime::find_absolute_latest_version(&index)?
    } else {
        vp_js_runtime::resolve_version_from_list(version, &index)?
    };
    Ok((resolved.to_string(), Some(index)))
}

/// Resolve version alias (lts, latest) to an exact version.
///
/// Wraps resolution errors with a user-friendly message showing valid examples.
pub async fn resolve_version_alias(
    version: &str,
    provider: &NodeProvider,
) -> Result<String, Error> {
    // CLI selectors also accept bare `lts`. Project files use `lts/*`.
    if version.eq_ignore_ascii_case("lts") {
        return Ok(provider.resolve_latest_version().await?.to_string());
    }

    let (resolved, _) = resolve_version_string(version, provider).await.map_err(|e| match e {
        Error::RuntimeDownload(
            vp_js_runtime::Error::SemverRange(_) | vp_js_runtime::Error::NoMatchingVersion { .. },
        ) => Error::Other(
            format!(
                "Invalid Node.js version: \"{version}\"\n\n\
                 Valid examples:\n  \
                 vp env use 20          # Latest Node.js 20.x\n  \
                 vp env use 20.18.0     # Exact version\n  \
                 vp env use lts         # Latest LTS version\n  \
                 vp env use latest      # Latest version"
            )
            .into(),
        ),
        other => other,
    })?;
    Ok(resolved)
}

/// Run `test` with `vars` and a local `VP_NODE_DIST_MIRROR`, so version resolution stays offline.
#[cfg(test)]
pub(crate) async fn with_mock_node_index<Fut: Future<Output = ()>>(
    vars: impl IntoIterator<Item = (&'static str, &std::ffi::OsStr)>,
    test: impl FnOnce() -> Fut,
) {
    use httpmock::prelude::*;

    // Fixed versions keep resolved aliases stable across new Node.js releases.
    const NODE_INDEX: &str = r#"[
        {"version": "v25.1.0", "lts": false},
        {"version": "v24.11.0", "lts": "Krypton"},
        {"version": "v24.10.0", "lts": false},
        {"version": "v22.21.0", "lts": "Jod"},
        {"version": "v22.20.0", "lts": "Jod"},
        {"version": "v20.19.0", "lts": "Iron"},
        {"version": "v20.18.0", "lts": "Iron"}
    ]"#;

    let server = MockServer::start_async().await;
    server
        .mock_async(|when, then| {
            when.method(GET).path("/index.json");
            then.status(200).body(NODE_INDEX);
        })
        .await;
    let vars = vars.into_iter().map(|(name, value)| (name, Some(value.to_os_string()))).chain([
        (vp_shared::env_vars::VP_NODE_DIST_MIRROR, Some(server.base_url().into())),
        // The variable stops every request, also to the mock server.
        (vp_shared::env_vars::VP_ENV_FORBIDDEN, None),
    ]);
    vp_shared::EnvConfig::with_vars_async(vars, |_| test()).await;
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use vp_shared::env_vars;
    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn test_get_node_modules_dir_probes_unix_layout() {
        let temp_dir = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create Unix layout
        let unix_path = temp_dir.path().join("lib").join("node_modules").join("test-pkg");
        std::fs::create_dir_all(&unix_path).unwrap();

        let result = get_node_modules_dir(&prefix, "test-pkg");
        assert!(
            result.as_path().ends_with("lib/node_modules/test-pkg"),
            "Should find Unix layout: {}",
            result.as_path().display()
        );
    }

    #[test]
    fn test_get_node_modules_dir_probes_windows_layout() {
        let temp_dir = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create Windows layout (no lib/)
        let win_path = temp_dir.path().join("node_modules").join("test-pkg");
        std::fs::create_dir_all(&win_path).unwrap();

        let result = get_node_modules_dir(&prefix, "test-pkg");
        assert!(
            result.as_path().ends_with("node_modules/test-pkg")
                && !result.as_path().to_string_lossy().contains("lib/node_modules"),
            "Should find Windows layout: {}",
            result.as_path().display()
        );
    }

    #[test]
    fn test_get_node_modules_dir_prefers_unix_layout_when_both_exist() {
        let temp_dir = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create both layouts
        let unix_path = temp_dir.path().join("lib").join("node_modules").join("test-pkg");
        let win_path = temp_dir.path().join("node_modules").join("test-pkg");
        std::fs::create_dir_all(&unix_path).unwrap();
        std::fs::create_dir_all(&win_path).unwrap();

        let result = get_node_modules_dir(&prefix, "test-pkg");
        // Unix layout is checked first
        assert!(
            result.as_path().ends_with("lib/node_modules/test-pkg"),
            "Should prefer Unix layout when both exist: {}",
            result.as_path().display()
        );
    }

    #[test]
    fn test_get_node_modules_dir_returns_platform_default_when_neither_exists() {
        let temp_dir = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Don't create any directories
        let result = get_node_modules_dir(&prefix, "test-pkg");

        #[cfg(windows)]
        assert!(
            result.as_path().ends_with("node_modules/test-pkg")
                && !result.as_path().to_string_lossy().contains("lib/node_modules"),
            "Should return Windows default: {}",
            result.as_path().display()
        );

        #[cfg(not(windows))]
        assert!(
            result.as_path().ends_with("lib/node_modules/test-pkg"),
            "Should return Unix default: {}",
            result.as_path().display()
        );
    }

    #[test]
    fn test_get_node_modules_dir_handles_scoped_packages() {
        let temp_dir = TempDir::new().unwrap();
        let prefix = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create Unix layout for scoped package
        let unix_path = temp_dir.path().join("lib").join("node_modules").join("@scope").join("pkg");
        std::fs::create_dir_all(&unix_path).unwrap();

        let result = get_node_modules_dir(&prefix, "@scope/pkg");
        assert!(
            result.as_path().ends_with("lib/node_modules/@scope/pkg"),
            "Should find scoped package: {}",
            result.as_path().display()
        );
    }

    #[tokio::test]
    async fn test_resolve_version_from_node_version_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create .node-version file
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();
            assert_eq!(resolution.version, "20.18.0");
            assert_eq!(resolution.source, ".node-version");
            assert!(resolution.source_path.is_some());
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_walks_up_directory() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create .node-version in parent
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            // Create subdirectory
            let subdir = temp_path.join("subdir");
            tokio::fs::create_dir(&subdir).await.unwrap();

            let resolution = resolve_version(&subdir).await.unwrap();
            assert_eq!(resolution.version, "20.18.0");
            assert_eq!(resolution.source, ".node-version");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_from_nvmrc() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(temp_path.join(".nvmrc"), "22.22.0\n").await.unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), ".nvmrc");
        assert_eq!(source.source_path, temp_path.join(".nvmrc"));
    }

    #[tokio::test]
    async fn test_node_version_takes_priority_over_nvmrc() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(temp_path.join(".node-version"), "24.0.0\n").await.unwrap();
        tokio::fs::write(temp_path.join(".nvmrc"), "22.22.0\n").await.unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "24.0.0");
        assert_eq!(source.source.as_str(), ".node-version");
        assert_eq!(source.source_path, temp_path.join(".node-version"));
    }

    #[tokio::test]
    async fn test_project_source_inherits_parent_nvmrc() {
        let temp_dir = TempDir::new().unwrap();
        let parent = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let child = parent.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        tokio::fs::write(parent.join(".nvmrc"), "22.22.0\n").await.unwrap();

        let source = resolve_project_version_source(&child, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), ".nvmrc");
        assert_eq!(source.source_path, parent.join(".nvmrc"));
    }

    #[tokio::test]
    async fn test_project_source_falls_back_from_invalid_node_version_to_nvmrc() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "not-a-version\n").await.unwrap();
        tokio::fs::write(temp_path.join(".nvmrc"), "22.22.0\n").await.unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), ".nvmrc");
    }

    #[tokio::test]
    async fn test_resolve_version_node_version_takes_priority() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create both .node-version and package.json with engines.node
            tokio::fs::write(temp_path.join(".node-version"), "22.0.0\n").await.unwrap();
            let package_json = r#"{"engines":{"node":"20.18.0"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();
            // .node-version should take priority
            assert_eq!(resolution.version, "22.0.0");
            assert_eq!(resolution.source, ".node-version");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_string_strips_v_prefix() {
        let provider = NodeProvider::new();
        let (result, index) = resolve_version_string("v20.18.0", &provider).await.unwrap();
        assert_eq!(result, "20.18.0");
        assert!(index.is_none());
    }

    #[tokio::test]
    async fn test_resolve_version_alias_default_no_source_path() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
            let config =
                Config { default_node_version: Some("lts".to_string()), ..Default::default() };
            save_config(&config).await.unwrap();

            // Create empty dir to resolve version in (no .node-version)
            let test_dir = temp_path.join("test-project");
            tokio::fs::create_dir_all(&test_dir).await.unwrap();

            let resolution = resolve_version(&test_dir).await.unwrap();
            assert_eq!(resolution.version, "24.11.0");
            assert_eq!(resolution.source, "default");
            assert!(resolution.source_path.is_none(), "Alias defaults should not have source_path");
            assert!(resolution.is_range);
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_exact_default_has_source_path() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            let config =
                Config { default_node_version: Some("20.18.0".to_string()), ..Default::default() };
            save_config(&config).await.unwrap();

            // Create empty dir to resolve version in (no .node-version)
            let test_dir = temp_path.join("test-project");
            tokio::fs::create_dir_all(&test_dir).await.unwrap();

            let resolution = resolve_version(&test_dir).await.unwrap();
            assert_eq!(resolution.source, "default");
            assert!(
                resolution.source_path.is_some(),
                "Exact version defaults should have source_path"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn test_unconfigured_project_follows_latest_lts() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let server = httpmock::MockServer::start_async().await;
        let index = server.mock(|when, then| {
            when.path("/index.json");
            then.status(200).json_body(serde_json::json!([
                {"version": "v27.1.0", "lts": false},
                {"version": "v26.13.0", "lts": "Newer LTS"},
                {"version": "v24.22.1", "lts": "Krypton"}
            ]));
        });
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(temp_dir.path().as_os_str())),
                (env_vars::VP_NODE_DIST_MIRROR, Some(std::ffi::OsStr::new(&server.base_url()))),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async {
                let resolution = resolve_version(&temp_path).await.unwrap();
                assert_eq!(resolution.version, "26.13.0");
                assert_eq!(resolution.source, "lts");
                assert!(resolution.is_range);
                assert!(resolution.source_path.is_none());
                index.assert_calls(1);
            },
        )
        .await;
    }

    #[tokio::test]
    async fn system_default_applies_without_a_pin_or_a_session_version() {
        let temp_dir = TempDir::new().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().canonicalize().unwrap()).unwrap();
        let home = root.join("home");
        let project = root.join("project");
        let dependency = project.join("node_modules/dependency");
        let pinned = root.join("pinned");
        let invalid = root.join("invalid");
        for directory in [&home, &dependency, &invalid, &pinned.join("node_modules/dependency")] {
            std::fs::create_dir_all(directory).unwrap();
        }
        let alias = r#"{ "devEngines": { "runtime": { "name": "node", "version": "lts/*" } } }"#;
        std::fs::write(invalid.join("package.json"), alias).unwrap();
        let engines = r#"{ "engines": { "node": "20.18.0" } }"#;
        std::fs::write(dependency.join("package.json"), engines).unwrap();
        std::fs::write(pinned.join("package.json"), engines).unwrap();
        let config =
            Config { default_node_version: Some(SYSTEM_DEFAULT.into()), ..Config::default() };
        let vars = |name, value| {
            [
                (env_vars::VP_HOME, Some(home.as_path().as_os_str())),
                // The last entry wins, so the case below can set this variable.
                (env_vars::VP_ENV_FORBIDDEN, None),
                (name, value),
            ]
        };

        vp_shared::EnvConfig::with_vars_async(vars(VERSION_ENV_VAR, None), |_| async {
            assert!(uses_system_default(&config, &project).await.unwrap());
            assert!(uses_system_default(&config, &dependency).await.unwrap());
            assert!(!uses_system_default(&config, &pinned).await.unwrap());
            let dependency = pinned.join("node_modules/dependency");
            assert!(!uses_system_default(&config, &dependency).await.unwrap());
            assert!(uses_system_default(&config, &invalid).await.is_err());

            let lts = Config { default_node_version: Some("lts".into()), ..Config::default() };
            assert!(!uses_system_default(&lts, &project).await.unwrap());
            let system_first = Config {
                default_node_version: Some(SYSTEM_DEFAULT.into()),
                node_shim_mode: ShimMode::SystemFirst,
                ..Config::default()
            };
            assert!(!uses_system_default(&system_first, &project).await.unwrap());

            write_session_version("20.18.0").await.unwrap();
            assert!(!uses_system_default(&config, &project).await.unwrap());
            assert!(!uses_system_default(&config, &invalid).await.unwrap());
            assert!(files_use_system_default(&config, &project).await.unwrap());
            delete_session_version().await.unwrap();
        })
        .await;

        let version = Some(std::ffi::OsStr::new("20.18.0"));
        vp_shared::EnvConfig::with_vars_async(vars(VERSION_ENV_VAR, version), |_| async {
            assert!(!uses_system_default(&config, &project).await.unwrap());
            assert!(!uses_system_default(&config, &invalid).await.unwrap());
        })
        .await;

        let forbidden = Some(std::ffi::OsStr::new("1"));
        vp_shared::EnvConfig::with_vars_async(
            vars(env_vars::VP_ENV_FORBIDDEN, forbidden),
            |_| async {
                assert!(!uses_system_default(&config, &project).await.unwrap());
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_invalid_node_version_falls_through_to_lts() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
            // Create .node-version file with invalid version
            tokio::fs::write(temp_path.join(".node-version"), "invalid-version\n").await.unwrap();

            // resolve_version should NOT fail - it should fall through to LTS
            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should fall through to LTS since the .node-version is invalid
            // and no user default is configured
            assert_eq!(resolution.version, "24.11.0");
            assert_eq!(resolution.source, "lts");
            assert!(resolution.source_path.is_none());
            assert!(resolution.is_range, "LTS fallback should be marked as range");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_invalid_node_version_falls_through_to_default() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create .node-version file with invalid version
            tokio::fs::write(temp_path.join(".node-version"), "not-a-version\n").await.unwrap();

            // Create config with a default version
            let config =
                Config { default_node_version: Some("20.18.0".to_string()), ..Default::default() };
            save_config(&config).await.unwrap();

            // resolve_version should NOT fail - it should fall through to user default
            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should fall through to user default since .node-version is invalid
            assert_eq!(resolution.source, "default");
            assert_eq!(resolution.version, "20.18.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_invalid_node_version_falls_through_to_engines_node() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
            // Create .node-version file with invalid version (typo or unsupported alias)
            tokio::fs::write(temp_path.join(".node-version"), "laetst\n").await.unwrap();

            // Create package.json with valid engines.node
            let package_json = r#"{"engines":{"node":"^20.18.0"}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // resolve_version should NOT fail - it should fall through to engines.node
            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should fall through to engines.node since .node-version is invalid
            assert_eq!(resolution.source, "engines.node");
            assert_eq!(resolution.version, "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_invalid_node_version_falls_through_to_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
            // Create .node-version file with invalid version
            tokio::fs::write(temp_path.join(".node-version"), "invalid\n").await.unwrap();

            // Create package.json with devEngines.runtime but no engines.node
            let package_json = r#"{"devEngines":{"runtime":{"name":"node","version":"^20.18.0"}}}"#;
            tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

            // resolve_version should NOT fail - it should fall through to devEngines.runtime
            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should fall through to devEngines.runtime since .node-version is invalid
            assert_eq!(resolution.source, "devEngines.runtime");
            assert_eq!(resolution.version, "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_invalid_engines_node_falls_through_to_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
        // Create package.json with invalid engines.node but valid devEngines.runtime
        // No .node-version file — resolve_node_version returns EnginesNode source
        let package_json = r#"{"engines":{"node":"invalid"},"devEngines":{"runtime":{"name":"node","version":"^20.18.0"}}}"#;
        tokio::fs::write(temp_path.join("package.json"), package_json).await.unwrap();

        // resolve_version should fall through from invalid engines.node to devEngines.runtime
        let resolution = resolve_version(&temp_path).await.unwrap();

        assert_eq!(resolution.source, "devEngines.runtime");
        assert_eq!(resolution.version, "20.19.0");
    })
        .await;
    }

    #[tokio::test]
    async fn test_project_source_detects_new_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        assert!(resolve_project_version_source(&temp_path, false).await.unwrap().is_none());

        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"22.22.0"}}}"#,
        )
        .await
        .unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), "devEngines.runtime");
        assert_eq!(source.source_path, temp_path.join("package.json"));
    }

    #[tokio::test]
    async fn test_project_source_prefers_nearer_dev_engines_over_parent_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let parent = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let child = parent.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        tokio::fs::write(parent.join(".node-version"), "24.18.0").await.unwrap();
        tokio::fs::write(
            child.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"22.22.0"}}}"#,
        )
        .await
        .unwrap();

        let source = resolve_project_version_source(&child, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), "devEngines.runtime");
        assert_eq!(source.source_path, child.join("package.json"));
    }

    #[tokio::test]
    async fn test_project_source_falls_back_from_invalid_node_version_to_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "not-a-version").await.unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"22.22.0"}}}"#,
        )
        .await
        .unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), "devEngines.runtime");
    }

    #[tokio::test]
    async fn test_project_source_falls_back_from_invalid_dev_engines_with_warn_to_engines_node() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        for version in ["not-a-version", "lts/*"] {
            tokio::fs::write(
                temp_path.join("package.json"),
                format!(
                    r#"{{"devEngines":{{"runtime":{{"name":"node","version":"{version}","onFail":"warn"}}}},"engines":{{"node":"22.22.0"}}}}"#
                ),
            )
            .await
            .unwrap();

            let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
            assert_eq!(source.version, "22.22.0", "{version}");
            assert_eq!(source.source.as_str(), "engines.node", "{version}");
        }
    }

    #[tokio::test]
    async fn test_project_source_rejects_dev_engines_alias_by_default() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"lts/*"}},"engines":{"node":"22.22.0"}}"#,
        )
        .await
        .unwrap();

        let Err(error) = resolve_project_version_source(&temp_path, false).await else {
            panic!("an alias in devEngines.runtime should fail with the default onFail");
        };
        assert!(
            error.to_string().contains("devEngines.runtime.version \"lts/*\""),
            "unexpected error: {error}"
        );
    }

    #[tokio::test]
    async fn test_project_source_rejects_dev_engines_alias_after_invalid_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "not-a-version").await.unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"latest","onFail":"download"}}}"#,
        )
        .await
        .unwrap();

        assert!(resolve_project_version_source(&temp_path, false).await.is_err());
    }

    #[tokio::test]
    async fn test_project_source_valid_node_version_skips_invalid_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "22.22.0").await.unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"lts/*"}}}"#,
        )
        .await
        .unwrap();

        let source = resolve_project_version_source(&temp_path, false).await.unwrap().unwrap();
        assert_eq!(source.version, "22.22.0");
        assert_eq!(source.source.as_str(), ".node-version");
    }

    #[tokio::test]
    async fn test_project_source_ignores_empty_engines_node_and_keeps_walking() {
        let temp_dir = TempDir::new().unwrap();
        let parent = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let child = parent.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        tokio::fs::write(parent.join(".node-version"), "24.18.0").await.unwrap();
        tokio::fs::write(child.join("package.json"), r#"{"engines":{"node":""}}"#).await.unwrap();

        let source = resolve_project_version_source(&child, false).await.unwrap().unwrap();
        assert_eq!(source.version, "24.18.0");
        assert_eq!(source.source.as_str(), ".node-version");
        assert_eq!(source.source_path, parent.join(".node-version"));
    }

    #[tokio::test]
    async fn test_project_source_stops_at_invalid_package_source() {
        let temp_dir = TempDir::new().unwrap();
        let parent = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let child = parent.join("child");
        tokio::fs::create_dir(&child).await.unwrap();
        tokio::fs::write(parent.join(".node-version"), "24.18.0").await.unwrap();
        tokio::fs::write(
            child.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"not-a-version","onFail":"ignore"}}}"#,
        )
        .await
        .unwrap();

        assert!(resolve_project_version_source(&child, false).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn test_project_source_returns_none_for_invalid_project_source() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(".node-version"), "not-a-version").await.unwrap();

        assert!(resolve_project_version_source(&temp_path, false).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn test_resolve_version_latest_alias_in_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index([(env_vars::VP_HOME, temp_dir.path().as_os_str())], || async {
            // Create .node-version file with "latest" alias
            tokio::fs::write(temp_path.join(".node-version"), "latest\n").await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should resolve from .node-version
            assert_eq!(resolution.source, ".node-version");
            // "latest" is a range (should be re-resolved periodically)
            assert!(resolution.is_range, "'latest' should be marked as a range");
            // "latest" includes non-LTS releases
            assert_eq!(resolution.version, "25.1.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_env_var_takes_priority() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22.0.0")),
            ],
            |_| async {
                // Create .node-version file
                tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

                let resolution = resolve_version(&temp_path).await.unwrap();

                // VP_NODE_VERSION should take priority over .node-version
                assert_eq!(resolution.version, "22.0.0");
                assert_eq!(resolution.source, VERSION_ENV_VAR);
                assert!(resolution.source_path.is_none());
                assert!(!resolution.is_range);
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_env_var_partial_version() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        with_mock_node_index(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22")),
            ],
            || async {
                let resolution = resolve_version(&temp_path).await.unwrap();

                assert_eq!(resolution.version, "22.21.0");
                assert_eq!(resolution.source, VERSION_ENV_VAR);
            },
        )
        .await;
    }

    /// Verify that the env var source is accepted by `vp env install` (no-arg) source validation.
    /// This is a regression test for a bug where `vp env use 24` followed by `vp env install`
    /// would fail with "No Node.js version found in current project."
    #[tokio::test]
    async fn test_env_var_source_accepted_by_install_validation() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22.0.0")),
            ],
            |_| async {
                let resolution = resolve_version(&temp_path).await.unwrap();

                // The install command uses this match to validate sources.
                // VERSION_ENV_VAR must be accepted alongside project-file sources.
                let accepted = matches!(
                    resolution.source.as_str(),
                    ".node-version" | "engines.node" | "devEngines.runtime" | VERSION_ENV_VAR
                );
                assert!(
                    accepted,
                    "Install source validation should accept '{}' but it was rejected",
                    resolution.source
                );
                assert_eq!(resolution.version, "22.0.0");
            },
        )
        .await;
    }

    // ── Session version file tests ──

    #[tokio::test]
    async fn test_write_and_read_session_version() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Write a session version
            write_session_version("22.0.0").await.unwrap();

            // Read it back (async)
            let version = read_session_version().await;
            assert_eq!(version.as_deref(), Some("22.0.0"));

            // Read it back (sync)
            let version_sync = read_session_version_sync();
            assert_eq!(version_sync.as_deref(), Some("22.0.0"));
        })
        .await;
    }

    #[tokio::test]
    async fn test_read_session_version_returns_none_when_missing() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            assert!(read_session_version().await.is_none());
            assert!(read_session_version_sync().is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn test_read_session_version_returns_none_for_empty_file() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Write empty content
            let path = get_session_version_path().unwrap();
            tokio::fs::create_dir_all(path.parent().unwrap()).await.unwrap();
            tokio::fs::write(&path, "").await.unwrap();

            assert!(read_session_version().await.is_none());
            assert!(read_session_version_sync().is_none());

            // Also test whitespace-only content
            tokio::fs::write(&path, "   \n  ").await.unwrap();
            assert!(read_session_version().await.is_none());
            assert!(read_session_version_sync().is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn test_read_session_version_trims_whitespace() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            write_session_version("20.18.0").await.unwrap();

            // Overwrite with whitespace-padded content
            let path = get_session_version_path().unwrap();
            tokio::fs::write(&path, "  20.18.0  \n").await.unwrap();

            assert_eq!(read_session_version().await.as_deref(), Some("20.18.0"));
            assert_eq!(read_session_version_sync().as_deref(), Some("20.18.0"));
        })
        .await;
    }

    #[tokio::test]
    async fn test_delete_session_version() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Write then delete
            write_session_version("22.0.0").await.unwrap();
            assert!(read_session_version().await.is_some());

            delete_session_version().await.unwrap();
            assert!(read_session_version().await.is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn test_delete_session_version_ignores_missing_file() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Deleting a non-existent file should succeed
            let result = delete_session_version().await;
            assert!(result.is_ok());
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_session_file_takes_priority_over_node_version() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let vars = vec![
            (env_vars::VP_HOME, temp_dir.path().as_os_str()),
            #[cfg(windows)]
            ("CI", std::ffi::OsStr::new("1")),
        ];
        vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            // Create .node-version file
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            // Write session version file
            write_session_version("22.0.0").await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();

            // Session file should take priority over .node-version
            assert_eq!(resolution.version, "22.0.0");
            assert_eq!(resolution.source, SESSION_VERSION_FILE);
            assert!(resolution.source_path.is_some());
            assert!(!resolution.is_range);

            // Clean up
            delete_session_version().await.unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_env_var_takes_priority_over_session_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("24.0.0")),
            ],
            |_| async {
                // Write session version file with different version
                write_session_version("22.0.0").await.unwrap();

                let resolution = resolve_version(&temp_path).await.unwrap();

                // Env var should take priority over session file
                assert_eq!(resolution.version, "24.0.0");
                assert_eq!(resolution.source, VERSION_ENV_VAR);

                // Clean up
                delete_session_version().await.unwrap();
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_falls_through_when_no_session_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Create .node-version file
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();

            // Should fall through to .node-version since no session file exists
            assert_eq!(resolution.version, "20.18.0");
            assert_eq!(resolution.source, ".node-version");
        })
        .await;
    }

    /// Verify that the session file source is accepted by `vp env install` (no-arg) source validation.
    /// This is a regression test ensuring `vp env use 24` followed by `vp env install`
    /// works when the session file is the resolution source.
    #[tokio::test]
    async fn test_session_file_source_accepted_by_install_validation() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let vars = vec![
            (env_vars::VP_HOME, temp_dir.path().as_os_str()),
            #[cfg(windows)]
            ("CI", std::ffi::OsStr::new("1")),
        ];
        vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            // Write session version file
            write_session_version("22.0.0").await.unwrap();

            let resolution = resolve_version(&temp_path).await.unwrap();

            // The install command uses this match to validate sources.
            // SESSION_VERSION_FILE must be accepted alongside project-file sources.
            let accepted = matches!(
                resolution.source.as_str(),
                ".node-version"
                    | "engines.node"
                    | "devEngines.runtime"
                    | VERSION_ENV_VAR
                    | SESSION_VERSION_FILE
            );
            assert!(
                accepted,
                "Install source validation should accept '{}' but it was rejected",
                resolution.source
            );
            assert_eq!(resolution.version, "22.0.0");
            assert_eq!(resolution.source, SESSION_VERSION_FILE);

            // Clean up
            delete_session_version().await.unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_empty_env_var_is_ignored() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("")),
            ],
            |_| async {
                // Create .node-version file
                tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

                let resolution = resolve_version(&temp_path).await.unwrap();

                // Empty env var should be ignored, should fall through to .node-version
                assert_eq!(resolution.version, "20.18.0");
                assert_eq!(resolution.source, ".node-version");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_whitespace_env_var_is_ignored() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("   ")),
            ],
            |_| async {
                // Create .node-version file
                tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

                let resolution = resolve_version(&temp_path).await.unwrap();

                // Whitespace env var should be ignored, should fall through to .node-version
                assert_eq!(resolution.version, "20.18.0");
                assert_eq!(resolution.source, ".node-version");
            },
        )
        .await;
    }

    // ── resolve_version_from_files tests ──

    #[tokio::test]
    async fn project_range_reuses_an_installed_node_without_reading_the_index() {
        let home = TempDir::new().unwrap();
        let project = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(project.path().to_path_buf()).unwrap();

        with_mock_node_index([(env_vars::VP_HOME, home.path().as_os_str())], || async {
            tokio::fs::write(cwd.join("package.json"), r#"{"engines":{"node":">=22"}}"#)
                .await
                .unwrap();
            let binary =
                vp_js_runtime::JsRuntime::managed(vp_js_runtime::JsRuntimeType::Node, "22.20.0")
                    .get_binary_path();
            tokio::fs::create_dir_all(binary.parent().unwrap()).await.unwrap();
            tokio::fs::write(binary, "node").await.unwrap();

            let resolution = resolve_version_from_files(&cwd).await.unwrap();
            assert_eq!(resolution.version, "22.20.0");
            assert!(resolution.is_range);
            assert!(resolution.project_index.is_none());
        })
        .await;
    }

    /// Verify that `resolve_version_from_files` ignores session env var override.
    /// This is the key behavior for `vp env use` without arguments.
    #[tokio::test]
    async fn test_resolve_version_from_files_ignores_env_var() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22.0.0")),
            ],
            |_| async {
                // Create .node-version file with different version
                tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

                // resolve_version_from_files should skip env var and use .node-version
                let resolution = resolve_version_from_files(&temp_path).await.unwrap();

                assert_eq!(resolution.version, "20.18.0");
                assert_eq!(resolution.source, ".node-version");
            },
        )
        .await;
    }

    /// Verify that `resolve_version_from_files` ignores session file override.
    #[tokio::test]
    async fn test_resolve_version_from_files_ignores_session_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async([(env_vars::VP_HOME, temp_dir.path())], |_| async {
            // Write session version file
            write_session_version("22.0.0").await.unwrap();

            // Create .node-version file with different version
            tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

            // resolve_version_from_files should skip session file and use .node-version
            let resolution = resolve_version_from_files(&temp_path).await.unwrap();

            assert_eq!(resolution.version, "20.18.0");
            assert_eq!(resolution.source, ".node-version");

            // Clean up
            delete_session_version().await.unwrap();
        })
        .await;
    }

    /// Verify that `resolve_version_from_files` still respects both env var and session file.
    #[tokio::test]
    async fn test_resolve_version_still_respects_overrides() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, temp_dir.path().as_os_str()),
                (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new("22.0.0")),
            ],
            |_| async {
                // Create .node-version file
                tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

                // resolve_version should still use env var (existing behavior)
                let resolution = resolve_version(&temp_path).await.unwrap();
                assert_eq!(resolution.version, "22.0.0");
                assert_eq!(resolution.source, VERSION_ENV_VAR);

                // But resolve_version_from_files should skip it
                let resolution_from_files = resolve_version_from_files(&temp_path).await.unwrap();
                assert_eq!(resolution_from_files.version, "20.18.0");
                assert_eq!(resolution_from_files.source, ".node-version");
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_resolve_global_version_prefers_session_over_default() {
        let temp_dir = TempDir::new().unwrap();
        let home = (env_vars::VP_HOME, temp_dir.path().as_os_str());
        let no_node_override = (env_vars::VP_NODE_VERSION, std::ffi::OsStr::new(""));
        with_mock_node_index([home, no_node_override], || async {
            assert_eq!(resolve_global_version().await.unwrap(), "24.11.0");

            let config =
                Config { default_node_version: Some("20.18.0".to_string()), ..Default::default() };
            save_config(&config).await.unwrap();
            assert_eq!(resolve_global_version().await.unwrap(), "20.18.0");

            write_session_version("22.20.0").await.unwrap();
            assert_eq!(resolve_global_version().await.unwrap(), "22.20.0");
        })
        .await;
    }

    #[tokio::test]
    async fn package_manager_session_file_round_trip() {
        let temp_dir = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [(vp_shared::env_vars::VP_HOME, temp_dir.path())],
            |_| async {
                let kind = PackageManagerType::Pnpm;
                write_session_package_manager(kind, "10.18.0").await.unwrap();
                assert_eq!(read_session_package_manager(kind).await.as_deref(), Some("10.18.0"));
                delete_session_package_manager(kind).await.unwrap();
                assert!(read_session_package_manager(kind).await.is_none());
            },
        )
        .await;
    }
}
