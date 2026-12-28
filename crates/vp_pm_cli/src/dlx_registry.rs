//! Tell apart the registries that `vp dlx` downloads a package from.

use std::{env, fs, io::ErrorKind, path::PathBuf};

use cow_utils::CowUtils;
use sha2::{Digest, Sha256};
use vp_shared::EnvConfig;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::{
    PackageManagerType,
    config::NpmConfig,
    package_manager::resolve_environment_package_manager_spec,
    pnpm_switch::{WORKSPACE_MANIFEST, global_config_dir},
    spec::package_manager_override,
};

/// Identify the registry that `vp dlx` uses in `cwd`.
///
/// Each package manager finds its registry in other places. This covers every setting that
/// the selected one can read, so equal results mean the same registry, but different results
/// can too. Registry URLs can contain credentials, so the result is a digest.
///
/// Return `None` if the registry also depends on something that is not covered.
#[must_use]
pub fn dlx_registry_fingerprint(cwd: &AbsolutePath) -> Option<String> {
    let (kind, version) = selected_package_manager(cwd)?;
    let home = &EnvConfig::get().user_home;
    let mut settings = Settings::default();

    settings.add(&kind.to_string());
    let npm_config = NpmConfig::load_for_cwd(cwd);
    settings.add_npm_config(&npm_config)?;
    for dir in cwd.as_path().ancestors() {
        settings.add_npmrc(dir.join(".npmrc"))?;
    }
    if let Some(path) = npm_config.selected_global_config(cwd) {
        settings.add_npmrc(path)?;
    } else if default_global_configs()
        .into_iter()
        .any(|path| !NpmConfig::load_file(path).registry_settings().is_empty())
    {
        // Only npm knows which of them it reads.
        return None;
    }
    let mut variables: Vec<_> = env::vars_os()
        .filter_map(|(name, value)| {
            let name = name.to_string_lossy().into_owned();
            let lower = name.cow_to_ascii_lowercase();
            if !["registry", "npmrc_auth_file"].iter().any(|word| lower.contains(word)) {
                return None;
            }
            // Windows ignores the case of a name, and the parent process decides which one it has.
            let name = if cfg!(windows) { lower.into_owned() } else { name };
            Some((name, value))
        })
        .collect();
    variables.sort();
    for (name, value) in variables {
        if name.cow_to_ascii_lowercase().contains("npmrc_auth_file") {
            return None;
        }
        settings.add(&name);
        settings.add(&value.to_string_lossy());
    }

    match kind {
        PackageManagerType::Npm => {}
        PackageManagerType::Pnpm => {
            settings.add_project_files(cwd, WORKSPACE_MANIFEST, "${")?;
            if let Some(dir) = global_config_dir() {
                settings.add_npmrc(dir.join("rc").into_path_buf())?;
                settings.add_npmrc(dir.join("auth.ini").into_path_buf())?;
                settings.add_file(&dir.join("config.yaml"), "${")?;
            }
        }
        PackageManagerType::Yarn => {
            // Yarn 1 has no `dlx`, so npx downloads the package.
            let major = version.trim_start_matches(|char: char| !char.is_ascii_digit());
            settings.add(if major == "1" || major.starts_with("1.") { "npx" } else { "dlx" });
            settings.add_project_files(cwd, ".yarnrc.yml", "${")?;
            settings.add_file(&home.join(".yarnrc.yml"), "${")?;
        }
        PackageManagerType::Bun => {
            settings.add_project_files(cwd, "bunfig.toml", "$")?;
            settings.add_file(&home.join(".bunfig.toml"), "$")?;
            if let Some(dir) = env::var_os(vp_shared::env_vars::XDG_CONFIG_HOME)
                .and_then(|dir| AbsolutePathBuf::new(dir.into()))
            {
                settings.add_file(&dir.join(".bunfig.toml"), "$")?;
            }
        }
    }
    Some(hex::encode(settings.0.finalize()))
}

