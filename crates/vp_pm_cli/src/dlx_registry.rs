//! Tell apart the registries that `vp dlx` downloads a package from.

use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use cow_utils::CowUtils;
use serde_json::Value;
use sha2::{Digest, Sha256};
use vp_shared::EnvConfig;
use vt_path::AbsolutePath;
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
    yarn_path::project_may_delegate,
};

/// The variables that the package managers read their settings from, in lower case.
const VARIABLE_PREFIXES: [&str; 4] = ["npm_config_", "pnpm_config_", "yarn_", "bun_config_"];

/// The settings that select another file with settings.
const FILE_SELECTORS: [&str; 6] =
    ["userconfig", "globalconfig", "npmrc-auth-file", "prefix", "pnpmfile", "global-pnpmfile"];

/// More files that decide which directory is the project, or whose settings apply in it.
const OTHER_PROJECT_FILES: [&str; 4] = ["yarn.lock", ".yarnrc.yml", "bunfig.toml", ".npmrc"];

/// Identify the registry that `vp dlx` uses in `cwd`.
///
/// Each package manager and each version finds its registry in another way. So this does not
/// resolve the registry, but covers everything that it can depend on: the package manager, the
/// variables with its settings, each file that a setting or a default selects, and the layout
/// of a project that has such a file. Equal results mean the same registry, but different
/// results can too. The settings can contain credentials, so the result is a digest.
///
/// Return `None` if the registry also depends on something that is not covered.
#[must_use]
pub fn dlx_registry_fingerprint(cwd: &AbsolutePath) -> Option<String> {
    let (kind, version) = selected_package_manager(cwd)?;
    if kind == PackageManagerType::Yarn && project_may_delegate(cwd) {
        // Only the release in `yarnPath` knows its version. Yarn Classic uses npx, which reads
        // other files than `yarn dlx`.
        return None;
    }
    let config = EnvConfig::get();
    let home = &config.user_home;

    let mut defaults = Settings::new(cwd);
    default_global_npmrcs().into_iter().try_for_each(|path| defaults.add_npmrc(path))?;
    if defaults.has_registry {
        // Only npm knows which of them it reads.
        return None;
    }

    let mut settings = Settings::new(cwd);
    settings.add(&kind.to_string());
    settings.add(&version);
    settings.add_variables()?;
    settings.add_npmrc(home.join(".npmrc").into_path_buf())?;
    // The file with other settings in a project, and the start of a reference to an environment
    // variable in it
    let project_file = match kind {
        PackageManagerType::Npm => None,
        PackageManagerType::Pnpm => {
            if has_config_hook(cwd) {
                return None;
            }
            for dir in [global_config_dir(), default_global_config_dir()].into_iter().flatten() {
                settings.add_npmrc(dir.join("rc").into_path_buf())?;
                settings.add_npmrc(dir.join("auth.ini").into_path_buf())?;
                settings.add_file(dir.join("config.yaml").into_path_buf(), "${")?;
            }
            Some((WORKSPACE_MANIFEST, "${"))
        }
        PackageManagerType::Yarn => {
            settings.add_file(home.join(".yarnrc.yml").into_path_buf(), "${")?;
            Some((".yarnrc.yml", "${"))
        }
        PackageManagerType::Bun => {
            settings.add_file(home.join(".bunfig.toml").into_path_buf(), "$")?;
            if let Some(dir) = env::var_os(vp_shared::env_vars::XDG_CONFIG_HOME) {
                settings.add_file(PathBuf::from(dir).join(".bunfig.toml"), "$")?;
            }
            Some(("bunfig.toml", "$"))
        }
    };
    settings.add_project(project_file)?;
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

/// Whether code of the project can change the settings of pnpm: the hook `updateConfig`, which a
/// pnpmfile can also take from another file, or a config dependency.
fn has_config_hook(cwd: &AbsolutePath) -> bool {
    const HOOKS: &[&str] = &["updateConfig", "require", "import", "from"];
    let files: [(&str, &[&str]); 3] = [
        (".pnpmfile.cjs", HOOKS),
        (".pnpmfile.mjs", HOOKS),
        ("package.json", &["configDependencies"]),
    ];
    cwd.as_path().ancestors().any(|dir| {
        files.iter().any(|(name, words)| {
            fs::read(dir.join(name)).is_ok_and(|content| {
                let content = String::from_utf8_lossy(&content);
                words.iter().any(|word| content.contains(word))
            })
        })
    })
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
    digest: Sha256,
    has_registry: bool,
    /// The files that are covered. Each one can select others.
    files: Vec<PathBuf>,
    /// How many of them have a setting that the registry depends on.
    relevant_files: usize,
}

impl<'a> Settings<'a> {
    fn new(cwd: &'a AbsolutePath) -> Self {
        Self {
            cwd,
            digest: Sha256::new(),
            has_registry: false,
            files: Vec::new(),
            relevant_files: 0,
        }
    }

    fn add(&mut self, value: &str) {
        self.digest.update(value);
        self.digest.update([0]);
    }

    /// Add which file the next settings are from, because a package manager can ignore one of
    /// them.
    fn add_source(&mut self, path: &Path) {
        self.relevant_files += 1;
        self.add(&path.to_string_lossy());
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

    /// Add the npmrc and the file `other` of `cwd` and of each directory above it.
    ///
    /// Which of them apply depends on the layout: the nearest project, the workspace that
    /// includes it, a lockfile. Each package manager has its own rules for that. So if one of
    /// the files has a registry, the result is only for `cwd` and for its current layout.
    fn add_project(&mut self, other: Option<(&str, &str)>) -> Option<()> {
        let user_files = self.relevant_files;
        for dir in self.cwd.as_path().ancestors() {
            self.add_npmrc(dir.join(".npmrc"))?;
            if let Some((name, variable)) = other {
                self.add_file(dir.join(name), variable)?;
            }
        }
        if self.relevant_files == user_files {
            return Some(());
        }
        self.add(&self.cwd.as_path().to_string_lossy());
        for dir in self.cwd.as_path().ancestors() {
            for name in PROJECT_MANIFESTS
                .into_iter()
                .chain(OTHER_PROJECT_MARKERS)
                .chain(OTHER_PROJECT_FILES)
            {
                let path = dir.join(name);
                if !path.exists() {
                    continue;
                }
                self.add(&path.to_string_lossy());
                // The packages of a workspace
                if name == WORKSPACE_MANIFEST {
                    self.add(&fs::read_to_string(&path).ok()?);
                } else if name == "package.json" {
                    let manifest: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
                    self.add(&manifest["workspaces"].to_string());
                }
            }
        }
        Some(())
    }

    /// Add the settings of an npmrc that the registry depends on.
    fn add_npmrc(&mut self, path: PathBuf) -> Option<()> {
        if self.files.contains(&path) {
            return Some(());
        }
        if fs::read_to_string(&path).is_err_and(|error| error.kind() == ErrorKind::InvalidData) {
            return None;
        }
        let config = NpmConfig::load_file(path.clone());
        self.files.push(path.clone());
        let selects_file = |name: &str| FILE_SELECTORS.contains(&name);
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
            // Another project directory, another name for `.yarnrc.yml`, a directory that npm
            // puts before its own, and code that can change the settings
            "workspace-dir" | "workspace-prefix" | "rc-filename" | "destdir" | "pnpmfile"
            | "global-pnpmfile" => None,
            _ => Some(()),
        }
    }

    /// Add a YAML or TOML file if it configures a registry. Return `None` if it cannot be
    /// read, or if `variable`, the start of a reference to an environment variable, is in it.
    fn add_file(&mut self, path: PathBuf, variable: &str) -> Option<()> {
        if self.files.contains(&path) {
            return Some(());
        }
        let content = match fs::read_to_string(&path) {
            Ok(content) => content,
            Err(error) if error.kind() == ErrorKind::NotFound => return Some(()),
            Err(_) => return None,
        };
        let lower = content.cow_to_ascii_lowercase();
        // It selects an npmrc file, or code that can change the settings.
        let compact = lower.cow_replace('-', "");
        if ["npmrcauthfile", "pnpmfile", "configdependencies"]
            .iter()
            .any(|setting| compact.contains(setting))
        {
            return None;
        }
        // Such as `registries`, `npmRegistryServer`, `npmScopes`, `[install.scopes]`, and
        // `_auth`, which can also set a registry in pnpm.
        if ["registry", "registries", "scopes", "_auth"].iter().any(|word| lower.contains(word)) {
            if content.contains(variable) {
                return None;
            }
            self.add_source(&path);
            self.add(&content);
        }
        self.files.push(path);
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
            fixture.write_manifest("project", package_manager, "[]");
            fixture
        }

        fn write_manifest(&self, dir: &str, package_manager: &str, workspaces: &str) {
            let manifest = vt_str::format!(
                r#"{{ "packageManager": "{package_manager}", "workspaces": {workspaces} }}"#
            );
            self.write(&vt_str::format!("{dir}/package.json"), &manifest);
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
            self.fingerprint_in("project/src")
        }

        fn fingerprint_in(&self, cwd: &str) -> Option<String> {
            self.fingerprint_for(cwd, "NPM_CONFIG_FUND", "")
        }

        fn fingerprint_with(&self, name: &'static str, value: &str) -> Option<String> {
            self.fingerprint_for("project/src", name, value)
        }

        fn fingerprint_for(&self, cwd: &str, name: &'static str, value: &str) -> Option<String> {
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
                    dlx_registry_fingerprint(AbsolutePath::new(&self.path(cwd)).unwrap())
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
        }
        assert_all_differ(&fingerprints, "project npmrc");
    }

    #[test]
    fn projects_share_the_registry_of_the_user() {
        for (package_manager, path, content) in [
            ("npm@11.0.0", "home/.npmrc", A),
            ("pnpm@11.0.0", "home/pnpm/config.yaml", "registry: https://a.example/\n"),
            ("yarn@4.9.0", "home/.yarnrc.yml", "npmRegistryServer: https://a.example/\n"),
            ("bun@1.3.0", "home/.bunfig.toml", "[install]\nregistry = \"https://a.example/\"\n"),
        ] {
            // The files of the user are also in a directory above the projects.
            let user = Fixture::new(package_manager);
            for project in ["home/first", "home/second"] {
                user.write_manifest(project, package_manager, "[]");
            }
            let default = user.fingerprint_in("home/first");
            user.write(path, content);
            let first = user.fingerprint_in("home/first");
            assert_eq!(user.fingerprint_in("home/second"), first, "{path}");
            assert_all_differ(&[default, first], path);
        }
    }

    #[test]
    fn workspaces_decide_which_project_file_applies() {
        let npm = "npm@11.0.0";
        let project = Fixture::new(npm);
        project.write("project/.npmrc", A);
        project.write_manifest("project", npm, r#"["packages/*"]"#);
        project.write_manifest("project/packages/app", npm, "[]");
        project.write_manifest("project/examples/demo", npm, "[]");
        let mut fingerprints = vec![
            project.fingerprint_in("project/packages/app"),
            project.fingerprint_in("project/examples/demo"),
        ];
        project.write_manifest("project", npm, r#"["packages/*", "examples/*"]"#);
        fingerprints.push(project.fingerprint_in("project/examples/demo"));
        assert_all_differ(&fingerprints, "npm");

        for (package_manager, file, registry, nested_file, nested) in [
            (
                "pnpm@11.0.0",
                "pnpm-workspace.yaml",
                "registries:\n  default: https://a.example/\n",
                "pnpm-workspace.yaml",
                ["packages: []\n", "packages:\n  - lib\n"],
            ),
            (
                "yarn@4.9.0",
                ".yarnrc.yml",
                "npmRegistryServer: https://a.example/\n",
                "yarn.lock",
                ["", ""],
            ),
            (
                "bun@1.3.0",
                "bunfig.toml",
                "[install]\nregistry = \"https://a.example/\"\n",
                "bunfig.toml",
                ["[test]\n", ""],
            ),
        ] {
            let project = Fixture::new(package_manager);
            project.write_manifest("project/src", package_manager, "[]");
            project.write(&vt_str::format!("project/{file}"), registry);
            let mut fingerprints = vec![project.fingerprint()];
            for content in nested {
                project.write(&vt_str::format!("project/src/{nested_file}"), content);
                fingerprints.push(project.fingerprint());
            }
            fingerprints.dedup();
            // The content counts only if it has the packages of the workspace.
            assert_eq!(fingerprints.len(), if file == WORKSPACE_MANIFEST { 3 } else { 2 });
            assert_all_differ(&fingerprints, file);
        }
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
            // Another version of Yarn
            ("yarn@1.22.22", "project/.yarnrc.yml", "yarnPath: yarn-4.9.0.cjs\n"),
            ("yarn@1.22.22", "project/.yarnrc", "yarn-path \"yarn-4.9.0.cjs\"\n"),
            ("yarn@4.9.0", "home/.yarnrc.yml", "yarnPath: yarn-1.22.22.cjs\n"),
            // Code that can change the settings of pnpm
            ("pnpm@11.0.0", "project/.pnpmfile.cjs", "module.exports.hooks = { updateConfig };"),
            ("pnpm@11.0.0", "project/.pnpmfile.mjs", "export { hooks } from './hooks.mjs';"),
            ("pnpm@11.0.0", "project/pnpm-workspace.yaml", "configDependencies: {}\n"),
            (
                "pnpm@10.0.0",
                "project/package.json",
                r#"{ "packageManager": "pnpm@10.0.0", "pnpm": { "configDependencies": {} } }"#,
            ),
            ("pnpm@11.0.0", "home/pnpm/config.yaml", "globalPnpmfile: ~/hooks.cjs\n"),
            ("pnpm@10.0.0", "project/.npmrc", "pnpmfile=hooks.cjs\n"),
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
            ("PNPM_CONFIG_PNPMFILE", "hooks.cjs"),
        ] {
            let project = Fixture::new("pnpm@11.0.0");
            assert_eq!(project.fingerprint_with(name, value), None, "{name}");
        }

        // `$react` in the overrides of pnpm is a reference to a dependency.
        let project = Fixture::new("pnpm@11.0.0");
        let workspace = "registry: https://a.example/\noverrides:\n  react: $react\n";
        project.write("project/pnpm-workspace.yaml", workspace);
        assert!(project.fingerprint().is_some());
        project.write("project/.pnpmfile.cjs", "module.exports.hooks = { readPackage };");
        assert!(project.fingerprint().is_some());
    }
}
