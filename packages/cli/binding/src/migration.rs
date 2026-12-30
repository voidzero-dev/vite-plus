use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

use napi::{anyhow, bindgen_prelude::*};
use napi_derive::napi;
use vp_migration::ImportRuleConfig;

/// Classify the declaration compiler used by a Vite or standalone tsdown config.
#[napi(ts_return_type = "'tsgo' | 'standalone' | 'manual' | 'classic' | 'none'")]
pub fn classify_native_preview_pack_config(
    source: String,
    standalone: bool,
    tsdown_config: Option<String>,
) -> String {
    vp_migration::classify_native_preview_pack_config(&source, standalone, tsdown_config.as_deref())
        .to_owned()
}

/// Select the classic `tsc` declaration generator where a config selects `tsgo`.
/// Returns undefined unless every selection changes.
#[napi]
pub fn rewrite_native_preview_pack_config_to_tsc(
    source: String,
    standalone: bool,
    tsdown_config: Option<String>,
) -> Option<String> {
    vp_migration::rewrite_native_preview_pack_config_to_tsc(
        &source,
        standalone,
        tsdown_config.as_deref(),
    )
}

/// JSON for a static lint block; undefined requests normal config resolution.
#[napi]
pub fn read_static_lint_config(root: String) -> Result<Option<String>> {
    let root = vt_path::AbsolutePathBuf::new(root.into())
        .ok_or_else(|| Error::from_reason("Migration root must be absolute"))?;
    Ok(match vp_static_config::resolve_static_config(&root).get("lint") {
        Some(vp_static_config::FieldValue::Json(value)) => Some(value.to_string()),
        Some(vp_static_config::FieldValue::NonStatic) => None,
        None => Some("null".to_string()),
    })
}

#[napi(object)]
pub struct RetainedImportPackage {
    pub package_dir: String,
    pub dependencies: Vec<String>,
}

fn to_retained_import_packages(
    owners: BTreeMap<PathBuf, BTreeSet<&'static str>>,
) -> Vec<RetainedImportPackage> {
    owners
        .into_iter()
        .map(|(dir, dependencies)| RetainedImportPackage {
            package_dir: dir.to_string_lossy().into_owned(),
            dependencies: dependencies.into_iter().map(str::to_owned).collect(),
        })
        .collect()
}

/// Upstream Vitest and browser imports preserved in files under each manifest.
#[napi]
pub fn find_retained_vitest_packages(
    root: String,
    import_rule_config: String,
) -> Result<Vec<RetainedImportPackage>> {
    let import_rule =
        ImportRuleConfig::from_json(&import_rule_config).map_err(anyhow::Error::from)?;
    let owners = vp_migration::find_retained_vitest_packages(Path::new(&root), &import_rule)
        .map_err(anyhow::Error::from)?;
    Ok(to_retained_import_packages(owners))
}

#[napi(object)]
pub struct RetainedOxcImports {
    pub packages: Vec<RetainedImportPackage>,
    /// Paths outside the import rewrite that could not be read. `packages` counts both tools
    /// for them.
    pub unreadable_paths: Vec<String>,
}

/// `oxlint` and `oxfmt` imports that `rewriteImportsInDirectory` leaves alone when it gets the
/// same options, in files under each manifest.
#[napi]
pub fn find_retained_oxc_packages(
    root: String,
    oxlint_owner_dirs: Vec<String>,
    import_rule_config: Option<String>,
    project_dirs: Vec<String>,
) -> Result<RetainedOxcImports> {
    let import_rule = match import_rule_config.as_deref() {
        Some(json) => ImportRuleConfig::from_json(json).map_err(anyhow::Error::from)?,
        None => ImportRuleConfig::default(),
    };
    let retained = vp_migration::find_retained_oxc_packages(
        Path::new(&root),
        &vp_migration::RewriteImportsOptions {
            import_rule,
            preserve_vitest_in_nuxt_packages: true,
            oxlint_owner_dirs: oxlint_owner_dirs.into_iter().map(PathBuf::from).collect(),
            project_dirs: Some(project_dirs.into_iter().map(PathBuf::from).collect()),
            ..Default::default()
        },
    )
    .map_err(anyhow::Error::from)?;
    Ok(RetainedOxcImports {
        packages: to_retained_import_packages(retained.owners),
        unreadable_paths: retained
            .unreadable
            .into_iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
    })
}

