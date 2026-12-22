//! This test has its own binary because the shared HTTP client caches proxy settings.

use std::{ffi::OsStr, fs};

use httpmock::prelude::*;
use sha2::{Digest, Sha256};
use vp_error::Error;
use vp_pm_cli::{
    PINNED_PNPM_INTEGRITY, PINNED_PNPM_VERSION, PackageManagerType, bootstrap_pnpm,
    download_package_manager, ensure_package_manager_bin, is_package_manager_version_installed,
    package_manager_bin_path, resolve_package_manager_install_dir,
};
use vp_shared::{EnvConfig, env_vars};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::format;

// Simulate the trusted install left by setup after it checked the tarball.
fn seed_setup_install(root: &AbsolutePath) -> AbsolutePathBuf {
    let key = hex::encode(Sha256::digest(PINNED_PNPM_INTEGRITY.as_bytes()));
    let legacy = root.join(".verified-v1").join(PINNED_PNPM_VERSION).join(&key[..32]).join("pnpm");
    fs::create_dir_all(legacy.join("bin")).unwrap();
    let manifest = serde_json::json!({
        "name": "pnpm",
        "version": PINNED_PNPM_VERSION,
        "bin": { "pnpm": "bin/pnpm.cjs", "pnpx": "bin/pnpx.cjs" },
    });
    fs::write(legacy.join("package.json"), manifest.to_string()).unwrap();
    for name in ["pnpm", "pnpx"] {
        fs::write(legacy.join(format!("bin/{name}.cjs").as_str()), name).unwrap();
        for suffix in ["", ".cmd", ".ps1"] {
            fs::write(legacy.join(format!("bin/{name}{suffix}").as_str()), "setup shim").unwrap();
        }
    }
    legacy
}

#[tokio::test(flavor = "current_thread")]
async fn default_registry_reuses_the_builtin_pnpm_pin_in_place_offline() {
    let proxy = MockServer::start();
    let requests = proxy.mock(|when, then| {
        when.any_request();
        then.status(403);
    });
    let proxy_url = proxy.base_url();
    let home = tempfile::tempdir().unwrap();
    let config = home.path().join("empty.npmrc");
    EnvConfig::with_vars_async(
        [
            (env_vars::VP_HOME, home.path().as_os_str()),
            (env_vars::VP_SELF_SETUP_NO_MODIFY_PATH, OsStr::new("1")),
            (env_vars::VP_ENV_FORBIDDEN, OsStr::new("0")),
            ("npm_config_userconfig", config.as_os_str()),
            ("NPM_CONFIG_USERCONFIG", config.as_os_str()),
            ("npm_config_globalconfig", config.as_os_str()),
            ("NPM_CONFIG_GLOBALCONFIG", config.as_os_str()),
            (env_vars::VP_PM_REGISTRY, OsStr::new("")),
            (env_vars::NPM_CONFIG_REGISTRY, OsStr::new("https://registry.npmjs.org/")),
            (env_vars::NPM_CONFIG_REGISTRY_UPPER, OsStr::new("https://registry.npmjs.org/")),
            ("HTTPS_PROXY", OsStr::new(&proxy_url)),
            ("https_proxy", OsStr::new(&proxy_url)),
            ("NO_PROXY", OsStr::new("127.0.0.1,localhost")),
            ("no_proxy", OsStr::new("127.0.0.1,localhost")),
        ],
        |env| async move {
            let kind = PackageManagerType::Pnpm;
            let version = PINNED_PNPM_VERSION;
            let pin = Some(PINNED_PNPM_INTEGRITY);
            let root = env.dirs.data.join("package_manager").join("pnpm");
            let legacy = seed_setup_install(&root);
            let manifest = fs::read(legacy.join("package.json")).unwrap();
            let marker = legacy.parent().unwrap().join("verified.json");
            let expected = serde_json::json!({
                "name": "pnpm",
                "version": version,
                "integrity": PINNED_PNPM_INTEGRITY,
                "verifiedAgainst": "https://registry.npmjs.org",
            });
            // A package can ship a file with the same name. Only its sibling counts.
            fs::write(legacy.join("verified.json"), expected.to_string()).unwrap();
            let resolve = || resolve_package_manager_install_dir(kind, version, pin).unwrap();
            assert!(!is_package_manager_version_installed(kind, version));
            let target = resolve();
            assert!(target.as_path().starts_with(root.join(".cache-v1")));
            assert!(!marker.as_path().exists());

            let bin = ensure_package_manager_bin(&env.dirs.data, kind, version, pin, "pnpm")
                .await
                .unwrap();
            assert_eq!(bin, package_manager_bin_path(&legacy, "pnpm"));
            assert_eq!(resolve(), legacy);
            assert!(is_package_manager_version_installed(kind, version));
            let metadata = fs::read(&marker).unwrap();
            let recorded: serde_json::Value = serde_json::from_slice(&metadata).unwrap();
            assert_eq!(recorded, expected);
            // Publication leaves only the package and the completed verification record.
            assert_eq!(fs::read_dir(legacy.parent().unwrap()).unwrap().count(), 2);
            assert_eq!(fs::read(legacy.join("package.json")).unwrap(), manifest);
            for name in ["pnpm", "pnpx"] {
                let script = format!("bin/{name}.cjs");
                assert_eq!(fs::read_to_string(legacy.join(script.as_str())).unwrap(), name);
                for suffix in ["", ".cmd", ".ps1"] {
                    let shim = format!("bin/{name}{suffix}");
                    assert_eq!(
                        fs::read_to_string(legacy.join(shim.as_str())).unwrap(),
                        "setup shim"
                    );
                }
            }
            assert_eq!(bootstrap_pnpm(version, PINNED_PNPM_INTEGRITY, None).await.unwrap(), legacy);
            let (warm, ..) = download_package_manager(kind, version, pin).await.unwrap();
            assert_eq!(warm, legacy);
            assert!(!root.join(".cache-v1").as_path().exists());

            // A custom registry must still supply its own archive for the very same pin.
            let mirror = MockServer::start();
            let tarball = mirror.mock(|when, then| {
                when.method(GET).path(format!("/pnpm/-/pnpm-{version}.tgz").as_str());
                then.status(404);
            });
            EnvConfig::with_vars_async(
                [(env_vars::VP_PM_REGISTRY, mirror.base_url())],
                |_| async {
                    assert_ne!(resolve(), legacy);
                    let result = download_package_manager(kind, version, pin).await;
                    assert!(matches!(result, Err(Error::PackageManagerVersionNotFound { .. })));
                },
            )
            .await;
            tarball.assert_hits(1);

            // Neither truncated metadata nor a record for a missing install is a cache hit.
            fs::write(&marker, "{").unwrap();
            assert!(!is_package_manager_version_installed(kind, version));
            assert_eq!(resolve(), target);
            fs::write(&marker, metadata).unwrap();
            fs::remove_dir_all(&legacy).unwrap();
            assert!(!is_package_manager_version_installed(kind, version));
            assert_eq!(resolve(), target);
        },
    )
    .await;
    requests.assert_hits(0);
}
