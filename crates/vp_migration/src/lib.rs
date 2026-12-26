#![allow(
    clippy::allow_attributes,
    clippy::disallowed_macros,
    clippy::disallowed_methods,
    clippy::disallowed_types,
    clippy::print_stdout
)]

mod ast_grep;
mod create_template;
mod eslint;
mod file_walker;
mod import_merge;
mod import_rewriter;
mod import_rule;
mod pack_config;
mod package;
mod prettier;
mod script_rewrite;
mod shell_command;
mod source_analysis;
mod task_cache;
mod vite_command;
mod vite_config;

pub use create_template::append_create_template;
pub use file_walker::{GitignoreMatcher, WalkResult, find_ts_files, is_directory_gitignored};
pub use import_rewriter::{
    BatchRewriteResult, RetainedOxcPackages, RewriteImportsOptions, find_retained_oxc_packages,
    find_retained_vitest_packages, rewrite_imports_in_directory,
    rewrite_imports_in_directory_with_options,
};
pub use import_rule::ImportRuleConfig;
pub use pack_config::{
    classify_native_preview_pack_config, rewrite_native_preview_pack_config_to_tsc,
};
pub use package::{rewrite_eslint, rewrite_prettier, rewrite_scripts};
pub use prettier::keeps_prettier;
pub use shell_command::{LiteralCommandToken, list_shell_commands, parse_literal_commands};
pub use source_analysis::analyze_migration_source;
pub use task_cache::{TaskCacheMigrationResult, migrate_task_cache_config};
pub use vite_config::{
    MergeResult, has_config_key, is_config_key_in_all_results, is_plain_vite_config,
    merge_json_config, merge_tsdown_config, needs_vite_plus_types, remove_config_key,
    upsert_json_config, wrap_lazy_plugins,
};
