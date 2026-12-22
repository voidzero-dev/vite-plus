use std::{borrow::Cow, path::Path};

use clap::{ArgAction, Args, Command};
use napi::bindgen_prelude::{Either, Either3};
use napi_derive::napi;
use vp_cli_help::{HelpSection, help_doc_from_command, print_help_doc};

use super::common::{agent_option, boolean_option, editor_option};
use crate::js_command_args::parser::{CliParseError, ParseResult, help_arg, parse_args};

const JEST_GUIDE_URL: &str = "https://viteplus.dev/guide/migrate-jest";

fn find_local_guide_path_from(start_dir: &Path, guide: &str) -> Option<String> {
    let path = format!("node_modules/vite-plus/docs/guide/{guide}");
    let depth = start_dir
        .ancestors()
        .position(|dir| dir.join("package.json").is_file() && dir.join(&path).is_file())?;
    Some(format!("{}{path}", "../".repeat(depth)))
}

fn migration_guide_lines(start_dir: Option<&Path>) -> Vec<Cow<'static, str>> {
    let mut lines = Vec::new();
    for (label, file) in
        [("Manual migration checklist", "migrate.md"), ("Vitest 5 guide", "vitest-v5.md")]
    {
        if let Some(path) = start_dir.and_then(|dir| find_local_guide_path_from(dir, file)) {
            lines.push(format!("  {label}: {path}").into());
        }
    }
    if lines.is_empty() {
        lines.push(
            format!("  Manual migration guide: {}", vp_shared::documentation_url("/guide/migrate"))
                .into(),
        );
    }
    lines
}

#[derive(Debug, Args)]
struct MigrateCliArgs {
    #[arg(value_name = "PATH", help = "Target directory to migrate (default: current directory)")]
    path: Option<String>,

    #[arg(
        long,
        value_name = "NAME",
        action = ArgAction::Append,
        overrides_with = "no_agent",
        help = "Write coding agent instructions to AGENTS.md, CLAUDE.md, etc."
    )]
    agent: Vec<String>,

    #[arg(
        long = "no-agent",
        action = ArgAction::SetTrue,
        overrides_with_all = ["agent", "no_agent"],
        help = "Skip writing coding agent instructions"
    )]
    no_agent: bool,

    #[arg(
        long,
        value_name = "NAME",
        action = ArgAction::Append,
        overrides_with = "no_editor",
        help = "Write editor config files into the project"
    )]
    editor: Vec<String>,

    #[arg(
        long = "no-editor",
        action = ArgAction::SetTrue,
        overrides_with_all = ["editor", "no_editor"],
        help = "Skip writing editor config files"
    )]
    no_editor: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        overrides_with_all = ["hooks", "no_hooks"],
        help = "Set up pre-commit hooks (default in non-interactive mode)"
    )]
    hooks: bool,

    #[arg(
        long = "no-hooks",
        action = ArgAction::SetTrue,
        overrides_with_all = ["hooks", "no_hooks"],
        help = "Skip pre-commit hooks setup"
    )]
    no_hooks: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        overrides_with_all = ["interactive", "no_interactive"],
        help = "Enable interactive prompts"
    )]
    interactive: bool,

    #[arg(
        long = "no-interactive",
        action = ArgAction::SetTrue,
        overrides_with_all = ["interactive", "no_interactive"],
        help = "Run in non-interactive mode (skip prompts and use defaults)"
    )]
    no_interactive: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Also run full setup (ESLint, Prettier, tsup, tsx, varlock, hooks, agent) when vite-plus is already in package.json; without --full, existing Vite+ projects run upgrade-only"
    )]
    full: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Exit nonzero if the migration report contains warnings (changes are kept)"
    )]
    strict: bool,
}

fn migrate_command() -> Command {
    MigrateCliArgs::augment_args(
        Command::new("vp migrate")
            .about("Migrate existing toolchains to Vite+.")
            .disable_help_flag(true)
            .override_usage("vp migrate [PATH] [OPTIONS]"),
    )
    .arg(help_arg())
}

#[napi(object, object_from_js = false)]
pub struct MigrateArgs {
    pub path: Option<String>,
    #[napi(ts_type = "false | string | Array<string>")]
    pub agent: Option<Either3<bool, String, Vec<String>>>,
    #[napi(ts_type = "false | string")]
    pub editor: Option<Either<bool, String>>,
    pub hooks: Option<bool>,
    pub interactive: Option<bool>,
    pub full: Option<bool>,
    pub strict: Option<bool>,
}

