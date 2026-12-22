use clap::{ArgAction, Args, Command, Subcommand, builder::NonEmptyStringValueParser};
use napi_derive::napi;
use vp_cli_help::{HelpSection, help_doc_from_command, print_help_doc};

use crate::js_command_args::parser::{CliParseError, ParseResult, help_arg, parse_args};

const ENV_HELP: &str =
    "Environment whose .env.[name] files to load, for a schema without @currentEnv";

#[derive(Debug, Args)]
struct DotenvCliArgs {
    #[command(subcommand)]
    command: DotenvSubcommand,
}

#[derive(Debug, Subcommand)]
enum DotenvSubcommand {
    /// Create .env.schema from the existing .env files
    #[command(disable_help_flag = true)]
    Init(InitArgs),
    /// Validate the .env files against .env.schema without printing values
    #[command(disable_help_flag = true)]
    Check(CheckArgs),
    /// Print the resolved values, with sensitive values masked
    #[command(disable_help_flag = true)]
    Print(PrintArgs),
    /// Show how config items resolve, with sensitive values masked
    #[command(disable_help_flag = true)]
    Explain(ExplainArgs),
    /// Find plaintext copies of sensitive values in files
    #[command(disable_help_flag = true)]
    Scan(ScanArgs),
    /// Run a command with the resolved environment
    #[command(disable_help_flag = true)]
    Exec(ExecArgs),
    /// Encrypt a value with a key stored on this device
    #[command(disable_help_flag = true)]
    Encrypt(EncryptArgs),
    /// Require biometric authentication for the next decryption
    #[command(disable_help_flag = true)]
    Lock(LockArgs),
    /// Manage the macOS Keychain items that keychain() reads (macOS only)
    #[command(disable_help_flag = true)]
    Keychain(KeychainArgs),
}

#[derive(Debug, Args)]
struct InitArgs {
    #[arg(
        long = "no-interactive",
        action = ArgAction::SetTrue,
        help = "Use the default answers instead of prompting"
    )]
    no_interactive: bool,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct CheckArgs {
    #[arg(long, value_name = "name", value_parser = NonEmptyStringValueParser::new(), help = ENV_HELP)]
    env: Option<String>,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct PrintArgs {
    #[arg(long, value_name = "name", value_parser = NonEmptyStringValueParser::new(), help = ENV_HELP)]
    env: Option<String>,

    #[arg(
        long,
        value_name = "format",
        value_parser = ["env", "json", "shell"],
        default_value = "env",
        help = "Output format: env, json, or shell (default: env)"
    )]
    format: String,

    #[arg(long, action = ArgAction::SetTrue, help = "Print sensitive values in plaintext")]
    reveal: bool,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct ExplainArgs {
    #[arg(value_name = "KEY", help = "Config item to explain (default: every item)")]
    key: Option<String>,

    #[arg(long, value_name = "name", value_parser = NonEmptyStringValueParser::new(), help = ENV_HELP)]
    env: Option<String>,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct ScanArgs {
    #[arg(
        value_name = "PATH",
        help = "Files, directories, or globs to scan (default: the current directory)"
    )]
    targets: Vec<String>,

    #[arg(long, value_name = "name", value_parser = NonEmptyStringValueParser::new(), help = ENV_HELP)]
    env: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        conflicts_with_all = ["targets", "include_ignored"],
        help = "Scan what is staged in Git, in the whole repository"
    )]
    staged: bool,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Also scan the Git-ignored files of the current directory"
    )]
    include_ignored: bool,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct ExecArgs {
    #[arg(long, value_name = "name", value_parser = NonEmptyStringValueParser::new(), help = ENV_HELP)]
    env: Option<String>,

    #[arg(
        long,
        action = ArgAction::SetTrue,
        help = "Do not mask sensitive values in piped output, for example for binary data"
    )]
    no_redact: bool,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,

    #[arg(
        value_name = "COMMAND",
        required = true,
        num_args = 1..,
        trailing_var_arg = true,
        help = "Command and arguments to run"
    )]
    command: Vec<String>,
}

