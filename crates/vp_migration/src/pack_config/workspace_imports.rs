use std::{
    collections::{BTreeSet, HashSet},
    path::{Path, PathBuf},
};

use serde_json::Value;

use crate::file_walker::find_ts_files;

const PRODUCTION_FIELDS: [&str; 4] =
    ["dependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies"];

/// List the workspace imports that `skipNodeModulesBundle: true` bundled into the package that
/// owns `directory`, as `alwaysBundle` patterns. tsdown kept its production dependencies external,
/// and bundled the other workspace packages, including the ones that those import.
pub(super) fn bundled_workspace_imports(
    directory: &Path,
    root: &Path,
    project_dirs: Option<&HashSet<PathBuf>>,
) -> BTreeSet<String> {
    let mut patterns = BTreeSet::new();
    let (Ok(directory), Ok(root)) = (directory.canonicalize(), root.canonicalize()) else {
        return patterns;
    };
    let Some((package, manifest)) = directory
        .ancestors()
        .take_while(|directory| directory.starts_with(&root))
        .find_map(|directory| Some((directory.to_path_buf(), read_manifest(directory)?)))
    else {
        return patterns;
    };
    let production: HashSet<String> =
        dependencies(&manifest, &PRODUCTION_FIELDS).cloned().collect();
    let mut visited = HashSet::new();
    let mut packages = vec![(package, manifest)];
    while let Some((directory, manifest)) = packages.pop() {
        let mut candidates = dependencies(&manifest, &["devDependencies"])
            .chain(dependencies(&manifest, &PRODUCTION_FIELDS))
            .filter(|name| !production.contains(*name))
            .filter_map(|name| {
                Some((name, workspace_package(&directory, &root, project_dirs, name)?))
            })
            .peekable();
        if candidates.peek().is_none() {
            continue;
        }
        let sources: Vec<String> = find_ts_files(&directory)
            .map(|found| found.files)
            .unwrap_or_default()
            .iter()
            .filter_map(|path| std::fs::read_to_string(path).ok())
            .collect();
        for (name, target) in candidates {
            let imports = |starts: [String; 2]| {
                sources.iter().any(|source| starts.iter().any(|start| source.contains(start)))
            };
            let package = imports([format!("'{name}'"), format!("\"{name}\"")]);
            let subpath = imports([format!("'{name}/"), format!("\"{name}/")]);
            if package {
                patterns.insert(name.clone());
            }
            if subpath {
                patterns.insert(format!("{name}/**"));
            }
            if (package || subpath)
                && visited.insert(target.clone())
                && let Some(manifest) = read_manifest(&target)
            {
                packages.push((target, manifest));
            }
        }
    }
    patterns
}

pub(super) fn read_manifest(directory: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(directory.join("package.json")).ok()?).ok()
}

fn dependencies<'a>(manifest: &'a Value, fields: &'a [&str]) -> impl Iterator<Item = &'a String> {
    fields
        .iter()
        .filter_map(|field| manifest.get(field)?.as_object())
        .flat_map(|names| names.keys())
}

/// The workspace package that `name` means in `directory`. The dependencies may not be installed
/// yet, so without an installed package, look at the names of the workspace packages.
fn workspace_package(
    directory: &Path,
    root: &Path,
    project_dirs: Option<&HashSet<PathBuf>>,
    name: &str,
) -> Option<PathBuf> {
    let installed = directory
        .ancestors()
        .take_while(|directory| directory.starts_with(root))
        .find_map(|directory| directory.join("node_modules").join(name).canonicalize().ok());
    if let Some(target) = installed {
        return (!target.iter().any(|part| part == "node_modules")).then_some(target);
    }
    project_dirs?
        .iter()
        .find(|directory| {
            read_manifest(directory)
                .is_some_and(|manifest| manifest.get("name").and_then(Value::as_str) == Some(name))
        })?
        .canonicalize()
        .ok()
}