/// The package manager that `dispatch` runs, without a download.
fn selected_package_manager(cwd: &AbsolutePath) -> Option<(PackageManagerType, Str)> {
    if let Some((kind, version, _)) = package_manager_override().ok()? {
        return Some((kind, version.into()));
    }
    let selected = resolve_environment_package_manager_spec(cwd, None).ok()?;
    Some(selected.map_or((PackageManagerType::Pnpm, Str::default()), |selected| {
        (selected.package_manager_type, selected.version)
    }))
}

/// Each global npmrc that npm can use if no setting selects one. It belongs to the Node.js that
/// runs npm: one that Vite+ manages, or one on `PATH`.
fn default_global_configs() -> Vec<PathBuf> {
    // `vp_js_runtime` installs them there.
    let managed = EnvConfig::get().dirs.data.join("js_runtime").join("node");
    let mut prefixes: Vec<_> =
        fs::read_dir(managed).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
    for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
        let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        // npm starts from the path in `PATH`, and other tools from the real one.
        for node in fs::canonicalize(&node).into_iter().chain([node]) {
            prefixes
                .extend(node.ancestors().nth(if cfg!(windows) { 1 } else { 2 }).map(Into::into));
        }
    }
    if cfg!(windows)
        && let Some(dir) = env::var_os("APPDATA")
    {
        prefixes.push(PathBuf::from(dir).join("npm"));
    }
    prefixes.into_iter().map(|prefix| prefix.join("etc").join("npmrc")).collect()
}

#[derive(Default)]
struct Settings(Sha256);

impl Settings {
    fn add(&mut self, value: &str) {
        self.0.update(value);
        self.0.update([0]);
    }

    fn add_npmrc(&mut self, path: PathBuf) -> Option<()> {
        self.add_npm_config(&NpmConfig::load_file(path))
    }

    /// Return `None` if pnpm reads another npmrc file.
    fn add_npm_config(&mut self, config: &NpmConfig) -> Option<()> {
        if config.values.contains_key("npmrc-auth-file") {
            return None;
        }
        for (name, value) in config.registry_settings() {
            self.add(name);
            self.add(value);
        }
        Some(())
    }

    /// Add `name` from `cwd` and each directory above it.
    fn add_project_files(&mut self, cwd: &AbsolutePath, name: &str, variable: &str) -> Option<()> {
        cwd.as_path()
            .ancestors()
            .filter_map(AbsolutePath::new)
            .try_for_each(|dir| self.add_file(&dir.join(name), variable))
    }