#[derive(Debug, Args)]
struct EncryptArgs {
    #[arg(
        long,
        value_name = "file",
        value_parser = NonEmptyStringValueParser::new(),
        help = "Encrypt the sensitive plaintext values in this env file in place"
    )]
    file: Option<String>,

    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

#[derive(Debug, Args)]
struct LockArgs {
    #[arg(short = 'h', long, action = ArgAction::Help, help = "Show this help message")]
    help: Option<bool>,
}

/// Every argument, `--help` included, goes to `varlock keychain`, whose
/// subcommands and options Vite+ does not declare again.
#[derive(Debug, Args)]
struct KeychainArgs {
    #[arg(
        value_name = "ARGS",
        num_args = 0..,
        trailing_var_arg = true,
        allow_hyphen_values = true,
        help = "Arguments for varlock keychain: set, import, fix-access, or list (default), and their options"
    )]
    args: Vec<String>,
}

fn dotenv_command() -> Command {
    DotenvCliArgs::augment_args(
        Command::new("vp dotenv")
            .about(
                "Validate project environment variables against .env.schema, including values supplied by CI (experimental).",
            )
            .disable_help_flag(true)
            .disable_help_subcommand(true)
            .override_usage("vp dotenv <COMMAND> [OPTIONS]")
            .arg_required_else_help(true),
    )
    .arg(help_arg())
}

#[napi(object, object_from_js = false)]
pub struct DotenvArgs {
    #[napi(
        ts_type = "'init' | 'check' | 'print' | 'explain' | 'scan' | 'exec' | 'encrypt' | 'lock' | 'keychain'"
    )]
    pub command: String,
    pub env: Option<String>,
    #[napi(ts_type = "'env' | 'json' | 'shell'")]
    pub format: String,
    pub reveal: bool,
    pub key: Option<String>,
    pub targets: Vec<String>,
    pub staged: bool,
    pub include_ignored: bool,
    pub interactive: bool,
    pub exec_command: Vec<String>,
    pub redact: bool,
    pub file: Option<String>,
    pub keychain_args: Vec<String>,
}

impl DotenvArgs {
    fn new(command: &str) -> Self {
        Self {
            command: command.into(),
            env: None,
            format: "env".into(),
            reveal: false,
            key: None,
            targets: Vec::new(),
            staged: false,
            include_ignored: false,
            interactive: true,
            exec_command: Vec::new(),
            redact: true,
            file: None,
            keychain_args: Vec::new(),
        }
    }
}

impl From<DotenvCliArgs> for DotenvArgs {
    fn from(value: DotenvCliArgs) -> Self {
        match value.command {
            DotenvSubcommand::Init(args) => {
                Self { interactive: !args.no_interactive, ..Self::new("init") }
            }
            DotenvSubcommand::Check(args) => Self { env: args.env, ..Self::new("check") },
            DotenvSubcommand::Print(args) => Self {
                env: args.env,
                format: args.format,
                reveal: args.reveal,
                ..Self::new("print")
            },
            DotenvSubcommand::Explain(args) => {
                Self { env: args.env, key: args.key, ..Self::new("explain") }
            }
            DotenvSubcommand::Scan(args) => Self {
                env: args.env,
                targets: args.targets,
                staged: args.staged,
                include_ignored: args.include_ignored,
                ..Self::new("scan")
            },
            DotenvSubcommand::Exec(args) => Self {
                env: args.env,
                exec_command: args.command,
                redact: !args.no_redact,
                ..Self::new("exec")
            },
            DotenvSubcommand::Encrypt(args) => Self { file: args.file, ..Self::new("encrypt") },
            DotenvSubcommand::Lock(_) => Self::new("lock"),
            DotenvSubcommand::Keychain(args) => {
                Self { keychain_args: args.args, ..Self::new("keychain") }
            }
        }
    }
}

