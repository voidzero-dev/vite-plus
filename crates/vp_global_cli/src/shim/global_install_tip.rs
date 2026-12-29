//! The tip after npm, pnpm, or Bun installs a global package.
//!
//! A command from these installs runs on the Node.js of the current project, so it can
//! fail in a project with an older version. `vp install -g` keeps the Node.js version of
//! the installation for the command. An install of `vite-plus` does not update the global
//! CLI, which `vp upgrade` does.

use console::style;
use vp_pm_cli::PackageManagerType;
use vp_shared::{OptionalNote, output, requests_quiet_output};

use super::dispatch::{NPM_INSTALL_SUBCOMMANDS, resolve_package_name};
use crate::commands::global::LEGACY_PACKAGE_MANAGER_PACKAGES;

/// The command that a tip suggests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Tip {
    /// `vp install -g <package>`
    Install,
    /// `vp upgrade`, or `brew upgrade <formula>` if Homebrew manages `vp`
    Upgrade,
}

/// The tip to print if `tool` succeeds with `args`.
///
/// Ask before the tool starts. On Unix, the shim replaces itself with the tool unless it
/// has something to do afterwards. After an install with npm, its settings decide too.
pub(super) fn find(tool: &str, args: &[String]) -> Option<Tip> {
    let kind = match tool {
        "npm" => PackageManagerType::Npm,
        "pnpm" | "pn" => PackageManagerType::Pnpm,
        "bun" => PackageManagerType::Bun,
        _ => return None,
    };
    let tip = tip_for_install(kind, args)?;
    // npm also reads these options from its config, so ask npm itself after the install.
    let quiet = kind != PackageManagerType::Npm && requests_quiet_output(&kind.to_string(), args);
    (OptionalNote::Tip.should_print(quiet) && is_typed_in_a_shell()).then_some(tip)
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

impl Tip {
    pub(super) fn print(self) {
        let highlight = |command: &str| style(format!("`{command}`")).for_stderr().blue().bright();
        output::note(&match self {
            Self::Install => format!(
                "To keep a CLI working across Node.js versions, try {} next time.",
                highlight("vp install -g <package>")
            ),
            Self::Upgrade => {
                // With Homebrew, `vp upgrade` fails and names this command.
                let upgrade = crate::homebrew::current().map_or_else(
                    || "vp upgrade".to_string(),
                    |homebrew| format!("brew upgrade {}", homebrew.formula),
                );
                format!("To update the global Vite+ CLI, run {}.", highlight(&upgrade))
            }
        });
    }
}

/// The tip for `args`, or `None` if they install no global package or no command of Vite+
/// can replace the install.
///
/// This does not know which options take a value, so it misses an install with such an
/// option before the command. That only hides the tip.
fn tip_for_install(kind: PackageManagerType, args: &[String]) -> Option<Tip> {
    let commands = match kind {
        PackageManagerType::Npm => NPM_INSTALL_SUBCOMMANDS,
        PackageManagerType::Pnpm => &["add", "install", "i"],
        PackageManagerType::Bun => &["add", "a", "install", "i"],
        PackageManagerType::Yarn => return None,
    };
    let (options, words): (Vec<&str>, Vec<&str>) =
        args.iter().map(String::as_str).partition(|arg| arg.starts_with('-'));
    let (command, packages) = words.split_first()?;
    let installs_global_package = commands.contains(command)
        && !packages.is_empty()
        && options.iter().any(|option| matches!(*option, "-g" | "--global" | "--location=global"))
        && !options.iter().any(|option| matches!(*option, "-h" | "--help" | "--dry-run"));
    if !installs_global_package {
        return None;
    }
    let names: Vec<_> = packages.iter().filter_map(|spec| resolve_package_name(spec)).collect();
    // `vp install -g` refuses this package, because only `vp upgrade` updates the global CLI.
    if names.iter().any(|name| name == "vite-plus") {
        return Some(Tip::Upgrade);
    }
    (!names.iter().any(|name| is_package_manager(name))).then_some(Tip::Install)
}

/// `vp install -g` refuses these packages, or cannot link their commands.
fn is_package_manager(name: &str) -> bool {
    matches!(name, "npm" | "@pnpm/exe" | "@yarnpkg/cli-dist")
        || LEGACY_PACKAGE_MANAGER_PACKAGES.contains(&name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_tip_for_a_global_install() {
        let (install, upgrade) = (Some(Tip::Install), Some(Tip::Upgrade));
        for (command, expected) in [
            ("npm install -g typescript", install),
            ("npm i --global typescript@5", install),
            ("npm -g add @scope/cli", install),
            ("npm install --location=global typescript", install),
            ("npm install -g https://example.com/cli.tgz", install),
            ("npm install -g ./cli-1.0.0.tgz", install),
            ("pnpm add -g typescript", install),
            ("pnpm i -g typescript", install),
            ("bun add -g typescript", install),
            ("bun a --global typescript", install),
            ("npm install typescript", None),
            ("npm install -g", None),
            ("npm uninstall -g typescript", None),
            ("npm run install -g", None),
            ("npm -g", None),
            ("npm install -g vite-plus", upgrade),
            ("npm install -g npm@latest vite-plus@latest", upgrade),
            ("pnpm add -g vite-plus@1.12.0", upgrade),
            ("bun add -g vite-plus@latest", upgrade),
            ("npm install -g vite-plus-cli", install),
            ("npm install vite-plus", None),
            // `vp install -g` cannot replace these.
            ("npm install -g npm@latest", None),
            ("npm install -g corepack", None),
            ("npm install -g typescript pnpm", None),
            ("pnpm add -g bun@1", None),
            ("npm install -g @pnpm/exe", None),
            ("npm install -g @yarnpkg/cli-dist@4", None),
            // These install nothing.
            ("npm install -g typescript --help", None),
            ("pnpm add -g -h typescript", None),
            ("bun add -g --dry-run typescript", None),
        ] {
            let (kind, args) = command.split_once(' ').unwrap();
            let kind = PackageManagerType::from_name(kind).unwrap();
            let args = args.split(' ').map(str::to_string).collect::<Vec<_>>();
            assert_eq!(tip_for_install(kind, &args), expected, "{command}");
        }
    }
}
