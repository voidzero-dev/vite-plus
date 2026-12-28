//! Tell apart the registries that `vp dlx` downloads a package from.

use std::{env, io::ErrorKind};

use cow_utils::CowUtils;
use sha2::{Digest, Sha256};
use vp_shared::EnvConfig;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::{
    PackageManagerType,
    config::{NpmConfig, npm_registry_for_scope},
    package_manager::resolve_environment_package_manager_spec,
    pnpm_switch::{WORKSPACE_MANIFEST, global_config_dir},
    spec::package_manager_override,
};

/// Identify the registry that `vp dlx <package>` uses in `cwd`.
///
/// Each package manager finds its registry in other places. This covers every setting that
/// the selected one can read, so equal results mean the same registry, but different results
/// can too. Registry URLs can contain credentials, so the result is a digest.
///
/// Return `None` if the registry also depends on something that is not covered.
#[must_use]
pub fn dlx_registry_fingerprint(cwd: &AbsolutePath, package: &str) -> Option<String> {
    let (kind, version) = selected_package_manager(cwd)?;
    let scope = package.strip_prefix('@').and_then(|rest| rest.split_once('/')).map(|(s, _)| s);
    let home = &EnvConfig::get().user_home;
    let mut settings = Settings::default();

    settings.add(&kind.to_string());
    settings.add(&npm_registry_for_scope(cwd, scope));
    for dir in cwd.as_path().ancestors().filter_map(AbsolutePath::new) {
        settings.add_npmrc(&dir.join(".npmrc"), scope);
    }
    let mut variables: Vec<_> = env::vars_os()
        .filter_map(|(name, value)| {
            let name = name.to_string_lossy().into_owned();
            let lower = name.cow_to_ascii_lowercase();
            if !lower.contains("registry") {
                return None;
            }
            // Windows ignores the case of a name, and the parent process decides which one it has.
            let name = if cfg!(windows) { lower.into_owned() } else { name };
            Some((name, value))
        })
        .collect();
    variables.sort();
    for (name, value) in variables {
        settings.add(&name);
        settings.add(&value.to_string_lossy());
    }

    match kind {
        PackageManagerType::Npm => {}
        PackageManagerType::Pnpm => {
            settings.add_project_files(cwd, WORKSPACE_MANIFEST, "${")?;
            if let Some(dir) = global_config_dir() {
                settings.add_npmrc(&dir.join("rc"), scope);
                settings.add_npmrc(&dir.join("auth.ini"), scope);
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

#[derive(Default)]
struct Settings(Sha256);

impl Settings {
    fn add(&mut self, value: &str) {
        self.0.update(value);
        self.0.update([0]);
    }

    fn add_npmrc(&mut self, path: &AbsolutePath, scope: Option<&str>) {
        let config = NpmConfig::load_file(path);
        for (name, registry) in config.own_registries(scope) {
            self.add(&name);
            self.add(registry);
        }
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

    /// The fingerprint of `package` in a project with `files`, which has its own home.
    fn fingerprint(package: &str, files: &[(&str, &str)]) -> Option<String> {
        let dir = TempDir::new().unwrap();
        let project = dir.path().join("project");
        let home = dir.path().join("home");
        for (path, content) in files {
            let path = dir.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        fs::create_dir_all(project.join("src")).unwrap();
        fs::create_dir_all(&home).unwrap();
        let home = Some(home.as_os_str());
        with_isolated_npm_config(|| {
            EnvConfig::with_vars(
                [
                    ("HOME", home),
                    ("USERPROFILE", home),
                    ("XDG_CONFIG_HOME", home),
                    ("PNPM_CONFIG_HOME", None),
                    (vp_shared::env_vars::VP_PACKAGE_MANAGER, None),
                ],
                |_| {
                    dlx_registry_fingerprint(
                        AbsolutePath::new(&project.join("src")).unwrap(),
                        package,
                    )
                },
            )
        })
    }

    fn manifest(package_manager: &str) -> String {
        vt_str::format!(r#"{{ "packageManager": "{package_manager}" }}"#).to_string()
    }

    #[test]
    fn projects_with_the_same_registry_share_a_fingerprint() {
        let npm = manifest("npm@11.0.0");
        let package_json = ("project/package.json", npm.as_str());
        let default = fingerprint("pkg", &[package_json]).unwrap();
        for npmrc in [
            "engine-strict=true\n",
            "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n",
            "@other:registry=https://other.example/\n",
        ] {
            let files = [package_json, ("project/.npmrc", npmrc)];
            assert_eq!(fingerprint("pkg", &files).as_ref(), Some(&default), "{npmrc}");
        }

        let custom = [package_json, ("project/.npmrc", "registry=https://a.example/\n")];
        let other = [package_json, ("project/.npmrc", "registry=https://b.example/\n")];
        let nested = [package_json, ("project/src/.npmrc", "registry=https://a.example/\n")];
        let fingerprints = [&custom, &other, &nested].map(|files| fingerprint("pkg", files));
        assert_eq!(fingerprint("pkg", &custom), fingerprints[0]);
        for (index, fingerprint) in fingerprints.iter().enumerate() {
            assert!(fingerprint.is_some());
            assert_ne!(fingerprint.as_ref(), Some(&default));
            assert!(!fingerprints[..index].contains(fingerprint));
        }

        let scoped = [package_json, ("project/.npmrc", "@acme:registry=https://a.example/\n")];
        assert_ne!(fingerprint("@acme/pkg", &scoped), fingerprint("@acme/pkg", &[package_json]));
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
            let default = fingerprint("pkg", &[package_json]);
            let custom = fingerprint("pkg", &[package_json, (path, content)]);
            assert!(default.is_some() && custom.is_some(), "{path}");
            assert_ne!(custom, default, "{path}");

            // npm reads none of these files.
            let npm = manifest("npm@11.0.0");
            let npm = ("project/package.json", npm.as_str());
            assert_eq!(fingerprint("pkg", &[npm, (path, content)]), fingerprint("pkg", &[npm]));
        }

        let versions = ["npm@11.0.0", "pnpm@11.0.0", "yarn@1.22.22", "yarn@4.9.0", "bun@1.3.0"];
        let fingerprints = versions
            .map(|version| fingerprint("pkg", &[("project/package.json", &manifest(version))]));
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
        ] {
            let package_json = manifest(package_manager);
            let files = [("project/package.json", package_json.as_str()), (path, content)];
            assert_eq!(fingerprint("pkg", &files), None, "{path}");
        }

        // `$react` in the overrides of pnpm is a reference to a dependency.
        let package_json = manifest("pnpm@11.0.0");
        let workspace = "registry: https://a.example/\noverrides:\n  react: $react\n";
        let files = [
            ("project/package.json", package_json.as_str()),
            ("project/pnpm-workspace.yaml", workspace),
        ];
        assert!(fingerprint("pkg", &files).is_some());
        assert_eq!(fingerprint("pkg", &[("project/package.json", "{")]), None);
    }
}
