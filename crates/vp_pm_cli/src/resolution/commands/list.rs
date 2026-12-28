use vp_pm_cli_macros::pm_args;

use crate::resolution::{
    Bun, CommandBuilder, CommandResolution, DiagnosticKind, Diagnostics, Npm, Pnpm, Resolve, Yarn,
};

#[pm_args]
#[derive(clap::Args, Clone, Debug, Default, PartialEq, Eq)]
pub struct ListArgs {
    /// Package pattern to filter
    pub(crate) pattern: Option<String>,

    /// Maximum depth of dependency tree
    #[arg(long, conflicts_with = "global", not_supported(yarn >= "2", bun < "1.4.4"))]
    pub(crate) depth: Option<u32>,

    /// Output in JSON format
    #[arg(long, not_supported(yarn >= "2", bun))]
    pub(crate) json: bool,

    /// Show extended information
    #[arg(long, conflicts_with = "global", not_supported(yarn, bun))]
    pub(crate) long: bool,

    /// Parseable output format
    #[arg(long, conflicts_with = "global", not_supported(yarn, bun))]
    pub(crate) parseable: bool,

    /// Only production dependencies
    #[arg(short = 'P', long, conflicts_with = "global", not_supported(yarn >= "2", bun < "1.4.4"))]
    pub(crate) prod: bool,

    /// Include dev dependencies
    #[arg(short = 'D', long, conflicts_with = "global", not_supported(yarn >= "2", bun))]
    pub(crate) dev: bool,

    /// Exclude optional dependencies
    #[arg(long, conflicts_with = "global", not_supported(npm < "7", yarn, bun < "1.4.4"))]
    pub(crate) no_optional: bool,

    /// Exclude peer dependencies
    #[arg(long, conflicts_with = "global", not_supported(npm < "7", yarn, bun < "1.4.4"))]
    pub(crate) exclude_peers: bool,

    /// Show only project packages
    #[arg(long, conflicts_with = "global", not_supported(npm, yarn, bun))]
    pub(crate) only_projects: bool,

    /// Use a finder function
    #[arg(long, value_name = "FINDER_NAME", conflicts_with = "global", not_supported(npm, pnpm < "10.16.0", yarn, bun))]
    pub(crate) find_by: Option<String>,

    /// List across all workspaces
    #[arg(short = 'r', long, conflicts_with = "global", not_supported(npm < "7.14.0", yarn, bun))]
    pub(crate) recursive: bool,

    /// Filter packages in monorepo
    #[arg(long, value_name = "PATTERN", conflicts_with = "global", not_supported(npm < "7.14.0", yarn, bun))]
    pub(crate) filter: Vec<String>,

    /// List global packages
    #[arg(short = 'g', long)]
    pub(crate) global: bool,

    /// Additional arguments
    #[arg(last = true, allow_hyphen_values = true)]
    pub(crate) pass_through_args: Vec<String>,
}

