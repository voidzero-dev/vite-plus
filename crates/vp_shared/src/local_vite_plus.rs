//! Locate the `vite-plus` package that a project directory resolves.
//!
//! The global CLI delegates to this installation, and `vp run` compares it with
//! its own installation to run a task's built-in commands with the package's
//! `vite-plus`. Both must find the same package that Node.js would load.

use vt_path::{AbsolutePath, AbsolutePathBuf};

/// Resolve the root of the `vite-plus` package that Node.js resolves from `dir`.
#[must_use]
pub fn resolve_local_vite_plus_package_dir(dir: &AbsolutePath) -> Option<AbsolutePathBuf> {
    use oxc_resolver::{ResolveOptions, Resolver};

    let resolver = Resolver::new(ResolveOptions {
        condition_names: vec!["import".into(), "node".into()],
        ..ResolveOptions::default()
    });

    // Resolve vite-plus/package.json from the directory to find the package root
    let resolved = resolver.resolve(dir, "vite-plus/package.json").ok()?;
    let pkg_dir = resolved.path().parent()?;
    AbsolutePathBuf::new(pkg_dir.to_path_buf())
}

/// Resolve the CLI entry, `dist/bin.js`, of the `vite-plus` package that `dir`
/// resolves. Returns `None` when no package resolves or the package has no built
/// entry.
#[must_use]
pub fn resolve_local_vite_plus(dir: &AbsolutePath) -> Option<AbsolutePathBuf> {
    vite_plus_cli_entry(&resolve_local_vite_plus_package_dir(dir)?)
}

/// The CLI entry, `dist/bin.js`, of the `vite-plus` package at `package_dir`, if
/// the package has one.
#[must_use]
pub fn vite_plus_cli_entry(package_dir: &AbsolutePath) -> Option<AbsolutePathBuf> {
    let bin_js = package_dir.join("dist").join("bin.js");

    if bin_js.as_path().exists() {
        tracing::debug!("Found local vite-plus at {:?}", bin_js);
        Some(bin_js)
    } else {
        tracing::debug!("Local vite-plus found but dist/bin.js missing at {:?}", bin_js);
        None
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn write_package(dir: &AbsolutePath, with_entry: bool) -> AbsolutePathBuf {
        let package_dir = dir.join("node_modules").join("vite-plus");
        fs::create_dir_all(package_dir.join("dist")).unwrap();
        fs::write(package_dir.join("package.json"), r#"{"name":"vite-plus","version":"1.0.0"}"#)
            .unwrap();
        if with_entry {
            fs::write(package_dir.join("dist").join("bin.js"), "").unwrap();
        }
        package_dir
    }

    fn temp_root() -> (tempfile::TempDir, AbsolutePathBuf) {
        let temp = tempfile::tempdir().unwrap();
        // The resolver returns real paths without a Windows verbatim prefix, and
        // macOS temp dirs sit behind a symlink.
        let root = AbsolutePathBuf::new(dunce::canonicalize(temp.path()).unwrap()).unwrap();
        (temp, root)
    }

    #[test]
    fn resolves_the_nearest_package_and_its_entry() {
        let (_temp, root) = temp_root();
        let root_package = write_package(&root, true);
        let app = root.join("packages").join("app");
        fs::create_dir_all(app.as_path()).unwrap();

        // A package without its own copy walks up to the root's, as Node.js does.
        assert_eq!(resolve_local_vite_plus_package_dir(&app), Some(root_package.clone()));
        assert_eq!(resolve_local_vite_plus(&app), Some(root_package.join("dist").join("bin.js")));

        let app_package = write_package(&app, true);
        assert_eq!(resolve_local_vite_plus_package_dir(&app), Some(app_package.clone()));
        assert_eq!(resolve_local_vite_plus(&app), Some(app_package.join("dist").join("bin.js")));
    }

    #[test]
    fn requires_a_built_entry() {
        let (_temp, root) = temp_root();
        let package_dir = write_package(&root, false);

        assert_eq!(resolve_local_vite_plus_package_dir(&root), Some(package_dir.clone()));
        assert_eq!(resolve_local_vite_plus(&root), None);
        assert_eq!(vite_plus_cli_entry(&package_dir), None);
    }

    #[test]
    fn resolves_nothing_without_a_package() {
        let (_temp, root) = temp_root();

        assert_eq!(resolve_local_vite_plus_package_dir(&root), None);
        assert_eq!(resolve_local_vite_plus(&root), None);
    }
}
