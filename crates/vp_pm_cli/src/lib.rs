//! Package-manager infrastructure for `vp`.
//!
//! [`PackageManager`] detects and downloads the selected package manager.
//! [`PackageManagerCommand`] provides the shared clap surface, and [`dispatch`]
//! resolves and executes it. Managed Node.js runtimes and managed global
//! packages remain owned by the global CLI.

#![allow(clippy::allow_attributes, clippy::disallowed_types)]

mod cli;
mod config;
mod dispatch;
mod dlx_registry;
mod env_forbidden;
mod error;
mod lifecycle_env;
mod local_cli;
mod package_manager;
mod pnpm_switch;
mod request;
pub(crate) mod resolution;
mod shim;
mod spec;
#[cfg(all(test, unix))]
mod test_scripts;
mod user_config;
mod yarn_path;

pub use cli::{ManagedGlobalCommand, PackageManagerCommand, PmCommand};
pub use config::{
    npm_authorization_for_url, npm_config_env_name, npm_global_install_fingerprint, npm_registry,
    npm_registry_for_scope, npm_user_config_path,
};
pub use dispatch::{
    DispatchResult, dispatch, dispatch_for_local_cli, dispatch_with_metadata,
    dispatch_with_package_manager, dispatch_with_resolved_package_manager,
};
pub use dlx_registry::dlx_registry_fingerprint;
pub use env_forbidden::ensure_managed_package_manager_allowed;
pub use error::Error;
pub use lifecycle_env::LifecycleEnvContext;
pub use local_cli::{
    SystemPackageManager, is_available_for_local_cli, managed_for_local_cli, provide_for_local_cli,
    system_for_local_cli,
};
pub use package_manager::{
    CACHE_NAMESPACE, EnvironmentPackageManagerResolution, LEGACY_VERIFIED_NAMESPACE,
    PINNED_PNPM_INTEGRITY, PINNED_PNPM_VERSION, PackageManager, PackageManagerBuilder,
    PackageManagerResolution, PackageManagerSource, PackageManagerType, bootstrap_pnpm,
    cached_dist_tag_version, download_package_manager, download_package_manager_for_cwd,
    ensure_package_manager_bin, fetch_package_manager_versions,
    get_package_manager_type_and_version, is_package_manager_dist_tag,
    is_package_manager_version_installed, npm_version_from_package_json, package_manager_bin_path,
    resolve_environment_package_manager, resolve_environment_package_manager_spec,
    resolve_package_manager_from_package_json, resolve_package_manager_install_dir,
    resolve_package_manager_version, resolve_package_manager_version_for_cwd,
    system_version_for_project,
};
pub use pnpm_switch::{PnpmCommandLine, with_pnpm_command_line};
pub use request::{HttpClient, is_not_found};
pub use resolution::{
    AddArgs, ApproveBuildsArgs, AuditArgs, CacheArgs, ConfigCommand, DedupeArgs, DeprecateArgs,
    DistTagCommand, DlxArgs, FundArgs, InstallArgs, LicensesCommand, LinkArgs, ListArgs, LoginArgs,
    LogoutArgs, OutdatedArgs, OutdatedFormat, OwnerCommand, PackArgs, PingArgs, PruneArgs,
    PublishArgs, RebuildArgs, RemoveArgs, SearchArgs, StageCommand, TeamCommand, TokenCommand,
    UnlinkArgs, UpdateArgs, VersionArgs, ViewArgs, WhoamiArgs, WhyArgs,
};
pub use spec::{
    PackageManagerSpec, package_manager_override, parse_package_manager_spec, version_for_lockfile,
};
pub use user_config::{Config, ShimMode, VpxDownload, get_config_path, load_config, save_config};
pub use yarn_path::{effective_version, project_may_delegate};
