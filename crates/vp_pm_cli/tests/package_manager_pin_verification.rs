//! Integrity and cache isolation tests for managed package managers.
//!
//! Managed downloads use the user's registry even in a project with its own
//! `.npmrc`. Setup pins pnpm in the binary. A project pin alone cannot
//! authorize the use of an install from another registry.
//! These tests confirm:
//!
//! 1. A fresh download whose bytes do not match the pin is rejected.
//! 2. A fresh download whose bytes match the pin installs, so configured
//!    registries and mirrors keep working.
//! 3. A cached install a different pin produced is not reused for this pin.
//! 4. A cached install this pin produced is reused without a new download.
//! 5. The shim path applies the same pin gate as the download path, so a cache an
//!    unpinned download filled is not handed to a project that declared the pin.
//! 6. No archive entry can write outside its install directory, by `..` or
//!    through a symlink.
//! 7. A pin that vp cannot check, because of its format or algorithm, is an
//!    integrity failure, so callers stop instead of falling back to another tool.
//! 8. Without a pin, only a cache from the selected registry can be reused.
//! 9. A custom registry cannot reuse setup's hash-only cache or another registry's install.

// This test builds tarball fixtures and changes the working directory, so it
// uses std helpers the workspace restricts in production code.
#![allow(clippy::disallowed_macros, clippy::disallowed_types, clippy::disallowed_methods)]

use std::{ffi::OsStr, future::Future};

use httpmock::prelude::*;
use sha2::{Digest, Sha512};
use vp_error::Error;
use vp_pm_cli::{
    PackageManagerType, bootstrap_pnpm, download_package_manager, download_package_manager_for_cwd,
    ensure_package_manager_bin, is_package_manager_version_installed, package_manager_bin_path,
    resolve_package_manager_install_dir,
};
use vp_shared::{EnvConfig, env_vars};
use vt_path::{AbsolutePath, AbsolutePathBuf, current_dir};

const PINNED_PNPM_VERSION: &str = "10.34.10";
/// Content marker for bytes that do not match the pin, so a test can tell which
/// pnpm an install holds.
const MARKER: &str = "MISMATCHED_PNPM_CONTENT";

/// Build a pnpm npm tarball whose `bin/pnpm.cjs` carries `marker`.
fn pnpm_tgz(marker: &str) -> Vec<u8> {
    pnpm_tgz_with(marker, |_| {})
}

/// Build a pnpm npm tarball whose `bin/pnpm.cjs` carries `marker`, then let
/// `extra` append further entries.
fn pnpm_tgz_with(marker: &str, extra: impl FnOnce(&mut tar::Builder<Vec<u8>>)) -> Vec<u8> {
    let mut tar_builder = tar::Builder::new(Vec::new());

    let package_json = format!(
        r#"{{"name":"pnpm","version":"{PINNED_PNPM_VERSION}","bin":{{"pnpm":"bin/pnpm.cjs"}}}}"#
    );
    append_file(&mut tar_builder, "package/package.json", &package_json);

    let pnpm_cjs = format!("#!/usr/bin/env node\n// {marker}\nconsole.log('pnpm');\n");
    let mut header = tar::Header::new_gnu();
    header.set_size(pnpm_cjs.len() as u64);
    header.set_mode(0o755);
    tar_builder
        .append_data(&mut header, "package/bin/pnpm.cjs", std::io::Cursor::new(pnpm_cjs))
        .unwrap();

    extra(&mut tar_builder);

    let tar_data = tar_builder.into_inner().unwrap();
    let mut gz_data = Vec::new();
    {
        let mut encoder =
            flate2::write::GzEncoder::new(&mut gz_data, flate2::Compression::default());
        std::io::copy(&mut std::io::Cursor::new(tar_data), &mut encoder).unwrap();
    }
    gz_data
}

/// Append a regular file at `name`, which the builder validates.
fn append_file(tar_builder: &mut tar::Builder<Vec<u8>>, name: &str, contents: &str) {
    let mut header = tar::Header::new_gnu();
    header.set_size(contents.len() as u64);
    header.set_mode(0o644);
    tar_builder.append_data(&mut header, name, std::io::Cursor::new(contents.as_bytes())).unwrap();
}