    /// Add a YAML or TOML file if it configures a registry. Return `None` if it cannot be
    /// read, or if `variable`, the start of a reference to an environment variable, is in it.
    fn add_file(&mut self, path: &AbsolutePath, variable: &str) -> Option<()> {
        let content = match std::fs::read_to_string(path.as_path()) {
            Ok(content) => content,
            Err(error) if error.kind() == ErrorKind::NotFound => return Some(()),
            Err(_) => return None,
        };
        // Such as `registries`, `npmRegistryServer`, `npmScopes`, and `[install.scopes]`.
        let lower = content.cow_to_ascii_lowercase();
        if lower.contains("npmrcauthfile") {
            return None;
        }
        if ["registry", "registries", "scopes"].iter().any(|word| lower.contains(word)) {
            if content.contains(variable) {
                return None;
            }
            self.add(&content);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::TempDir;

    use super::*;
    use crate::config::with_isolated_npm_config;

    /// The fingerprint in a project with `files`, which has its own home.
    fn fingerprint(files: &[(&str, &str)]) -> Option<String> {
        fingerprint_with(files, &[("NPM_CONFIG_GLOBALCONFIG", "none")])
    }

    /// The values in `vars` are paths next to the project.
    fn fingerprint_with(files: &[(&str, &str)], vars: &[(&'static str, &str)]) -> Option<String> {
        let dir = TempDir::new().unwrap();
        let path = |name: &str| dir.path().join(name).into_os_string();
        for (path, content) in files {
            let path = dir.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        fs::create_dir_all(path("project/src")).unwrap();
        fs::create_dir_all(path("home")).unwrap();
        let (home, bin) = (path("home"), path("system/bin"));
        let vars: Vec<_> = vars.iter().map(|(name, value)| (*name, path(value))).collect();
        with_isolated_npm_config(|| {
            let isolated = [
                ("HOME", Some(home.as_os_str())),
                ("USERPROFILE", Some(home.as_os_str())),
                ("XDG_CONFIG_HOME", Some(home.as_os_str())),
                ("APPDATA", Some(home.as_os_str())),
                ("PATH", Some(bin.as_os_str())),
                ("VP_HOME", Some(home.as_os_str())),
                ("PNPM_CONFIG_HOME", None),
                ("PREFIX", None),
                ("npm_config_prefix", None),
                ("NPM_CONFIG_PREFIX", None),
                ("NPM_CONFIG_GLOBALCONFIG", None),
                (vp_shared::env_vars::VP_PACKAGE_MANAGER, None),
            ];
            let vars = vars.iter().map(|(name, value)| (*name, Some(value.as_os_str())));
            EnvConfig::with_vars(isolated.into_iter().chain(vars), |_| {
                dlx_registry_fingerprint(AbsolutePath::new(&path("project/src")).unwrap())
            })
        })
    }

    fn manifest(package_manager: &str) -> String {
        vt_str::format!(r#"{{ "packageManager": "{package_manager}" }}"#).to_string()
    }

    #[test]
    fn projects_with_the_same_registry_share_a_fingerprint() {
        let npm = manifest("npm@11.0.0");
        let package_json = ("project/package.json", npm.as_str());
        let default = fingerprint(&[package_json]).unwrap();
        for npmrc in ["engine-strict=true\n", "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n"] {
            let files = [package_json, ("project/.npmrc", npmrc)];
            assert_eq!(fingerprint(&files).as_ref(), Some(&default), "{npmrc}");
        }

        let custom = [package_json, ("project/.npmrc", "registry=https://a.example/\n")];
        let other = [package_json, ("project/.npmrc", "registry=https://b.example/\n")];
        let nested = [package_json, ("project/src/.npmrc", "registry=https://a.example/\n")];
        let fingerprints = [&custom, &other, &nested].map(|files| fingerprint(files));
        assert_eq!(fingerprint(&custom), fingerprints[0]);
        for (index, fingerprint) in fingerprints.iter().enumerate() {
            assert!(fingerprint.is_some());
            assert_ne!(fingerprint.as_ref(), Some(&default));
            assert!(!fingerprints[..index].contains(fingerprint));
        }

        // npm downloads a package without a scope from the registry of its `scope` setting.
        let scoped = [
            "@acme:registry=https://a.example/\n",
            "scope=@acme\n@acme:registry=https://a.example/\n",
            "scope=@acme\n@acme:registry=https://b.example/\n",
        ]
        .map(|npmrc| fingerprint(&[package_json, ("project/.npmrc", npmrc)]));
        for (index, fingerprint) in scoped.iter().enumerate() {
            assert!(fingerprint.is_some());
            assert_ne!(fingerprint.as_ref(), Some(&default));
            assert!(!scoped[..index].contains(fingerprint));
        }
    }

    #[test]
    fn a_global_npmrc_counts_if_a_setting_selects_it() {
        let npm = manifest("npm@11.0.0");
        let files = [
            ("project/package.json", npm.as_str()),
            ("a/etc/npmrc", "registry=https://a.example/\n"),
            ("b/etc/npmrc", "registry=https://b.example/\n"),
            ("empty/etc/npmrc", "fund=false\n"),
        ];
        let default = fingerprint_with(&files, &[]);
        assert!(default.is_some());
        for name in ["NPM_CONFIG_PREFIX", "PREFIX"] {
            assert_eq!(fingerprint_with(&files, &[(name, "empty")]), default);
            let a = fingerprint_with(&files, &[(name, "a")]);
            let b = fingerprint_with(&files, &[(name, "b")]);
            assert!(a.is_some() && b.is_some(), "{name}");
            assert!(a != b && a != default && b != default, "{name}");
        }
        let selected = fingerprint_with(&files, &[("NPM_CONFIG_GLOBALCONFIG", "a/etc/npmrc")]);
        assert!(selected.is_some() && selected != default);
    }

    #[test]
    fn a_global_npmrc_of_a_node_installation_is_unknown() {
        let npm = manifest("npm@11.0.0");
        let package_json = ("project/package.json", npm.as_str());
        let system = if cfg!(windows) { "system/bin/node.exe" } else { "system/bin/node" };
        let system_npmrc = if cfg!(windows) { "system/bin/etc/npmrc" } else { "system/etc/npmrc" };
        let managed_npmrc = "home/js_runtime/node/24.0.0/etc/npmrc";
        for path in [system_npmrc, managed_npmrc] {
            let with =
                |content| fingerprint_with(&[package_json, (system, ""), (path, content)], &[]);
            assert!(with("fund=false\n").is_some(), "{path}");
            assert_eq!(with("registry=https://a.example/\n"), None, "{path}");
        }
    }

    #[test]
    fn each_package_manager_has_its_own_settings() {
        for (package_manager, path, content) in [
            (
                "pnpm@11.0.0",
                "project/pnpm-workspace.yaml",
                "registries:\n  default: https://a.example/\n",
            ),
            ("pnpm@11.0.0", "home/pnpm/config.yaml", "registry: https://a.example/\n"),
            ("pnpm@11.0.0", "home/pnpm/rc", "registry=https://a.example/\n"),
            ("yarn@4.9.0", "project/.yarnrc.yml", "npmRegistryServer: https://a.example/\n"),
            ("yarn@4.9.0", "home/.yarnrc.yml", "npmScopes:\n  acme: {}\n"),
            ("bun@1.3.0", "project/bunfig.toml", "[install]\nregistry = \"https://a.example/\"\n"),
            ("bun@1.3.0", "home/.bunfig.toml", "[install.scopes]\nacme = \"https://a.example/\"\n"),
        ] {
            let package_json = manifest(package_manager);
            let package_json = ("project/package.json", package_json.as_str());
            let default = fingerprint(&[package_json]);
            let custom = fingerprint(&[package_json, (path, content)]);
            assert!(default.is_some() && custom.is_some(), "{path}");
            assert_ne!(custom, default, "{path}");

            // npm reads none of these files.
            let npm = manifest("npm@11.0.0");
            let npm = ("project/package.json", npm.as_str());
            assert_eq!(fingerprint(&[npm, (path, content)]), fingerprint(&[npm]));
        }

        let versions = ["npm@11.0.0", "pnpm@11.0.0", "yarn@1.22.22", "yarn@4.9.0", "bun@1.3.0"];
        let fingerprints =
            versions.map(|version| fingerprint(&[("project/package.json", &manifest(version))]));
        for (index, fingerprint) in fingerprints.iter().enumerate() {
            assert!(!fingerprints[..index].contains(fingerprint), "{}", versions[index]);
        }
    }

    #[test]
    fn a_registry_from_a_variable_is_unknown() {
        for (package_manager, path, content) in [
            ("pnpm@11.0.0", "project/pnpm-workspace.yaml", "registry: ${REGISTRY}\n"),
            ("yarn@4.9.0", "project/.yarnrc.yml", "npmRegistryServer: \"${SERVER:-a}\"\n"),
            ("bun@1.3.0", "project/bunfig.toml", "[install]\nregistry = \"$SERVER\"\n"),
            // Another file that can have a registry
            ("pnpm@11.0.0", "home/pnpm/config.yaml", "npmrcAuthFile: ~/work.npmrc\n"),
        ] {
            let package_json = manifest(package_manager);
            let files = [("project/package.json", package_json.as_str()), (path, content)];
            assert_eq!(fingerprint(&files), None, "{path}");
        }

        // `$react` in the overrides of pnpm is a reference to a dependency.
        let package_json = manifest("pnpm@11.0.0");
        let workspace = "registry: https://a.example/\noverrides:\n  react: $react\n";
        let files = [
            ("project/package.json", package_json.as_str()),
            ("project/pnpm-workspace.yaml", workspace),
        ];
        assert!(fingerprint(&files).is_some());
        assert_eq!(fingerprint(&[("project/package.json", "{")]), None);
    }
}
