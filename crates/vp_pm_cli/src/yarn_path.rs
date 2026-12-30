//! Finds the Yarn version that a launcher actually runs.
//!
//! A Yarn launcher hands each command to the release in `yarnPath` unless
//! `ignorePath` or `YARN_IGNORE_PATH` turns that off. Yarn Classic and Yarn
//! Berry follow different files and variables, so Vite+ does not repeat those
//! rules. Managed commands ask the launcher for its version when delegation
//! is possible. The version report uses the same check without running Yarn.

use std::{ffi::OsString, fs};

use semver::Version;
use vp_shared::{PrependOptions, ToolPathEnv};
use vt_path::AbsolutePath;
use vt_str::Str;

use crate::{PackageManager, PackageManagerType, error::Error};

/// Classic reads `.yarnrc`, Berry reads `.yarnrc.yml` or `YARN_RC_FILENAME`.
const RC_FILE_NAMES: [&str; 2] = [".yarnrc.yml", ".yarnrc"];
/// Classic spells the setting `yarn-path`, Berry spells it `yarnPath`.
const PATH_SETTINGS: [&[u8]; 2] = [b"yarnPath", b"yarn-path"];

pub(crate) async fn apply_effective_version(
    cwd: &AbsolutePath,
    manager: &mut PackageManager,
) -> Result<(), Error> {
    if manager.is_managed() {
        manager.version = effective_version(cwd, manager).await?;
    }
    Ok(())
}

/// The version that runs in `cwd` when `manager` starts there. Only Yarn can
/// hand over to another release than its launcher.
pub async fn effective_version(cwd: &AbsolutePath, manager: &PackageManager) -> Result<Str, Error> {
    if manager.client == PackageManagerType::Yarn && project_may_delegate(cwd) {
        query_version(cwd, manager).await
    } else {
        Ok(manager.version.clone())
    }
}

/// Whether a Yarn launcher that starts in `cwd` can hand over to another release.
/// This check does not run Yarn, so `effective_version` gives the final answer.
pub fn project_may_delegate(cwd: &AbsolutePath) -> bool {
    may_delegate(cwd, &vp_shared::EnvConfig::get().user_home, std::env::vars_os())
}

