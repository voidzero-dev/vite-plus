//! Tell apart the registries that `vp dlx` downloads a package from.

use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use cow_utils::CowUtils;
use sha2::{Digest, Sha256};
use vp_shared::EnvConfig;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use crate::{
    PackageManagerType,
    config::{NpmConfig, config_path},
    package_manager::resolve_environment_package_manager_spec,
    pnpm_switch::{
        OTHER_PROJECT_MARKERS, PROJECT_MANIFESTS, WORKSPACE_MANIFEST, default_global_config_dir,
        global_config_dir,
    },
    spec::package_manager_override,
};

/// The variables that the package managers read their settings from, in lower case.
const VARIABLE_PREFIXES: [&str; 4] = ["npm_config_", "pnpm_config_", "yarn_", "bun_config_"];

/// The settings that select an npmrc file.
const NPMRC_SELECTORS: [&str; 4] = ["userconfig", "globalconfig", "npmrc-auth-file", "prefix"];

/// Identify the registry that `vp dlx` uses in `cwd`.
///
/// Each package manager and each version finds its registry in another way. So this does not
/// resolve the registry, but covers everything that it can depend on: the package manager, the
/// variables with its settings, and each file that a setting or a default selects. Equal
/// results mean the same registry, but different results can too. The settings can contain
/// credentials, so the result is a digest.
///
/// Return `None` if the registry also depends on something that is not covered.
#[must_use]
pub fn dlx_registry_fingerprint(cwd: &AbsolutePath) -> Option<String> {
    let (kind, version) = selected_package_manager(cwd)?;
    let config = EnvConfig::get();
    let home = &config.user_home;

    let mut defaults = Settings::new(cwd, home);
    default_global_npmrcs().into_iter().try_for_each(|path| defaults.add_npmrc(path))?;
    if defaults.has_registry {
        // Only npm knows which of them it reads.
        return None;
    }

    let mut settings = Settings::new(cwd, home);
    settings.add(&kind.to_string());
    settings.add(&version);
    settings.add_variables()?;
    settings.add_npmrc(home.join(".npmrc").into_path_buf())?;
    settings.add_project_npmrcs()?;
    match kind {
        PackageManagerType::Npm => {}
        PackageManagerType::Pnpm => {
            settings.add_project_files(WORKSPACE_MANIFEST, "${")?;
            for dir in [global_config_dir(), default_global_config_dir()].into_iter().flatten() {
                settings.add_npmrc(dir.join("rc").into_path_buf())?;
                settings.add_npmrc(dir.join("auth.ini").into_path_buf())?;
                settings.add_file(&dir.join("config.yaml"), "${")?;
            }
        }
        PackageManagerType::Yarn => {
            settings.add_project_files(".yarnrc.yml", "${")?;
            settings.add_file(&home.join(".yarnrc.yml"), "${")?;
        }
        PackageManagerType::Bun => {
            settings.add_project_files("bunfig.toml", "$")?;
            settings.add_file(&home.join(".bunfig.toml"), "$")?;
            if let Some(dir) = env::var_os(vp_shared::env_vars::XDG_CONFIG_HOME)
                .and_then(|dir| AbsolutePathBuf::new(dir.into()))
            {
                settings.add_file(&dir.join(".bunfig.toml"), "$")?;
            }
        }
    }
    Some(hex::encode(settings.digest.finalize()))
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

/// Each global npmrc that npm can use if no setting selects one, and the npmrc of npm itself.
/// They belong to the Node.js that runs npm: one that Vite+ manages, or one on `PATH`.
fn default_global_npmrcs() -> Vec<PathBuf> {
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
    let npm = if cfg!(windows) { "node_modules/npm" } else { "lib/node_modules/npm" };
    prefixes
        .into_iter()
        .flat_map(|prefix| [global_npmrc(&prefix), prefix.join(npm).join("npmrc")])
        .collect()
}

fn global_npmrc(prefix: &Path) -> PathBuf {
    prefix.join("etc").join("npmrc")
}

/// Everything that the registry depends on.
struct Settings<'a> {
    cwd: &'a AbsolutePath,
    home: &'a AbsolutePath,
    digest: Sha256,
    has_registry: bool,
    /// The files that are covered. Each one can select others.
    npmrcs: Vec<PathBuf>,
}

impl<'a> Settings<'a> {
    fn new(cwd: &'a AbsolutePath, home: &'a AbsolutePath) -> Self {
        Self { cwd, home, digest: Sha256::new(), has_registry: false, npmrcs: Vec::new() }
    }

    fn add(&mut self, value: &str) {
        self.digest.update(value);
        self.digest.update([0]);
    }

