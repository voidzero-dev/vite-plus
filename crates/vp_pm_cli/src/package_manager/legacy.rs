//! Reuse a complete .verified-v1 installation after independent confirmation
//! of its original tarball digest. As with any cache hit, vp trusts the files
//! in its managed directory after installation.

use std::fs;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use vp_error::Error;
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

use super::{
    ADD_PIN_HINT, LEGACY_VERIFIED_NAMESPACE, PINNED_PNPM_INTEGRITY, PINNED_PNPM_VERSION,
    PackageManagerType, fetch_registry_integrity, is_lower_hex,
    is_package_manager_install_complete, js_launcher, keyed_install_dir, short_fingerprint,
};
use crate::config::{DEFAULT_NPM_REGISTRY, NpmConfig};

// Only vp writes here. A file of the same name inside the extracted package
// is package content and cannot attest to its own integrity.
const RECORD: &str = "verified.json";

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Verification {
    name: String,
    version: Str,
    integrity: Str,
    // The registry whose digest confirmed the pin. The original download
    // may have come from an entirely different registry.
    verified_against: Str,
}

fn is_regular_file(path: &AbsolutePath) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
}

fn read_regular_json<T: DeserializeOwned>(path: &AbsolutePath) -> Option<T> {
    if !is_regular_file(path) {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn read_record(dir: &AbsolutePath) -> Option<Verification> {
    read_regular_json(&dir.parent()?.join(RECORD))
}

fn is_setup_pnpm(kind: PackageManagerType, version: &str) -> bool {
    kind == PackageManagerType::Pnpm && version == PINNED_PNPM_VERSION
}

fn eligible(kind: PackageManagerType, version: &str, pin: &str) -> bool {
    // Native pins omit the platform package. A Yarn Berry pin covers a file
    // inside the archive, so the official tarball SRI cannot confirm it.
    if kind.uses_platform_binary(version) || kind.uses_cli_binary_hash(version) {
        return false;
    }
    if is_setup_pnpm(kind, version) && pin != PINNED_PNPM_INTEGRITY {
        return false;
    }
    let Some(hash) = pin.strip_prefix("sha512.") else { return false };
    is_lower_hex(hash, 128)
}

pub(super) fn install_dir(kind: PackageManagerType, version: &str, pin: &str) -> AbsolutePathBuf {
    keyed_install_dir(kind, LEGACY_VERIFIED_NAMESPACE, version, &short_fingerprint(pin))
}

fn complete(root: &AbsolutePath, kind: PackageManagerType, version: &str) -> bool {
    #[derive(Deserialize)]
    struct Manifest {
        name: String,
        version: String,
    }

    let Some(key) = root.parent() else { return false };
    let bin = root.join("bin");
    for dir in [key, root, &bin] {
        if !fs::symlink_metadata(dir).is_ok_and(|metadata| metadata.is_dir()) {
            return false;
        }
    }
    let Some(manifest) = read_regular_json::<Manifest>(&root.join("package.json")) else {
        return false;
    };
    if manifest.name != kind.to_string() || manifest.version != version {
        return false;
    }

    for name in kind.bin_names() {
        let shim = bin.join(name);
        if !is_package_manager_install_complete(root, name).unwrap_or(false)
            || !is_regular_file(&shim)
        {
            return false;
        }
        if cfg!(windows)
            && (shim.with_extension("exe").as_path().exists()
                || !is_regular_file(&shim.with_extension("cmd"))
                || !is_regular_file(&shim.with_extension("ps1")))
        {
            return false;
        }
        let Ok(Some(launcher)) = js_launcher(kind, &bin, name) else { return false };
        if !is_regular_file(&launcher) {
            return false;
        }
    }
    true
}

/// Inventory has no requested pin. Bind the record to its actual directory
/// before including a legacy copy in the list of regular installs.
pub(super) fn listed(kind: PackageManagerType, version: &str, dir: &AbsolutePath) -> bool {
    let Some(record) = read_record(dir) else { return false };
    record.name == kind.to_string()
        && record.version == version
        && record.verified_against == DEFAULT_NPM_REGISTRY
        && eligible(kind, version, &record.integrity)
        && install_dir(kind, version, &record.integrity).as_path() == dir.as_path()
        && complete(dir, kind, version)
}

fn candidate(
    kind: PackageManagerType,
    version: &str,
    pin: &str,
    official_registry: &str,
    config: &NpmConfig,
) -> Option<(AbsolutePathBuf, Verification)> {
    let name = kind.to_string();
    if config.registry_for_package(&name) != official_registry || !eligible(kind, version, pin) {
        return None;
    }
    let dir = install_dir(kind, version, pin);
    if !complete(&dir, kind, version) {
        return None;
    }
    let expected = Verification {
        name,
        version: version.into(),
        integrity: pin.into(),
        verified_against: official_registry.into(),
    };
    Some((dir, expected))
}

/// The regular cache takes precedence. A previously confirmed legacy install
/// also supports lock-free lookups, including read-only environment commands.
pub(super) fn recorded(
    kind: PackageManagerType,
    version: &str,
    pin: Option<&str>,
    target: &AbsolutePath,
    official_registry: &str,
    config: &NpmConfig,
) -> Option<AbsolutePathBuf> {
    let pin = pin?;
    if is_package_manager_install_complete(target, &kind.to_string()).unwrap_or(false) {
        return None;
    }
    let (dir, expected) = candidate(kind, version, pin, official_registry, config)?;
    (read_record(&dir)? == expected).then_some(dir)
}

/// Called under the same version lock as a new install. Recheck the record
/// here because a concurrent installer may have confirmed it while we waited.
pub(super) async fn reuse(
    kind: PackageManagerType,
    version: &Str,
    pin: &str,
    official_registry: &str,
    config: &NpmConfig,
) -> Result<Option<AbsolutePathBuf>, Error> {
    let Some((dir, expected)) = candidate(kind, version, pin, official_registry, config) else {
        return Ok(None);
    };
    if read_record(&dir).as_ref() == Some(&expected) {
        return Ok(Some(dir));
    }
    // eligible() already compared setup's exact version and built-in digest.
    if !is_setup_pnpm(kind, version) {
        let sri =
            Box::pin(fetch_registry_integrity(kind, &expected.name, version, ADD_PIN_HINT, config))
                .await?;
        let Some(hash) = sri.strip_prefix("sha512-") else { return Ok(None) };
        let Ok(digest) = base64_simd::STANDARD.decode_to_vec(hash) else { return Ok(None) };
        if digest.len() != 64 || pin != format!("sha512.{}", hex::encode(digest)) {
            return Ok(None);
        }
    }
    let path = dir.parent().unwrap().join(RECORD);
    vp_shared::replace_file(&path, serde_json::to_vec(&expected)?.as_slice())?;
    Ok(Some(dir))
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use httpmock::prelude::*;
    use vp_shared::{EnvConfig, env_vars};

    use super::*;
    use crate::package_manager::{DownloadSource, download_package_manager_inner, resolve_install};

    fn seed(kind: PackageManagerType, version: &str, pin: &str) -> AbsolutePathBuf {
        let dir = install_dir(kind, version, pin);
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(dir.join("lib")).unwrap();
        fs::write(dir.join("lib/index.js"), "package contents").unwrap();
        let manifest = serde_json::json!({ "name": kind.to_string(), "version": version });
        fs::write(dir.join("package.json"), manifest.to_string()).unwrap();
        for name in kind.bin_names() {
            for suffix in ["", ".cmd", ".ps1"] {
                fs::write(bin.join(format!("{name}{suffix}")), "legacy wrapper").unwrap();
            }
        }
        let scripts: &[&str] = match kind {
            PackageManagerType::Npm => &["npm-cli.js", "npx-cli.js"],
            PackageManagerType::Pnpm => &["pnpm.cjs", "pnpx.cjs"],
            PackageManagerType::Yarn => &["yarn.js"],
            PackageManagerType::Bun => &[],
        };
        for script in scripts {
            fs::write(bin.join(script), "launcher").unwrap();
        }
        dir
    }

    async fn isolated(f: impl Future<Output = ()>) {
        let home = tempfile::tempdir().unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, home.path().as_os_str()),
                (env_vars::VP_SELF_SETUP_NO_MODIFY_PATH, OsStr::new("1")),
            ],
            |_| f,
        )
        .await;
    }

    fn registry(url: &str) -> NpmConfig {
        NpmConfig { values: [("registry".to_owned(), url.to_owned())].into() }
    }

    // Exercise the real lock, migration, publication and warm lookup against
    // a local stand-in for the official registry.
    async fn install(
        server: &MockServer,
        kind: PackageManagerType,
        version: &str,
        pin: &str,
    ) -> Result<AbsolutePathBuf, Error> {
        let url = server.base_url();
        let source = DownloadSource::Managed { official_registry: &url };
        let (root, ..) = Box::pin(download_package_manager_inner(
            None,
            kind,
            version,
            Some(pin),
            &registry(&url),
            source,
        ))
        .await?;
        Ok(root)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn two_installs_need_one_metadata_request_and_no_tarball() {
        isolated(async {
            let server = MockServer::start();
            let digest = [0xab; 64];
            let pin = format!("sha512.{}", hex::encode(digest));
            let sri = format!("sha512-{}", base64_simd::STANDARD.encode_to_string(digest));
            for (kind, version) in [
                (PackageManagerType::Npm, "10.8.2"),
                (PackageManagerType::Pnpm, "11.0.0"),
                (PackageManagerType::Yarn, "1.22.22"),
            ] {
                let legacy = seed(kind, version, &pin);
                let document = server.mock(|when, then| {
                    when.method(GET).path(format!("/{kind}/{version}"));
                    then.json_body(serde_json::json!({ "dist": { "integrity": sri } }));
                });
                let archive = server.mock(|when, then| {
                    when.method(GET).path(format!("/{kind}/-/{kind}-{version}.tgz"));
                    then.status(404);
                });
                let root = install(&server, kind, version, &pin).await.unwrap();
                assert_eq!(root, legacy);
                assert_eq!(install(&server, kind, version, &pin).await.unwrap(), root);
                document.assert_hits(1);
                archive.assert_hits(0);
                assert_eq!(
                    fs::read_to_string(root.join("lib/index.js")).unwrap(),
                    "package contents"
                );
                for alias in kind.bin_names() {
                    let shim = root.join("bin").join(alias);
                    assert_eq!(fs::read_to_string(&shim).unwrap(), "legacy wrapper");
                }
            }
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_stale_record_requires_confirmation_again() {
        isolated(async {
            let server = MockServer::start();
            let kind = PackageManagerType::Npm;
            let version = "11.0.0";
            let digest = [0xce; 64];
            let pin = format!("sha512.{}", hex::encode(digest));
            let sri = format!("sha512-{}", base64_simd::STANDARD.encode_to_string(digest));
            let dir = seed(kind, version, &pin);
            let path = dir.parent().unwrap().join(RECORD);
            let document = server.mock(|when, then| {
                when.method(GET).path("/npm/11.0.0");
                then.json_body(serde_json::json!({ "dist": { "integrity": sri } }));
            });
            let record = serde_json::json!({
                "name": "npm",
                "version": version,
                "integrity": pin,
                "verifiedAgainst": server.base_url(),
            });
            for field in ["name", "version", "integrity", "verifiedAgainst"] {
                let mut stale = record.clone();
                stale[field] = "stale".into();
                fs::write(&path, stale.to_string()).unwrap();
                assert_eq!(install(&server, kind, version, &pin).await.unwrap(), dir);
                let bytes = fs::read(&path).unwrap();
                let updated: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(updated, record);
            }
            document.assert_hits(4);
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn fresh_pinned_download_skips_metadata_and_uses_the_pinned_key() {
        use sha2::{Digest, Sha512};
        isolated(async {
            let server = MockServer::start();
            let kind = PackageManagerType::Pnpm;
            let version = "11.0.0";
            let archive = crate::package_manager::tests::create_tgz(&[
                ("package/bin/pnpm.cjs", b"pnpm"),
                ("package/bin/pnpx.cjs", b"pnpx"),
            ]);
            let pin = format!("sha512.{}", hex::encode(Sha512::digest(&archive)));
            let metadata = server.mock(|when, then| {
                when.method(GET).path("/pnpm/11.0.0");
                then.status(404);
            });
            let tarball = server.mock(|when, then| {
                when.method(GET).path("/pnpm/-/pnpm-11.0.0.tgz");
                then.body(archive);
            });
            let dir = install(&server, kind, version, &pin).await.unwrap();
            assert_eq!(
                dir,
                resolve_install(kind, version, Some(&pin), &registry(&server.base_url()))
                    .unwrap()
                    .1
            );
            // A new pinned install takes precedence even if a legacy copy appears later.
            seed(kind, version, &pin);
            assert_eq!(install(&server, kind, version, &pin).await.unwrap(), dir);
            metadata.assert_hits(0);
            tarball.assert_hits(1);
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn unconfirmed_candidates_fall_back_to_the_normal_pinned_download() {
        isolated(async {
            let pin = format!("sha512.{}", "ab".repeat(64));
            let kind = PackageManagerType::Pnpm;
            let version = "10.0.0";
            seed(kind, version, &pin);
            let different = format!("sha512-{}", base64_simd::STANDARD.encode_to_string([0u8; 64]));
            for value in [Some(different.as_str()), Some("sha512-ab"), Some("sha1-ab"), None] {
                let server = MockServer::start();
                let document = server.mock(|when, then| {
                    when.method(GET).path(format!("/pnpm/{version}"));
                    if let Some(sri) = value {
                        then.json_body(serde_json::json!({ "dist": { "integrity": sri } }));
                    } else {
                        then.status(404);
                    }
                });
                let archive = server.mock(|when, then| {
                    when.method(GET).path(format!("/pnpm/-/pnpm-{version}.tgz"));
                    then.status(404);
                });
                let result = install(&server, kind, version, &pin).await;
                assert!(matches!(result, Err(Error::PackageManagerVersionNotFound { .. })));
                document.assert_hits(1);
                archive.assert_hits(1);
                let (_, target) =
                    resolve_install(kind, version, Some(&pin), &registry(&server.base_url()))
                        .unwrap();
                assert!(!target.as_path().exists());
                assert!(read_record(&install_dir(kind, version, &pin)).is_none());
            }
        })
        .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn skips_ineligible_or_incomplete_installs_without_querying_the_registry() {
        isolated(async {
            let server = MockServer::start();
            let requests = server.mock(|when, then| {
                when.any_request();
                then.status(404);
            });
            let url = server.base_url();
            let config = registry(&url);
            let pin = format!("sha512.{}", "ab".repeat(64));
            for (kind, version, hash) in [
                (PackageManagerType::Pnpm, "12.0.0-rc.1", pin.as_str()),
                (PackageManagerType::Bun, "1.3.0", &pin),
                (PackageManagerType::Yarn, "2.0.0", &pin),
                (PackageManagerType::Pnpm, PINNED_PNPM_VERSION, &pin),
                (PackageManagerType::Npm, "10.0.0", "sha512.abc"),
                (PackageManagerType::Npm, "10.0.0", "sha1.abc"),
            ] {
                seed(kind, version, hash);
                assert!(
                    reuse(kind, &Str::from(version), hash, &url, &config).await.unwrap().is_none()
                );
            }
            let kind = PackageManagerType::Pnpm;
            let version = Str::from("11.0.0");
            let check = || reuse(kind, &version, &pin, &url, &config);
            assert!(check().await.unwrap().is_none());
            let dir = seed(kind, &version, &pin);
            let custom_path = registry(&format!("{url}/team"));
            assert!(reuse(kind, &version, &pin, &url, &custom_path).await.unwrap().is_none());
            fs::write(dir.join("package.json"), r#"{"name":"pnpm","version":"10.0.0"}"#).unwrap();
            assert!(check().await.unwrap().is_none());
            seed(kind, &version, &pin);
            fs::remove_file(dir.join("bin/pnpx.cjs")).unwrap();
            assert!(check().await.unwrap().is_none());
            seed(kind, &version, &pin);
            fs::remove_file(dir.join("bin/pnpm")).unwrap();
            assert!(check().await.unwrap().is_none());
            requests.assert_hits(0);
        })
        .await;
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn rejects_a_symlinked_legacy_launcher() {
        isolated(async {
            let kind = PackageManagerType::Pnpm;
            let version = Str::from(PINNED_PNPM_VERSION);
            let dir = seed(kind, &version, PINNED_PNPM_INTEGRITY);
            fs::remove_file(dir.join("bin/pnpx.cjs")).unwrap();
            std::os::unix::fs::symlink("pnpm.cjs", dir.join("bin/pnpx.cjs")).unwrap();
            let config = registry(DEFAULT_NPM_REGISTRY);
            let result =
                reuse(kind, &version, PINNED_PNPM_INTEGRITY, DEFAULT_NPM_REGISTRY, &config).await;
            assert!(result.unwrap().is_none());
            assert!(dir.join("lib/index.js").as_path().is_file());
        })
        .await;
    }
}