#[napi(object)]
pub struct VitestTypeFile {
    pub path: String,
    /// The modules of its declarations that `rewriteImportsInDirectory` moves, such as `vitest`.
    pub declarations: Vec<String>,
    /// The `vitest*` and `vite-plus/test*` modules that it imports after the rewrite.
    pub imports: Vec<String>,
    /// It calls a function that test globals can supply, such as `expect`, and does not import it.
    pub may_use_globals: bool,
}

/// The `declare module 'vitest'` declarations that `rewriteImportsInDirectory` moves when it
/// gets the same options, and the files that can use them. Empty without such a declaration.
#[napi]
pub fn find_vitest_type_files(
    root: String,
    preserve_vitest_in_nuxt_packages: bool,
    import_rule_config: Option<String>,
    project_dirs: Option<Vec<String>>,
) -> Result<Vec<VitestTypeFile>> {
    let import_rule = match import_rule_config.as_deref() {
        Some(json) => ImportRuleConfig::from_json(json).map_err(anyhow::Error::from)?,
        None => ImportRuleConfig::default(),
    };
    let files = vp_migration::find_vitest_type_files(
        Path::new(&root),
        &vp_migration::RewriteImportsOptions {
            import_rule,
            preserve_vitest_in_nuxt_packages,
            project_dirs: project_dirs.map(|dirs| dirs.into_iter().map(PathBuf::from).collect()),
            ..Default::default()
        },
    )
    .map_err(anyhow::Error::from)?;
    Ok(files
        .into_iter()
        .map(|file| VitestTypeFile {
            path: file.path.to_string_lossy().into_owned(),
            declarations: file.declarations,
            imports: file.imports.into_iter().collect(),
            may_use_globals: file.may_use_globals,
        })
        .collect())
}

/// A literal argument with its original JavaScript UTF-16 source range.
#[napi(object)]
pub struct LiteralCommandToken {
    pub value: String,
    pub start: u32,
    pub end: u32,
}

/// Read simple literal commands, optionally separated by `&&`, `||`, or `;`.
/// Returns null for unsupported syntax. Assignments and wrappers stay in argv;
/// callers must decide whether a command is safe to rewrite.
#[napi]
pub fn parse_literal_commands(
    source: String,
    allow_lists: bool,
) -> Option<Vec<Vec<LiteralCommandToken>>> {
    let commands = vp_migration::parse_literal_commands(&source, allow_lists)?;
    let mut byte_offset = 0;
    let mut utf16_offset = 0;
    // Ranges arrive in source order. Convert incrementally so non-ASCII scripts
    // take linear time, including characters represented by surrogate pairs.
    let mut to_utf16 = |offset| {
        utf16_offset += source[byte_offset..offset].encode_utf16().count();
        byte_offset = offset;
        u32::try_from(utf16_offset).ok()
    };
    commands
        .into_iter()
        .map(|command| {
            command
                .into_iter()
                .map(|token| {
                    Some(LiteralCommandToken {
                        value: token.value,
                        start: to_utf16(token.range.start)?,
                        end: to_utf16(token.range.end)?,
                    })
                })
                .collect()
        })
        .collect()
}

/// List the simple commands in shell text at any depth, in source order, to find the
/// programs that a script runs. `(` and `)` surround the commands of a subshell.
#[napi]
pub fn list_shell_commands(source: String) -> Vec<Vec<String>> {
    vp_migration::list_shell_commands(&source)
}

/// Parse source and resolve lexical bindings for the TypeScript migration rules.
#[napi]
pub fn analyze_migration_source(filename: String, source: String) -> Result<String> {
    vp_migration::analyze_migration_source(&filename, &source).map_err(Error::from_reason)
}