/// Append a regular file whose name is written into the header unvalidated. The
/// builder refuses `..`, so a test that needs such a name writes the header bytes
/// directly.
fn append_raw_file(tar_builder: &mut tar::Builder<Vec<u8>>, raw_name: &str, contents: &str) {
    let mut header = tar::Header::new_gnu();
    header.as_gnu_mut().unwrap().name[..raw_name.len()].copy_from_slice(raw_name.as_bytes());
    header.set_entry_type(tar::EntryType::Regular);
    header.set_size(contents.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    tar_builder.append(&header, std::io::Cursor::new(contents.as_bytes())).unwrap();
}

/// Append a symlink at `name` that points at `target`.
fn append_symlink(tar_builder: &mut tar::Builder<Vec<u8>>, name: &str, target: &str) {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Symlink);
    header.set_size(0);
    header.set_mode(0o777);
    tar_builder.append_link(&mut header, name, target).unwrap();
}

/// The `packageManager`-format integrity (`sha512.<hex>`) of a tarball.
fn pin(tgz: &[u8]) -> String {
    format!("sha512.{}", hex::encode(Sha512::digest(tgz)))
}

/// Answer the pnpm metadata and tarball requests on `server` with `tgz`. The
/// mocks stay active without their handles, like the runner's other cases.
fn mount_pnpm_registry(
    server: &MockServer,
    tgz: Vec<u8>,
) -> (httpmock::Mock<'_>, httpmock::Mock<'_>) {
    let tarball_url = format!("{}/pnpm/-/pnpm-{PINNED_PNPM_VERSION}.tgz", server.base_url());
    let integrity =
        format!("sha512-{}", base64_simd::STANDARD.encode_to_string(Sha512::digest(&tgz)));
    let metadata = server.mock(|when, then| {
        when.method(GET).path(format!("/pnpm/{PINNED_PNPM_VERSION}"));
        then.status(200).json_body(serde_json::json!({
            "name": "pnpm",
            "version": PINNED_PNPM_VERSION,
            "dist": { "tarball": tarball_url, "integrity": integrity },
        }));
    });
    let tarball = server.mock(|when, then| {
        when.method(GET).path(format!("/pnpm/-/pnpm-{PINNED_PNPM_VERSION}.tgz"));
        then.status(200).body(tgz);
    });
    (metadata, tarball)
}

fn offline_registry(server: &MockServer) -> httpmock::Mock<'_> {
    server.reset();
    server.mock(|when, then| {
        when.any_request();
        then.status(404);
    })
}

fn pnpm_dir() -> AbsolutePathBuf {
    EnvConfig::get().dirs.data.join("package_manager").join("pnpm")
}

