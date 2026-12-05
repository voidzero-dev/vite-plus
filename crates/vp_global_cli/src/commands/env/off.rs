//! Enable system-first mode command.
//!
//! Handles `vp env off` to set shim mode to "system_first" -
//! Tool shims move to the fallback directory so PATH prefers system tools.

use std::process::ExitStatus;

use super::{config::ShimMode, spec::EnvScope};
use crate::{error::Error, help};

/// Execute the `vp env off` command.
pub async fn execute(scope: Option<String>) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    crate::self_setup::change_mode(scope, ShimMode::SystemFirst).await?;

    let component = match scope {
        EnvScope::All => "Node.js and package-manager management".into(),
        EnvScope::Node => "Node.js management".into(),
        EnvScope::PackageManagers => "Package-manager management".into(),
        EnvScope::PackageManager(package_manager) => format!("{package_manager} management"),
    };
    vp_shared::output::print_stdout_line(format_args!("\u{2713} {component} set to system-first."));
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout_line(format_args!(
        "Selected commands and shims will now prefer system tools, falling back to managed tools."
    ));
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout_line(format_args!(
        "Run {} to always use Vite+ managed tools.",
        help::accent_command("vp env on")
    ));

    Ok(ExitStatus::default())
}