/// Check inherited `.gitignore` rules without requiring the directory to exist.
#[napi]
pub fn is_directory_gitignored(root: String, directory: String) -> Result<bool> {
    Ok(vp_migration::is_directory_gitignored(Path::new(&root), Path::new(&directory))
        .map_err(anyhow::Error::from)?)
}

/// Inherited `.gitignore` rules under `root`, compiled once per traversal.
#[napi]
pub struct GitignoreMatcher(vp_migration::GitignoreMatcher);

#[napi]
impl GitignoreMatcher {
    #[napi(constructor)]
    pub fn new(root: String) -> Self {
        Self(vp_migration::GitignoreMatcher::new(root))
    }

    /// Return the child directory names of `parent` that inherited `.gitignore` rules keep.
    #[napi]
    pub fn unignored_child_directories(
        &mut self,
        parent: String,
        names: Vec<String>,
    ) -> Result<Vec<String>> {
        Ok(self
            .0
            .unignored_child_directories(Path::new(&parent), names)
            .map_err(anyhow::Error::from)?)
    }
}

/// Rewrite scripts json content using rules from rules_yaml
///
/// For a lint-staged config or a part of the scripts of a `package.json`; `rewritePackageScripts` takes all of them.
///
/// # Arguments
///
/// * `scripts_json` - The commands by name, or by file pattern in a lint-staged config, as a JSON string
/// * `rules_yaml` - The ast-grep rules.yaml as a YAML string
///
/// # Returns
///
/// * `updated` - The updated scripts section of the package.json file as a JSON string, or `null` if no updates were made
///
/// # Example
///
/// ```javascript
/// const updated = rewriteScripts("scripts section json content here", "ast-grep rules yaml content here");
/// console.log(`Updated: ${updated}`);
/// ```
#[napi]
pub fn rewrite_scripts(scripts_json: String, rules_yaml: String) -> Result<Option<String>> {
    let updated =
        vp_migration::rewrite_scripts(&scripts_json, &rules_yaml).map_err(anyhow::Error::from)?;
    Ok(updated)
}

/// Rewrite all `scripts` of a `package.json` like `rewriteScripts`, and also `vite` where `pnpm`
/// or `yarn` starts it. `pnpm vite`, `yarn vite` and `yarn run vite` stay if a script named `vite`
/// (other than `"vite": "vite"`), `previte`, `postvite` or `vp` would run before or after the
/// rewrite, so this needs all scripts at once. Values that are not strings stay too.
#[napi]
pub fn rewrite_package_scripts(scripts_json: String, rules_yaml: String) -> Result<Option<String>> {
    let updated = vp_migration::rewrite_package_scripts(&scripts_json, &rules_yaml)
        .map_err(anyhow::Error::from)?;
    Ok(updated)
}

/// Rewrite ESLint scripts: rename `eslint` → `vp lint` and strip ESLint-only flags.
///
/// Uses brush-parser to parse shell commands, so it correctly handles env var prefixes,
/// compound commands (`&&`, `||`, `|`), and quoted arguments.
///
/// # Arguments
///
/// * `scripts_json` - The scripts section as a JSON string
/// * `appends_files` - Whether the scripts are lint-staged rules, which always get file names
///
/// # Returns
///
/// * `updated` - The updated scripts JSON string, or `null` if no changes were made
#[napi]
pub fn rewrite_eslint(scripts_json: String, appends_files: bool) -> Result<Option<String>> {
    let updated =
        vp_migration::rewrite_eslint(&scripts_json, appends_files).map_err(anyhow::Error::from)?;
    Ok(updated)
}

/// Rewrite Prettier scripts: rename `prettier` → `vp fmt` and strip Prettier-only flags.
///
/// Uses brush-parser to parse shell commands, so it correctly handles env var prefixes,
/// compound commands (`&&`, `||`, `|`), and quoted arguments.
///
/// # Arguments
///
/// * `scripts_json` - The scripts section as a JSON string
/// * `appends_files` - Whether the scripts are lint-staged rules, which always get file names
///
/// # Returns
///
/// * `updated` - The updated scripts JSON string, or `null` if no changes were made
#[napi]
pub fn rewrite_prettier(scripts_json: String, appends_files: bool) -> Result<Option<String>> {
    let updated = vp_migration::rewrite_prettier(&scripts_json, appends_files)
        .map_err(anyhow::Error::from)?;
    Ok(updated)
}

