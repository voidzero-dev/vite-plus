use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use ast_grep_core::{Doc, Node};
use ast_grep_language::{LanguageExt, SupportLang};
use regex::Regex;

use super::{pack_options, property_value, with_constants};
use crate::import_rewriter::{is_tsdown_config_file, is_vite_config_file};

/// Whether a config above the package passes it a `fixedExtension` other than `false`.
/// In workspace mode, tsdown merges the config of each package over the root config.
/// Every package below that config counts, whichever packages its `workspace` selects.
/// `scanned` holds the answer for each directory above a package, so that sibling packages
/// read their common directories once.
pub(crate) fn inherits_fixed_extension(
    package: &Path,
    root: &Path,
    scanned: &mut HashMap<PathBuf, bool>,
) -> bool {
    package.ancestors().skip(1).take_while(|directory| directory.starts_with(root)).any(
        |directory| {
            if let Some(passes) = scanned.get(directory) {
                return *passes;
            }
            let passes = std::fs::read_dir(directory)
                .into_iter()
                .flatten()
                .flatten()
                .any(|entry| passes_fixed_extension(&entry.path()));
            scanned.insert(directory.to_path_buf(), passes);
            passes
        },
    )
}

fn passes_fixed_extension(config: &Path) -> bool {
    let standalone = is_tsdown_config_file(config);
    if !standalone && !is_vite_config_file(config) {
        return false;
    }
    let content = std::fs::read_to_string(config).unwrap_or_default();
    if !content.contains("fixedExtension") {
        return false;
    }
    let grep = SupportLang::TypeScript.ast_grep(&content);
    let options = if standalone { vec![grep.root()] } else { pack_options(&grep.root()) };
    // Each config in an array is a build of its own, so read it with the constants it uses.
    let flag = config.parent().is_some_and(has_workspace_flag);
    options.iter().flat_map(|node| node.dfs()).filter(|node| node.kind() == "object").any(
        |object| {
            let object = with_constants(vec![object]);
            sets(&object, "fixedExtension") && (flag || sets(&object, "workspace"))
        },
    )
}

fn sets<D: Doc>(options: &[Node<'_, D>], name: &str) -> bool {
    options
        .iter()
        .flat_map(|node| node.dfs())
        .filter(|node| node.kind() == "object")
        .filter_map(|object| property_value(&object, name))
        .any(|value| value.kind() != "false")
}

/// `tsdown -W` turns on workspace mode without the `workspace` option.
fn has_workspace_flag(directory: &Path) -> bool {
    static FLAG: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:tsdown|vp pack)\b[^&|;]*\s(?:-W|--workspace)\b").unwrap()
    });
    std::fs::read_to_string(directory.join("package.json"))
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .and_then(|manifest| manifest.get("scripts")?.as_object().cloned())
        .is_some_and(|scripts| {
            scripts.values().filter_map(|script| script.as_str()).any(|s| FLAG.is_match(s))
        })
}
