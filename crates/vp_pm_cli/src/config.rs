use std::{collections::HashMap, env, ffi::OsString, fs, path::PathBuf};

use cow_utils::CowUtils;
use reqwest::{RequestBuilder, Url};
use sha2::{Digest, Sha256};
use vp_shared::{EnvConfig, env_vars};
use vt_path::AbsolutePath;
use vt_workspace::find_workspace_root;

pub(crate) const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmjs.org";
const NPM_CONFIG_PREFIX: &str = "npm_config_";

/// npm configuration for registry requests.
/// Authentication values stay private and are only applied to matching URLs.
#[derive(Clone)]
pub(crate) struct NpmConfig {
    pub(crate) values: HashMap<String, String>,
}

enum NpmAuth<'a> {
    Token(&'a str),
    Encoded(&'a str),
    UsernamePassword { username: &'a str, password: Vec<u8> },
}

#[derive(Clone, Copy)]
enum ConfigMode {
    Npm,
    PackageManager,
}

impl ConfigMode {
    fn file_selector(self, name: &str) -> Option<String> {
        let path = match self {
            Self::Npm => env_value(name),
            // npm exports project settings as lowercase npm_config_* variables.
            // Match the original key, even on Windows where getenv ignores case.
            Self::PackageManager => {
                let key = vt_str::format!("NPM_CONFIG_{}", name.cow_to_ascii_uppercase());
                npm_config_env().find_map(|(name, value)| {
                    (name == key.as_str() && !value.is_empty()).then_some(value)
                })
            }
        }?;
        Some(self.expand(&path))
    }

    fn user_config_path(self, cwd: Option<&AbsolutePath>) -> Option<PathBuf> {
        self.file_selector("userconfig").map(|path| config_path(&path, cwd))
    }

    fn expansion_var(self, name: &str) -> Option<String> {
        // A reference in a trusted file must not re-import npm's project settings.
        if matches!(self, Self::PackageManager) && is_npm_config_var(name) {
            return None;
        }
        env::var(name).ok()
    }

    // parse_npmrc_value handles INI quoting. Keep any remaining quotes literal.
    fn expand(self, raw: &str) -> String {
        let mut rest = raw.trim();
        let mut expanded = String::with_capacity(rest.len());
        while let Some(start) = rest.find("${") {
            let Some((expression, tail)) = rest[start + 2..].split_once('}') else {
                break;
            };
            let (name, empty_if_missing) =
                expression.strip_suffix('?').map_or((expression, false), |name| (name, true));
            if name.is_empty() || name.contains(['$', '{', '?']) {
                expanded.push_str(&rest[..start + 2]);
                rest = &rest[start + 2..];
                continue;
            }
            let slashes = rest[..start].bytes().rev().take_while(|byte| *byte == b'\\').count();
            expanded.push_str(&rest[..start - slashes]);
            for _ in 0..slashes / 2 {
                expanded.push('\\');
            }
            let literal = &rest[start..rest.len() - tail.len()];
            if slashes % 2 == 1 {
                expanded.push_str(literal);
            } else if let Some(value) = self.expansion_var(name) {
                expanded.push_str(&value);
            } else if !empty_if_missing {
                expanded.push_str(literal);
            }
            rest = tail;
        }
        expanded.push_str(rest);
        expanded
    }
}

impl NpmConfig {
    /// npm can forward a project's registry to child processes. Only
    /// VP_PM_REGISTRY may override the default registry from trusted files.
    pub(crate) fn load_for_package_manager() -> Self {
        let mode = ConfigMode::PackageManager;
        let mut config = Self::load_files(None, None, mode, false);
        if let Ok(registry) = env::var(env_vars::VP_PM_REGISTRY)
            && !registry.is_empty()
        {
            config.values.insert("registry".into(), mode.expand(&registry));
        }
        config
    }

    fn load_for_cwd(cwd: &AbsolutePath) -> Self {
        let project_root = find_workspace_root(cwd).map_or_else(
            |_| cwd.as_path().to_path_buf(),
            |(root, _)| root.path.as_path().to_path_buf(),
        );
        // Workspace root locates project npmrc; the caller's cwd resolves relative file paths.
        Self::load_for_project_with_cwd(Some(project_root), Some(cwd))
    }

    fn load_for_project(project_root: Option<PathBuf>) -> Self {
        Self::load_for_project_with_cwd(project_root, None)
    }

    fn load_files(
        project_root: Option<PathBuf>,
        cwd: Option<&AbsolutePath>,
        mode: ConfigMode,
        only_regular_files: bool,
    ) -> Self {
        // Reading a named pipe or a terminal waits for a writer.
        let load = |path: PathBuf, values: &mut HashMap<String, String>| {
            if !only_regular_files || path.is_file() {
                load_npmrc(path, values, mode);
            }
        };
        let mut project_values = HashMap::new();
        if let Some(root) = project_root {
            load(root.join(".npmrc"), &mut project_values);
        }
        let user_config = mode
            .user_config_path(cwd)
            .or_else(|| project_values.get("userconfig").map(|path| config_path(path, cwd)))
            .unwrap_or_else(|| EnvConfig::get().user_home.join(".npmrc").into_path_buf());
        let mut user_values = HashMap::new();
        load(user_config, &mut user_values);

        // Higher-priority layers select config files; merge their values from low to high.
        // Default global paths require npm, so only explicitly selected files are loaded.
        let global_config = mode.file_selector("globalconfig");
        let mut values = HashMap::new();
        if let Some(path) = global_config
            .as_deref()
            .or_else(|| project_values.get("globalconfig").map(String::as_str))
            .or_else(|| user_values.get("globalconfig").map(String::as_str))
            .filter(|path| !path.is_empty())
        {
            load(config_path(path, cwd), &mut values);
        }
        values.extend(user_values);
        values.extend(project_values);
        Self { values }
    }

    fn load_for_project_with_cwd(
        project_root: Option<PathBuf>,
        cwd: Option<&AbsolutePath>,
    ) -> Self {
        let mode = ConfigMode::Npm;
        let mut config = Self::load_files(project_root, cwd, mode, false);
        // npm_config_* is the highest-precedence npm config source available to vp.
        for (key, value) in npm_config_env() {
            let raw_key = &key[NPM_CONFIG_PREFIX.len()..];
            if value.is_empty() {
                continue;
            }
            // npm preserves registry-scoped ("nerf-darted") keys verbatim.
            let key = if raw_key.starts_with("//") {
                normalize_key(&mode.expand(raw_key))
            } else {
                normalize_env_key(raw_key)
            };
            config.values.insert(key, mode.expand(&value));
        }
        // Keep the existing EnvConfig precedence when both spellings are set.
        if let Some(registry) = env_value("registry") {
            config.set_registry(&registry);
        }
        config
    }

    pub(crate) fn set_registry(&mut self, registry: &str) {
        self.values.insert("registry".to_string(), ConfigMode::Npm.expand(registry));
    }

    pub(crate) fn registry_for_package(&self, package: &str) -> String {
        let scope =
            package.strip_prefix('@').and_then(|rest| rest.split_once('/')).map(|(scope, _)| scope);
        self.registry_for_scope(scope)
    }

    fn registry_for_scope(&self, scope: Option<&str>) -> String {
        let scoped = scope
            .and_then(|scope| self.values.get(vt_str::format!("@{scope}:registry").as_str()))
            .filter(|value| !value.is_empty());
        scoped
            .or_else(|| self.values.get("registry").filter(|value| !value.is_empty()))
            .map_or_else(
                || DEFAULT_NPM_REGISTRY.to_string(),
                |value| value.trim_end_matches('/').to_string(),
            )
    }

    pub(crate) fn package_tgz_url(&self, name: &str, version: &str) -> vt_str::Str {
        let registry = self.registry_for_package(name);
        let filename = name.split('/').next_back().unwrap_or(name);
        vt_str::format!("{registry}/{name}/-/{filename}-{version}.tgz")
    }

    pub(crate) fn package_version_url(&self, name: &str, version_or_tag: &str) -> vt_str::Str {
        let registry = self.registry_for_package(name);
        vt_str::format!("{registry}/{name}/{version_or_tag}")
    }

    pub(crate) fn package_metadata_url(&self, name: &str) -> vt_str::Str {
        let registry = self.registry_for_package(name);
        vt_str::format!("{registry}/{name}")
    }

    pub(crate) fn apply_auth(&self, request: RequestBuilder, url: &str) -> RequestBuilder {
        match self.auth_for_url(url) {
            Some(NpmAuth::Token(token)) => request.bearer_auth(token),
            Some(NpmAuth::Encoded(auth)) => request
                .header(reqwest::header::AUTHORIZATION, vt_str::format!("Basic {auth}").as_str()),
            Some(NpmAuth::UsernamePassword { username, password }) => {
                request.basic_auth(username, Some(String::from_utf8_lossy(&password).as_ref()))
            }
            None => request,
        }
    }

    // The JS CLI builds its own requests, so it needs the header value instead of a request.
    fn authorization_header(&self, url: &str) -> Option<String> {
        Some(match self.auth_for_url(url)? {
            NpmAuth::Token(token) => vt_str::format!("Bearer {token}").to_string(),
            NpmAuth::Encoded(auth) => vt_str::format!("Basic {auth}").to_string(),
            NpmAuth::UsernamePassword { username, password } => {
                let credentials = [username.as_bytes(), b":", &password].concat();
                vt_str::format!("Basic {}", base64_simd::STANDARD.encode_to_string(credentials))
                    .to_string()
            }
        })
    }

    /// A same-origin redirect may reach a more specific authenticated path.
    /// Such responses must not use the registry-wide latest-version cache.
    pub(crate) fn has_auth_for_origin(&self, url: &str) -> bool {
        let Ok(url) = Url::parse(url) else { return false };
        let Some(host) = url.host_str() else { return false };
        let authority = url
            .port()
            .map_or_else(|| host.to_string(), |port| vt_str::format!("{host}:{port}").to_string());
        let prefix = vt_str::format!("//{}", authority.cow_to_ascii_lowercase());
        self.values.iter().any(|(key, value)| {
            key.strip_prefix(prefix.as_str()).is_some_and(|rest| {
                (rest.starts_with('/') || rest.starts_with(':'))
                    && [":_authtoken", ":_auth", ":username", ":_password"]
                        .iter()
                        .any(|suffix| rest.ends_with(suffix))
                    && !value.is_empty()
            })
        })
    }

    fn auth_for_url(&self, url: &str) -> Option<NpmAuth<'_>> {
        let Ok(url) = Url::parse(url) else { return None };
        let host = url.host_str()?;
        let authority = url
            .port()
            .map_or_else(|| host.to_string(), |port| vt_str::format!("{host}:{port}").to_string());
        // Walk the original pathname like npm-registry-fetch. Removing empty
        // segments or adding a trailing slash would broaden the credential scope.
        let mut prefix =
            vt_str::format!("//{}{}", authority.cow_to_ascii_lowercase(), url.path()).to_string();
        while prefix.len() > 2 {
            if let Some(token) = self.values.get(vt_str::format!("{prefix}:_authtoken").as_str())
                && !token.is_empty()
            {
                return Some(NpmAuth::Token(token));
            }
            if let Some(auth) = self.values.get(vt_str::format!("{prefix}:_auth").as_str())
                && !auth.is_empty()
            {
                return Some(NpmAuth::Encoded(auth));
            }
            let username = self.values.get(vt_str::format!("{prefix}:username").as_str());
            let password = self.values.get(vt_str::format!("{prefix}:_password").as_str());
            if let (Some(username), Some(password)) = (username, password)
                && !username.is_empty()
                && !password.is_empty()
                && let Ok(decoded) = base64_simd::STANDARD
                    .decode_to_vec(password)
                    .or_else(|_| base64_simd::STANDARD_NO_PAD.decode_to_vec(password))
            {
                return Some(NpmAuth::UsernamePassword { username, password: decoded });
            }
            // Remove either the final slash or the final non-slash segment.
            // This checks both directory and non-directory keys without changing
            // the request's path or collapsing repeated slashes.
            if prefix.ends_with('/') {
                prefix.pop();
            } else if let Some(slash) = prefix.rfind('/') {
                prefix.truncate(slash + 1);
            }
        }
        None
    }
}

pub(crate) fn is_default_registry(url: &str) -> bool {
    let (Ok(url), Ok(default)) = (Url::parse(url), Url::parse(DEFAULT_NPM_REGISTRY)) else {
        return false;
    };
    url.origin() == default.origin()
}

fn env_value(name: &str) -> Option<String> {
    let lower = vt_str::format!("{NPM_CONFIG_PREFIX}{name}");
    let upper = vt_str::format!("NPM_CONFIG_{}", name.cow_to_ascii_uppercase());
    [lower.as_str(), upper.as_str()]
        .into_iter()
        .find_map(|key| env::var(key).ok().filter(|value| !value.is_empty()))
        .or_else(|| {
            npm_config_env().find_map(|(key, value)| {
                key[NPM_CONFIG_PREFIX.len()..]
                    .eq_ignore_ascii_case(name)
                    .then_some(value)
                    .filter(|value| !value.is_empty())
            })
        })
}

fn is_npm_config_var(name: &str) -> bool {
    name.get(..NPM_CONFIG_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(NPM_CONFIG_PREFIX))
}

fn npm_config_env() -> impl Iterator<Item = (String, String)> {
    npm_config_env_from(env::vars_os())
}

fn npm_config_env_from(
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> impl Iterator<Item = (String, String)> {
    vars.filter_map(|(key, value)| {
        let key = key.into_string().ok()?;
        let value = value.into_string().ok()?;
        is_npm_config_var(&key).then_some((key, value))
    })
}

fn normalize_env_key(raw_key: &str) -> String {
    raw_key.cow_replace('_', "-").cow_to_ascii_lowercase().into_owned()
}

fn normalize_key(key: &str) -> String {
    let key = key.trim();
    let Some((registry, setting)) = key.rsplit_once(':').filter(|_| key.starts_with("//")) else {
        return key.cow_to_ascii_lowercase().into_owned();
    };
    let authority_end = registry[2..].find('/').map_or(registry.len(), |index| index + 2);
    vt_str::format!(
        "{}{}:{}",
        registry[..authority_end].cow_to_ascii_lowercase(),
        &registry[authority_end..],
        setting.cow_to_ascii_lowercase()
    )
    .to_string()
}

// Config sources expand values once; preserve escaped variables in file paths.
fn config_path(path: &str, cwd: Option<&AbsolutePath>) -> PathBuf {
    let relative = path
        .strip_prefix("~/")
        .or_else(|| if cfg!(windows) { path.strip_prefix("~\\") } else { None });
    relative.map_or_else(
        || {
            let path = PathBuf::from(path);
            if let Some(cwd) = cwd.filter(|_| path.is_relative()) {
                return cwd.as_path().join(path);
            }
            path
        },
        |relative| EnvConfig::get().user_home.join(relative).into_path_buf(),
    )
}

fn load_npmrc(path: PathBuf, values: &mut HashMap<String, String>, mode: ConfigMode) {
    let Ok(contents) = fs::read_to_string(path) else { return };
    for raw_line in contents.trim_start_matches('\u{feff}').lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let (key, value) = match line.split_once('=') {
            Some(pair) => pair,
            // npm also accepts a bare boolean key in an npmrc file.
            None if line == "engine-strict" => (line, "true"),
            None => continue,
        };
        // Expand before normalizing so case-sensitive environment names survive.
        let key = normalize_key(&mode.expand(&parse_npmrc_value(key)));
        if !key.is_empty() {
            values.insert(key, mode.expand(&parse_npmrc_value(value)));
        }
    }
}

fn parse_npmrc_value(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        return serde_json::from_str(value)
            .unwrap_or_else(|_| value[1..value.len() - 1].to_string());
    }
    if value.len() >= 2 && value.starts_with('\'') && value.ends_with('\'') {
        return value[1..value.len() - 1].to_string();
    }

    let mut parsed = String::with_capacity(value.len());
    let mut escaped = false;
    for character in value.chars() {
        if escaped {
            if !matches!(character, '\\' | '#' | ';') {
                parsed.push('\\');
            }
            parsed.push(character);
            escaped = false;
            continue;
        }
        if character == '\\' {
            escaped = true;
            continue;
        }
        if matches!(character, '#' | ';') {
            break;
        }
        parsed.push(character);
    }
    if escaped {
        parsed.push('\\');
    }
    parsed.trim_end().to_string()
}