/// Whether a script has a command that `rewrite_prettier` leaves on Prettier.
#[napi]
pub fn keeps_prettier(script: String, appends_files: bool) -> bool {
    vp_migration::keeps_prettier(&script, appends_files)
}

/// Result of merging JSON config into vite config
#[napi(object)]
pub struct MergeJsonConfigResult {
    /// The updated vite config content
    pub content: String,
    /// Whether any changes were made
    pub updated: bool,
}

/// Append a generator to `create.templates` without evaluating other config properties.
#[napi]
pub fn append_create_template(source: String, entry_json: String) -> MergeJsonConfigResult {
    let result = vp_migration::append_create_template(&source, &entry_json);
    MergeJsonConfigResult { content: result.content, updated: result.updated }
}

/// Merge JSON configuration file into vite config file
///
/// This function reads the files from disk and merges the JSON config
/// into the vite configuration file.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `json_config_path` - Path to the JSON config file (e.g., .oxlintrc, .oxfmtrc)
/// * `config_key` - The key to use in the vite config (e.g., "lint", "fmt")
///
/// # Returns
///
/// Returns a `MergeJsonConfigResult` containing:
/// - `content`: The updated vite config content
/// - `updated`: Whether any changes were made
///
/// # Example
///
/// ```javascript
/// const result = mergeJsonConfig('vite.config.ts', '.oxlintrc', 'lint');
/// if (result.updated) {
///     fs.writeFileSync('vite.config.ts', result.content);
/// }
/// ```
#[napi]
pub fn merge_json_config(
    vite_config_path: String,
    json_config_path: String,
    config_key: String,
) -> Result<MergeJsonConfigResult> {
    let result = vp_migration::merge_json_config(
        Path::new(&vite_config_path),
        Path::new(&json_config_path),
        &config_key,
    )
    .map_err(anyhow::Error::from)?;

    Ok(MergeJsonConfigResult { content: result.content, updated: result.updated })
}

/// Set the value of a top-level config key in a vite config file (upsert)
///
/// Unlike `mergeJsonConfig`, which prepends a new key (and duplicates it when
/// the key already exists), this targets only direct config objects
/// (`defineConfig({...})`, `export default {...}`, direct callback returns):
/// it replaces the value of an existing `config_key` (pair or shorthand
/// property) or inserts the key when absent. Unrecognized shapes (e.g.
/// `module.exports`, `return someVar`) report `updated: false` instead of
/// being corrupted. The splice is raw, the JS caller is expected to reformat
/// afterwards.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `json_config_path` - Path to the JSON config file whose contents become the new value
/// * `config_key` - The top-level key whose value should be set
///
/// # Returns
///
/// Returns a `MergeJsonConfigResult`. `updated` is `true` only when at least
/// one direct config object was updated; otherwise the original content is
/// returned unchanged.
///
/// # Example
///
/// ```javascript
/// const result = upsertJsonConfig('vite.config.ts', 'create.json', 'create');
/// if (result.updated) {
///     fs.writeFileSync('vite.config.ts', result.content);
/// }
/// ```
#[napi]
pub fn upsert_json_config(
    vite_config_path: String,
    json_config_path: String,
    config_key: String,
) -> Result<MergeJsonConfigResult> {
    let result = vp_migration::upsert_json_config(
        Path::new(&vite_config_path),
        Path::new(&json_config_path),
        &config_key,
    )
    .map_err(anyhow::Error::from)?;

    Ok(MergeJsonConfigResult { content: result.content, updated: result.updated })
}

