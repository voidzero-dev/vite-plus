//! Error types for the global CLI.

use std::io;

use vt_str::Str;

/// Error type for the global CLI.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[allow(dead_code)] // Will be used for better error messages
    #[error("No package manager detected. Please run in a project directory with a package.json.")]
    NoPackageManager,

    #[error("Failed to download Node.js runtime: {0}")]
    RuntimeDownload(#[from] vp_js_runtime::Error),

    #[error("Command execution failed: {0}")]
    CommandExecution(#[from] io::Error),

    #[error(
        "JS scripts directory not found. Set VP_GLOBAL_CLI_JS_SCRIPTS_DIR or ensure scripts are bundled."
    )]
    JsScriptsDirNotFound,

    #[error("Failed to determine CLI binary path")]
    CliBinaryNotFound,

    #[error("Workspace error: {0}")]
    Workspace(#[from] vt_workspace::Error),

    #[error("Install error: {0}")]
    Install(#[from] vp_error::Error),

    #[error("Configuration error: {0}")]
    ConfigError(Str),

    #[error("JSON error: {0}")]
    JsonError(#[from] serde_json::Error),

    #[error("{0}")]
    Other(Str),

    /// User-facing message printed without "Error: " prefix.
    #[error("{0}")]
    UserMessage(Str),

    #[error(
        "Executable '{bin_name}' is already installed by {existing_package}\n\nPlease remove {existing_package} before installing {new_package}, or use --force to auto-replace"
    )]
    BinaryConflict { bin_name: String, existing_package: String, new_package: String },

    #[error("Upgrade error: {0}")]
    Upgrade(Str),

    /// `VP_ENV_FORBIDDEN=1` requires a system tool that PATH lacks before the
    /// Vite+ shims.
    #[error(
        "{var}=1: Vite+ does not manage '{tool}', and no system '{tool}' comes before the Vite+ shims on PATH",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    SystemToolNotFound { tool: Str },

    /// A tool under `VP_ENV_FORBIDDEN=1` reached the Vite+ shim at the front
    /// of PATH, where managed `config.json` places it.
    #[error(
        "{var}=1: Vite+ does not manage '{tool}', but the Vite+ shim comes first on PATH; run `vp env off {component}` to move the shims after the system tools",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    SystemToolBehindShim { tool: Str, component: Str },

    /// A lookup under `VP_ENV_FORBIDDEN=1` reached a Vite+ managed install,
    /// which a process with other settings left on PATH.
    #[error(
        "{var}=1: Vite+ does not manage '{tool}', but PATH selects the Vite+ managed install at '{path}'; run `vp env doctor` to check PATH",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    SystemToolManagedInstall { tool: Str, path: Str },

    /// `VP_ENV_FORBIDDEN=1` rejects a command that only applies to managed
    /// Node.js or package managers.
    #[error(
        "{var}=1: Vite+ does not manage Node.js or package managers, so `{command}` is not available. Use the tools on PATH, or unset {var}",
        var = vp_shared::env_vars::VP_ENV_FORBIDDEN
    )]
    ManagedCommandForbidden { command: Str },

    #[error("{0}")]
    Setup(#[from] vp_setup::error::Error),

    #[error(transparent)]
    PmCli(#[from] vp_pm_cli::Error),

    #[error(transparent)]
    Toolchain(#[from] vp_toolchain::ToolchainError),
}

impl Error {
    /// Whether this error should be printed without the "error: " prefix
    /// (a friendly user-facing message, not a stack trace).
    pub fn is_user_message(&self) -> bool {
        matches!(self, Self::UserMessage(_) | Self::PmCli(vp_pm_cli::Error::UserMessage(_)))
    }
}
