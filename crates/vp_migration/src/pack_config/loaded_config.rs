use std::path::Path;

use ast_grep_core::{Doc, Node, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};

use super::{
    LOADED_CONFIG_WARNING, PackFile, UNKNOWN_PACKAGES_WARNING, argument_callee, build_directory,
    find_property, has_unknown_dts_rules, path_option, property_value, rewrite_pack_config,
    skips_node_modules,
    workspace_imports::{bundled_workspace_imports, read_manifest},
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

/// Why the dependency options of a `build()` call cannot be upgraded, if they cannot.
///
/// The call is merged with the tsdown config that it also loads. tsdown rejects `external` next to
/// `deps.neverBundle`, and `noExternal` next to `deps.alwaysBundle`, also when one of them comes
/// from the config. The `neverBundle: true` of the call would replace a `neverBundle` list in the
/// config. With `workspace`, tsdown also merges the config of every member, and each member can
/// need other packages bundled.
pub(super) fn build_call_blocker<D: Doc>(
    options: &Node<'_, D>,
    file: PackFile<'_>,
) -> Option<&'static str> {
    let skips_node_modules = skips_node_modules(options);
    // Next to `skipNodeModulesBundle: true`, `external` is moved to `inputOptions`.
    let external = !skips_node_modules && find_property(options, "external").is_some();
    let no_external = find_property(options, "noExternal").is_some();
    if !skips_node_modules && !external && !no_external {
        return None;
    }
    let names_unknown_config = find_property(options, "config").is_some_and(|config| {
        config
            .field("value")
            .is_none_or(|value| !matches!(value.kind().as_ref(), "true" | "false" | "string"))
    });
    if names_unknown_config
        || property_value(options, "workspace").is_some_and(|value| is_enabled(&value.kind()))
    {
        return Some(UNKNOWN_PACKAGES_WARNING);
    }
    let directory = build_directory(options, file);
    let bundles_workspace_packages = || {
        directory.as_ref().is_some_and(|directory| {
            !bundled_workspace_imports(directory, file.root, file.project_dirs).is_empty()
        })
    };
    if skips_node_modules
        && (directory.is_none() || has_unknown_dts_rules(options) && bundles_workspace_packages())
    {
        return Some(UNKNOWN_PACKAGES_WARNING);
    }
    let config = load(options, file)?;
    if sets(&config, "workspace", is_enabled)
        || skips_node_modules
            && (find_property(options, "cwd").is_none() && sets(&config, "cwd", |_| true)
                || sets_dts_rules(&config) && bundles_workspace_packages())
    {
        return Some(UNKNOWN_PACKAGES_WARNING);
    }
    (skips_node_modules
        && (sets(&config, "external", |_| true)
            || sets(&config, "neverBundle", |kind| kind != "true"))
        || external && sets(&config, "neverBundle", |_| true)
        || no_external && sets(&config, "noExternal", |_| true))
    .then_some(LOADED_CONFIG_WARNING)
}

fn is_enabled(kind: &str) -> bool {
    !matches!(kind, "false" | "undefined" | "null")
}

/// Read the config the way tsdown finds it for a script that runs in its package. A config in
/// `tsdown.config.*` is returned as it is after its own migration. None without a config, or when
/// the options do not tell which one is loaded.
fn load<D: Doc>(options: &Node<'_, D>, file: PackFile<'_>) -> Option<String> {
    let mut directory = build_directory(options, file)?;
    if find_property(options, "config")
        .is_some_and(|config| config.field("value").is_none_or(|value| value.kind() != "true"))
    {
        let path = path_option(options, "config", file.package())?;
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

/// Whether the config sets `option`, directly or in `deps`.
fn sets(config: &str, option: &str, matches_kind: impl Fn(&str) -> bool) -> bool {
    let has_option = |object: &Node<'_, StrDoc<SupportLang>>| {
        find_property(object, option).is_some_and(|property| {
            let value = property.field("value").unwrap_or(property);
            !matches!(value.kind().as_ref(), "undefined" | "null") && matches_kind(&value.kind())
        })
    };
    any_config_object(config, |object| {
        has_option(object) || property_value(object, "deps").is_some_and(|deps| has_option(&deps))
    })
}

/// Whether `deps.dts` of the config decides if the declarations bundle a package that
/// `deps.alwaysBundle` lists. A `neverBundle` list does not: those packages stay external.
fn sets_dts_rules(config: &str) -> bool {
    any_config_object(config, |object| {
        let dts = property_value(object, "deps").and_then(|deps| property_value(&deps, "dts"));
        dts.is_some_and(|dts| {
            dts.kind() != "object"
                || find_property(&dts, "alwaysBundle").is_some()
                || property_value(&dts, "neverBundle").is_some_and(|value| value.kind() == "true")
        })
    })
}

/// Whether an outermost object of the config matches. That includes objects that the exported
/// config spreads, but not the options of a `build()` call.
fn any_config_object(
    config: &str,
    matches: impl Fn(&Node<'_, StrDoc<SupportLang>>) -> bool,
) -> bool {
    let grep = SupportLang::TypeScript.ast_grep(config);
    grep.root()
        .dfs()
        .filter(|node| {
            node.kind() == "object"
                && !node.ancestors().any(|ancestor| ancestor.kind() == "object")
                && argument_callee(node).is_none_or(|callee| callee.text() != "build")
        })
        .any(|object| matches(&object))
}