impl From<MigrateCliArgs> for MigrateArgs {
    fn from(value: MigrateCliArgs) -> Self {
        Self {
            path: value.path,
            agent: agent_option(value.agent, value.no_agent),
            editor: editor_option(value.editor, value.no_editor),
            hooks: boolean_option(value.hooks, value.no_hooks),
            interactive: boolean_option(value.interactive, value.no_interactive),
            full: value.full.then_some(true),
            strict: value.strict.then_some(true),
        }
    }
}

#[napi(discriminant = "status", discriminant_case = "camelCase", object_from_js = false)]
pub enum ParseMigrateArgsOutcome {
    Ok { value: MigrateArgs },
    Exit { code: u32 },
    Error { error: CliParseError },
}

fn migrate_help_doc(command: Command) -> vp_cli_help::HelpDoc {
    let mut doc =
        help_doc_from_command(command, Some(vp_shared::documentation_url("/guide/migrate").into()));
    doc.add_environment_variable("VP_GIT_HOOKS=0", "Skip Git hooks setup");
    let cwd = std::env::current_dir().ok();
    doc.sections.push(HelpSection::Lines {
        title: "Before You Start".into(),
        lines: vp_cli_help::MIGRATION_GUIDANCE
            .into_iter()
            .chain([
                "  Without global vp, run `npx --package=vite-plus vp migrate --no-interactive`.",
            ])
            .map(Into::into)
            .collect(),
    });
    let mut complete_migration_lines = vec![
        "  Replace standalone Vite, Vitest, Oxlint, and Oxfmt dependencies with vite-plus.".into(),
        "  Move .oxlintrc* and .oxfmtrc* into vite.config.ts, then delete them.".into(),
        "  Route dev, build, test, lint, and fmt scripts through vp.".into(),
        "  Read the local migration checklist and Vitest 5 guide before editing.".into(),
    ];
    complete_migration_lines.extend(migration_guide_lines(cwd.as_deref()));
    complete_migration_lines.push("  Resolve Vitest 5 REVIEW items before finishing.".into());
    doc.sections.push(HelpSection::Lines {
        title: "Complete Migration".into(),
        lines: complete_migration_lines,
    });
    let local_guide = cwd
        .as_deref()
        .and_then(|dir| find_local_guide_path_from(dir, "migrate-jest.md"))
        .map(|path| format!("\n  Local guide: {path}"))
        .unwrap_or_default();
    doc.sections.push(HelpSection::Lines {
        title: "Jest".into(),
        lines: vec![
            "  vp migrate does not convert Jest tests, config, or dependencies.".into(),
            format!("  Guide: {JEST_GUIDE_URL}{local_guide}").into(),
            "  Declare custom matchers on Matchers<R, T>. Return R for sync matchers and Promise<void> for async matchers."
                .into(),
        ],
    });
    doc.sections.push(HelpSection::Lines {
        title: "Examples".into(),
        lines: vec![
            "  vp migrate                                                     # Migrate package (before adding vite-plus)"
                .into(),
            "  vp migrate my-app                                              # Migrate a directory"
                .into(),
            "  vp migrate --no-interactive                                    # Use defaults without prompts"
                .into(),
            "  vp migrate --no-interactive --no-hooks --no-agent --no-editor  # Migrate tools only without adding hooks/agent/editor files"
                .into(),
            "  vp migrate --full                                              # Full setup if vite-plus is in package.json"
                .into(),
            "  npx --package=vite-plus vp migrate --no-interactive            # Run without global vp before adding vite-plus to package.json"
                .into(),
        ],
    });
    doc.sections.push(HelpSection::Lines {
        title: "Migration Prompt".into(),
        lines: vec![
            "  Give this to a coding agent when you want it to drive the migration:".into(),
            "".into(),
            "  Migrate this project to Vite+.".into(),
            "  Vite+ replaces the split tools for runtime management, package management,".into(),
            "  development, builds, tests, linting, formatting, and packaging.".into(),
            "  Run `vp help` and `vp help migrate` before you make changes.".into(),
            "  Run `vp migrate --no-interactive` in the workspace root.".into(),
            "  Make sure that the project uses Vite 7+ and Vitest 4+.".into(),
            "".into(),
            "  After the migration, check imports, configuration, and package aliases.".into(),
            "  Then run `vp install`, `vp check`, `vp test`, and `vp build`.".into(),
            "  Report all required manual work in the migration summary.".into(),
        ],
    });
    doc
}

