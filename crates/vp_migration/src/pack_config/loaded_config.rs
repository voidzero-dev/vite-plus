use std::path::Path;

use ast_grep_core::{Doc, Node, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};

use super::{
    PackFile, argument_callee, build_directory, find_property, path_option, property_value,
    rewrite_pack_config, skips_node_modules, workspace_imports::read_manifest,
};

const CONFIG_FILES: [&str; 7] = [
    "tsdown.config.ts",
    "tsdown.config.mts",
    "tsdown.config.cts",
    "tsdown.config.js",
    "tsdown.config.mjs",
    "tsdown.config.cjs",
    "tsdown.config.json",
];

/// Whether the upgraded `options` of a `build()` call cannot be merged with the tsdown config that
/// the call also loads. tsdown rejects `external` next to `deps.neverBundle`, and `noExternal`
/// next to `deps.alwaysBundle`, also when one of them comes from the config. The
/// `neverBundle: true` of the call would replace a `neverBundle` list in the config.
pub(super) fn conflicts_with_loaded_config<D: Doc>(
    options: &Node<'_, D>,
    file: PackFile<'_>,
) -> bool {
    let skips_node_modules = skips_node_modules(options);
    // Next to `skipNodeModulesBundle: true`, `external` is moved to `inputOptions`.
    let external = !skips_node_modules && find_property(options, "external").is_some();
    let no_external = find_property(options, "noExternal").is_some();
    if !skips_node_modules && !external && !no_external {
        return false;
    }
    let Some(config) = load(options, file) else { return false };
    skips_node_modules
        && (sets(&config, "external", |_| true)
            || sets(&config, "neverBundle", |kind| kind != "true"))
        || external && sets(&config, "neverBundle", |_| true)
        || no_external && sets(&config, "noExternal", |_| true)
}

/// Read the config the way tsdown finds it for a script that runs in its package. A config in
/// `tsdown.config.*` is returned as it is after its own migration. None without a config, or when
/// the options do not tell which one is loaded.
fn load<D: Doc>(options: &Node<'_, D>, file: PackFile<'_>) -> Option<String> {
    let package = file.package()?;
    let mut directory = build_directory(options, file)?;
    if find_property(options, "config")
        .is_some_and(|config| config.field("value").is_none_or(|value| value.kind() != "true"))
    {
        let path = path_option(options, "config", package)?;
        if path.is_file() {
            return read_config(&path, file);
        }
        if path.is_dir() {
            directory = path;
        }
    }
    let config = directory
        .ancestors()
        .take_while(|directory| directory.starts_with(file.root))
        .flat_map(|directory| CONFIG_FILES.map(|name| directory.join(name)))
        .find(|path| path.is_file());
    if let Some(path) = config {
        return read_config(&path, file);
    }
    let manifest = directory.ancestors().find_map(read_manifest)?;
    Some(format!("export default {};", manifest.get("tsdown")?))
}

fn read_config(path: &Path, file: PackFile<'_>) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    Some(if path.extension().is_some_and(|extension| extension == "json") {
        format!("export default {content};")
    } else if path.file_stem().is_some_and(|stem| stem == "tsdown.config") {
        rewrite_pack_config(&content, true, PackFile { path, ..file })
    } else {
        content
    })
}

/// Whether an outermost object of the config sets `option`, directly or in `deps`. That includes
/// objects that the exported config spreads, but not the options of a `build()` call.
fn sets(config: &str, option: &str, matches_kind: impl Fn(&str) -> bool) -> bool {
    let has_option = |object: &Node<'_, StrDoc<SupportLang>>| {
        find_property(object, option).is_some_and(|property| {
            let value = property.field("value").unwrap_or(property);
            !matches!(value.kind().as_ref(), "undefined" | "null") && matches_kind(&value.kind())
        })
    };
    let grep = SupportLang::TypeScript.ast_grep(config);
    grep.root()
        .dfs()
        .filter(|node| {
            node.kind() == "object"
                && !node.ancestors().any(|ancestor| ancestor.kind() == "object")
                && argument_callee(node).is_none_or(|callee| callee.text() != "build")
        })
        .any(|object| {
            has_option(&object)
                || property_value(&object, "deps").is_some_and(|deps| has_option(&deps))
        })
}
