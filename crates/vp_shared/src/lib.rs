//! Shared utilities for vite-plus crates

#![allow(clippy::allow_attributes)]
#![allow(clippy::disallowed_macros)]
#![allow(clippy::disallowed_types)]

mod args;
mod atomic_file;
mod dirs;
mod documentation;
mod env_config;
pub mod env_vars;
mod error;
pub mod file_lock;
pub mod header;
mod http;
mod interactivity;
mod json_edit;
#[cfg(feature = "local-vite-plus")]
mod local_vite_plus;
mod optional_note;
pub mod output;
mod package_json;
mod path_env;
mod process;
pub mod progress;
mod stdio;
pub mod string_similarity;
mod tls;
mod tracing;

pub use args::{restore_leading_arg_separator, restore_preview_separator};
pub use atomic_file::{replace_file, replace_file_durably};
pub use dirs::{
    SHIM_POINTER_EXTENSION, SHIM_POINTER_HEADER, VP_BINARY_NAME, VpDirEnvError, VpDirs,
    VpDirsLayout, is_windows_trampoline, shim_pointer_file_name, validate_vp_dir_env,
};
pub use documentation::documentation_url;
pub use env_config::{EnvConfig, ManagerPreference};
pub use error::format_error_chain;
pub use http::{
    HttpClientError, RedactedUrl, TlsRoots, TlsSettings, download_timeout, request_timeout,
    retry_min_delay, set_user_agent_version, shared_http_client,
    shared_http_client_without_redirects, shared_tls_settings,
};
#[cfg(unix)]
pub use interactivity::{is_background_job, leads_foreground_job};
pub use interactivity::{
    is_ci_environment, is_git_commit_hook, is_interactive_terminal, is_stderr_terminal,
    is_stdin_terminal, is_stdout_terminal,
};
pub use json_edit::{JsonStyle, edit_json_object, insert_after};
#[cfg(feature = "local-vite-plus")]
pub use local_vite_plus::{
    resolve_local_vite_plus, resolve_local_vite_plus_package_dir, vite_plus_cli_entry,
};
pub use optional_note::{OptionalNote, requests_quiet_output};
pub use package_json::{
    DevEngineDependency, DevEngineField, DevEngines, Engines, OnFail, PackageJson, dev_engine_entry,
};
pub use path_env::{
    PrependOptions, ToolPathEnv, ensure_windows_pathext, prepend_tools_to_path_env,
};
pub use process::exit_code_from_status;
pub use stdio::{ensure_blocking_output, ensure_blocking_stdio};
pub use tls::ensure_tls_provider;
pub use tracing::init_tracing;