#[napi(discriminant = "status", discriminant_case = "camelCase", object_from_js = false)]
pub enum ParseDotenvArgsOutcome {
    Ok { value: DotenvArgs },
    Exit { code: u32 },
    Error { error: CliParseError },
}

fn command_for_help(mut command: Command, argv: &[String]) -> Command {
    command.build();
    if let Some(name) = argv.first()
        && let Some(subcommand) = command.find_subcommand(name)
    {
        return subcommand.clone();
    }
    command
}

#[napi]
pub fn parse_dotenv_args(argv: Vec<String>) -> ParseDotenvArgsOutcome {
    let help_argv = argv.clone();
    match parse_args::<DotenvCliArgs>(dotenv_command(), argv) {
        ParseResult::Ok(value) => ParseDotenvArgsOutcome::Ok { value: value.into() },
        ParseResult::Help(command) => {
            let command = command_for_help(*command, &help_argv);
            let is_top_level = command.get_name() == "vp dotenv";
            let mut doc = help_doc_from_command(
                command,
                Some(vp_shared::documentation_url("/guide/dotenv").into()),
            );
            if is_top_level {
                doc.sections.push(HelpSection::Lines {
                    title: "Examples".into(),
                    lines: vec![
                        "  vp dotenv init".into(),
                        "  vp dotenv check".into(),
                        "  vp dotenv print --format json".into(),
                        "  vp dotenv scan --staged".into(),
                        "  vp dotenv exec -- node scripts/seed.ts".into(),
                        "  vp dotenv encrypt --file .env.local".into(),
                    ],
                });
            }
            print_help_doc(&doc);
            ParseDotenvArgsOutcome::Exit { code: 0 }
        }
        ParseResult::Error(error) => ParseDotenvArgsOutcome::Error { error },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(argv: &[&str]) -> ParseResult<DotenvCliArgs> {
        parse_args(dotenv_command(), argv.iter().map(|value| (*value).to_owned()).collect())
    }

    fn parsed(argv: &[&str]) -> DotenvArgs {
        parse(argv).expect_ok().into()
    }

    fn parse_error(argv: &[&str]) -> CliParseError {
        parse(argv).expect_error()
    }

    #[test]
    fn parses_init_and_check() {
        let args = parsed(&["init"]);
        assert_eq!(args.command, "init");
        assert!(args.interactive);
        assert!(!parsed(&["init", "--no-interactive"]).interactive);

        let args = parsed(&["check", "--env", "production"]);
        assert_eq!(args.command, "check");
        assert_eq!(args.env.as_deref(), Some("production"));
    }

    #[test]
    fn env_is_only_for_commands_that_load_values() {
        for argv in [
            &["print", "--env", "staging"][..],
            &["explain", "--env", "staging"][..],
            &["scan", "--env", "staging"][..],
            &["exec", "--env", "staging", "--", "node"][..],
        ] {
            assert_eq!(parsed(argv).env.as_deref(), Some("staging"), "argv: {argv:?}");
        }
        for argv in [
            &["encrypt", "--env", "staging"][..],
            &["init", "--env", "staging"][..],
            &["check", "--mode", "staging"][..],
        ] {
            assert_eq!(parse_error(argv).kind, "unknown-argument", "argv: {argv:?}");
        }
    }

    #[test]
    fn print_masks_by_default_and_accepts_formats() {
        let args = parsed(&["print"]);
        assert_eq!(args.command, "print");
        assert_eq!(args.format, "env");
        assert!(!args.reveal);

        for format in ["env", "json", "shell"] {
            let args = parsed(&["print", "--format", format, "--reveal"]);
            assert_eq!(args.format, format);
            assert!(args.reveal);
        }
    }

    #[test]
    fn explain_key_is_optional() {
        assert_eq!(parsed(&["explain"]).key, None);
        let args = parsed(&["explain", "API_URL", "--env", "test"]);
        assert_eq!(args.key.as_deref(), Some("API_URL"));
        assert_eq!(args.env.as_deref(), Some("test"));
    }

    #[test]
    fn scan_collects_targets_and_flags() {
        let args = parsed(&["scan", "dist", "public", "--include-ignored"]);
        assert_eq!(args.targets, ["dist", "public"]);
        assert!(args.include_ignored);
        assert!(parsed(&["scan"]).targets.is_empty());
        assert!(parsed(&["scan", "--staged"]).staged);
        // A scan that ignores one of its arguments could pass without a look at the file.
        for argv in
            [&["scan", "--staged", "src"][..], &["scan", "--staged", "--include-ignored"][..]]
        {
            assert_eq!(parse_error(argv).kind, "argument-conflict", "argv: {argv:?}");
        }
    }

    #[test]
    fn exec_forwards_the_command_verbatim() {
        let args = parsed(&["exec", "--", "node", "--inspect", "seed.ts", "-h"]);
        assert_eq!(args.exec_command, ["node", "--inspect", "seed.ts", "-h"]);

        let args = parsed(&["exec", "node", "--watch", "seed.ts", "--env", "staging"]);
        assert_eq!(args.exec_command, ["node", "--watch", "seed.ts", "--env", "staging"]);
        assert_eq!(args.env, None);
        assert!(args.redact);

        let args = parsed(&["exec", "--no-redact", "--", "pg_dump", "--no-redact"]);
        assert_eq!(args.exec_command, ["pg_dump", "--no-redact"]);
        assert!(!args.redact);
    }

    #[test]
    fn encrypt_takes_a_file_and_lock_takes_nothing() {
        let args = parsed(&["encrypt"]);
        assert_eq!(args.command, "encrypt");
        assert_eq!(args.file, None);
        let args = parsed(&["encrypt", "--file", ".env.local"]);
        assert_eq!(args.file.as_deref(), Some(".env.local"));
        assert_eq!(parsed(&["lock"]).command, "lock");
        assert_eq!(parse_error(&["encrypt", "--file", ""]).kind, "invalid-value");
        assert_eq!(parse_error(&["lock", "extra"]).kind, "unknown-argument");
    }

    #[test]
    fn keychain_forwards_every_argument() {
        assert!(parsed(&["keychain"]).keychain_args.is_empty());
        for argv in [
            &["keychain", "--help"][..],
            &["keychain", "-h"][..],
            &["keychain", "set", "API_KEY", "--write-to", ".env.local", "--force"][..],
            &["keychain", "list", "--keychain", "System"][..],
        ] {
            let args = parsed(argv);
            assert_eq!(args.command, "keychain");
            assert_eq!(args.keychain_args, argv[1..], "argv: {argv:?}");
        }
    }

    #[test]
    fn top_level_and_subcommand_help_return_help() {
        for argv in
            [&[][..], &["-h"][..], &["--help"][..], &["print", "--help"][..], &["exec", "-h"][..]]
        {
            assert!(matches!(parse(argv), ParseResult::Help(_)), "argv: {argv:?}");
        }
    }

    #[test]
    fn rejects_invalid_arguments() {
        assert_eq!(parse_error(&["unknown"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["help"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["init", "extra"]).kind, "unknown-argument");
        assert_eq!(parse_error(&["check", "--env"]).kind, "invalid-value");
        assert_eq!(parse_error(&["check", "--env", ""]).kind, "invalid-value");
        assert_eq!(parse_error(&["print", "--format", "yaml"]).kind, "invalid-value");
        assert_eq!(parse_error(&["exec"]).kind, "missing-argument");
        // An option before the command must not become the command to run.
        assert_eq!(
            parse_error(&["exec", "--mode", "production", "--", "node"]).kind,
            "unknown-argument"
        );
    }
}