/// Whether `config_key` is already declared as a top-level property in the
/// vite config's `defineConfig({...})` (or equivalent) object literal.
///
/// AST-based check covering the six shapes the merger understands; ignores
/// comments, string literal occurrences, and nested keys. Returns `false`
/// for unrecognized shapes (e.g. `return $VAR` from a callback).
#[napi]
pub fn has_config_key(vite_config_path: String, config_key: String) -> Result<bool> {
    let content = std::fs::read_to_string(&vite_config_path).map_err(anyhow::Error::from)?;
    Ok(vp_migration::has_config_key(&content, &config_key).map_err(anyhow::Error::from)?)
}

/// Whether a bare `vp dev`, `vp build`, or `vp preview` can pick another package than the one in
/// this directory, where Vite runs in place.
#[napi]
pub fn can_pick_another_package(directory: String) -> bool {
    vt_path::AbsolutePathBuf::new(directory.into())
        .is_some_and(|directory| vp_app_target::can_pick_another_package(&directory))
}

/// Remove a top-level key from a recognized Vite config object.
#[napi]
pub fn remove_config_key(
    vite_config_path: String,
    config_key: String,
) -> Result<MergeJsonConfigResult> {
    let content = std::fs::read_to_string(&vite_config_path).map_err(anyhow::Error::from)?;
    let result =
        vp_migration::remove_config_key(&content, &config_key).map_err(anyhow::Error::from)?;

    Ok(MergeJsonConfigResult { content: result.content, updated: result.updated })
}

/// Error from batch import rewriting
#[napi(object)]
pub struct BatchRewriteError {
    /// The file path that had an error
    pub path: String,
    /// The error message
    pub message: String,
}

/// Result of rewriting imports in multiple files
#[napi(object)]
pub struct BatchRewriteResult {
    /// Files that were modified
    pub modified_files: Vec<String>,
    /// Files in Nuxt test-utils packages where upstream `vitest` imports were preserved
    pub preserved_vitest_files: Vec<String>,
    /// Files that had errors
    pub errors: Vec<BatchRewriteError>,
    /// Pack options that need manual migration
    pub warnings: Vec<BatchRewriteError>,
}

/// Merge tsdown config into vite config by importing it
///
/// This function adds an import statement for the tsdown config file
/// and adds `pack: packConfig` to the defineConfig.
///
/// # Arguments
///
/// * `vite_config_path` - Path to the vite.config.ts or vite.config.js file
/// * `tsdown_config_path` - Relative path to the tsdown.config.ts file (e.g., "./tsdown.config.ts")
///
/// # Returns
///
/// Returns a `MergeJsonConfigResult` containing:
/// - `content`: The updated vite config content
/// - `updated`: Whether any changes were made
///
/// # Example
///
/// ```javascript
/// const result = mergeTsdownConfig('vite.config.ts', './tsdown.config.ts');
/// if (result.updated) {
///     fs.writeFileSync('vite.config.ts', result.content);
/// }
/// ```
#[napi]
pub fn merge_tsdown_config(
    vite_config_path: String,
    tsdown_config_path: String,
) -> Result<MergeJsonConfigResult> {
    let result =
        vp_migration::merge_tsdown_config(Path::new(&vite_config_path), &tsdown_config_path)
            .map_err(anyhow::Error::from)?;

    Ok(MergeJsonConfigResult { content: result.content, updated: result.updated })
}

/// Wrap safe inline `plugins: [...]` arrays in recognized Vite config objects
/// with `lazyPlugins(() => [...])` and add a `lazyPlugins` import from
/// `vite-plus` when needed.
#[napi]
pub fn wrap_lazy_plugins(vite_config_path: String) -> Result<MergeJsonConfigResult> {
    let result = vp_migration::wrap_lazy_plugins(Path::new(&vite_config_path))
        .map_err(anyhow::Error::from)?;

    Ok(MergeJsonConfigResult { content: result.content, updated: result.updated })
}

/// Result of moving task cache settings under `cache`
#[napi(object)]
pub struct TaskCacheConfigResult {
    /// The updated vite config content
    pub content: String,
    /// Whether any changes were made
    pub updated: bool,
    /// Tasks that set cache settings outside `cache` but could not be updated
    pub manual_tasks: Vec<String>,
}