    /// Add which file the next settings are from, because a package manager can ignore one of
    /// them. Projects with equal settings use the same registry, so their directory does not
    /// count.
    fn add_source(&mut self, path: &Path) {
        let in_project = path
            .parent()
            .is_some_and(|dir| self.cwd.as_path().starts_with(dir) && dir != self.home.as_path());
        let source =
            if in_project { path.file_name().unwrap_or_default() } else { path.as_os_str() };
        self.add(&source.to_string_lossy());
    }

    /// Add every setting in the environment, also one that is not about a registry:
    /// `NPM_CONFIG_LOCATION`, for example, decides whether npm reads the project's npmrc.
    fn add_variables(&mut self) -> Option<()> {
        let mut variables: Vec<_> = env::vars_os()
            .filter_map(|(name, value)| {
                let name = name.to_string_lossy().into_owned();
                let lower = name.cow_to_ascii_lowercase().into_owned();
                let setting = VARIABLE_PREFIXES
                    .iter()
                    .find_map(|prefix| lower.strip_prefix(prefix))
                    .or_else(|| ["PREFIX", "DESTDIR"].contains(&name.as_str()).then_some(&lower))?
                    .cow_replace('_', "-")
                    .into_owned();
                // Credentials for one registry
                if value.is_empty() || setting.starts_with("//") {
                    return None;
                }
                // Windows ignores the case of a name, and the parent process decides which one
                // it has.
                let name = if cfg!(windows) { lower } else { name };
                Some((name, setting, value.to_string_lossy().into_owned()))
            })
            .collect();
        variables.sort();
        for (name, setting, value) in variables {
            if value.contains("${") {
                return None;
            }
            self.add(&name);
            self.add(&value);
            self.add_selected(&setting, &value)?;
        }
        Some(())
    }

    /// Add the npmrc in `cwd` and in each directory above it. The project directory decides
    /// which of them applies, so what makes a directory a project counts too.
    fn add_project_npmrcs(&mut self) -> Option<()> {
        let mut projects = Vec::new();
        for dir in self.cwd.as_path().ancestors() {
            let markers: Vec<_> = PROJECT_MANIFESTS
                .into_iter()
                .chain(OTHER_PROJECT_MARKERS)
                .filter(|name| dir.join(name).exists())
                .collect();
            if !markers.is_empty() {
                projects.push(markers);
            }
            // The npmrc of the user is already covered. It applies to every project.
            self.has_registry = false;
            self.add_npmrc(dir.join(".npmrc"))?;
            if self.has_registry {
                self.add(&vt_str::format!("{projects:?}"));
            }
        }
        Some(())
    }

    /// Add the settings of an npmrc that the registry depends on.
    fn add_npmrc(&mut self, path: PathBuf) -> Option<()> {
        if self.npmrcs.contains(&path) {
            return Some(());
        }
        if fs::read_to_string(&path).is_err_and(|error| error.kind() == ErrorKind::InvalidData) {
            return None;
        }
        let config = NpmConfig::load_file(path.clone());
        self.npmrcs.push(path.clone());
        let selects_file = |name: &str| NPMRC_SELECTORS.contains(&name);
        // npm uses the registry of its own `scope` setting for a package without a scope.
        let is_registry = |name: &str| name == "scope" || name.contains("registry");
        let mut settings: Vec<_> = config
            .values
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .filter(|(name, _)| {
                // Credentials for one registry start with `//`.
                !name.starts_with("//")
                    && (is_registry(name) || selects_file(name) || name.contains("${"))
            })
            .collect();
        settings.sort_unstable();
        if !settings.is_empty() {
            self.add_source(&path);
        }
        for (name, value) in settings {
            // pnpm supports `${NAME:-default}`, and npm keeps an unknown variable as it is.
            if name.contains("${") || value.contains("${") {
                return None;
            }
            self.has_registry |= is_registry(name);
            self.add(name);
            self.add(value);
            if selects_file(name) {
                self.add_selected(name, value)?;
            }
        }
        Some(())
    }

    /// Add the npmrc that a setting selects. Return `None` if it selects something else.
    fn add_selected(&mut self, setting: &str, value: &str) -> Option<()> {
        let path = || config_path(value, Some(self.cwd));
        match setting {
            "userconfig" | "globalconfig" | "npmrc-auth-file" => self.add_npmrc(path()),
            "prefix" => self.add_npmrc(global_npmrc(&path())),
            // Another project directory, another name for `.yarnrc.yml`, and a directory that
            // npm puts before its own
            "workspace-dir" | "workspace-prefix" | "rc-filename" | "destdir" => None,
            _ => Some(()),
        }
    }

