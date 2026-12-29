//! Enable managed mode command.
//!
//! Handles `vp env on` to set shim mode to "managed" - shims always use vite-plus Node.js.

use std::process::ExitStatus;

use super::{EnvScope, config::ShimMode, ensure_managed_command_allowed, management_component};
use crate::{error::Error, help};

/// Execute the `vp env on` command.
pub async fn execute(scope: Option<String>) -> Result<ExitStatus, Error> {
    ensure_managed_command_allowed("vp env on")?;
    let scope = EnvScope::parse(scope.as_deref())?;
    crate::self_setup::change_mode(scope, ShimMode::Managed).await?;

    let component = management_component(scope);
    vp_shared::output::print_stdout_line(format_args!("\u{2713} {component} set to managed."));
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout_line(format_args!(
        "Selected commands and shims will now use Vite+ managed tools."
    ));
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout_line(format_args!(
        "Run {} to prefer system tools instead.",
        help::accent_command("vp env off")
    ));

    Ok(ExitStatus::default())
}