#[napi]
pub fn parse_migrate_args(argv: Vec<String>) -> ParseMigrateArgsOutcome {
    match parse_args::<MigrateCliArgs>(migrate_command(), argv) {
        ParseResult::Ok(value) => ParseMigrateArgsOutcome::Ok { value: value.into() },
        ParseResult::Help(command) => {
            print_help_doc(&migrate_help_doc(*command));
            ParseMigrateArgsOutcome::Exit { code: 0 }
        }
        ParseResult::Error(error) => ParseMigrateArgsOutcome::Error { error },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(argv: &[&str]) -> ParseResult<MigrateCliArgs> {
        parse_args(migrate_command(), argv.iter().map(|value| (*value).to_owned()).collect())
    }

    fn parsed(argv: &[&str]) -> MigrateArgs {
        parse(argv).expect_ok().into()
    }

    fn parse_error(argv: &[&str]) -> CliParseError {
        parse(argv).expect_error()
    }

    #[test]
    fn parses_path_and_setup_options() {
        let args = parsed(&[
            "project",
            "--agent",
            "claude",
            "--agent",
            "codex",
            "--editor",
            "vscode",
            "--hooks",
            "--no-interactive",
            "--full",
            "--strict",
        ]);
        assert_eq!(args.path.as_deref(), Some("project"));
        assert!(matches!(args.agent, Some(Either3::C(values)) if values == ["claude", "codex"]));
        assert!(matches!(args.editor, Some(Either::B(value)) if value == "vscode"));
        assert_eq!(args.hooks, Some(true));
        assert_eq!(args.interactive, Some(false));
        assert_eq!(args.full, Some(true));
        assert_eq!(args.strict, Some(true));
    }

    #[test]
    fn strict_requires_an_explicit_flag() {
        assert_eq!(parsed(&[]).strict, None);
        assert_eq!(parsed(&["--", "--strict"]).strict, None);
        assert_eq!(parsed(&["--strict"]).full, None);
        assert_eq!(parse_error(&["--no-strict"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["--strict", "--strict"]).kind, "argument-conflict");
    }

    #[test]
    fn applies_repetition_rules() {
        let args = parsed(&[
            "--agent",
            "first",
            "--no-agent",
            "--agent",
            "last",
            "--editor",
            "first",
            "--editor",
            "last",
            "--no-hooks",
            "--hooks",
            "--interactive",
            "--no-interactive",
        ]);
        assert!(matches!(args.agent, Some(Either3::B(value)) if value == "last"));
        assert!(matches!(args.editor, Some(Either::B(value)) if value == "last"));
        assert_eq!(args.hooks, Some(true));
        assert_eq!(args.interactive, Some(false));
    }

    #[test]
    fn rejects_invalid_arguments() {
        assert_eq!(parse_error(&["one", "two"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["--agent"]).kind, "invalid-value");
        assert_eq!(parse_error(&["--editor"]).kind, "invalid-value");
        assert_eq!(parse_error(&["--unknown"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["--no-full"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["--full", "--full"]).kind, "argument-conflict");
    }

    #[test]
    fn help_has_priority() {
        assert!(matches!(parse(&["--help", "--unknown"]), ParseResult::Help(_)));
    }

    #[test]
    fn local_guide_paths_require_regular_files_and_package_json() {
        let project_root = tempfile::tempdir().unwrap();
        let guide_dir = project_root.path().join("node_modules/vite-plus/docs/guide");
        let nested_dir = project_root.path().join("packages/app");
        std::fs::create_dir_all(&guide_dir).unwrap();
        std::fs::create_dir_all(&nested_dir).unwrap();
        let guide_path = guide_dir.join("migrate-jest.md");

        std::fs::write(&guide_path, "# Jest migration").unwrap();
        assert_eq!(find_local_guide_path_from(&nested_dir, "migrate-jest.md"), None);

        std::fs::write(project_root.path().join("package.json"), "{}").unwrap();
        assert_eq!(
            find_local_guide_path_from(project_root.path(), "migrate-jest.md").as_deref(),
            Some("node_modules/vite-plus/docs/guide/migrate-jest.md")
        );
        assert_eq!(
            find_local_guide_path_from(&nested_dir, "migrate-jest.md").as_deref(),
            Some("../../node_modules/vite-plus/docs/guide/migrate-jest.md")
        );
        assert_eq!(find_local_guide_path_from(&nested_dir, "migrate.md"), None);

        for guide in ["migrate.md", "vitest-v5.md"] {
            std::fs::write(guide_dir.join(guide), "# Migration guide").unwrap();
            assert_eq!(
                find_local_guide_path_from(&nested_dir, guide).as_deref(),
                Some(format!("../../node_modules/vite-plus/docs/guide/{guide}").as_str())
            );
        }

        std::fs::remove_file(&guide_path).unwrap();
        assert_eq!(find_local_guide_path_from(&nested_dir, "migrate-jest.md"), None);

        std::fs::create_dir(&guide_path).unwrap();
        assert_eq!(find_local_guide_path_from(&nested_dir, "migrate-jest.md"), None);
    }

    #[test]
    fn complete_migration_help_has_local_guides_and_an_online_fallback() {
        let project_root = tempfile::tempdir().unwrap();
        let guide_dir = project_root.path().join("node_modules/vite-plus/docs/guide");
        let nested_dir = project_root.path().join("packages/app");
        std::fs::create_dir_all(&guide_dir).unwrap();
        std::fs::create_dir_all(&nested_dir).unwrap();
        std::fs::write(project_root.path().join("package.json"), "{}").unwrap();
        std::fs::write(guide_dir.join("migrate.md"), "# Migration").unwrap();
        std::fs::write(guide_dir.join("vitest-v5.md"), "# Vitest 5").unwrap();

        assert_eq!(
            migration_guide_lines(Some(&nested_dir)),
            [
                "  Manual migration checklist: ../../node_modules/vite-plus/docs/guide/migrate.md",
                "  Vitest 5 guide: ../../node_modules/vite-plus/docs/guide/vitest-v5.md",
            ]
        );
        let fallback_root = tempfile::tempdir().unwrap();
        let fallback =
            format!("  Manual migration guide: {}", vp_shared::documentation_url("/guide/migrate"));
        assert_eq!(migration_guide_lines(Some(fallback_root.path())), [fallback.as_str()]);
        assert_eq!(migration_guide_lines(None), [fallback.as_str()]);
    }

    #[test]
    fn help_places_jest_guidance_before_examples() {
        let ParseResult::Help(command) = parse(&["--help"]) else {
            panic!("expected help");
        };
        let doc = migrate_help_doc(*command);
        let section = |name: &str| {
            doc.sections
                .iter()
                .enumerate()
                .find_map(|(index, section)| match section {
                    HelpSection::Lines { title, lines } if title == name => {
                        Some((index, lines.join("\n")))
                    }
                    _ => None,
                })
                .unwrap_or_else(|| panic!("expected {name} lines"))
        };
        let (complete_index, complete_migration) = section("Complete Migration");
        let (jest_index, jest) = section("Jest");
        let (examples_index, _) = section("Examples");
        assert!(complete_index < jest_index);
        assert_eq!(jest_index + 1, examples_index);

        assert!(complete_migration.contains("Oxlint, and Oxfmt dependencies"));
        assert!(complete_migration.contains("Move .oxlintrc* and .oxfmtrc*"));
        assert!(complete_migration.contains("lint, and fmt scripts through vp"));
        assert!(complete_migration.contains("Resolve Vitest 5 REVIEW items"));

        assert!(jest.contains("vp migrate does not convert Jest tests, config, or dependencies."));
        assert!(jest.contains("Guide: https://viteplus.dev/guide/migrate-jest"));
        assert!(jest.contains("Return R for sync matchers and Promise<void> for async matchers."));
        assert_eq!(
            doc.documentation_url.as_deref(),
            Some(vp_shared::documentation_url("/guide/migrate").as_str())
        );

        let rendered = vp_cli_help::render_help_doc(&doc);
        assert!(rendered.contains("--strict"));
        assert!(rendered.contains("Before You Start:"));
        assert!(rendered.contains("Use the same command to upgrade an existing Vite+ project"));
        assert!(rendered.contains(
            "For full setup after installation, run `vp migrate --full --no-interactive`"
        ));
        assert!(rendered.contains("Complete Migration:"));
        assert!(rendered.contains("Jest:"));
        assert!(rendered.contains("Matchers<R, T>"));
    }
}