    /// Add `name` from `cwd` and each directory above it.
    fn add_project_files(&mut self, name: &str, variable: &str) -> Option<()> {
        self.cwd
            .as_path()
            .ancestors()
            .filter_map(AbsolutePath::new)
            .try_for_each(|dir| self.add_file(&dir.join(name), variable))
    }

    /// Add a YAML or TOML file if it configures a registry. Return `None` if it cannot be
    /// read, or if `variable`, the start of a reference to an environment variable, is in it.
    fn add_file(&mut self, path: &AbsolutePath, variable: &str) -> Option<()> {
        let content = match fs::read_to_string(path.as_path()) {
            Ok(content) => content,
            Err(error) if error.kind() == ErrorKind::NotFound => return Some(()),
            Err(_) => return None,
        };
        let lower = content.cow_to_ascii_lowercase();
        // It selects an npmrc file.
        if lower.cow_replace('-', "").contains("npmrcauthfile") {
            return None;
        }
        // Such as `registries`, `npmRegistryServer`, `npmScopes`, `[install.scopes]`, and
        // `_auth`, which can also set a registry in pnpm.
        if ["registry", "registries", "scopes", "_auth"].iter().any(|word| lower.contains(word)) {
            if content.contains(variable) {
                return None;
            }
            self.add_source(path.as_path());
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

    const A: &str = "registry=https://a.example/\n";
    const B: &str = "registry=https://b.example/\n";

    /// A project with its own home and its own Node.js.
    struct Fixture(TempDir);

    impl Fixture {
        fn new(package_manager: &str) -> Self {
            let fixture = Self(TempDir::new().unwrap());
            fs::create_dir_all(fixture.path("project/src")).unwrap();
            fs::create_dir_all(fixture.path("home")).unwrap();
            let manifest = vt_str::format!(r#"{{ "packageManager": "{package_manager}" }}"#);
            fixture.write("project/package.json", &manifest);
            fixture
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.path().join(name)
        }

        fn write(&self, name: &str, content: &str) {
            let path = self.path(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn fingerprint(&self) -> Option<String> {
            self.fingerprint_with("NPM_CONFIG_FUND", "")
        }

        fn fingerprint_with(&self, name: &'static str, value: &str) -> Option<String> {
            let home = self.path("home");
            let bin = self.path("system/bin");
            let vars = [
                ("HOME", Some(home.as_os_str())),
                ("USERPROFILE", Some(home.as_os_str())),
                ("XDG_CONFIG_HOME", Some(home.as_os_str())),
                ("APPDATA", Some(home.as_os_str())),
                ("PATH", Some(bin.as_os_str())),
                ("VP_HOME", Some(home.as_os_str())),
                ("PREFIX", None),
                ("DESTDIR", None),
                (vp_shared::env_vars::VP_PACKAGE_MANAGER, None),
            ];
            EnvConfig::with_vars(vars, |_| {
                // The settings of the developer who runs the tests
                let developer = env::vars_os().filter_map(|(name, _)| {
                    let name: &'static str = name.into_string().ok()?.leak();
                    let lower = name.cow_to_ascii_lowercase();
                    VARIABLE_PREFIXES
                        .iter()
                        .any(|prefix| lower.starts_with(prefix))
                        .then_some((name, None))
                });
                let tested = (name, Some(value));
                EnvConfig::with_vars(developer.chain([tested]), |_| {
                    dlx_registry_fingerprint(AbsolutePath::new(&self.path("project/src")).unwrap())
                })
            })
        }
    }

    /// Check that each fingerprint exists and is another one.
    fn assert_all_differ(fingerprints: &[Option<String>], context: &str) {
        for (index, fingerprint) in fingerprints.iter().enumerate() {
            assert!(fingerprint.is_some(), "{context}: {index}");
            assert!(!fingerprints[..index].contains(fingerprint), "{context}: {index}");
        }
    }

    #[test]
    fn only_settings_for_the_registry_count() {
        let default = Fixture::new("npm@11.0.0").fingerprint();
        assert!(default.is_some());
        for npmrc in ["engine-strict=true\n", "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n"] {
            let other_project = Fixture::new("npm@11.0.0");
            other_project.write("project/.npmrc", npmrc);
            assert_eq!(other_project.fingerprint(), default, "{npmrc}");
        }

        let project = Fixture::new("npm@11.0.0");
        let mut fingerprints = vec![default];
        let other_project = Fixture::new("npm@11.0.0");
        for npmrc in [
            A,
            B,
            "@acme:registry=https://a.example/\n",
            // npm downloads a package without a scope from the registry of its `scope` setting.
            "scope=@acme\n@acme:registry=https://a.example/\n",
            "scope=@acme\n@acme:registry=https://b.example/\n",
        ] {
            project.write("project/.npmrc", npmrc);
            fingerprints.push(project.fingerprint());
            // Another project with the same registry
            other_project.write("project/.npmrc", npmrc);
            assert_eq!(other_project.fingerprint(), project.fingerprint(), "{npmrc}");
        }
        assert_all_differ(&fingerprints, "project npmrc");
    }

    #[test]
    fn a_variable_selects_another_npmrc() {
        for (package_manager, name, a, b) in [
            ("npm@11.0.0", "NPM_CONFIG_USERCONFIG", "a/etc/npmrc", "b/etc/npmrc"),
            ("npm@11.0.0", "NPM_CONFIG_GLOBALCONFIG", "a/etc/npmrc", "b/etc/npmrc"),
            ("npm@11.0.0", "npm_config_prefix", "a", "b"),
            ("npm@11.0.0", "PREFIX", "a", "b"),
            ("pnpm@11.24.0", "PNPM_CONFIG_USERCONFIG", "a/etc/npmrc", "b/etc/npmrc"),
            ("pnpm@11.24.0", "pnpm_config_npmrc_auth_file", "a/etc/npmrc", "b/etc/npmrc"),
        ] {
            let project = Fixture::new(package_manager);
            project.write("a/etc/npmrc", A);
            project.write("b/etc/npmrc", A);
            let with =
                |file: &str| project.fingerprint_with(name, project.path(file).to_str().unwrap());
            let mut fingerprints = vec![project.fingerprint(), with(a), with(b)];
            project.write("b/etc/npmrc", B);
            fingerprints.push(with(b));
            assert_all_differ(&fingerprints, name);
        }
    }

    #[test]
    fn a_variable_changes_which_npmrc_applies() {
        let project = Fixture::new("npm@11.0.0");
        project.write("project/.npmrc", A);
        let with = |name, value| project.fingerprint_with(name, value);
        let global = with("NPM_CONFIG_LOCATION", "global");
        assert_all_differ(
            &[project.fingerprint(), global.clone(), with("NPM_CONFIG_GLOBAL", "true")],
            "location",
        );
        // The project still sets another registry, but npm does not read it.
        project.write("home/.npmrc", B);
        assert_ne!(with("NPM_CONFIG_LOCATION", "global"), global);
    }

    #[test]
    fn an_npmrc_selects_another_one() {
        for (setting, selected) in [("globalconfig", "a/etc/npmrc"), ("prefix", "a")] {
            let project = Fixture::new("npm@11.0.0");
            let selected = project.path(selected);
            // The second setting selects the same file again.
            let npmrc = vt_str::format!(
                "{setting}={}\nuserconfig={}\n",
                selected.display(),
                project.path("home/.npmrc").display()
            );
            project.write("home/.npmrc", &npmrc.cow_replace('\\', "\\\\"));
            let mut fingerprints = vec![project.fingerprint()];
            for content in [A, B] {
                project.write("a/etc/npmrc", content);
                fingerprints.push(project.fingerprint());
            }
            assert_all_differ(&fingerprints, setting);
        }
    }

    #[test]
    fn the_project_directory_decides_which_npmrc_applies() {
        let project = Fixture::new("npm@11.0.0");
        project.write("project/.npmrc", A);
        let mut fingerprints = vec![project.fingerprint()];
        fs::create_dir(project.path("project/src/node_modules")).unwrap();
        fingerprints.push(project.fingerprint());
        project.write("project/src/package.json", "{}");
        fingerprints.push(project.fingerprint());
        assert_all_differ(&fingerprints, "project directory");
    }

    #[test]
    fn a_global_npmrc_of_a_node_installation_is_unknown() {
        let (node, prefix, npm) = if cfg!(windows) {
            ("system/bin/node.exe", "system/bin", "node_modules/npm")
        } else {
            ("system/bin/node", "system", "lib/node_modules/npm")
        };
        let managed = "home/js_runtime/node/24.0.0";
        for path in [
            vt_str::format!("{prefix}/etc/npmrc"),
            vt_str::format!("{prefix}/{npm}/npmrc"),
            vt_str::format!("{managed}/etc/npmrc"),
        ] {
            let project = Fixture::new("npm@11.0.0");
            project.write(node, "");
            project.write(&path, "fund=false\n");
            assert!(project.fingerprint().is_some(), "{path}");
            project.write(&path, A);
            assert_eq!(project.fingerprint(), None, "{path}");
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
            (
                "pnpm@11.0.0",
                "home/pnpm/config.yaml",
                "_auth:\n  https://a.example/:\n    '@acme': {}\n",
            ),
            ("pnpm@10.0.0", "home/pnpm/rc", A),
            ("yarn@4.9.0", "project/.yarnrc.yml", "npmRegistryServer: https://a.example/\n"),
            ("yarn@4.9.0", "home/.yarnrc.yml", "npmScopes:\n  acme: {}\n"),
            ("bun@1.3.0", "project/bunfig.toml", "[install]\nregistry = \"https://a.example/\"\n"),
            ("bun@1.3.0", "home/.bunfig.toml", "[install.scopes]\nacme = \"https://a.example/\"\n"),
        ] {
            let project = Fixture::new(package_manager);
            let default = project.fingerprint();
            project.write(path, content);
            assert_all_differ(&[default, project.fingerprint()], path);

            // npm reads none of these files.
            let npm = Fixture::new("npm@11.0.0");
            let default = npm.fingerprint();
            npm.write(path, content);
            assert_eq!(npm.fingerprint(), default, "{path}");
        }

        // pnpm 11 does not read the `npm_config_*` variables that pnpm 10 reads.
        let versions =
            ["npm@11.0.0", "pnpm@10.0.0", "pnpm@11.0.0", "yarn@1.22.22", "yarn@4.9.0", "bun@1.3.0"];
        let fingerprints = versions.map(|version| Fixture::new(version).fingerprint());
        assert_all_differ(&fingerprints, "versions");
    }

    #[test]
    fn the_same_setting_in_another_file_differs() {
        let mut fingerprints = Vec::new();
        for file in ["home/pnpm/rc", "home/pnpm/auth.ini", "home/.npmrc", "project/.npmrc"] {
            let project = Fixture::new("pnpm@11.0.0");
            project.write(file, A);
            fingerprints.push(project.fingerprint());
        }
        assert_all_differ(&fingerprints, "file");
    }

    #[test]
    fn older_pnpm_versions_ignore_its_config_home_variable() {
        let project = Fixture::new("pnpm@11.0.0");
        let config_home = project.path("other");
        let with = || project.fingerprint_with("PNPM_CONFIG_HOME", config_home.to_str().unwrap());
        let mut fingerprints = vec![with()];
        for path in ["home/pnpm/config.yaml", "other/config.yaml"] {
            project.write(path, "registry: https://a.example/\n");
            fingerprints.push(with());
        }
        assert_all_differ(&fingerprints, "PNPM_CONFIG_HOME");
    }

    #[test]
    fn a_registry_that_depends_on_something_else_is_unknown() {
        for (package_manager, path, content) in [
            ("pnpm@10.0.0", "home/.npmrc", "registry=${MIRROR:-https://a.example/}\n"),
            ("npm@11.0.0", "home/.npmrc", "globalconfig=${VP_TEST_UNSET}/npmrc\n"),
            ("pnpm@10.0.0", "home/.npmrc", "${NAME:-registry}=https://a.example/\n"),
            ("pnpm@11.0.0", "project/pnpm-workspace.yaml", "registry: ${REGISTRY}\n"),
            ("yarn@4.9.0", "project/.yarnrc.yml", "npmRegistryServer: \"${SERVER:-a}\"\n"),
            ("bun@1.3.0", "project/bunfig.toml", "[install]\nregistry = \"$SERVER\"\n"),
            // Another file that can have a registry
            ("pnpm@11.0.0", "home/pnpm/config.yaml", "npmrcAuthFile: ~/work.npmrc\n"),
            ("npm@11.0.0", "project/package.json", "{"),
        ] {
            let project = Fixture::new(package_manager);
            project.write(path, content);
            assert_eq!(project.fingerprint(), None, "{path}: {content}");
        }

        for (name, value) in [
            ("NPM_CONFIG_REGISTRY", "${MIRROR}"),
            ("NPM_CONFIG_WORKSPACE_DIR", "/other"),
            ("PNPM_CONFIG_WORKSPACE_DIR", "/other"),
            ("YARN_RC_FILENAME", ".other.yml"),
            ("DESTDIR", "/other"),
        ] {
            let project = Fixture::new("pnpm@11.0.0");
            assert_eq!(project.fingerprint_with(name, value), None, "{name}");
        }

        // `$react` in the overrides of pnpm is a reference to a dependency.
        let project = Fixture::new("pnpm@11.0.0");
        let workspace = "registry: https://a.example/\noverrides:\n  react: $react\n";
        project.write("project/pnpm-workspace.yaml", workspace);
        assert!(project.fingerprint().is_some());
    }
}
