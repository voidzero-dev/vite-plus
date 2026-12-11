//! Resolves and executes a parsed package-manager command.
//!
//! Callers must perform any environment setup (PATH adjustments, runtime
//! download) before invoking [`dispatch`].

use std::process::ExitStatus;

use vt_path::AbsolutePath;

use crate::{
    EnvironmentPackageManagerResolution, PackageManager, PackageManagerType,
    cli::PackageManagerCommand,
    download_package_manager_for_cwd,
    error::Error,
    package_manager_override,
    pnpm_switch::with_pnpm_command_line,
    resolution::{CommandResolution, run_resolution},
};

#[derive(Debug)]
pub struct DispatchResult {
    pub status: ExitStatus,
    pub why_hint_packages: Option<Vec<String>>,
}

enum ManagerSource<'a> {
    Detect { local_cli: bool },
    Environment(&'a EnvironmentPackageManagerResolution),
    Resolved(PackageManager),
}

pub async fn dispatch(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
) -> Result<ExitStatus, Error> {
    Ok(dispatch_with_metadata(cwd, command).await?.status)
}

pub async fn dispatch_with_metadata(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
) -> Result<DispatchResult, Error> {
    dispatch_with_manager(cwd, command, ManagerSource::Detect { local_cli: false }).await
}

/// Like [`dispatch_with_metadata`], with the package manager provided as the local CLI may.
pub async fn dispatch_for_local_cli(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
) -> Result<DispatchResult, Error> {
    dispatch_with_manager(cwd, command, ManagerSource::Detect { local_cli: true }).await
}

pub async fn dispatch_with_package_manager(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
    package_manager: &EnvironmentPackageManagerResolution,
) -> Result<DispatchResult, Error> {
    dispatch_with_manager(cwd, command, ManagerSource::Environment(package_manager)).await
}

pub async fn dispatch_with_resolved_package_manager(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
    manager: PackageManager,
) -> Result<DispatchResult, Error> {
    dispatch_with_manager(cwd, command, ManagerSource::Resolved(manager)).await
}

async fn dispatch_with_manager(
    cwd: &AbsolutePath,
    command: PackageManagerCommand,
    source: ManagerSource<'_>,
) -> Result<DispatchResult, Error> {
    let render_diagnostics = command.should_render_diagnostics();
    let mut manager = match source {
        ManagerSource::Detect { local_cli } => {
            if let Some((kind, version, hash)) = package_manager_override()? {
                if local_cli {
                    crate::provide_for_local_cli(cwd, kind, &version, hash.as_deref()).await?.0
                } else {
                    build_selected_package_manager(cwd, kind, &version, hash.as_deref()).await?
                }
            } else {
                let builder =
                    PackageManager::builder(cwd).package_manager_type(PackageManagerType::Pnpm);
                let builder = if local_cli { builder.for_local_cli() } else { builder };
                // The flags of the command decide which pnpm version runs it.
                // The global CLI sets the same command line before its PATH
                // setup. The local CLI sets it only here.
                with_pnpm_command_line(command.pnpm_command_line(cwd), builder.build()).await?
            }
        }
        ManagerSource::Environment(package_manager) => {
            build_selected_package_manager(
                cwd,
                package_manager.package_manager_type,
                &package_manager.version,
                package_manager.hash.as_deref(),
            )
            .await?
        }
        ManagerSource::Resolved(manager) => manager,
    };
    crate::yarn_path::apply_effective_version(cwd, &mut manager).await?;
    let package_manager = manager.client;
    let why_hint_packages = command.why_hint_packages(package_manager).map(<[String]>::to_vec);
    let mut resolution = command.resolve_for_manager(&manager)?;
    if let CommandResolution::Run(command) = &mut resolution.outcome
        && (PackageManagerType::from_name(&command.program) == Some(package_manager)
            || manager.bin_names().contains(&command.program.as_str()))
    {
        // Run the manager used for version checks without changing its children's PATH.
        // An alias such as npx comes from the same installation: npm 6 runs `vp dlx`
        // through npx, and the npx first on PATH can belong to another npm.
        command.program = manager.bin_prefix.join(&command.program).to_string();
    }
    let status = run_resolution(cwd, resolution, render_diagnostics).await?;
    Ok(DispatchResult { status, why_hint_packages })
}

async fn build_selected_package_manager(
    cwd: &AbsolutePath,
    kind: PackageManagerType,
    version: &str,
    hash: Option<&str>,
) -> Result<PackageManager, Error> {
    let (install_dir, _, version) =
        download_package_manager_for_cwd(cwd, kind, version, hash).await.map_err(Error::Install)?;
    Ok(PackageManager::from_install_dir(kind, version, install_dir))
}