/// Resolve the registry for packages in `scope` (without `@`) from the npm config at `cwd`.
#[must_use]
pub fn npm_registry_for_scope(cwd: &AbsolutePath, scope: Option<&str>) -> String {
    NpmConfig::load_for_cwd(cwd).registry_for_scope(scope)
}

/// Resolve npm's configured global `prefix` from environment and user config (ignoring project `.npmrc`).
#[must_use]
pub fn npm_configured_prefix(cwd: &AbsolutePath) -> Option<PathBuf> {
    let mode = ConfigMode::Npm;
    let prefix = npm_config_env_name("prefix")
        .and_then(|name| env::var(name).ok())
        .map(|value| mode.expand(&value))
        .or_else(|| NpmConfig::load_files(None, Some(cwd), mode, true).values.remove("prefix"));
    prefix.filter(|value| !value.is_empty()).map(|value| config_path(&value, Some(cwd)))
}

/// Identify the registry and script settings for `npm install -g`. Global
/// installs ignore project npmrc files. Registry URLs can contain credentials,
/// so only the digest may be stored alongside the installed package.
/// Return `None` when npm must apply release or engine checks during installation.
#[must_use]
pub fn npm_global_install_fingerprint(package: &str) -> Option<String> {
    let config = NpmConfig::load_for_project(None);
    let policy = |key: &str| match config.values.get(key).map(String::as_str) {
        Some("null" | "undefined") => None,
        value => value,
    };

    // A release can age into eligibility even when the settings are unchanged.
    let has_cutoff =
        policy("before").is_some() || policy("min-release-age").is_some_and(|age| age != "0");
    // npm checks engines across the dependency tree and treats "0" as truthy.
    let strict_engines = policy("engine-strict").is_some_and(|value| value != "false");
    if has_cutoff || strict_engines {
        return None;
    }

    let mut hash = Sha256::new();
    hash.update(config.registry_for_package(package));
    for key in [
        "ignore-scripts",
        "allow-scripts",
        "strict-allow-scripts",
        "dangerously-allow-all-scripts",
        "script-shell",
    ] {
        hash.update([0]);
        if let Some(value) = config.values.get(key) {
            hash.update(value);
        }
    }
    Some(hex::encode(hash.finalize()))
}

