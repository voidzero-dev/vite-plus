use vp_pm_cli_macros::pm_args;

use crate::resolution::{
    Bun, CommandBuilder, CommandResolution, DiagnosticKind, Diagnostics, Npm, Pnpm, Resolve, Yarn,
};

#[pm_args]
#[derive(clap::Args, Clone, Debug, Default, PartialEq, Eq)]
pub struct DedupeArgs {
    /// Check if deduplication would make changes
    #[arg(long, not_supported(yarn < "2", bun < "1.4"))]
    pub(crate) check: bool,

    /// Update the lockfile without installing dependencies
    #[arg(long, not_supported(npm < "8", pnpm < "8.14", yarn < "3", bun < "1.4"))]
    pub(crate) lockfile_only: bool,

    /// Additional arguments to pass through to the package manager
    #[arg(last = true, allow_hyphen_values = true)]
    pub(crate) pass_through_args: Vec<String>,
}

impl Resolve<DedupeArgs> for Pnpm {
    fn resolve(&self, args: &DedupeArgs, _diag: &mut Diagnostics) -> CommandResolution {
        let mut cmd = CommandBuilder::new("pnpm");
        cmd.arg("dedupe")
            .arg_if("--check", args.check)
            .arg_if("--lockfile-only", args.lockfile_only)
            .extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Resolve<DedupeArgs> for Npm {
    fn resolve(&self, args: &DedupeArgs, _diag: &mut Diagnostics) -> CommandResolution {
        let mut cmd = CommandBuilder::new("npm");
        cmd.arg("dedupe")
            .arg_if("--dry-run", args.check)
            .arg_if("--package-lock-only", args.lockfile_only)
            .extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Resolve<DedupeArgs> for Yarn {
    fn resolve(&self, args: &DedupeArgs, diag: &mut Diagnostics) -> CommandResolution {
        let mut cmd = CommandBuilder::new("yarn");
        if self.is_berry() {
            cmd.arg("dedupe").arg_if("--check", args.check);
            self.apply_berry_install_mode(&mut cmd, args.lockfile_only, false, diag);
        } else {
            diag.warn(
                DiagnosticKind::FallbackCommand,
                "Yarn Classic dedupes during install, falling back to yarn install",
            );
            cmd.arg("install");
        }
        cmd.extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Resolve<DedupeArgs> for Bun {
    fn resolve(&self, args: &DedupeArgs, diag: &mut Diagnostics) -> CommandResolution {
        let mut cmd = CommandBuilder::new("bun");
        if self.supports_v1_4_commands() {
            cmd.arg("dedupe")
                .arg_if("--check", args.check)
                .arg_if("--lockfile-only", args.lockfile_only);
        } else {
            diag.warn(
                DiagnosticKind::FallbackCommand,
                "bun dedupe requires bun >= 1.4, falling back to bun install",
            );
            cmd.arg("install");
        }
        cmd.extend(args.pass_through_args.iter());
        cmd.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resolution::{
        resolve,
        test_utils::{bun, expect_run, expect_unsupported, npm, parse_args, pnpm, yarn},
    };

    #[test]
    fn dedupe_lockfile_only_uses_native_options() {
        let args = parse_args::<DedupeArgs>(["--lockfile-only"]).unwrap();
        for (resolution, expected) in [
            (resolve(&pnpm("8.14.0"), args.clone()), vec!["dedupe", "--lockfile-only"]),
            (resolve(&npm("8.0.0"), args.clone()), vec!["dedupe", "--package-lock-only"]),
            (resolve(&yarn("3.0.0"), args.clone()), vec!["dedupe", "--mode", "update-lockfile"]),
            (resolve(&bun("1.4.0"), args), vec!["dedupe", "--lockfile-only"]),
        ] {
            assert_eq!(expect_run(resolution.outcome).args, expected);
        }
    }

    #[test]
    fn dedupe_lockfile_only_rejects_unsupported_versions_before_fallback() {
        let args = parse_args::<DedupeArgs>(["--lockfile-only"]).unwrap();
        for (resolution, message) in [
            (
                resolve(&pnpm("8.13.1"), args.clone()),
                "pnpm < 8.14 does not support --lockfile-only.",
            ),
            (resolve(&npm("7.0.0"), args.clone()), "npm < 8 does not support --lockfile-only."),
            (resolve(&yarn("1.22.22"), args.clone()), "yarn < 3 does not support --lockfile-only."),
            (resolve(&yarn("2.4.3"), args.clone()), "yarn < 3 does not support --lockfile-only."),
            (resolve(&bun("1.3.11"), args), "bun < 1.4 does not support --lockfile-only."),
        ] {
            expect_unsupported(resolution, &[message]);
        }
    }

    #[test]
    fn dedupe_lockfile_only_preserves_check_and_pass_through_args() {
        let args =
            parse_args::<DedupeArgs>(["--check", "--lockfile-only", "--", "--json"]).unwrap();
        let command = expect_run(resolve(&npm("11.0.0"), args).outcome);
        assert_eq!(command.args, ["dedupe", "--dry-run", "--package-lock-only", "--json"]);
    }

    #[test]
    fn test_pnpm_dedupe_basic() {
        let resolution = resolve(&pnpm("10.0.0"), DedupeArgs::default());
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["dedupe"]);
    }

    #[test]
    fn test_pnpm_dedupe_check() {
        let resolution = resolve(&pnpm("10.0.0"), DedupeArgs { check: true, ..Default::default() });
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["dedupe", "--check"]);
    }

    #[test]
    fn test_npm_dedupe_basic() {
        let resolution = resolve(&npm("11.0.0"), DedupeArgs::default());
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["dedupe"]);
    }

    #[test]
    fn test_npm_dedupe_check() {
        let resolution = resolve(&npm("11.0.0"), DedupeArgs { check: true, ..Default::default() });
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["dedupe", "--dry-run"]);
    }

    #[test]
    fn test_yarn_dedupe_basic() {
        let resolution = resolve(&yarn("4.0.0"), DedupeArgs::default());
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "yarn");
        assert_eq!(command.args, vec!["dedupe"]);
    }

    #[test]
    fn test_yarn_dedupe_check() {
        let resolution = resolve(&yarn("4.0.0"), DedupeArgs { check: true, ..Default::default() });
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "yarn");
        assert_eq!(command.args, vec!["dedupe", "--check"]);
        assert!(resolution.diagnostics.is_empty());
    }

    #[test]
    fn test_yarn_classic_check_rejects_before_install_fallback() {
        let resolution = resolve(&yarn("1.22.0"), DedupeArgs { check: true, ..Default::default() });
        expect_unsupported(resolution, &["yarn < 2 does not support --check."]);
    }

    #[test]
    fn test_yarn_classic_dedupe_still_falls_back_without_check() {
        let resolution = resolve(&yarn("1.22.0"), DedupeArgs::default());
        assert_eq!(expect_run(resolution.outcome).args, vec!["install"]);
        assert_eq!(resolution.diagnostics[0].kind, DiagnosticKind::FallbackCommand);
    }

    #[test]
    fn test_bun_dedupe_falls_back_to_install() {
        let resolution = resolve(&bun("1.3.11"), DedupeArgs::default());
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "bun");
        assert_eq!(command.args, vec!["install"]);
        assert_eq!(resolution.diagnostics.len(), 1);
        assert_eq!(
            resolution.diagnostics[0].message,
            "bun dedupe requires bun >= 1.4, falling back to bun install"
        );
        assert_eq!(resolution.diagnostics[0].kind, DiagnosticKind::FallbackCommand);
    }

    #[test]
    fn test_bun_dedupe_check_rejects_before_install_fallback() {
        let resolution = resolve(&bun("1.3.11"), DedupeArgs { check: true, ..Default::default() });
        expect_unsupported(resolution, &["bun < 1.4 does not support --check."]);
    }

    #[test]
    fn test_bun_dedupe_basic() {
        let resolution = resolve(&bun("1.4.0"), DedupeArgs::default());
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "bun");
        assert_eq!(command.args, vec!["dedupe"]);
        assert!(resolution.diagnostics.is_empty());
    }

    #[test]
    fn test_bun_dedupe_check() {
        let resolution = resolve(&bun("1.4.0"), DedupeArgs { check: true, ..Default::default() });
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "bun");
        assert_eq!(command.args, vec!["dedupe", "--check"]);
        assert!(resolution.diagnostics.is_empty());
    }

    #[test]
    fn test_dedupe_with_pass_through_args() {
        let resolution = resolve(
            &pnpm("10.0.0"),
            DedupeArgs {
                pass_through_args: vec!["--config.verify-store-integrity=false".to_string()],
                ..Default::default()
            },
        );
        let command = expect_run(resolution.outcome);

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["dedupe", "--config.verify-store-integrity=false"]);
    }
}
