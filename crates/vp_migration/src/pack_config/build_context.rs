use std::path::{Path, PathBuf};

use ast_grep_core::{Doc, Node};
use serde_json::Value;

use super::{
    LOADED_CONFIG_WARNING, PackFile, UNKNOWN_PACKAGES_WARNING, build_directory, can_edit_object,
    find_property, has_unknown_dts_rules, property_value, skips_node_modules,
    workspace_imports::{bundled_workspace_imports, read_manifest},
};
use crate::shell_command::literal_command_words;

const CONFIG_FILES: [&str; 7] = [
    "tsdown.config.ts",
    "tsdown.config.mts",
    "tsdown.config.cts",
    "tsdown.config.js",
    "tsdown.config.mjs",
    "tsdown.config.cjs",
    "tsdown.config.json",
];

pub(super) fn build_call_blocker<D: Doc>(
    options: &Node<'_, D>,
    file: PackFile<'_>,
) -> Option<&'static str> {
    if !can_edit_object(options)
        || ["workspace", "fromVite"].into_iter().any(|name| {
            property_value(options, name).is_some_and(|value| {
                !matches!(value.kind().as_ref(), "false" | "undefined" | "null")
            })
        })
    {
        return Some(UNKNOWN_PACKAGES_WARNING);
    }
    // `true` is the default: look for a config.
    let config = property_value(options, "config").map(|value| value.kind().into_owned());
    if !matches!(config.as_deref(), None | Some("true" | "false")) {
        return Some(LOADED_CONFIG_WARNING);
    }
    let escaped = property_value(options, "cwd").is_some_and(|cwd| cwd.text().contains('\\'));
    let Some(directory) = build_directory(options, file).filter(|_| !escaped) else {
        return Some(UNKNOWN_PACKAGES_WARNING);
    };
    if config.as_deref() != Some("false") && discovers_config(&directory) {
        return Some(LOADED_CONFIG_WARNING);
    }
    (skips_node_modules(options)
        && has_unknown_dts_rules(options)
        && !bundled_workspace_imports(&directory, file.root, file.project_dirs).is_empty())
    .then_some(UNKNOWN_PACKAGES_WARNING)
}

/// Whether a call sets an option that tsdown 0.23 deprecates or ignores.
pub(super) fn sets_old_option<D: Doc>(options: &Node<'_, D>) -> bool {
    let sets = |object: &Node<'_, D>, names: &[&str]| {
        names.iter().any(|name| find_property(object, name).is_some())
    };
    sets(
        options,
        &[
            "bundle",
            "external",
            "injectStyle",
            "inlineOnly",
            "noExternal",
            "outExtension",
            "publicDir",
            "removeNodeProtocol",
            "skipNodeModulesBundle",
        ],
    ) || property_value(options, "deps")
        .is_some_and(|deps| sets(&deps, &["onlyAllowBundle", "skipNodeModulesBundle"]))
        || property_value(options, "dts").is_some_and(|dts| {
            // tsdown 0.23 selects the declaration generator with `generator` only.
            sets(&dts, &["cjsReexport"])
                || find_property(&dts, "generator").is_none() && sets(&dts, &["oxc", "tsgo"])
        })
}

fn discovers_config(directory: &Path) -> bool {
    let mut directories =
        directory.ancestors().take_while(|directory| directory.parent().is_some());
    directories
        .clone()
        .any(|directory| CONFIG_FILES.iter().any(|name| directory.join(name).is_file()))
        || directories
            .find(|directory| directory.join("package.json").is_file())
            .and_then(read_manifest)
            .is_some_and(|manifest| manifest.get("tsdown").is_some())
}

/// A package script runs relative to its package, even when its entry lives elsewhere.
pub(super) fn used_by_another_package(file: PackFile<'_>) -> bool {
    let Ok(path) = file.path.canonicalize() else { return false };
    let owner = file.package();
    file.project_dirs
        .into_iter()
        .flatten()
        .map(PathBuf::as_path)
        .chain([file.root])
        .filter(|directory| *directory != owner)
        .any(|directory| {
            let Some(manifest) = read_manifest(directory) else { return false };
            manifest.get("scripts").and_then(Value::as_object).is_some_and(|scripts| {
                scripts
                    .values()
                    .filter_map(Value::as_str)
                    .any(|script| names_script(script, directory, &path))
            })
        })
}

fn names_script(script: &str, package: &Path, path: &Path) -> bool {
    let mut cwd = package.to_path_buf();
    literal_command_words(script).iter().any(|words| {
        if let [program, directory] = words.as_slice()
            && program == "cd"
        {
            cwd.push(directory);
            return false;
        }
        words.iter().map(Path::new).any(|word| {
            word.file_name() == path.file_name()
                && cwd.join(word).canonicalize().is_ok_and(|word| word == path)
        })
    })
}