fn project_with_registry(registry_base: &str) -> tempfile::TempDir {
    let project = tempfile::tempdir().unwrap();
    std::fs::write(project.path().join("package.json"), r#"{"name":"demo","version":"1.0.0"}"#)
        .unwrap();
    std::fs::write(project.path().join(".npmrc"), format!("registry={registry_base}\n")).unwrap();
    project
}

/// Select the test registry through a user config outside the project. A
/// different registry in the project must see no package-manager requests.
async fn in_project_env<F, Fut, R>(registry_base: &str, f: F) -> R
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = R>,
{
    let project_registry = MockServer::start();
    let project_requests = offline_registry(&project_registry);
    let project = project_with_registry(&project_registry.base_url());
    let original_cwd = std::env::current_dir().unwrap();
    std::env::set_current_dir(project.path()).unwrap();

    let vp_home = tempfile::tempdir().unwrap();
    let user_config = vp_home.path().join("user.npmrc");
    std::fs::write(&user_config, format!("registry={registry_base}\n")).unwrap();

    let result = EnvConfig::with_vars_async(
        [
            (env_vars::VP_HOME, Some(vp_home.path().as_os_str())),
            (env_vars::VP_SELF_SETUP_NO_MODIFY_PATH, Some(OsStr::new("1"))),
            ("npm_config_userconfig", Some(user_config.as_os_str())),
            ("NPM_CONFIG_USERCONFIG", Some(user_config.as_os_str())),
            ("npm_config_globalconfig", None),
            ("NPM_CONFIG_GLOBALCONFIG", None),
            (env_vars::NPM_CONFIG_REGISTRY, None::<&OsStr>),
            (env_vars::NPM_CONFIG_REGISTRY_UPPER, None::<&OsStr>),
            ("registry", None::<&OsStr>),
        ],
        |_| async { f().await },
    )
    .await;

    std::env::set_current_dir(original_cwd).unwrap();
    project_requests.assert_hits(0);
    result
}

/// All scenarios run in one test, because each one changes the process working
/// directory. Separate `#[test]` functions would race on that global state.
#[tokio::test(flavor = "current_thread")]
async fn pinned_integrity_gates_setup_pnpm() {
    fresh_download_not_matching_the_pin_is_rejected().await;
    fresh_download_matching_the_pin_installs().await;
    cached_install_from_a_different_pin_is_rejected().await;
    matching_pin_cache_is_reused().await;
    shim_path_does_not_reuse_an_unpinned_cache().await;
    archive_entries_cannot_escape_the_install_directory().await;
    unverifiable_pins_are_integrity_failures().await;
    unpinned_cache_follows_the_user_registry().await;
    project_pins_require_the_selected_registry().await;
    removing_and_restoring_a_pin_selects_distinct_cached_installs().await;
}

/// A declared pin with an unknown format or algorithm cannot verify the download.
/// It must stop callers like a mismatch does, and nothing is installed.
async fn unverifiable_pins_are_integrity_failures() {
    for unverifiable in ["garbage", "md5.abcdef"] {
        let server = MockServer::start();
        mount_pnpm_registry(&server, pnpm_tgz("genuine"));

        let (result, installed) = in_project_env(&server.base_url(), || async {
            let result = download_package_manager(
                PackageManagerType::Pnpm,
                PINNED_PNPM_VERSION,
                Some(unverifiable),
            )
            .await;
            let installed =
                is_package_manager_version_installed(PackageManagerType::Pnpm, PINNED_PNPM_VERSION);
            (result.map(|_| ()), installed)
        })
        .await;

        let error = result.expect_err("an unverifiable pin must fail");
        assert!(
            matches!(error, Error::InvalidHashFormat(_) | Error::UnsupportedHashAlgorithm(_)),
            "{unverifiable}: {error:?}"
        );
        assert!(error.is_integrity_failure(), "{unverifiable}: {error:?}");
        assert!(!installed, "{unverifiable}: nothing must be installed");
    }
}

/// The user's registry serves bytes that do not match the pin. The
/// bundled pin rejects the fresh download, and nothing is installed.
async fn fresh_download_not_matching_the_pin_is_rejected() {
    let server = MockServer::start();
    let official = pin(&pnpm_tgz("genuine"));
    mount_pnpm_registry(&server, pnpm_tgz(MARKER));

    let (result, installed) = in_project_env(&server.base_url(), || async {
        let result = bootstrap_pnpm(PINNED_PNPM_VERSION, &official, None).await;
        // The regular inventory below deliberately skips setup's own namespace.
        assert!(!pnpm_dir().join(".verified-v1").join(PINNED_PNPM_VERSION).as_path().exists());
        let installed =
            is_package_manager_version_installed(PackageManagerType::Pnpm, PINNED_PNPM_VERSION);
        (result, installed)
    })
    .await;

    let error = result.expect_err("a download not matching the pin must fail integrity");
    assert!(error.is_integrity_failure(), "expected an integrity failure, got: {error:?}");
    assert!(!installed, "no mismatched pnpm must be installed");
}

/// A configured registry or private mirror serves the pinned bytes, so the fresh
/// download installs with the user's `.npmrc`.
async fn fresh_download_matching_the_pin_installs() {
    let server = MockServer::start();
    let genuine = pnpm_tgz("genuine");
    let official = pin(&genuine);
    mount_pnpm_registry(&server, genuine);

    in_project_env(&server.base_url(), || async {
        let dir = bootstrap_pnpm(PINNED_PNPM_VERSION, &official, None)
            .await
            .expect("the pinned pnpm bytes must install");
        assert!(
            std::fs::read_to_string(dir.join("bin/pnpm.cjs")).unwrap().contains("genuine"),
            "the genuine pnpm.cjs must be installed",
        );
    })
    .await;
}

/// A prior operation caches a pnpm of the pinned version under a different pin.
/// That cache lives under a different key, so setup with the bundled pin does not
/// reuse it. It downloads again and verifies, which the mismatched bytes fail.
async fn cached_install_from_a_different_pin_is_rejected() {
    let server = MockServer::start();
    let mismatched = pnpm_tgz(MARKER);
    let mismatched_pin = pin(&mismatched);
    let official = pin(&pnpm_tgz("genuine"));
    mount_pnpm_registry(&server, mismatched);

    let (result, seeded_mismatched) = in_project_env(&server.base_url(), || async {
        let (seeded, _, _) = download_package_manager(
            PackageManagerType::Pnpm,
            PINNED_PNPM_VERSION,
            Some(mismatched_pin.as_str()),
        )
        .await
        .expect("seed a pnpm into the shared cache under a different pin");
        let seeded_mismatched =
            std::fs::read_to_string(seeded.join("bin").join("pnpm.cjs").as_path())
                .unwrap()
                .contains(MARKER);
        (bootstrap_pnpm(PINNED_PNPM_VERSION, &official, None).await, seeded_mismatched)
    })
    .await;

    assert!(seeded_mismatched, "the cache must really hold the mismatched pnpm");
    let error = result.expect_err("a cache under a different pin must not satisfy the bundled pin");
    assert!(error.is_integrity_failure(), "expected an integrity failure, got: {error:?}");
}

/// Setup can reuse a managed install that matches its built-in pin and registry
/// without downloading the tarball or metadata again.
async fn matching_pin_cache_is_reused() {
    let server = MockServer::start();
    let genuine = pnpm_tgz("genuine");
    let official = pin(&genuine);
    let (metadata, tarball) = mount_pnpm_registry(&server, genuine);

    in_project_env(&server.base_url(), || async {
        let (seeded, _, _) = download_package_manager(
            PackageManagerType::Pnpm,
            PINNED_PNPM_VERSION,
            Some(official.as_str()),
        )
        .await
        .expect("seed a genuine pnpm into the shared cache");
        let downloads_after_seed = tarball.hits();

        let dir = bootstrap_pnpm(PINNED_PNPM_VERSION, &official, None)
            .await
            .expect("a matching pin must reuse the cache");
        assert_eq!(dir, seeded, "the reused install is the seeded one");
        assert!(
            std::fs::read_to_string(dir.join("bin/pnpm.cjs")).unwrap().contains("genuine"),
            "the reused install must be the genuine pnpm",
        );
        tarball.assert_hits(downloads_after_seed);
        metadata.assert_hits(0);
    })
    .await;
}

/// The global shim resolves a package manager through `ensure_package_manager_bin`
/// with the project's declared `packageManager` hash. An unpinned download caches
/// under a different key, so the pinned shim path does not reuse it. It downloads
/// again and verifies, which the mismatched bytes fail.
async fn shim_path_does_not_reuse_an_unpinned_cache() {
    let server = MockServer::start();
    let official = pin(&pnpm_tgz("genuine"));
    mount_pnpm_registry(&server, pnpm_tgz(MARKER));

    let (resolved, seeded_mismatched) = in_project_env(&server.base_url(), || async {
        let (seeded, _, _) =
            download_package_manager(PackageManagerType::Pnpm, PINNED_PNPM_VERSION, None)
                .await
                .expect("seed the mismatched archive through an unpinned download");
        let seeded_mismatched =
            std::fs::read_to_string(seeded.join("bin").join("pnpm.cjs").as_path())
                .unwrap()
                .contains(MARKER);
        let resolved = ensure_package_manager_bin(
            &current_dir().unwrap(),
            PackageManagerType::Pnpm,
            PINNED_PNPM_VERSION,
            Some(official.as_str()),
            "pnpm",
        )
        .await;
        (resolved, seeded_mismatched)
    })
    .await;

    assert!(seeded_mismatched, "the cache must really hold the mismatched pnpm");
    let error = resolved.expect_err("the shim must not reuse a cache this pin did not install");
    assert!(error.is_integrity_failure(), "expected an integrity failure, got: {error:?}");
}

async fn unpinned_cache_follows_the_user_registry() {
    let first = MockServer::start();
    let second = MockServer::start();
    mount_pnpm_registry(&first, pnpm_tgz("first registry"));
    let (_, second_tarball) = mount_pnpm_registry(&second, pnpm_tgz("second registry"));
    let other_project = project_with_registry(&second.base_url());
    let kind = PackageManagerType::Pnpm;
    let version = PINNED_PNPM_VERSION;

    in_project_env(&first.base_url(), || async {
        let cwd = current_dir().unwrap();
        let other = AbsolutePath::new(other_project.path()).unwrap();
        let (first_dir, ..) = download_package_manager(kind, version, None).await.unwrap();

        // A different project registry alone cannot select a different install.
        let bin = ensure_package_manager_bin(other, kind, version, None, "pnpm").await.unwrap();
        assert_eq!(bin, package_manager_bin_path(&first_dir, "pnpm"));
        second_tarball.assert_hits(0);

        // An explicit registry override applies even in the original project.
        EnvConfig::with_vars_async(
            [(env_vars::NPM_CONFIG_REGISTRY, second.base_url())],
            |_| async {
                let bin =
                    ensure_package_manager_bin(&cwd, kind, version, None, "pnpm").await.unwrap();
                let second_dir = resolve_package_manager_install_dir(kind, version, None).unwrap();
                assert_ne!(first_dir, second_dir);
                assert_eq!(bin, package_manager_bin_path(&second_dir, "pnpm"));
                assert!(
                    std::fs::read_to_string(second_dir.join("bin/pnpm.cjs"))
                        .unwrap()
                        .contains("second registry")
                );
            },
        )
        .await;
        second_tarball.assert_hits(1);

        let offline = offline_registry(&first);
        let bin = ensure_package_manager_bin(&cwd, kind, version, None, "pnpm").await.unwrap();
        assert_eq!(bin, package_manager_bin_path(&first_dir, "pnpm"));
        assert!(
            std::fs::read_to_string(first_dir.join("bin/pnpm.cjs"))
                .unwrap()
                .contains("first registry")
        );
        offline.assert_hits(0);

        // Simulate an upgrade with a complete legacy install and another registry's cache.
        let legacy = pnpm_dir().join(version);
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::rename(&first_dir, legacy.join("pnpm")).unwrap();
        assert!(matches!(
            ensure_package_manager_bin(&cwd, kind, version, None, "pnpm").await,
            Err(Error::PackageManagerIntegrityUnavailable(_))
        ));
        assert!(matches!(
            download_package_manager_for_cwd(&cwd, kind, version, None).await,
            Err(Error::PackageManagerIntegrityUnavailable(_))
        ));
    })
    .await;
}

/// Even when the same registry returns identical bytes, changing the source
/// of integrity must select a separate entry under the same version.
async fn removing_and_restoring_a_pin_selects_distinct_cached_installs() {
    let server = MockServer::start();
    let tgz = pnpm_tgz("genuine");
    let integrity = pin(&tgz);
    let (_, tarball) = mount_pnpm_registry(&server, tgz);
    let kind = PackageManagerType::Pnpm;
    let version = PINNED_PNPM_VERSION;
    in_project_env(&server.base_url(), || async {
        let pin = Some(integrity.as_str());
        let (pinned, ..) = download_package_manager(kind, version, pin).await.unwrap();
        let (registry, ..) = download_package_manager(kind, version, None).await.unwrap();
        let cache = pnpm_dir().join(".cache-v1").join(version);
        for (dir, prefix) in [(&pinned, "p-"), (&registry, "r-")] {
            let key = dir.parent().unwrap();
            assert_eq!(key.parent().unwrap().as_path(), cache.as_path());
            let hash =
                key.as_path().file_name().unwrap().to_str().unwrap().strip_prefix(prefix).unwrap();
            assert_eq!(hash.len(), 32);
            assert!(hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        for (hash, dir) in [(pin, &pinned), (None, &registry)] {
            let bin =
                ensure_package_manager_bin(&current_dir().unwrap(), kind, version, hash, "pnpm")
                    .await
                    .unwrap();
            assert_eq!(bin, package_manager_bin_path(dir, "pnpm"));
        }
    })
    .await;
    tarball.assert_hits(2);
}

async fn project_pins_require_the_selected_registry() {
    let first = MockServer::start();
    let second = MockServer::start();
    let genuine = pnpm_tgz("genuine");
    let expected = pin(&genuine);
    let (_, first_tarball) = mount_pnpm_registry(&first, genuine);
    let (_, second_tarball) = mount_pnpm_registry(&second, pnpm_tgz(MARKER));
    let kind = PackageManagerType::Pnpm;
    let version = PINNED_PNPM_VERSION;

    in_project_env(&first.base_url(), || async {
        let cwd = current_dir().unwrap();
        let setup = bootstrap_pnpm(version, &expected, None).await.unwrap();
        assert!(setup.as_path().starts_with(pnpm_dir().join(".verified-v1")));
        assert!(!is_package_manager_version_installed(kind, version));

        let hash = Some(expected.as_str());
        let (project, ..) = download_package_manager(kind, version, hash).await.unwrap();
        assert!(project.as_path().starts_with(pnpm_dir().join(".cache-v1")));
        first_tarball.assert_hits(2);

        // Both existing installs match the pin, but neither came from this mirror.
        EnvConfig::with_vars_async(
            [(env_vars::NPM_CONFIG_REGISTRY, second.base_url())],
            |_| async {
                let result = ensure_package_manager_bin(&cwd, kind, version, hash, "pnpm").await;
                assert!(matches!(result, Err(Error::PackageManagerHashMismatch(_))));
                let rejected = resolve_package_manager_install_dir(kind, version, hash).unwrap();
                assert!(!rejected.as_path().exists());
            },
        )
        .await;
        // On a hash mismatch the downloader retries three times on the same registry.
        second_tarball.assert_hits(4);
        first_tarball.assert_hits(2);

        let offline = offline_registry(&first);
        let bin = ensure_package_manager_bin(&cwd, kind, version, hash, "pnpm").await.unwrap();
        assert_eq!(bin, package_manager_bin_path(&project, "pnpm"));
        assert_eq!(bootstrap_pnpm(version, &expected, None).await.unwrap(), setup);
        offline.assert_hits(0);
    })
    .await;
}

/// The staging directory sits in the manager directory, so trusting the
/// managed tree depends on extraction refusing to leave its destination, whether
/// by a `..` entry or through a symlink. Either kind of entry may be skipped or
/// may fail the extraction, but neither may write a file beside the version
/// directory.
async fn archive_entries_cannot_escape_the_install_directory() {
    let escape_name = "escaped.txt";
    let escape_marker = "ESCAPED";
    let traversal = pnpm_tgz_with(MARKER, |tar_builder| {
        append_raw_file(tar_builder, &format!("../{escape_name}"), escape_marker);
    });
    let through_symlink = pnpm_tgz_with(MARKER, |tar_builder| {
        append_symlink(tar_builder, "escape", "..");
        append_file(tar_builder, &format!("escape/{escape_name}"), escape_marker);
    });

    for (vector, archive) in [("traversal", traversal), ("symlink", through_symlink)] {
        let server = MockServer::start();
        mount_pnpm_registry(&server, archive);
        let (escaped, integrity_failed, extraction) =
            in_project_env(&server.base_url(), || async {
                let extraction =
                    download_package_manager(PackageManagerType::Pnpm, PINNED_PNPM_VERSION, None)
                        .await;
                (
                    pnpm_dir().join(escape_name).as_path().exists(),
                    matches!(&extraction, Err(error) if error.is_integrity_failure()),
                    format!("{extraction:?}"),
                )
            })
            .await;
        assert!(!integrity_failed, "the {vector} archive must reach extraction: {extraction}");
        assert!(
            !escaped,
            "a {vector} entry wrote a file beside the version directory (extraction: {extraction})"
        );
    }
}