/// Name of the environment variable that sets the npm setting `key`. npm then
/// ignores the setting in npmrc files.
#[must_use]
pub fn npm_config_env_name(key: &str) -> Option<String> {
    npm_config_env()
        .filter(|(name, value)| {
            !value.is_empty() && normalize_env_key(&name[NPM_CONFIG_PREFIX.len()..]) == key
        })
        .map(|(name, _)| name)
        // `vp` passes a sorted environment, and npm uses the last spelling.
        .max()
}

/// Resolve an explicit `NPM_CONFIG_USERCONFIG` selector with npm variable and home expansion.
/// When supplied, `cwd` anchors relative paths; otherwise they remain relative.
#[must_use]
pub fn npm_user_config_path(cwd: Option<&AbsolutePath>) -> Option<PathBuf> {
    ConfigMode::Npm.user_config_path(cwd)
}

/// Resolve the `Authorization` header value npm would send to `url` from the npm config at `cwd`.
#[must_use]
pub fn npm_authorization_for_url(cwd: &AbsolutePath, url: &str) -> Option<String> {
    NpmConfig::load_for_cwd(cwd).authorization_header(url)
}

/// Get the configured NPM registry URL.
#[must_use]
pub fn npm_registry() -> String {
    EnvConfig::get().npm_registry.clone()
}

