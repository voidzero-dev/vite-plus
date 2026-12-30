//! Enable system-first mode command.
//!
//! Handles `vp env off` to set shim mode to "system_first" -
//! Tool shims move to the fallback directory so PATH prefers system tools.

use std::process::ExitStatus;

use super::{EnvScope, config::ShimMode, management_component};
use crate::{error::Error, help};

/// Execute the `vp env off` command.
pub async fn execute(scope: Option<String>) -> Result<ExitStatus, Error> {
    let scope = EnvScope::parse(scope.as_deref())?;
    crate::self_setup::change_mode(scope, ShimMode::SystemFirst).await?;

    let component = management_component(scope);
    vp_shared::output::print_stdout_line(format_args!("\u{2713} {component} set to system-first."));
    vp_shared::output::print_stdout_line(format_args!(""));
    // VP_ENV_FORBIDDEN=1 allows no managed tools and rejects `vp env on`.
    if vp_shared::EnvConfig::get().env_forbidden {
        vp_shared::output::print_stdout_line(format_args!(
            "Selected commands and shims will now prefer system tools."
        ));
    } else {
        vp_shared::output::print_stdout_line(format_args!(
            "Selected commands and shims will now prefer system tools, falling back to managed tools."
        ));
        vp_shared::output::print_stdout_line(format_args!(""));
        vp_shared::output::print_stdout_line(format_args!(
            "Run {} to always use Vite+ managed tools.",
            help::accent_command("vp env on")
        ));
    }

    Ok(ExitStatus::default())
}
