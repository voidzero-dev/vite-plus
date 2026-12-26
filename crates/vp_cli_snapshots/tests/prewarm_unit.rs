#![expect(clippy::disallowed_macros, reason = "standalone test uses std macros")]
#![expect(clippy::disallowed_types, reason = "standalone test uses std types")]

#[path = "cli_snapshots/fixture.rs"]
mod fixture;
#[path = "cli_snapshots/prewarm.rs"]
mod prewarm;

use prewarm::PackageManagerPrewarm;
use serde_json::json;

fn step(prewarm: &mut PackageManagerPrewarm, argv: &[&str]) {
    prewarm.step(&argv.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>());
}

#[test]
fn package_changes_update_the_manifest_without_a_second_version_list() {
    let fixture = tempfile::tempdir().unwrap();
    let package = fixture.path().join("package.json");
    std::fs::write(&package, r#"{"packageManager":"bun@1.2.3"}"#).unwrap();
    std::fs::create_dir_all(fixture.path().join("packages/app")).unwrap();
    let mut before = PackageManagerPrewarm::default();
    before.workspace(fixture.path(), "packages/app").unwrap();
    assert_eq!(
        before.urls("bun-windows-x64"),
        ["https://registry.npmjs.org/@oven/bun-windows-x64/-/bun-windows-x64-1.2.3.tgz"]
    );

    std::fs::write(
        &package,
        r#"{"devEngines":{"packageManager":{"name":"bun","version":"2.0.0"}}}"#,
    )
    .unwrap();
    let mut after = PackageManagerPrewarm::default();
    after.workspace(fixture.path(), "packages/app").unwrap();
    assert_eq!(
        after.urls("bun-windows-x64"),
        ["https://registry.npmjs.org/@oven/bun-windows-x64/-/bun-windows-x64-2.0.0.tgz"]
    );
}

#[test]
fn collects_setup_steps_and_overrides_without_duplicate_downloads() {
    let mut manifest = PackageManagerPrewarm::default();
    manifest.package_json(&json!({"packageManager": "bun@1.2.3"}));
    manifest.env([("VP_BUN_VERSION", "1.2.3"), ("VP_PACKAGE_MANAGER", "bun@2.0.0")]);
    step(&mut manifest, &["vpt", "json-edit", "sub/package.json", "packageManager", "bun@3.0.0"]);
    step(
        &mut manifest,
        &[
            "vpt",
            "json-edit",
            "package.json",
            "devEngines.packageManager",
            r#"{"name":"bun","version":"4.0.0"}"#,
        ],
    );
    step(
        &mut manifest,
        &["vpt", "write-file", "package.json", r#"{"packageManager":"bun@5.0.0"}"#],
    );
    step(&mut manifest, &["vp", "env", "default", "bun@6.0.0"]);
    let urls = manifest.urls("bun-windows-x64");
    assert_eq!(urls.len(), 6);
    for (url, version) in urls.iter().zip(["1.2.3", "2.0.0", "3.0.0", "4.0.0", "5.0.0", "6.0.0"]) {
        assert!(url.ends_with(&format!("-{version}.tgz")));
    }
}

#[test]
fn changing_a_step_pin_changes_the_archive_to_prepare() {
    let mut before = PackageManagerPrewarm::default();
    let mut after = PackageManagerPrewarm::default();
    step(&mut before, &["vpt", "json-edit", "package.json", "packageManager", "bun@1.0.0"]);
    step(&mut after, &["vpt", "json-edit", "package.json", "packageManager", "bun@2.0.0"]);
    assert!(before.urls("bun-windows-x64")[0].ends_with("-1.0.0.tgz"));
    assert!(after.urls("bun-windows-x64")[0].ends_with("-2.0.0.tgz"));
}

#[test]
fn ignores_assertions_other_managers_and_floating_specs() {
    let mut manifest = PackageManagerPrewarm::default();
    manifest.package_json(&json!({
        "packageManager": "npm@1.0.0",
        "devDependencies": {"bun": "99.0.0"}
    }));
    manifest.env([("EXPECTED_BUN_VERSION", "99.0.0"), ("VP_BUN_VERSION", "latest")]);
    step(&mut manifest, &["vpt", "print", "bun@99.0.0"]);
    step(
        &mut manifest,
        &["vpt", "write-file", "example.json", r#"{"packageManager":"bun@99.0.0"}"#],
    );
    step(&mut manifest, &["node", "-e", "console.log('bun@99.0.0')"]);
    for spec in ["bun@latest", "bun@^1.0.0", "bun@>=2", "bun@1.2"] {
        manifest.package_json(&json!({"packageManager": spec}));
    }
    assert!(manifest.urls(&prewarm::platform_package()).is_empty());
}

#[test]
fn supports_dev_engine_arrays_and_integrity_pins() {
    let mut manifest = PackageManagerPrewarm::default();
    manifest.package_json(&json!({
        "devEngines": {
            "packageManager": [
                {"name": "pnpm", "version": "99.0.0"},
                {"name": "bun", "version": "1.2.3"}
            ]
        }
    }));
    manifest.package_json(&json!({"packageManager": "bun@v2.0.0-beta.1+sha512.deadbeef"}));
    let urls = manifest.urls("bun-windows-x64-baseline");
    assert_eq!(urls.len(), 2);
    assert!(urls[0].ends_with("bun-windows-x64-baseline-1.2.3.tgz"));
    assert!(urls[1].ends_with("bun-windows-x64-baseline-2.0.0-beta.1.tgz"));
}

#[test]
fn prepares_pnpm_project_pins_and_independent_session_overrides() {
    let mut manifest = PackageManagerPrewarm::default();
    manifest.package_json(&json!({"packageManager": "pnpm@10.18.0"}));
    manifest.env([("VP_PACKAGE_MANAGER", "pnpm@10.19.0"), ("VP_PNPM_VERSION", "10.21.0")]);
    step(&mut manifest, &["vp", "env", "use", "pnpm@10.20.0"]);
    step(&mut manifest, &["vpt", "json-edit", "package.json", "packageManager", "pnpm@10.19.0"]);
    manifest.package_json(&json!({
        "devEngines": {
            "packageManager": {"name": "pnpm", "version": "11.0.6+sha512.deadbeef"}
        }
    }));
    assert_eq!(
        manifest.urls("bun-linux-x64"),
        ["10.18.0", "10.19.0", "10.20.0", "10.21.0", "11.0.6"]
            .map(|version| format!("https://registry.npmjs.org/pnpm/-/pnpm-{version}.tgz"))
    );
}

#[test]
fn does_not_prepare_pnpm_placeholders_or_resolve_floating_versions() {
    let mut manifest = PackageManagerPrewarm::default();
    for spec in ["pnpm@12.0.0-beta.0", "pnpm@12.11.2", "pnpm@latest", "pnpm@^10.19.0"] {
        manifest.package_json(&json!({"packageManager": spec}));
    }
    assert!(manifest.urls("bun-linux-x64").is_empty());
}

#[test]
fn case_files_override_shared_inputs_for_staging_and_prewarming() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for dir in ["app", "cases/first/app", "cases/second"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    std::fs::write(root.join("app/shared.js"), "shared").unwrap();
    std::fs::write(root.join("app/package.json"), r#"{"packageManager":"bun@1.2.3"}"#).unwrap();
    std::fs::write(root.join("cases/first/app/package.json"), r#"{"packageManager":"bun@2.0.0"}"#)
        .unwrap();
    std::fs::write(root.join("cases/second/unrelated.js"), "").unwrap();

    for (name, version) in [("first", "2.0.0"), ("second", "1.2.3"), ("plain", "1.2.3")] {
        let fixture = fixture::Fixture::new(root.into(), name);
        let stage = tempfile::tempdir().unwrap();
        fixture.stage(stage.path()).unwrap();
        assert!(stage.path().join("app/shared.js").is_file());
        assert!(!stage.path().join("cases").exists());
        assert_eq!(stage.path().join("unrelated.js").is_file(), name == "second");
        let mut manifest = PackageManagerPrewarm::default();
        let scratch = tempfile::tempdir().unwrap();
        let prewarm_root = fixture.prewarm_root(scratch.path().join("workspace")).unwrap();
        manifest.workspace(&prewarm_root, "app").unwrap();
        let package = std::fs::read_to_string(stage.path().join("app/package.json")).unwrap();
        assert!(package.contains(version));
        assert_eq!(
            manifest.urls("bun-linux-x64"),
            [format!(
                "https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-{version}.tgz"
            )]
        );
    }
}

#[cfg(unix)]
#[test]
fn prewarms_a_case_manifest_linked_to_a_shared_file() {
    let root = tempfile::tempdir().unwrap();
    let case_dir = root.path().join("cases/linked");
    std::fs::create_dir_all(&case_dir).unwrap();
    std::fs::write(root.path().join("pin.json"), r#"{"packageManager":"bun@2.0.0"}"#).unwrap();
    std::os::unix::fs::symlink("pin.json", case_dir.join("package.json")).unwrap();

    let fixture = fixture::Fixture::new(root.path().into(), "linked");
    let scratch = tempfile::tempdir().unwrap();
    let staged = fixture.prewarm_root(scratch.path().join("workspace")).unwrap();
    let mut manifest = PackageManagerPrewarm::default();
    manifest.workspace(&staged, ".").unwrap();
    assert_eq!(
        manifest.urls("bun-linux-x64"),
        ["https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-2.0.0.tgz"]
    );
}