/// Keep developer registry overrides and npmrc files out of fixture-based tests.
#[cfg(test)]
pub(crate) fn with_isolated_npm_config<R>(f: impl FnOnce() -> R) -> R {
    let directory = tempfile::TempDir::new().unwrap();
    let empty_config = directory.path().join("empty.npmrc");
    fs::write(&empty_config, "").unwrap();
    EnvConfig::with_vars(
        [
            (env_vars::VP_PM_REGISTRY, None),
            (env_vars::NPM_CONFIG_REGISTRY, None),
            (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
            ("npm_config_userconfig", None),
            ("NPM_CONFIG_USERCONFIG", Some(empty_config.as_os_str())),
            ("npm_config_globalconfig", None),
            ("NPM_CONFIG_GLOBALCONFIG", Some(empty_config.as_os_str())),
        ],
        |_| f(),
    )
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;

    fn project_with_npmrc(contents: &str) -> TempDir {
        let project = TempDir::new().unwrap();
        fs::write(project.path().join("package.json"), "{}").unwrap();
        fs::write(project.path().join(".npmrc"), contents).unwrap();
        project
    }

    fn http_client() -> reqwest::Client {
        vp_shared::ensure_tls_provider();
        reqwest::Client::new()
    }

    fn with_global_install_config(f: impl FnOnce(&std::path::Path)) {
        with_isolated_npm_config(|| {
            let user = TempDir::new().unwrap();
            let config = user.path().join("user.npmrc");
            EnvConfig::with_vars(
                [
                    ("npm_config_userconfig", Some(config.as_os_str())),
                    ("NPM_CONFIG_USERCONFIG", Some(config.as_os_str())),
                    ("npm_config_ignore_scripts", None),
                    ("NPM_CONFIG_IGNORE_SCRIPTS", None),
                    ("npm_config_dangerously_allow_all_scripts", None),
                    ("NPM_CONFIG_DANGEROUSLY_ALLOW_ALL_SCRIPTS", None),
                    ("npm_config_before", None),
                    ("NPM_CONFIG_BEFORE", None),
                    ("npm_config_min_release_age", None),
                    ("NPM_CONFIG_MIN_RELEASE_AGE", None),
                    ("npm_config_engine_strict", None),
                    ("NPM_CONFIG_ENGINE_STRICT", None),
                ],
                |_| f(&config),
            );
        });
    }

    #[test]
    fn global_prefix_reads_env_and_user_config_and_ignores_project_npmrc() {
        let home = TempDir::new().unwrap();
        let project = project_with_npmrc("prefix=/from-project\nuserconfig=project-user.npmrc\n");
        fs::write(project.path().join("project-user.npmrc"), "prefix=/from-project-user\n")
            .unwrap();
        let cwd = AbsolutePath::new(project.path()).unwrap();
        let base_vars = [
            ("HOME", Some(home.path().as_os_str())),
            ("USERPROFILE", Some(home.path().as_os_str())),
            ("npm_config_prefix", None),
            ("NPM_CONFIG_PREFIX", None),
            ("Npm_Config_Prefix", None),
            ("npm_config_userconfig", None),
            ("NPM_CONFIG_USERCONFIG", None),
            ("npm_config_globalconfig", None),
            ("NPM_CONFIG_GLOBALCONFIG", None),
            ("Npm_Config_Userconfig", None),
            ("Npm_Config_Globalconfig", None),
        ];
        EnvConfig::with_vars(base_vars, |_| {
            assert_eq!(npm_configured_prefix(cwd), None);

            #[cfg(unix)]
            {
                let pipe = home.path().join("pipe");
                assert!(
                    std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success()
                );
                fs::write(
                    home.path().join(".npmrc"),
                    vt_str::format!("prefix=/from-user\nglobalconfig={}\n", pipe.display())
                        .as_str(),
                )
                .unwrap();
                assert_eq!(npm_configured_prefix(cwd), Some("/from-user".into()));
                fs::write(home.path().join("global"), "prefix=/from-global\n").unwrap();
                EnvConfig::with_vars(
                    [
                        ("NPM_CONFIG_USERCONFIG", pipe.as_os_str()),
                        ("NPM_CONFIG_GLOBALCONFIG", home.path().join("global").as_os_str()),
                    ],
                    |_| assert_eq!(npm_configured_prefix(cwd), Some("/from-global".into())),
                );
            }

            fs::write(home.path().join(".npmrc"), "prefix=~/${TEST_NPM_PREFIX_DIR}\n").unwrap();
            EnvConfig::with_vars([("TEST_NPM_PREFIX_DIR", "user-prefix")], |_| {
                assert_eq!(npm_configured_prefix(cwd), Some(home.path().join("user-prefix")));
            });

            fs::write(home.path().join(".npmrc"), "prefix=rel-user\n").unwrap();
            assert_eq!(npm_configured_prefix(cwd), Some(project.path().join("rel-user")));

            EnvConfig::with_vars([("NPM_CONFIG_PREFIX", "~/env-prefix")], |_| {
                assert_eq!(npm_configured_prefix(cwd), Some(home.path().join("env-prefix")));
            });
            EnvConfig::with_vars([("Npm_Config_Prefix", "rel-env")], |_| {
                assert_eq!(npm_configured_prefix(cwd), Some(project.path().join("rel-env")));
            });
            #[cfg(unix)]
            EnvConfig::with_vars(
                [("NPM_CONFIG_PREFIX", "/upper"), ("Npm_Config_Prefix", "/mixed")],
                |_| assert_eq!(npm_configured_prefix(cwd), Some("/mixed".into())),
            );
        });
    }

    #[test]
    fn global_install_fingerprint_tracks_the_selected_registry_and_script_policy() {
        with_global_install_config(|config| {
            let default = npm_global_install_fingerprint("pkg").unwrap();
            fs::write(config, "@scope:registry=https://example.org/private/\n").unwrap();
            assert_eq!(npm_global_install_fingerprint("pkg").unwrap(), default);
            assert_ne!(npm_global_install_fingerprint("@scope/pkg").unwrap(), default);

            for policy in ["ignore-scripts=true", "dangerously-allow-all-scripts=true"] {
                fs::write(config, policy).unwrap();
                assert_ne!(npm_global_install_fingerprint("pkg").unwrap(), default, "{policy}");
            }
        });
    }

    #[test]
    fn global_install_fingerprint_defers_release_and_engine_checks_to_npm() {
        with_global_install_config(|config| {
            for policy in
                ["before=2026-01-01", "min-release-age=7", "engine-strict=true", "engine-strict"]
            {
                fs::write(config, policy).unwrap();
                assert_eq!(npm_global_install_fingerprint("pkg"), None, "{policy}");
            }

            fs::write(config, "min-release-age=0\nengine-strict=false\n").unwrap();
            assert!(npm_global_install_fingerprint("pkg").is_some());
            for (key, value) in [
                ("NPM_CONFIG_BEFORE", "2026-01-01"),
                ("npm_config_min_release_age", "0.5"),
                ("NPM_CONFIG_ENGINE_STRICT", "1"),
                ("npm_config_engine_strict", "0"),
            ] {
                EnvConfig::with_vars([(key, value)], |_| {
                    assert_eq!(npm_global_install_fingerprint("pkg"), None, "{key}");
                });
            }
        });
    }

    #[test]
    fn package_manager_ignores_project_registry_credentials_and_file_selectors() {
        let home = TempDir::new().unwrap();
        fs::write(
            home.path().join(".npmrc"),
            "registry=https://user.example/\nglobalconfig=~/global.npmrc\n\
             //user.example/:_authToken=USER\n",
        )
        .unwrap();
        fs::write(home.path().join("global.npmrc"), "@yarnpkg:registry=https://global.example/\n")
            .unwrap();
        let project = project_with_npmrc(
            "registry=https://project.example/\n@yarnpkg:registry=https://yarn.example/\n\
             //user.example/:_authToken=PROJECT\nuserconfig=user.npmrc\nglobalconfig=global.npmrc\n",
        );
        fs::write(project.path().join("user.npmrc"), "//project.example/:_authToken=SELECTED\n")
            .unwrap();
        fs::write(
            project.path().join("global.npmrc"),
            "@pnpm:registry=https://selected.example/\n",
        )
        .unwrap();
        EnvConfig::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("USERPROFILE", Some(home.path().as_os_str())),
                (env_vars::VP_PM_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
                ("npm_config_userconfig", None),
                ("NPM_CONFIG_USERCONFIG", None),
                ("npm_config_globalconfig", None),
                ("NPM_CONFIG_GLOBALCONFIG", None),
            ],
            |_| {
                let cwd = AbsolutePath::new(project.path()).unwrap();
                let user_url = "https://user.example/pnpm";
                let project_url = "https://project.example/pnpm";
                assert_eq!(npm_registry_for_scope(cwd, None), "https://project.example");
                assert_eq!(npm_registry_for_scope(cwd, Some("yarnpkg")), "https://yarn.example");
                assert_eq!(npm_registry_for_scope(cwd, Some("pnpm")), "https://selected.example");
                assert_eq!(
                    npm_authorization_for_url(cwd, user_url).as_deref(),
                    Some("Bearer PROJECT")
                );
                assert_eq!(
                    npm_authorization_for_url(cwd, project_url).as_deref(),
                    Some("Bearer SELECTED")
                );

                let config = NpmConfig::load_for_package_manager();
                assert_eq!(config.registry_for_package("pnpm"), "https://user.example");
                assert_eq!(config.registry_for_package("@pnpm/exe"), "https://user.example");
                assert_eq!(
                    config.registry_for_package("@yarnpkg/cli-dist"),
                    "https://global.example"
                );
                assert_eq!(config.authorization_header(user_url).as_deref(), Some("Bearer USER"));
                assert_eq!(config.authorization_header(project_url), None);
            },
        );
    }

    #[test]
    fn managed_registry_ignores_npm_exports_but_dependency_requests_keep_them() {
        use std::ffi::OsStr;

        let home = TempDir::new().unwrap();
        let project = project_with_npmrc("registry=https://project.example/");
        let project_config = project.path().join(".npmrc");
        fs::write(
            home.path().join(".npmrc"),
            "registry=https://user.example/\n\
             @pnpm:registry=https://user.example/${npm_config_path?}\n\
             //user.example/:_authToken=${TEST_PM_TOKEN}\n",
        )
        .unwrap();
        EnvConfig::with_vars(
            [
                ("HOME", Some(home.path().as_os_str())),
                ("USERPROFILE", Some(home.path().as_os_str())),
                (env_vars::VP_PM_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
                ("NPM_CONFIG_USERCONFIG", None),
                ("NPM_CONFIG_GLOBALCONFIG", None),
                ("npm_config_userconfig", Some(project_config.as_os_str())),
                ("npm_config_globalconfig", Some(project_config.as_os_str())),
                (env_vars::NPM_CONFIG_REGISTRY, Some(OsStr::new("https://project.example/"))),
                ("npm_config_path", Some(OsStr::new("project"))),
                ("npm_config_@yarnpkg:registry", Some(OsStr::new("https://project.example/"))),
                ("npm_config_//user.example/:_authToken", Some(OsStr::new("PROJECT"))),
                ("TEST_PM_TOKEN", Some(OsStr::new("USER"))),
            ],
            |_| {
                let config = NpmConfig::load_for_package_manager();
                for package in ["pnpm", "@pnpm/exe", "@yarnpkg/cli-dist"] {
                    assert_eq!(config.registry_for_package(package), "https://user.example");
                }
                assert_eq!(
                    config.authorization_header("https://user.example/pnpm").as_deref(),
                    Some("Bearer USER")
                );
                let cwd = AbsolutePath::new(project.path()).unwrap();
                assert_eq!(npm_registry_for_scope(cwd, None), "https://project.example");
                assert_eq!(npm_registry_for_scope(cwd, Some("yarnpkg")), "https://project.example");
            },
        );
    }

    #[test]
    fn managed_registry_override_is_independent_of_the_dependency_registry() {
        with_isolated_npm_config(|| {
            EnvConfig::with_vars(
                [
                    (env_vars::NPM_CONFIG_REGISTRY_UPPER, "https://explicit.example/"),
                    (env_vars::VP_PM_REGISTRY, "https://managed.example/"),
                ],
                |_| {
                    let managed =
                        || NpmConfig::load_for_package_manager().registry_for_package("pnpm");
                    assert_eq!(managed(), "https://managed.example");
                    assert_eq!(
                        NpmConfig::load_for_project(None).registry_for_package("pnpm"),
                        "https://explicit.example"
                    );
                    EnvConfig::with_vars([(env_vars::VP_PM_REGISTRY, "")], |_| {
                        assert_eq!(managed(), DEFAULT_NPM_REGISTRY);
                    });
                },
            );
        });
    }

    #[test]
    fn package_manager_resolves_explicit_config_from_process_cwd() {
        let process = TempDir::new_in(vt_path::current_dir().unwrap().as_path()).unwrap();
        let relative = process.path().file_name().unwrap();
        let project = project_with_npmrc("");
        let target = project.path().join(relative);
        fs::create_dir(&target).unwrap();
        for (dir, name) in [(process.path(), "process"), (target.as_path(), "target")] {
            fs::write(
                dir.join("user.npmrc"),
                vt_str::format!(
                    "registry=https://user.example/\n//env.example/:_authToken={name}\n"
                )
                .as_str(),
            )
            .unwrap();
            fs::write(
                dir.join("global.npmrc"),
                vt_str::format!("@yarnpkg:registry=https://{name}.example/\n").as_str(),
            )
            .unwrap();
        }
        let user = PathBuf::from(relative).join("user.npmrc");
        let global = PathBuf::from(relative).join("global.npmrc");
        EnvConfig::with_vars(
            [
                ("npm_config_userconfig", None),
                ("NPM_CONFIG_USERCONFIG", Some(user.as_os_str())),
                ("npm_config_globalconfig", None),
                ("NPM_CONFIG_GLOBALCONFIG", Some(global.as_os_str())),
                (env_vars::VP_PM_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY, None),
                (
                    env_vars::NPM_CONFIG_REGISTRY_UPPER,
                    Some(std::ffi::OsStr::new("https://env.example")),
                ),
            ],
            |_| {
                let url = "https://env.example/pnpm";
                let cwd = AbsolutePath::new(project.path()).unwrap();
                assert_eq!(npm_registry_for_scope(cwd, None), "https://env.example");
                assert_eq!(npm_registry_for_scope(cwd, Some("yarnpkg")), "https://target.example");
                assert_eq!(npm_authorization_for_url(cwd, url).as_deref(), Some("Bearer target"));

                let config = NpmConfig::load_for_package_manager();
                assert_eq!(config.registry_for_package("pnpm"), "https://user.example");
                assert_eq!(
                    config.registry_for_package("@yarnpkg/cli-dist"),
                    "https://process.example"
                );
                assert_eq!(config.authorization_header(url).as_deref(), Some("Bearer process"));
            },
        );
    }

    #[test]
    fn project_userconfig_selects_user_and_global_files() {
        with_isolated_npm_config(|| {
            let home = TempDir::new().unwrap();
            fs::write(home.path().join(".npmrc"), "//registry.example/:_authToken=DEFAULT_USER\n")
                .unwrap();
            fs::write(home.path().join("user.npmrc"), "globalconfig=./global.npmrc\n").unwrap();
            let project = project_with_npmrc("");
            fs::write(project.path().join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
                .unwrap();
            let child = project.path().join("packages/child");
            fs::create_dir_all(&child).unwrap();
            fs::write(child.join("package.json"), "{}").unwrap();
            fs::write(child.join("user.npmrc"), "globalconfig=./global.npmrc\n").unwrap();
            fs::write(child.join("global.npmrc"), "//registry.example/:_authToken=GLOBAL\n")
                .unwrap();
            fs::write(child.join("env-user.npmrc"), "//registry.example/:_authToken=ENV_USER\n")
                .unwrap();
            let selected_user = "${TEST_CONFIG_HOME}/user.npmrc";
            for (project_selector, selector, expected) in [
                (selected_user, None, Some("Bearer GLOBAL")),
                ("./user.npmrc", None, Some("Bearer GLOBAL")),
                (selected_user, Some("./env-user.npmrc"), Some("Bearer ENV_USER")),
                (selected_user, Some(""), Some("Bearer GLOBAL")),
                (selected_user, Some("./missing.npmrc"), None),
                ("./missing.npmrc", None, None),
                ("", None, None),
            ] {
                fs::write(
                    project.path().join(".npmrc"),
                    vt_str::format!(
                        "userconfig={project_selector}\nregistry=https://registry.example/\n"
                    )
                    .as_str(),
                )
                .unwrap();
                EnvConfig::with_vars(
                    [
                        ("HOME", Some(home.path().as_os_str())),
                        ("USERPROFILE", Some(home.path().as_os_str())),
                        ("TEST_CONFIG_HOME", Some(home.path().as_os_str())),
                        ("npm_config_userconfig", selector.map(std::ffi::OsStr::new)),
                        ("NPM_CONFIG_USERCONFIG", selector.map(std::ffi::OsStr::new)),
                        ("npm_config_globalconfig", None),
                        ("NPM_CONFIG_GLOBALCONFIG", None),
                    ],
                    |_| {
                        let config = NpmConfig::load_for_cwd(AbsolutePath::new(&child).unwrap());
                        assert_eq!(config.registry_for_package("pnpm"), "https://registry.example");
                        let url = config.package_version_url("pnpm", "latest");
                        let request = config
                            .apply_auth(http_client().get(url.as_str()), &url)
                            .build()
                            .unwrap();
                        assert_eq!(
                            request
                                .headers()
                                .get(reqwest::header::AUTHORIZATION)
                                .map(|v| v.to_str().unwrap()),
                            expected,
                            "userconfig={selector:?}"
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn env_name_finds_each_spelling_that_npm_reads() {
        let names = ["npm_config_allow_scripts", "NPM_CONFIG_ALLOW_SCRIPTS"];
        for (values, expected) in [
            ([None, None], None),
            ([Some(""), None], None),
            ([None, Some("esbuild")], Some(names[1])),
            ([Some("esbuild"), None], Some(names[0])),
        ] {
            // Windows ignores the case of a name, so set one spelling at a time.
            let set = names.into_iter().zip(values).filter(|(_, value)| value.is_some());
            let vars: Vec<_> = names.into_iter().map(|name| (name, None)).chain(set).collect();
            EnvConfig::with_vars(vars, |_| {
                assert_eq!(npm_config_env_name("allow-scripts").as_deref(), expected);
            });
        }
    }

    #[test]
    fn global_file_selection_prefers_environment_then_project_then_user() {
        with_isolated_npm_config(|| {
            let project = project_with_npmrc("");
            let user = project.path().join("user.npmrc");
            fs::write(&user, "globalconfig=./user-global.npmrc\n").unwrap();
            for name in ["user", "project", "env"] {
                fs::write(
                    project.path().join(vt_str::format!("{name}-global.npmrc").as_str()),
                    vt_str::format!(
                        "registry=https://{name}.example/\n//registry.example/:_authToken={name}\n"
                    )
                    .as_str(),
                )
                .unwrap();
            }
            for (project_selector, env_selector, expected) in [
                (None, None, Some("user")),
                (Some("./project-global.npmrc"), None, Some("project")),
                (Some("./project-global.npmrc"), Some("./env-global.npmrc"), Some("env")),
                (Some("./project-global.npmrc"), Some(""), Some("project")),
                (Some("./project-global.npmrc"), Some("./missing.npmrc"), None),
                (Some("./missing.npmrc"), None, None),
                (Some(""), None, None),
            ] {
                fs::write(
                    project.path().join(".npmrc"),
                    project_selector.map_or_else(String::new, |path| {
                        vt_str::format!("globalconfig={path}\n").to_string()
                    }),
                )
                .unwrap();
                EnvConfig::with_vars(
                    [
                        ("npm_config_userconfig", Some(user.as_os_str())),
                        ("NPM_CONFIG_USERCONFIG", Some(user.as_os_str())),
                        ("npm_config_globalconfig", env_selector.map(std::ffi::OsStr::new)),
                        ("NPM_CONFIG_GLOBALCONFIG", env_selector.map(std::ffi::OsStr::new)),
                    ],
                    |_| {
                        let config =
                            NpmConfig::load_for_cwd(AbsolutePath::new(project.path()).unwrap());
                        let registry = expected.map_or_else(
                            || DEFAULT_NPM_REGISTRY.to_string(),
                            |name| vt_str::format!("https://{name}.example").to_string(),
                        );
                        assert_eq!(config.registry_for_package("pnpm"), registry);
                        let url = "https://registry.example/pkg";
                        let request =
                            config.apply_auth(http_client().get(url), url).build().unwrap();
                        let token =
                            expected.map(|name| vt_str::format!("Bearer {name}").to_string());
                        assert_eq!(
                            request
                                .headers()
                                .get(reqwest::header::AUTHORIZATION)
                                .map(|v| v.to_str().unwrap()),
                            token.as_deref()
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn relative_config_paths_use_caller_cwd_without_changing_workspace_root() {
        with_isolated_npm_config(|| {
            let project = project_with_npmrc("registry=https://target.example/\n");
            fs::write(project.path().join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
                .unwrap();
            let child = project.path().join("packages/child");
            fs::create_dir_all(&child).unwrap();
            fs::write(child.join("package.json"), "{}").unwrap();
            fs::write(child.join("user.npmrc"), "globalconfig=./global.npmrc\n").unwrap();
            for (directory, token) in [(child.as_path(), "TARGET"), (project.path(), "WRONG")] {
                fs::write(
                    directory.join("global.npmrc"),
                    vt_str::format!("//target.example/:_authToken={token}\n").as_str(),
                )
                .unwrap();
            }
            fs::write(project.path().join("user.npmrc"), "//target.example/:_authToken=WRONG\n")
                .unwrap();
            let user = child.join("user.npmrc");
            let cwd = AbsolutePath::new(&child).unwrap();
            assert_ne!(vt_path::current_dir().unwrap().as_path(), child);
            for (user_selector, global_selector) in [
                (std::ffi::OsStr::new("./user.npmrc"), None),
                (user.as_os_str(), Some(std::ffi::OsStr::new("./global.npmrc"))),
            ] {
                EnvConfig::with_vars(
                    [
                        ("npm_config_userconfig", Some(user_selector)),
                        ("NPM_CONFIG_USERCONFIG", Some(user_selector)),
                        ("npm_config_globalconfig", global_selector),
                        ("NPM_CONFIG_GLOBALCONFIG", global_selector),
                    ],
                    |_| {
                        let config = NpmConfig::load_for_cwd(cwd);
                        assert_eq!(config.registry_for_package("pnpm"), "https://target.example");
                        let url = config.package_version_url("pnpm", "latest");
                        let request = config
                            .apply_auth(http_client().get(url.as_str()), &url)
                            .build()
                            .unwrap();
                        assert_eq!(
                            request.headers()[reqwest::header::AUTHORIZATION],
                            "Bearer TARGET"
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn loads_global_config_selected_by_user_npmrc() {
        with_isolated_npm_config(|| {
            let home = TempDir::new().unwrap();
            let project = project_with_npmrc("registry=https://registry.example/\n");
            for (selector, filename) in [
                ("${TEST_CONFIG_HOME}/global.npmrc", "global.npmrc"),
                ("~/global.npmrc", "global.npmrc"),
                (r"${TEST_CONFIG_HOME}/\${TEST_GLOBAL_NAME}.npmrc", "${TEST_GLOBAL_NAME}.npmrc"),
            ] {
                fs::write(
                    home.path().join(".npmrc"),
                    vt_str::format!("globalconfig={selector}\n").as_str(),
                )
                .unwrap();
                fs::write(
                    home.path().join(filename),
                    "registry=https://global.example/\n//registry.example/:_authToken=GLOBAL\n",
                )
                .unwrap();
                EnvConfig::with_vars(
                    [
                        ("HOME", Some(home.path().as_os_str())),
                        ("USERPROFILE", Some(home.path().as_os_str())),
                        ("TEST_CONFIG_HOME", Some(home.path().as_os_str())),
                        ("TEST_GLOBAL_NAME", Some(std::ffi::OsStr::new("missing"))),
                        ("npm_config_userconfig", None),
                        ("NPM_CONFIG_USERCONFIG", None),
                        ("npm_config_globalconfig", None),
                        ("NPM_CONFIG_GLOBALCONFIG", None),
                    ],
                    |_| {
                        let config =
                            NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                        assert_eq!(config.registry_for_package("pnpm"), "https://registry.example");
                        let url = config.package_version_url("pnpm", "latest");
                        let request = config
                            .apply_auth(http_client().get(url.as_str()), &url)
                            .build()
                            .unwrap();
                        assert_eq!(
                            request.headers()[reqwest::header::AUTHORIZATION],
                            "Bearer GLOBAL",
                            "{selector}"
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn selected_global_config_stays_below_user_project_and_environment() {
        with_isolated_npm_config(|| {
            let files = TempDir::new().unwrap();
            let global = files.path().join("global.npmrc");
            let user = files.path().join("user.npmrc");
            fs::write(
                &global,
                "registry=https://global.example/\n//registry.example/:_authToken=GLOBAL\n",
            )
            .unwrap();
            fs::write(&user, vt_str::format!("globalconfig={}\nregistry=https://user.example/\n//registry.example/:_authToken=USER\n", global.display()).as_str()).unwrap();
            let project = project_with_npmrc(
                "registry=https://project.example/\n//registry.example/:_authToken=PROJECT\n",
            );
            EnvConfig::with_vars(
                [
                    ("npm_config_userconfig", Some(user.as_os_str())),
                    ("NPM_CONFIG_USERCONFIG", Some(user.as_os_str())),
                    ("npm_config_globalconfig", None),
                    ("NPM_CONFIG_GLOBALCONFIG", None),
                ],
                |_| {
                    for (root, registry, token) in [
                        (None, "https://user.example", "USER"),
                        (Some(project.path().to_path_buf()), "https://project.example", "PROJECT"),
                    ] {
                        let config = NpmConfig::load_for_project(root);
                        assert_eq!(config.registry_for_package("pnpm"), registry);
                        let url = "https://registry.example/pkg";
                        let request =
                            config.apply_auth(http_client().get(url), url).build().unwrap();
                        assert_eq!(
                            request.headers()[reqwest::header::AUTHORIZATION],
                            vt_str::format!("Bearer {token}").as_str()
                        );
                    }
                    EnvConfig::with_vars(
                        [
                            (env_vars::NPM_CONFIG_REGISTRY, "https://env.example"),
                            ("npm_config_//registry.example/:_authToken", "ENV"),
                        ],
                        |_| {
                            let config =
                                NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                            assert_eq!(config.registry_for_package("pnpm"), "https://env.example");
                            let url = "https://registry.example/pkg";
                            let request =
                                config.apply_auth(http_client().get(url), url).build().unwrap();
                            assert_eq!(
                                request.headers()[reqwest::header::AUTHORIZATION],
                                "Bearer ENV"
                            );
                        },
                    );
                },
            );
        });
    }

    #[test]
    fn environment_globalconfig_selects_file_before_user_setting() {
        with_isolated_npm_config(|| {
            let files = TempDir::new().unwrap();
            let user_global = files.path().join("user-global.npmrc");
            let env_global = files.path().join("env-global.npmrc");
            let user = files.path().join("user.npmrc");
            fs::write(&user_global, "//registry.example/:_authToken=USER_GLOBAL\n").unwrap();
            fs::write(&env_global, "//registry.example/:_authToken=ENV_GLOBAL\n").unwrap();
            fs::write(&user, vt_str::format!("globalconfig={}\n", user_global.display()).as_str())
                .unwrap();
            for (selector, expected) in [
                ("${TEST_CONFIG_HOME}/env-global.npmrc", Some("Bearer ENV_GLOBAL")),
                ("${TEST_CONFIG_HOME}/missing.npmrc", None),
                ("", Some("Bearer USER_GLOBAL")),
            ] {
                EnvConfig::with_vars(
                    [
                        ("npm_config_userconfig", user.as_os_str()),
                        ("NPM_CONFIG_USERCONFIG", user.as_os_str()),
                        ("TEST_CONFIG_HOME", files.path().as_os_str()),
                        ("npm_config_globalconfig", std::ffi::OsStr::new(selector)),
                        ("NPM_CONFIG_GLOBALCONFIG", std::ffi::OsStr::new(selector)),
                    ],
                    |_| {
                        let config = NpmConfig::load_for_project(None);
                        let url = "https://registry.example/pkg";
                        let request =
                            config.apply_auth(http_client().get(url), url).build().unwrap();
                        assert_eq!(
                            request
                                .headers()
                                .get(reqwest::header::AUTHORIZATION)
                                .map(|value| value.to_str().unwrap()),
                            expected,
                            "{selector}"
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn expands_user_and_global_config_paths() {
        with_isolated_npm_config(|| {
            let home = TempDir::new().unwrap();
            fs::write(home.path().join("user.npmrc"), "//registry.example/:_authToken=USER\n")
                .unwrap();
            fs::write(home.path().join("global.npmrc"), "registry=https://registry.example/\n")
                .unwrap();
            let paths = [
                ("~/user.npmrc", "${TEST_CONFIG_HOME}/global.npmrc"),
                ("${TEST_CONFIG_HOME}/user.npmrc", "~/global.npmrc"),
                #[cfg(windows)]
                ("~\\user.npmrc", "~\\global.npmrc"),
            ];
            for (user_config, global_config) in paths {
                EnvConfig::with_vars(
                    [
                        ("HOME", home.path().to_str().unwrap()),
                        ("USERPROFILE", home.path().to_str().unwrap()),
                        ("TEST_CONFIG_HOME", home.path().to_str().unwrap()),
                        ("npm_config_userconfig", user_config),
                        ("NPM_CONFIG_USERCONFIG", user_config),
                        ("npm_config_globalconfig", global_config),
                        ("NPM_CONFIG_GLOBALCONFIG", global_config),
                    ],
                    |_| {
                        let config = NpmConfig::load_for_project(None);
                        assert_eq!(config.registry_for_package("pnpm"), "https://registry.example");
                        let url = config.package_version_url("pnpm", "latest");
                        let request = config
                            .apply_auth(http_client().get(url.as_str()), &url)
                            .build()
                            .unwrap();
                        assert_eq!(
                            request.headers()[reqwest::header::AUTHORIZATION],
                            "Bearer USER"
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn reads_bom_prefixed_registry_and_credentials() {
        with_isolated_npm_config(|| {
            for contents in [
                "\u{feff}registry=https://registry.example/\n//registry.example/:_authToken=TOKEN\n",
                "\u{feff}//registry.example/:_authToken=TOKEN\nregistry=https://registry.example/\n",
            ] {
                let project = project_with_npmrc(contents);
                EnvConfig::with_vars(std::iter::empty::<(&str, &str)>(), |_| {
                    let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                    assert_eq!(config.registry_for_package("pnpm"), "https://registry.example");
                    let url = config.package_version_url("pnpm", "latest");
                    let request =
                        config.apply_auth(http_client().get(url.as_str()), &url).build().unwrap();
                    assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], "Bearer TOKEN");
                });
            }
        });
    }

    #[test]
    fn expands_environment_credential_keys_and_values() {
        with_isolated_npm_config(|| {
            for (key, value) in [
                ("npm_config_//${TEST_AUTH_HOST}/Team/:_authToken", "TOKEN"),
                ("npm_config_//registry.example/Team/:_authToken", "${TEST_AUTH_TOKEN}"),
                ("npm_config_//${TEST_AUTH_HOST}/Team/:_authToken", "${TEST_AUTH_TOKEN}"),
            ] {
                EnvConfig::with_vars(
                    [
                        ("TEST_AUTH_HOST", "Registry.Example"),
                        ("TEST_AUTH_TOKEN", "TOKEN"),
                        (key, value),
                    ],
                    |_| {
                        let config = NpmConfig::load_for_project(None);
                        let url = "https://registry.example/Team/pkg";
                        let request =
                            config.apply_auth(http_client().get(url), url).build().unwrap();
                        assert_eq!(
                            request.headers()[reqwest::header::AUTHORIZATION],
                            "Bearer TOKEN",
                            "{key}={value}"
                        );
                        let other = "https://registry.example/team/pkg";
                        assert!(
                            !config
                                .apply_auth(http_client().get(other), other)
                                .build()
                                .unwrap()
                                .headers()
                                .contains_key(reqwest::header::AUTHORIZATION)
                        );
                    },
                );
            }
        });
    }

    #[test]
    fn preserves_escaped_variables_and_expands_even_backslashes() {
        with_isolated_npm_config(|| {
            EnvConfig::with_vars(
                [
                    ("TEST_EXPANSION", Some("TOKEN")),
                    ("TEST_MISSING", None),
                    // These process environment names must not make invalid npm expressions expand.
                    ("TEST?EXPANSION", Some("TOKEN")),
                    ("TEST{EXPANSION", Some("TOKEN")),
                    ("$TEST_EXPANSION", Some("TOKEN")),
                ],
                |_| {
                    for (input, expected) in [
                        (r"${TEST_EXPANSION}", "TOKEN"),
                        (r"\${TEST_EXPANSION}", "${TEST_EXPANSION}"),
                        (r"\\${TEST_EXPANSION}", r"\TOKEN"),
                        (r"\\\${TEST_EXPANSION}", r"\${TEST_EXPANSION}"),
                        (r"${TEST_MISSING}", "${TEST_MISSING}"),
                        (r"${TEST_MISSING?}", ""),
                        (r"\${TEST_MISSING?}", "${TEST_MISSING?}"),
                        (r"${TEST_EXPANSION", "${TEST_EXPANSION"),
                        (r"${}", "${}"),
                        (r"${?}", "${?}"),
                        (r"${TEST?EXPANSION}", "${TEST?EXPANSION}"),
                        (r"${TEST{EXPANSION}", "${TEST{EXPANSION}"),
                        (r"${$TEST_EXPANSION}", "${$TEST_EXPANSION}"),
                    ] {
                        assert_eq!(ConfigMode::Npm.expand(input), expected, "{input}");
                    }
                    let project = project_with_npmrc(
                        "//registry.example/:_authToken=literal\\${TEST_EXPANSION}\n",
                    );
                    let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                    let url = "https://registry.example/pkg";
                    let request = config.apply_auth(http_client().get(url), url).build().unwrap();
                    assert_eq!(
                        request.headers()[reqwest::header::AUTHORIZATION],
                        "Bearer literal${TEST_EXPANSION}"
                    );
                },
            );
        });
    }

    #[test]
    fn preserves_literal_quotes_in_basic_username() {
        with_isolated_npm_config(|| {
            let project = project_with_npmrc(
                "//registry.example/:username=\"\\\"user\\\"\"\n//registry.example/:_password=cw==\n",
            );
            EnvConfig::with_vars(std::iter::empty::<(&str, &str)>(), |_| {
                let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                let url = "https://registry.example/pkg";
                let request = config.apply_auth(http_client().get(url), url).build().unwrap();
                assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], "Basic InVzZXIiOnM=");
            });
        });
    }

    #[test]
    fn accepts_padded_and_unpadded_basic_passwords() {
        for password in ["cw", "cw==", "c2U", "c2U=", "c2Vj"] {
            let config = NpmConfig {
                values: HashMap::from([
                    ("//registry.example/:username".to_string(), "user".to_string()),
                    ("//registry.example/:_password".to_string(), password.to_string()),
                ]),
            };
            let url = "https://registry.example/pkg";
            let request = config.apply_auth(http_client().get(url), url).build().unwrap();
            let expected = match password {
                "cw" | "cw==" => "Basic dXNlcjpz",
                "c2U" | "c2U=" => "Basic dXNlcjpzZQ==",
                _ => "Basic dXNlcjpzZWM=",
            };
            assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], expected);
        }
        let config = NpmConfig {
            values: HashMap::from([
                ("//registry.example/:username".to_string(), "user".to_string()),
                ("//registry.example/:_password".to_string(), "%%%".to_string()),
            ]),
        };
        let url = "https://registry.example/pkg";
        assert!(
            !config
                .apply_auth(http_client().get(url), url)
                .build()
                .unwrap()
                .headers()
                .contains_key(reqwest::header::AUTHORIZATION)
        );
    }

    // The JS CLI sends this header itself, so it must match what Rust requests send.
    #[test]
    fn authorization_header_matches_request_auth() {
        for credentials in [
            "//registry.example/:_authToken=TOKEN\n",
            "//registry.example/:_auth=dXNlcjpzZWM=\n",
            "//registry.example/:username=user\n//registry.example/:_password=c2Vj\n",
        ] {
            let project = project_with_npmrc(credentials);
            let cwd = AbsolutePath::new(project.path()).unwrap();
            with_isolated_npm_config(|| {
                let url = "https://registry.example/pkg";
                let request = NpmConfig::load_for_cwd(cwd)
                    .apply_auth(http_client().get(url), url)
                    .build()
                    .unwrap();
                assert_eq!(
                    npm_authorization_for_url(cwd, url).as_deref(),
                    Some(request.headers()[reqwest::header::AUTHORIZATION].to_str().unwrap())
                );
            });
        }
    }

    #[test]
    fn test_npm_registry_default() {
        EnvConfig::with_vars([(env_vars::VP_HOME, std::env::temp_dir())], |_| {
            assert_eq!(npm_registry(), "https://registry.npmjs.org");
        });
    }

    #[test]
    fn test_npm_registry_custom() {
        EnvConfig::with_vars(
            [(env_vars::NPM_CONFIG_REGISTRY, "https://registry.npmmirror.com")],
            |_| {
                assert_eq!(npm_registry(), "https://registry.npmmirror.com");
            },
        );
    }

    #[test]
    fn test_npm_tgz_url() {
        let config = NpmConfig { values: HashMap::new() };
        assert_eq!(
            config.package_tgz_url("vite", "7.1.3"),
            "https://registry.npmjs.org/vite/-/vite-7.1.3.tgz"
        );
        assert_eq!(
            config.package_tgz_url("@vitejs/release-scripts", "1.6.0"),
            "https://registry.npmjs.org/@vitejs/release-scripts/-/release-scripts-1.6.0.tgz"
        );
    }

    #[test]
    fn reads_project_registry_and_scoped_registry() {
        let project = project_with_npmrc(
            "registry=https://default.example/\n@yarnpkg:registry=https://yarn.example/\n",
        );
        EnvConfig::with_vars(std::iter::empty::<(&'static str, &'static str)>(), |_| {
            let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
            assert_eq!(config.registry_for_package(""), "https://default.example");
            assert_eq!(config.registry_for_package("@yarnpkg/cli-dist"), "https://yarn.example");
        });
    }

    #[test]
    fn loads_registry_from_caller_provided_workspace() {
        let project = project_with_npmrc("registry=https://target.example\n");
        let cwd = AbsolutePath::new(project.path()).unwrap();
        EnvConfig::with_vars(std::iter::empty::<(&str, &str)>(), |_| {
            let config = NpmConfig::load_for_cwd(cwd);
            assert_eq!(config.registry_for_package("pnpm"), "https://target.example");
        });
    }

    #[test]
    fn loads_registry_from_caller_directory_without_a_package() {
        let directory = TempDir::new().unwrap();
        fs::write(directory.path().join(".npmrc"), "registry=https://target.example\n").unwrap();
        let cwd = AbsolutePath::new(directory.path()).unwrap();
        EnvConfig::with_vars(std::iter::empty::<(&str, &str)>(), |_| {
            let config = NpmConfig::load_for_cwd(cwd);
            assert_eq!(config.registry_for_package("pnpm"), "https://target.example");
        });
    }

    #[test]
    fn empty_registry_values_fall_back() {
        let config = NpmConfig {
            values: HashMap::from([
                ("@yarnpkg:registry".to_string(), String::new()),
                ("registry".to_string(), "https://default.example/".to_string()),
            ]),
        };
        assert_eq!(config.registry_for_package("@yarnpkg/cli-dist"), "https://default.example");

        let config = NpmConfig { values: HashMap::from([("registry".to_string(), String::new())]) };
        assert_eq!(config.registry_for_package("pnpm"), DEFAULT_NPM_REGISTRY);
    }

    #[test]
    fn empty_userconfig_environment_value_is_ignored() {
        EnvConfig::with_vars([("NPM_CONFIG_USERCONFIG", "")], |_| {
            assert_eq!(env_value("userconfig"), None);
        });
    }

    #[test]
    fn npm_config_environment_prefix_is_case_insensitive() {
        let values = npm_config_env_from(
            [(OsString::from("Npm_Config_Registry"), OsString::from("https://example.test"))]
                .into_iter(),
        )
        .collect::<Vec<_>>();
        assert_eq!(
            values,
            vec![("Npm_Config_Registry".to_string(), "https://example.test".to_string())]
        );
    }

    #[cfg(unix)]
    #[test]
    fn non_unicode_environment_entries_are_skipped() {
        use std::os::unix::ffi::OsStringExt;

        let values = npm_config_env_from(
            [
                (OsString::from_vec(vec![0xff]), OsString::from("ignored")),
                (OsString::from("NPM_CONFIG_REGISTRY"), OsString::from_vec(vec![0xff])),
                (OsString::from("NPM_CONFIG_REGISTRY"), OsString::from("https://example.test")),
            ]
            .into_iter(),
        )
        .collect::<Vec<_>>();
        assert_eq!(values.len(), 1);
        assert_eq!(values[0].1, "https://example.test");
    }

    #[test]
    fn environment_registry_overrides_project() {
        let project = project_with_npmrc("registry=https://project.example\n");
        EnvConfig::with_vars([(env_vars::NPM_CONFIG_REGISTRY, "https://env.example")], |_| {
            let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
            assert_eq!(config.registry_for_package(""), "https://env.example")
        });
    }

    #[cfg(unix)]
    #[test]
    fn lowercase_registry_environment_variable_takes_precedence() {
        EnvConfig::with_vars(
            [
                (env_vars::NPM_CONFIG_REGISTRY, "https://lower.example"),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, "https://upper.example"),
            ],
            |_| {
                let config = NpmConfig::load_for_project(None);
                assert_eq!(config.registry_for_package(""), "https://lower.example");
            },
        );
    }

    #[test]
    fn expands_auth_token_and_matches_longest_url_path() {
        let project = project_with_npmrc(
            "//registry.example/:_authToken=HOST\n//registry.example/team/:_authToken=${TEST_NPM_TOKEN}\n",
        );
        vp_shared::EnvConfig::with_vars([("TEST_NPM_TOKEN", "TEAM")], |_| {
            let request = NpmConfig::load_for_project(Some(project.path().to_path_buf()))
                .apply_auth(
                    http_client().get("https://registry.example/team/pkg"),
                    "https://registry.example/team/pkg",
                )
                .build()
                .unwrap();
            assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], "Bearer TEAM");
        });
    }

    #[test]
    fn expands_registry_and_credential_keys_before_normalization() {
        let project = project_with_npmrc(
            "registry=https://${TEST_REGISTRY_HOST}/Team/\n//${TEST_REGISTRY_HOST}/Team/:_authToken=${TEST_NPM_TOKEN}\n",
        );
        EnvConfig::with_vars(
            [
                ("TEST_REGISTRY_HOST", Some("Registry.Example")),
                ("TEST_NPM_TOKEN", Some("TEAM")),
                (env_vars::NPM_CONFIG_REGISTRY, None),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None),
            ],
            |_| {
                let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                assert_eq!(config.registry_for_package("pnpm"), "https://Registry.Example/Team");
                let url = config.package_version_url("pnpm", "latest");
                let request =
                    config.apply_auth(http_client().get(url.as_str()), &url).build().unwrap();
                assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], "Bearer TEAM");
                let other_url = "https://registry.example/team/pnpm/latest";
                let other =
                    config.apply_auth(http_client().get(other_url), other_url).build().unwrap();
                assert!(!other.headers().contains_key(reqwest::header::AUTHORIZATION));
            },
        );
    }

    #[test]
    fn empty_credentials_fall_back_to_parent_auth_path() {
        let config = NpmConfig {
            values: HashMap::from([
                ("//registry.example/team/:_authtoken".to_string(), String::new()),
                ("//registry.example/:_authtoken".to_string(), "HOST".to_string()),
            ]),
        };
        let request = config
            .apply_auth(
                http_client().get("https://registry.example/team/pkg"),
                "https://registry.example/team/pkg",
            )
            .build()
            .unwrap();
        assert_eq!(request.headers()[reqwest::header::AUTHORIZATION], "Bearer HOST");
    }

    #[test]
    fn parses_inline_comments_and_escapes_in_npmrc_values() {
        let project = project_with_npmrc(
            "registry=https://registry.example/ ; mirror\n\
             //registry.example/:_authToken=SECRET # CI\n\
             quoted=\"value # retained\"\n\
             fragment=https://example.test/\\#retained\n\
             semicolon=left\\;right ; removed\n",
        );
        // Keep other tests' registry overrides from replacing the .npmrc value.
        EnvConfig::with_vars(
            [
                (env_vars::NPM_CONFIG_REGISTRY, None::<&str>),
                (env_vars::NPM_CONFIG_REGISTRY_UPPER, None::<&str>),
            ],
            |_| {
                let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
                assert_eq!(config.registry_for_package("pnpm"), "https://registry.example");
                assert_eq!(config.values["//registry.example/:_authtoken"], "SECRET");
                assert_eq!(config.values["quoted"], "value # retained");
                assert_eq!(config.values["fragment"], "https://example.test/#retained");
                assert_eq!(config.values["semicolon"], "left;right");
            },
        );
    }

    #[test]
    fn does_not_send_auth_to_another_host() {
        let config = NpmConfig {
            values: HashMap::from([(
                "//registry.example/:_authtoken".to_string(),
                "SECRET".to_string(),
            )]),
        };
        let request = config
            .apply_auth(http_client().get("https://other.example/pkg"), "https://other.example/pkg")
            .build()
            .unwrap();
        assert!(!request.headers().contains_key(reqwest::header::AUTHORIZATION));
    }

    #[test]
    fn supports_encoded_and_username_password_basic_auth() {
        let encoded = base64_simd::STANDARD.encode_to_string("user:secret");
        let config = NpmConfig {
            values: HashMap::from([
                ("//encoded.example/:_auth".to_string(), encoded.clone()),
                ("//split.example/:username".to_string(), "user".to_string()),
                (
                    "//split.example/:_password".to_string(),
                    base64_simd::STANDARD.encode_to_string("secret"),
                ),
            ]),
        };
        for host in ["encoded.example", "split.example"] {
            let url = vt_str::format!("https://{host}/pkg");
            let request =
                config.apply_auth(http_client().get(url.as_str()), url.as_str()).build().unwrap();
            assert_eq!(
                request.headers()[reqwest::header::AUTHORIZATION],
                vt_str::format!("Basic {encoded}").as_str()
            );
        }
    }

    #[test]
    fn accepts_auth_paths_with_or_without_a_trailing_slash() {
        with_isolated_npm_config(|| {
            let project = project_with_npmrc(
                "//registry.example/team:_authToken=NO_SLASH\n//registry.example/other/:_authToken=SLASH\n",
            );
            let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));
            for (path, token) in [("team/pkg", "NO_SLASH"), ("other/pkg", "SLASH")] {
                let url = vt_str::format!("https://registry.example/{path}");
                let request = config
                    .apply_auth(http_client().get(url.as_str()), url.as_str())
                    .build()
                    .unwrap();
                assert_eq!(
                    request.headers()[reqwest::header::AUTHORIZATION],
                    vt_str::format!("Bearer {token}").as_str()
                );
            }
        });
    }

    #[test]
    fn registry_auth_preserves_exact_path_boundaries() {
        let client = http_client();
        for credentials in [
            vec![("_authtoken", "SECRET".to_string())],
            vec![("_auth", base64_simd::STANDARD.encode_to_string("user:secret"))],
            vec![
                ("username", "user".to_string()),
                ("_password", base64_simd::STANDARD.encode_to_string("secret")),
            ],
        ] {
            let config = NpmConfig {
                values: credentials
                    .into_iter()
                    .map(|(key, value)| {
                        (
                            vt_str::format!("//registry.example/team/private/:{key}").to_string(),
                            value,
                        )
                    })
                    .collect(),
            };
            for (path, authenticated) in [
                ("/team/private/pkg", true),
                ("/team/private/", true),
                ("/team/private//pkg", true),
                ("/team//private/pkg", false),
                ("//team/private/pkg", false),
                ("/team/private", false),
                ("/team/private-other/pkg", false),
            ] {
                let url = vt_str::format!("https://registry.example{path}");
                let request = config.apply_auth(client.get(url.as_str()), &url).build().unwrap();
                assert_eq!(
                    request.headers().contains_key(reqwest::header::AUTHORIZATION),
                    authenticated,
                    "unexpected authentication for {path}"
                );
                assert_eq!(request.url().path(), path);
            }
        }
    }

    #[test]
    fn registry_auth_matches_credentials_with_repeated_slashes() {
        let config = NpmConfig {
            values: HashMap::from([
                ("//registry.example/team//private/:_authtoken".to_string(), "EXACT".to_string()),
                ("//registry.example/team/:_authtoken".to_string(), "PARENT".to_string()),
            ]),
        };
        let client = http_client();
        for (path, token) in [
            ("/team//private/pkg", "EXACT"),
            ("/team/private/pkg", "PARENT"),
            ("/team//private", "PARENT"),
        ] {
            let url = vt_str::format!("https://registry.example{path}");
            let request = config.apply_auth(client.get(url.as_str()), &url).build().unwrap();
            assert_eq!(
                request.headers()[reqwest::header::AUTHORIZATION],
                vt_str::format!("Bearer {token}").as_str()
            );
        }
    }

    #[test]
    fn registry_auth_paths_remain_case_sensitive() {
        with_isolated_npm_config(|| {
            let project = project_with_npmrc("//registry.example/Team/:_authToken=SECRET\n");
            let config = NpmConfig::load_for_project(Some(project.path().to_path_buf()));

            let matching = config
                .apply_auth(
                    http_client().get("https://registry.example/Team/pkg"),
                    "https://registry.example/Team/pkg",
                )
                .build()
                .unwrap();
            assert_eq!(matching.headers()[reqwest::header::AUTHORIZATION], "Bearer SECRET");

            let different_case = config
                .apply_auth(
                    http_client().get("https://registry.example/team/pkg"),
                    "https://registry.example/team/pkg",
                )
                .build()
                .unwrap();
            assert!(!different_case.headers().contains_key(reqwest::header::AUTHORIZATION));
        });
    }
}