impl Resolve<ListArgs> for Pnpm {
    fn resolve(&self, args: &ListArgs, _diag: &mut Diagnostics) -> CommandResolution {
        if args.global {
            return Npm::unknown_version().resolve_list(args);
        }

        let mut cmd = CommandBuilder::new("pnpm");
        cmd.repeated("--filter", args.filter.iter()).arg("list");
        if let Some(pattern) = &args.pattern {
            cmd.arg(pattern);
        }
        cmd.option("--depth", args.depth).arg_if("--json", args.json);
        cmd.arg_if("--long", args.long)
            .arg_if("--parseable", args.parseable)
            .arg_if("--prod", args.prod)
            .arg_if("--dev", args.dev)
            .arg_if("--no-optional", args.no_optional)
            .arg_if("--exclude-peers", args.exclude_peers)
            .arg_if("--only-projects", args.only_projects)
            .option("--find-by", args.find_by.as_ref())
            .arg_if("--recursive", args.recursive)
            .extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Npm {
    fn resolve_list(&self, args: &ListArgs) -> CommandResolution {
        let mut cmd = CommandBuilder::new("npm");
        cmd.npm_workspace_scope(args.recursive, &args.filter).arg("list");
        if let Some(pattern) = &args.pattern {
            cmd.arg(pattern);
        }
        cmd.option("--depth", args.depth).arg_if("--json", args.json);
        cmd.arg_if("--long", args.long).arg_if("--parseable", args.parseable);
        if args.prod {
            if self.supports_v7_commands() {
                cmd.arg("--omit").arg("dev");
            } else {
                cmd.arg("--production");
            }
        }
        if args.dev {
            if self.supports_v7_commands() {
                cmd.arg("--include").arg("dev");
            } else {
                cmd.arg("--production=false");
            }
        }
        if args.no_optional {
            cmd.arg("--omit").arg("optional");
        }
        if args.exclude_peers {
            cmd.arg("--omit").arg("peer");
        }
        cmd.arg_if("--workspaces", args.recursive).repeated("--workspace", args.filter.iter());
        if args.global {
            cmd.arg("-g");
        }
        cmd.extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Resolve<ListArgs> for Npm {
    fn resolve(&self, args: &ListArgs, _diag: &mut Diagnostics) -> CommandResolution {
        self.resolve_list(args)
    }
}

impl Resolve<ListArgs> for Yarn {
    fn resolve(&self, args: &ListArgs, diag: &mut Diagnostics) -> CommandResolution {
        if self.is_berry() {
            diag.warn(
                DiagnosticKind::UnsupportedCommandNoop,
                "yarn@2+ does not support 'list' command",
            );
            return CommandResolution::Noop;
        }

        if args.global {
            return Npm::unknown_version().resolve_list(args);
        }

        let mut cmd = CommandBuilder::new("yarn");
        cmd.arg("list");
        if let Some(pattern) = &args.pattern {
            cmd.arg(pattern);
        }
        cmd.option("--depth", args.depth)
            .arg_if("--json", args.json)
            .arg_if("--production", args.prod)
            .arg_if("--production=false", args.dev);
        cmd.extend(args.pass_through_args.iter());
        cmd.into()
    }
}

impl Resolve<ListArgs> for Bun {
    fn resolve(&self, args: &ListArgs, _diag: &mut Diagnostics) -> CommandResolution {
        if args.global {
            return Npm::unknown_version().resolve_list(args);
        }

        if args.depth.is_some_and(|depth| depth > 0) {
            return CommandResolution::InvalidArgument("bun pm ls only supports --depth 0.".into());
        }

        let mut cmd = CommandBuilder::new("bun");
        cmd.arg("pm").arg("ls");
        if let Some(pattern) = &args.pattern {
            cmd.arg(pattern);
        }
        cmd.option("--depth", args.depth).arg_if("--prod", args.prod);
        if args.no_optional {
            cmd.arg("--omit").arg("optional");
        }
        if args.exclude_peers {
            cmd.arg("--omit").arg("peer");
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
    fn test_parser_accepts_short_dev_and_global_flags_separately() {
        let args = parse_args::<ListArgs>(["react", "-D"]).unwrap();
        assert_eq!(args.pattern, Some("react".to_string()));
        assert!(args.dev);

        let args = parse_args::<ListArgs>(["react", "-g"]).unwrap();
        assert_eq!(args.pattern, Some("react".to_string()));
        assert!(args.global);

        let error = parse_args::<ListArgs>(["react", "-D", "-g"]).unwrap_err();
        assert_eq!(error.kind(), clap::error::ErrorKind::ArgumentConflict);
    }

    #[test]
    fn test_pnpm_list_basic() {
        let command = expect_run(resolve(&pnpm("10.0.0"), ListArgs::default()).outcome);

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list"]);
    }

    #[test]
    fn test_pnpm_list_recursive() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { recursive: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--recursive"]);
    }

    #[test]
    fn test_npm_list_basic() {
        let command = expect_run(resolve(&npm("11.0.0"), ListArgs::default()).outcome);

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list"]);
    }

    #[test]
    fn test_npm_list_recursive() {
        let command = expect_run(
            resolve(&npm("11.0.0"), ListArgs { recursive: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--workspaces"]);
    }

    #[test]
    fn test_yarn1_list_basic() {
        let command = expect_run(resolve(&yarn("1.22.0"), ListArgs::default()).outcome);

        assert_eq!(command.program, "yarn");
        assert_eq!(command.args, vec!["list"]);
    }

    #[test]
    fn test_yarn1_list_recursive_is_rejected() {
        let resolution =
            resolve(&yarn("1.22.0"), ListArgs { recursive: true, ..Default::default() });
        expect_unsupported(resolution, &["yarn does not support --recursive."]);
    }

    #[test]
    fn test_yarn2_list_rejects_depth_and_json() {
        for version in ["2.4.2", "3.6.0", "4.18.0"] {
            let args = parse_args::<ListArgs>(["--depth", "0", "--json", "--", "--help"]).unwrap();
            expect_unsupported(
                resolve(&yarn(version), args),
                &["yarn >= 2 does not support --depth.", "yarn >= 2 does not support --json."],
            );
        }
    }

    #[test]
    fn test_yarn1_list_preserves_depth_and_json() {
        let args = parse_args::<ListArgs>(["--depth", "0", "--json"]).unwrap();
        let resolution = resolve(&yarn("1.22.22"), args);
        assert_eq!(expect_run(resolution.outcome).args, vec!["list", "--depth", "0", "--json"]);
        assert!(resolution.diagnostics.is_empty());
    }

    #[test]
    fn test_yarn2_list_not_supported() {
        let resolution = resolve(&yarn("4.0.0"), ListArgs::default());

        assert_eq!(resolution.outcome, CommandResolution::Noop);
        assert_eq!(resolution.diagnostics[0].kind, DiagnosticKind::UnsupportedCommandNoop);
        assert_eq!(resolution.diagnostics[0].message, "yarn@2+ does not support 'list' command");
    }

    #[test]
    fn test_pnpm_list_global_uses_npm() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { global: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "-g"]);
    }

    #[test]
    fn test_npm_list_global() {
        let command = expect_run(
            resolve(&npm("11.0.0"), ListArgs { global: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "-g"]);
    }

    #[test]
    fn test_yarn1_list_global_uses_npm() {
        let command = expect_run(
            resolve(&yarn("1.22.0"), ListArgs { global: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "-g"]);
    }

    #[test]
    fn test_yarn2_list_global_is_not_supported() {
        let resolution = resolve(&yarn("4.0.0"), ListArgs { global: true, ..Default::default() });

        assert_eq!(resolution.outcome, CommandResolution::Noop);
    }

    #[test]
    fn test_bun_list_global_uses_npm() {
        let command = expect_run(
            resolve(&bun("1.3.11"), ListArgs { global: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "-g"]);
    }

    #[test]
    fn test_global_list_with_depth() {
        let command = expect_run(
            resolve(
                &pnpm("10.0.0"),
                ListArgs { global: true, depth: Some(0), ..Default::default() },
            )
            .outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--depth", "0", "-g"]);
    }

    #[test]
    fn test_pnpm_list_with_filter() {
        let command = expect_run(
            resolve(
                &pnpm("10.0.0"),
                ListArgs { filter: vec!["app".to_string()], ..Default::default() },
            )
            .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["--filter", "app", "list"]);
    }

    #[test]
    fn test_pnpm_list_with_multiple_filters() {
        let command = expect_run(
            resolve(
                &pnpm("10.0.0"),
                ListArgs {
                    filter: vec!["app".to_string(), "web".to_string()],
                    ..Default::default()
                },
            )
            .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["--filter", "app", "--filter", "web", "list"]);
    }

    #[test]
    fn test_npm_list_with_filter() {
        let command = expect_run(
            resolve(
                &npm("11.0.0"),
                ListArgs { filter: vec!["app".to_string()], ..Default::default() },
            )
            .outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--workspace", "app"]);
    }

    #[test]
    fn test_yarn1_list_filter_is_rejected() {
        let resolution = resolve(
            &yarn("1.22.0"),
            ListArgs { filter: vec!["app".to_string()], ..Default::default() },
        );
        expect_unsupported(resolution, &["yarn does not support --filter."]);
    }

    #[test]
    fn test_pnpm_list_prod() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { prod: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--prod"]);
    }

    #[test]
    fn test_npm_list_prod() {
        let command = expect_run(
            resolve(&npm("11.0.0"), ListArgs { prod: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--omit", "dev"]);
    }

    #[test]
    fn test_npm_list_prod_respects_exclusions() {
        let args = parse_args::<ListArgs>(["--prod", "--no-optional", "--exclude-peers"]).unwrap();
        let resolution = resolve(&npm("12.0.2"), args);
        assert!(resolution.diagnostics.is_empty());
        assert_eq!(
            expect_run(resolution.outcome).args,
            vec!["list", "--omit", "dev", "--omit", "optional", "--omit", "peer"]
        );
    }

    #[test]
    fn test_yarn1_list_prod() {
        let resolution = resolve(&yarn("1.22.22"), ListArgs { prod: true, ..Default::default() });
        assert!(resolution.diagnostics.is_empty());
        let command = expect_run(resolution.outcome);
        assert_eq!(command.program, "yarn");
        assert_eq!(command.args, vec!["list", "--production"]);
    }

    #[test]
    fn test_pnpm_list_dev() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { dev: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--dev"]);
    }

    #[test]
    fn npm_dependency_filter_version_boundaries() {
        for version in ["6.14.18", "7.0.0", "11.16.0"] {
            let args = parse_args::<ListArgs>(["--dev", "--json"]).unwrap();
            let resolution = resolve(&npm(version), args);
            assert!(resolution.diagnostics.is_empty());
            let expected = if version == "6.14.18" {
                vec!["list", "--json", "--production=false"]
            } else {
                vec!["list", "--json", "--include", "dev"]
            };
            assert_eq!(expect_run(resolution.outcome).args, expected);

            let args = parse_args::<ListArgs>(["-P", "--no-optional", "--exclude-peers"]).unwrap();
            let resolution = resolve(&npm(version), args);
            if version == "6.14.18" {
                expect_unsupported(
                    resolution,
                    &[
                        "npm < 7 does not support --no-optional.",
                        "npm < 7 does not support --exclude-peers.",
                    ],
                );
            } else {
                assert!(resolution.diagnostics.is_empty());
                assert_eq!(
                    expect_run(resolution.outcome).args,
                    ["list", "--omit", "dev", "--omit", "optional", "--omit", "peer"]
                );
            }
        }
        for (dialect, flags) in [
            (npm("6.14.18"), vec!["--production"]),
            (npm("7.0.0"), vec!["--omit", "dev"]),
            (Npm::unknown_version(), vec!["--omit", "dev"]),
        ] {
            let args = parse_args::<ListArgs>(["-P"]).unwrap();
            let resolution = resolve(&dialect, args);
            assert!(resolution.diagnostics.is_empty());
            assert_eq!(expect_run(resolution.outcome).args, [vec!["list"], flags].concat());
        }
        let args = parse_args::<ListArgs>(["--", "--omit", "peer"]).unwrap();
        let resolution = resolve(&npm("6.14.18"), args);
        assert!(resolution.diagnostics.is_empty());
        assert_eq!(expect_run(resolution.outcome).args, ["list", "--omit", "peer"]);
    }

    #[test]
    fn test_npm_list_unsupported_errors_aggregate_and_raw_flags_are_preserved() {
        let args =
            parse_args::<ListArgs>(["--dev", "--only-projects", "--find-by", "finder"]).unwrap();
        expect_unsupported(
            resolve(&npm("12.0.2"), args),
            &["npm does not support --only-projects.", "npm does not support --find-by."],
        );
        let args = parse_args::<ListArgs>(["--", "--include=dev", "--json"]).unwrap();
        let resolution = resolve(&npm("12.0.2"), args);
        assert!(resolution.diagnostics.is_empty());
        assert_eq!(expect_run(resolution.outcome).args, vec!["list", "--include=dev", "--json"]);
    }

    #[test]
    fn test_yarn_list_dev_follows_native_support() {
        let args = ListArgs { dev: true, ..Default::default() };
        let command = expect_run(resolve(&yarn("1.22.22"), args.clone()).outcome);
        assert_eq!(command.args, vec!["list", "--production=false"]);
        expect_unsupported(resolve(&yarn("4.18.0"), args), &["yarn >= 2 does not support --dev."]);
    }

    #[test]
    fn test_pnpm_list_no_optional() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { no_optional: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--no-optional"]);
    }

    #[test]
    fn test_npm_list_no_optional() {
        let command = expect_run(
            resolve(&npm("11.0.0"), ListArgs { no_optional: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--omit", "optional"]);
    }

    #[test]
    fn test_yarn1_list_no_optional_is_rejected() {
        expect_unsupported(
            resolve(&yarn("1.22.0"), ListArgs { no_optional: true, ..Default::default() }),
            &["yarn does not support --no-optional."],
        );
    }

    #[test]
    fn test_pnpm_list_only_projects() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { only_projects: true, ..Default::default() })
                .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--only-projects"]);
    }

    #[test]
    fn test_npm_list_only_projects_is_rejected() {
        let resolution =
            resolve(&npm("11.0.0"), ListArgs { only_projects: true, ..Default::default() });
        expect_unsupported(resolution, &["npm does not support --only-projects."]);
    }

    #[test]
    fn test_yarn1_list_only_projects_is_rejected() {
        expect_unsupported(
            resolve(&yarn("1.22.0"), ListArgs { only_projects: true, ..Default::default() }),
            &["yarn does not support --only-projects."],
        );
    }

    #[test]
    fn test_pnpm_list_exclude_peers() {
        let command = expect_run(
            resolve(&pnpm("10.0.0"), ListArgs { exclude_peers: true, ..Default::default() })
                .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--exclude-peers"]);
    }

    #[test]
    fn test_npm_list_exclude_peers() {
        let command = expect_run(
            resolve(&npm("11.0.0"), ListArgs { exclude_peers: true, ..Default::default() }).outcome,
        );

        assert_eq!(command.program, "npm");
        assert_eq!(command.args, vec!["list", "--omit", "peer"]);
    }

    #[test]
    fn test_yarn1_list_exclude_peers_is_rejected() {
        expect_unsupported(
            resolve(&yarn("1.22.0"), ListArgs { exclude_peers: true, ..Default::default() }),
            &["yarn does not support --exclude-peers."],
        );
    }

    #[test]
    fn test_pnpm_list_find_by() {
        let command = expect_run(
            resolve(
                &pnpm("10.16.0"),
                ListArgs { find_by: Some("customFinder".to_string()), ..Default::default() },
            )
            .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--find-by", "customFinder"]);
    }

    #[test]
    fn test_npm_list_find_by_is_rejected() {
        let resolution = resolve(
            &npm("11.0.0"),
            ListArgs { find_by: Some("customFinder".to_string()), ..Default::default() },
        );
        expect_unsupported(resolution, &["npm does not support --find-by."]);
    }

    #[test]
    fn test_yarn1_list_find_by_is_rejected() {
        expect_unsupported(
            resolve(
                &yarn("1.22.0"),
                ListArgs { find_by: Some("customFinder".to_string()), ..Default::default() },
            ),
            &["yarn does not support --find-by."],
        );
    }

    #[test]
    fn test_bun_list_basic() {
        let command = expect_run(resolve(&bun("1.3.11"), ListArgs::default()).outcome);

        assert_eq!(command.program, "bun");
        assert_eq!(command.args, vec!["pm", "ls"]);
    }

    #[test]
    fn bun_list_omits_optional_and_peer_dependencies_independently() {
        for (flag, group) in [("--no-optional", "optional"), ("--exclude-peers", "peer")] {
            let args = parse_args::<ListArgs>([flag]).unwrap();
            let command = expect_run(resolve(&bun("1.4.4"), args).outcome);
            assert_eq!(command.args, ["pm", "ls", "--omit", group]);
        }
    }

    #[test]
    fn bun_list_supports_direct_dependency_filters_from_1_4_4() {
        let args = parse_args::<ListArgs>([
            "react",
            "--depth",
            "0",
            "-P",
            "--no-optional",
            "--exclude-peers",
        ])
        .unwrap();
        let command = expect_run(resolve(&bun("1.4.4"), args).outcome);
        assert_eq!(
            command.args,
            ["pm", "ls", "react", "--depth", "0", "--prod", "--omit", "optional", "--omit", "peer"]
        );
    }

    #[test]
    fn bun_list_rejects_nonzero_depth() {
        let args = parse_args::<ListArgs>(["--depth", "1"]).unwrap();
        expect_unsupported(resolve(&bun("1.5.0"), args), &["bun pm ls only supports --depth 0."]);
    }

    #[test]
    fn test_bun_list_rejects_all_unsupported_flags() {
        let resolution = resolve(
            &bun("1.4.3"),
            ListArgs {
                depth: Some(1),
                json: true,
                long: true,
                parseable: true,
                prod: true,
                dev: true,
                no_optional: true,
                exclude_peers: true,
                only_projects: true,
                find_by: Some("customFinder".to_string()),
                recursive: true,
                filter: vec!["app".to_string()],
                ..Default::default()
            },
        );
        expect_unsupported(
            resolution,
            &[
                "bun < 1.4.4 does not support --depth.",
                "bun does not support --json.",
                "bun does not support --long.",
                "bun does not support --parseable.",
                "bun < 1.4.4 does not support --prod.",
                "bun does not support --dev.",
                "bun < 1.4.4 does not support --no-optional.",
                "bun < 1.4.4 does not support --exclude-peers.",
                "bun does not support --only-projects.",
                "bun does not support --find-by.",
                "bun does not support --recursive.",
                "bun does not support --filter.",
            ],
        );
    }

    #[test]
    fn test_list_with_pattern_and_pass_through_args() {
        let command = expect_run(
            resolve(
                &pnpm("10.0.0"),
                ListArgs {
                    pattern: Some("react".to_string()),
                    pass_through_args: vec![
                        "--registry".to_string(),
                        "https://registry.npmjs.org".to_string(),
                    ],
                    ..Default::default()
                },
            )
            .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "react", "--registry", "https://registry.npmjs.org"]);
    }

    #[test]
    fn test_list_with_long_parseable_and_json() {
        let command = expect_run(
            resolve(
                &pnpm("10.0.0"),
                ListArgs { json: true, long: true, parseable: true, ..Default::default() },
            )
            .outcome,
        );

        assert_eq!(command.program, "pnpm");
        assert_eq!(command.args, vec!["list", "--json", "--long", "--parseable"]);
    }
}