/// Move `env`, `untrackedEnv`, `input`, and `output` from the top level of
/// each static `run.tasks` entry into its `cache` object.
#[napi]
pub fn migrate_task_cache_config(vite_config_path: String) -> Result<TaskCacheConfigResult> {
    let result = vp_migration::migrate_task_cache_config(Path::new(&vite_config_path))
        .map_err(anyhow::Error::from)?;

    Ok(TaskCacheConfigResult {
        content: result.content,
        updated: result.updated,
        manual_tasks: result.manual_tasks,
    })
}

/// Rewrite imports in all TypeScript/JavaScript files under a directory
///
/// This function finds all TypeScript and JavaScript files in the specified directory
/// (respecting `.gitignore` rules), applies the import rewrite rules to each file,
/// and writes the modified content back to disk.
///
/// # Arguments
///
/// * `root` - The root directory to search for files
/// * `preserve_vitest_in_nuxt_packages` - Preserve `vitest` and `vitest/*`
///   specifiers throughout packages that declare `@nuxt/test-utils`
/// * `project_dirs` - Directories of the packages that migration covers; all of
///   them when omitted
/// * `kept_vitest_declarations` - Files from `findVitestTypeFiles` whose
///   `declare module 'vitest'` stays
/// * `tsdown_owner_dirs` - Directories of the packages that keep tsdown, and so
///   its config and imports
///
/// # Returns
///
/// Returns a `BatchRewriteResult` containing:
/// - `modifiedFiles`: Files that were changed
/// - `errors`: Files that had errors during processing
///
/// # Example
///
/// ```javascript
/// const result = rewriteImportsInDirectory('./src');
/// console.log(`Modified ${result.modifiedFiles.length} files`);
/// for (const file of result.modifiedFiles) {
///     console.log(`  ${file}`);
/// }
/// ```
#[napi]
pub fn rewrite_imports_in_directory(
    root: String,
    preserve_vitest_in_nuxt_packages: Option<bool>,
    oxlint_owner_dirs: Option<Vec<String>>,
    import_rule_config: Option<String>,
    project_dirs: Option<Vec<String>>,
    kept_vitest_declarations: Option<Vec<String>>,
    tsdown_owner_dirs: Option<Vec<String>>,
) -> Result<BatchRewriteResult> {
    let import_rule = match import_rule_config.as_deref() {
        Some(json) => ImportRuleConfig::from_json(json).map_err(anyhow::Error::from)?,
        None => ImportRuleConfig::default(),
    };
    let result = vp_migration::rewrite_imports_in_directory_with_options(
        Path::new(&root),
        vp_migration::RewriteImportsOptions {
            import_rule,
            preserve_vitest_in_nuxt_packages: preserve_vitest_in_nuxt_packages.unwrap_or(false),
            oxlint_owner_dirs: oxlint_owner_dirs
                .unwrap_or_default()
                .into_iter()
                .map(std::path::PathBuf::from)
                .collect(),
            tsdown_owner_dirs: tsdown_owner_dirs
                .unwrap_or_default()
                .into_iter()
                .map(std::path::PathBuf::from)
                .collect(),
            kept_vitest_declarations: kept_vitest_declarations
                .unwrap_or_default()
                .into_iter()
                .map(std::path::PathBuf::from)
                .collect(),
            project_dirs: project_dirs
                .map(|dirs| dirs.into_iter().map(std::path::PathBuf::from).collect()),
        },
    )
    .map_err(anyhow::Error::from)?;

    Ok(BatchRewriteResult {
        modified_files: result
            .modified_files
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
        preserved_vitest_files: result
            .preserved_vitest_files
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
        warnings: result
            .warnings
            .iter()
            .map(|(p, m)| BatchRewriteError {
                path: p.to_string_lossy().to_string(),
                message: m.clone(),
            })
            .collect(),
        errors: result
            .errors
            .iter()
            .map(|(p, m)| BatchRewriteError {
                path: p.to_string_lossy().to_string(),
                message: m.clone(),
            })
            .collect(),
    })
}
