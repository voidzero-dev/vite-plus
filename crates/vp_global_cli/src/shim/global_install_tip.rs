//! The tip about `vp install -g` after npm, pnpm, or Bun installs a global package.
//!
//! A command from these installs runs on the Node.js of the current project, so it can
//! fail in a project with an older version. `vp install -g` keeps the Node.js version of
//! the installation for the command.

use console::style;
use vp_pm_cli::PackageManagerType;
use vp_shared::{OptionalNote, output, requests_quiet_output};

use super::dispatch::{NPM_INSTALL_SUBCOMMANDS, resolve_package_name};
use crate::commands::global::LEGACY_PACKAGE_MANAGER_PACKAGES;

/// Whether to print the tip if `tool` succeeds with `args`.
///
/// Ask before the tool starts. On Unix, the shim replaces itself with the tool unless it
/// has something to do afterwards. After an install with npm, its settings decide too.
pub(super) fn applies_to(tool: &str, args: &[String]) -> bool {
    let kind = match tool {
        "npm" => PackageManagerType::Npm,
        "pnpm" | "pn" => PackageManagerType::Pnpm,
        "bun" => PackageManagerType::Bun,
        _ => return false,
    };
    // npm also reads these options from its config, so ask npm itself after the install.
    let quiet = kind != PackageManagerType::Npm && requests_quiet_output(&kind.to_string(), args);
    installs_global_package(kind, args)
        && OptionalNote::Tip.should_print(quiet)
        && is_typed_in_a_shell()
}

/// A script or another program can cancel the install with a signal to the process ID of the
/// shim. The tool must then have that ID, so the shim cannot wait to print the tip. Ctrl+C
/// in a shell also reaches a tool that the shim waits for.
#[cfg(unix)]
fn is_typed_in_a_shell() -> bool {
    use std::os::fd::AsRawFd;

    vp_shared::leads_foreground_job(std::io::stdin().as_raw_fd())
}

#[cfg(windows)]
fn is_typed_in_a_shell() -> bool {
    // The shim always waits, and the tool ends with it.
    true
}

pub(super) fn print() {
    let command = style("`vp install -g <package>`").for_stderr().blue().bright();
    output::note(&format!(
        "To keep a CLI working across Node.js versions, try {command} next time."
    ));
}

/// Whether `args` install a global package that `vp install -g` can install too.
///
/// This does not know which options take a value, so it misses an install with such an
/// option before the command. That only hides the tip.
fn installs_global_package(kind: PackageManagerType, args: &[String]) -> bool {
    let commands = match kind {
        PackageManagerType::Npm => NPM_INSTALL_SUBCOMMANDS,
        PackageManagerType::Pnpm => &["add", "install", "i"],
        PackageManagerType::Bun => &["add", "a", "install", "i"],
        PackageManagerType::Yarn => return false,
    };
    let (options, words): (Vec<&str>, Vec<&str>) =
        args.iter().map(String::as_str).partition(|arg| arg.starts_with('-'));
    let Some((command, packages)) = words.split_first() else { return false };
    commands.contains(command)
        && !packages.is_empty()
        && options.iter().any(|option| matches!(*option, "-g" | "--global" | "--location=global"))
        && !options.iter().any(|option| matches!(*option, "-h" | "--help" | "--dry-run"))
        && !packages.iter().any(|package| is_package_manager(package))
}

/// `vp install -g` refuses these packages, or cannot link their commands.
fn is_package_manager(spec: &str) -> bool {
    resolve_package_name(spec).is_some_and(|name| {
        matches!(name.as_str(), "npm" | "@pnpm/exe" | "@yarnpkg/cli-dist")
            || LEGACY_PACKAGE_MANAGER_PACKAGES.contains(&name.as_str())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_global_installs_that_vp_can_do() {
        for (command, expected) in [
            ("npm install -g typescript", true),
            ("npm i --global typescript@5", true),
            ("npm -g add @scope/cli", true),
            ("npm install --location=global typescript", true),
            ("npm install -g https://example.com/cli.tgz", true),
            ("npm install -g ./cli-1.0.0.tgz", true),
            ("pnpm add -g typescript", true),
            ("pnpm i -g typescript", true),
            ("bun add -g typescript", true),
            ("bun a --global typescript", true),
            ("npm install typescript", false),
            ("npm install -g", false),
            ("npm uninstall -g typescript", false),
            ("npm run install -g", false),
            ("npm -g", false),
            // `vp install -g` cannot replace these.
            ("npm install -g npm@latest", false),
            ("npm install -g corepack", false),
            ("npm install -g typescript pnpm", false),
            ("pnpm add -g bun@1", false),
            ("npm install -g @pnpm/exe", false),
            ("npm install -g @yarnpkg/cli-dist@4", false),
            // These install nothing.
            ("npm install -g typescript --help", false),
            ("pnpm add -g -h typescript", false),
            ("bun add -g --dry-run typescript", false),
        ] {
            let (kind, args) = command.split_once(' ').unwrap();
            let kind = PackageManagerType::from_name(kind).unwrap();
            let args = args.split(' ').map(str::to_string).collect::<Vec<_>>();
            assert_eq!(installs_global_package(kind, &args), expected, "{command}");
        }
    }
}