/// Look for signs of delegation in the environment and rc files without running Yarn.
fn may_delegate(
    cwd: &AbsolutePath,
    home: &AbsolutePath,
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> bool {
    let mut rc_names: Vec<OsString> = RC_FILE_NAMES.iter().map(OsString::from).collect();
    for (name, value) in vars {
        // Berry matches `YARN_*` names without regard to case.
        let Some(name) = name.to_str() else { continue };
        if name.eq_ignore_ascii_case("YARN_YARN_PATH") {
            return true;
        }
        if name.eq_ignore_ascii_case("YARN_RC_FILENAME") {
            rc_names.push(value);
        }
    }
    std::iter::successors(Some(cwd), |dir| dir.parent()).chain(Some(home)).any(|dir| {
        rc_names.iter().any(|name| {
            fs::read(dir.join(name)).is_ok_and(|content| {
                PATH_SETTINGS
                    .iter()
                    .any(|setting| content.windows(setting.len()).any(|window| window == *setting))
            })
        })
    })
}

async fn query_version(cwd: &AbsolutePath, manager: &PackageManager) -> Result<Str, Error> {
    let mut env = ToolPathEnv::from_env();
    env.prepend(manager.get_bin_prefix(), &manager.bin_names(), PrependOptions::default())?;
    let executable =
        vp_command::resolve_bin("yarn", Some(manager.bin_prefix.as_path().as_os_str()), cwd)?;
    let (program, prefix_args) = vp_command::rewrite_cmd_to_powershell(&executable, ["--version"])
        .unwrap_or_else(|| (executable, Vec::new()));
    let mut command = vp_command::build_command(&program, cwd);
    let output =
        crate::package_manager::query_version(command.args(prefix_args).envs(env.into_envs()))
            .await?;
    if !output.status.success() {
        return Err(Error::UserMessage(vt_str::format!(
            "Failed to read the Yarn version selected by yarnPath:\n{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        )));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let version = stdout.trim();
    Version::parse(version).map_err(|source| Error::InvalidPackageManagerVersion {
        manager: manager.client,
        version: version.to_owned(),
        source,
    })?;
    Ok(version.into())
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use vt_path::AbsolutePathBuf;

    use super::*;

    fn temp_dir() -> (TempDir, AbsolutePathBuf) {
        let dir = TempDir::new().unwrap();
        let path = AbsolutePathBuf::new(dir.path().canonicalize().unwrap()).unwrap();
        (dir, path)
    }

    fn check(cwd: &AbsolutePath, home: &AbsolutePath, env: &[(&str, &str)]) -> bool {
        may_delegate(cwd, home, env.iter().map(|(name, value)| (name.into(), value.into())))
    }

    #[test]
    fn no_delegation_needs_no_query() {
        let (_project, project) = temp_dir();
        let (_home, home) = temp_dir();
        fs::write(project.join(".yarnrc.yml"), "nodeLinker: node-modules\n").unwrap();
        assert!(!check(&project, &home, &[("YARN_IGNORE_PATH", "1")]));
    }

    #[test]
    fn every_delegation_source_is_detected() {
        let (_project, project) = temp_dir();
        let (_home, home) = temp_dir();
        let sub = project.join("packages/app");
        fs::create_dir_all(&sub).unwrap();
        assert!(check(&sub, &home, &[("YARN_YARN_PATH", "yarn.cjs")]));
        assert!(check(&sub, &home, &[("yarn_yarn_path", "yarn.cjs")]));

        let rc = |dir: &AbsolutePath, name: &str, content: &[u8]| {
            fs::write(dir.join(name), content).unwrap();
            let found = check(&sub, &home, &[]);
            fs::remove_file(dir.join(name)).unwrap();
            found
        };
        assert!(rc(&home, ".yarnrc.yml", b"yarnPath: /yarn.cjs\n"));
        assert!(rc(&project, ".yarnrc", b"yarn-path: \".yarn/releases/yarn.cjs\"\n"));
        assert!(rc(&project, ".yarnrc.yml", b"yarnPath:\n  onConflict: reset\n  value: a.cjs\n"));
        assert!(rc(&project, ".yarnrc.yml", b"yarnPath: ${RELEASE:-a}.cjs\n"));

        fs::write(project.join(".custom.yml"), "yarnPath: yarn.cjs\n").unwrap();
        assert!(!check(&sub, &home, &[]));
        assert!(check(&sub, &home, &[("YARN_RC_FILENAME", ".custom.yml")]));
        assert!(check(&sub, &home, &[("yarn_rc_filename", ".custom.yml")]));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn version_query_ignores_node_preloads() {
        // Like a `NODE_OPTIONS=--require` preload, the fake yarn prints before its version.
        let (_dir, dir) = temp_dir();
        crate::test_scripts::link_fixture("fake-yarn-with-preload.sh", dir.join("yarn"));
        let manager =
            PackageManager::from_bin_prefix(PackageManagerType::Yarn, "2.4.2", dir.clone());

        let vars = [("NODE_OPTIONS", Some(std::ffi::OsStr::new("--require ./preload.js")))];
        let version =
            vp_shared::EnvConfig::with_vars_async(vars, |_| query_version(&dir, &manager)).await;
        assert_eq!(version.unwrap(), "3.8.7");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn version_queries_add_no_corepack_pin() {
        // Like Corepack, the fake yarn writes a `packageManager` field to a project without one.
        let (_dir, dir) = temp_dir();
        let yarn = dir.join("yarn");
        crate::test_scripts::link_fixture("fake-corepack-auto-pin.sh", &yarn);
        fs::write(dir.join("package.json"), "{}").unwrap();

        let vars = [("COREPACK_ENABLE_AUTO_PIN", Some(std::ffi::OsStr::new("1")))];
        let version = vp_shared::EnvConfig::with_vars_async(vars, |_| async {
            let kind = PackageManagerType::Yarn;
            let manager = PackageManager::from_system_executable(kind, &yarn, &dir).await.unwrap();
            assert_eq!(fs::read_to_string(dir.join("package.json")).unwrap(), "{}");
            query_version(&dir, &manager).await
        })
        .await;
        assert_eq!(version.unwrap(), "4.19.0");
        assert_eq!(fs::read_to_string(dir.join("package.json")).unwrap(), "{}");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn effective_version_follows_yarn_path() {
        let (_dir, dir) = temp_dir();
        crate::test_scripts::link_fixture("fake-yarn-with-preload.sh", dir.join("yarn"));
        fs::write(dir.join(".yarnrc.yml"), "yarnPath: .yarn/releases/yarn-3.8.7.cjs\n").unwrap();
        let version = |kind| {
            let manager = PackageManager::from_bin_prefix(kind, "4.19.0", dir.clone());
            let dir = dir.clone();
            async move { effective_version(&dir, &manager).await.unwrap() }
        };
        assert_eq!(version(PackageManagerType::Yarn).await, "3.8.7");
        assert_eq!(version(PackageManagerType::Pnpm).await, "4.19.0");
    }
}
