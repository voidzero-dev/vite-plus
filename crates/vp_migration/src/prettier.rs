use brush_parser::ast::{CommandPrefixOrSuffixItem, IoFileRedirectKind, IoRedirect, SimpleCommand};

use crate::script_rewrite::{
    FlagConversion, ScriptRewriteConfig, parse_program, rewrite_script, visit_simple_commands,
    words_of_command,
};

const PRETTIER_CONFIG: ScriptRewriteConfig = ScriptRewriteConfig {
    source_command: "prettier",
    target_subcommand: "fmt",
    boolean_flags: &[
        "--write",
        "-w",
        "--cache",
        "--no-config",
        "--no-editorconfig",
        "--with-node-modules",
        "--require-pragma",
        "--insert-pragma",
        "--no-bracket-spacing",
        "--single-quote",
        "--no-semi",
        "--jsx-single-quote",
        "--bracket-same-line",
        "--use-tabs",
        "--experimental-ternaries",
        "--no-experimental-ternaries",
        "--single-attribute-per-line",
        "--vue-indent-script-and-style",
        "--check-ignore-pragma",
        "--debug-check",
        "--debug-print-doc",
        "--debug-benchmark",
        "--debug-repeat",
        "--experimental-cli",
        "--ignore-unknown",
        "-u",
        "--no-color",
        "--no-plugin-search",
        "--stdin",
    ],
    value_flags: &[
        "--config",
        "--plugin",
        "--parser",
        "--cache-location",
        "--cache-strategy",
        "--log-level",
        "--cursor-offset",
        "--range-start",
        "--range-end",
        "--config-precedence",
        "--tab-width",
        "--print-width",
        "--trailing-comma",
        "--arrow-parens",
        "--prose-wrap",
        "--end-of-line",
        "--html-whitespace-sensitivity",
        "--quote-props",
        "--embedded-language-formatting",
        "--object-wrap",
        "--experimental-operator-position",
    ],
    flag_conversions: &[FlagConversion {
        source_flags: &["--list-different", "-l", "-c", "-cu", "-uc", "-lu", "-ul"],
        target_flag: "--check",
        dedup_flag: "--check",
        // `prettier --write --list-different` formats the files and lists them.
        unless_flags: &["--write", "-w", "-uw", "-wu"],
    }],
    keeps_command: needs_prettier,
};

/// Rewrite a single script: rename `prettier` → `vp fmt`, strip Prettier-only flags,
/// and convert `--list-different`/`-l` → `--check`. Commands that `needs_prettier` matches stay.
pub fn rewrite_prettier_script(script: &str) -> String {
    rewrite_script(script, &PRETTIER_CONFIG)
}

/// Whether a script has a command that stays on Prettier.
pub fn keeps_prettier(script: &str) -> bool {
    parse_program(script)
        .is_some_and(|mut program| visit_simple_commands(&mut program, &mut needs_prettier))
}

/// Whether a command uses Prettier in a way that `vp fmt` does not support.
fn needs_prettier(cmd: &mut SimpleCommand, is_piped: bool) -> bool {
    let Some(words) = words_of_command(cmd, "prettier") else {
        return false;
    };
    let has_flag = |flags: &[&str]| words.iter().any(|word| flags.contains(&word.as_str()));
    let checks = has_flag(&["--check", "-c", "--list-different", "-l"]);
    // Oxfmt would format files marked `@noformat` or `@noprettier`.
    has_flag(&["--check-ignore-pragma", "--check-ignore-pragma=true"])
        || if words.iter().any(|word| word.starts_with("--stdin-filepath")) {
            // Oxfmt rejects `--stdin-filepath` with `--check`.
            checks
        } else {
            // Prettier prints the code here, but Oxfmt writes to the source files.
            (is_piped || redirects_stdin_or_stdout(cmd)) && !checks && !has_flag(&["--write", "-w"])
        }
}

fn redirects_stdin_or_stdout(cmd: &SimpleCommand) -> bool {
    let prefix = cmd.prefix.iter().flat_map(|prefix| &prefix.0);
    let suffix = cmd.suffix.iter().flat_map(|suffix| &suffix.0);
    prefix.chain(suffix).any(|item| {
        let CommandPrefixOrSuffixItem::IoRedirect(redirect) = item else {
            return false;
        };
        !matches!(
            redirect,
            IoRedirect::File(Some(2..), ..)
                | IoRedirect::File(
                    _,
                    IoFileRedirectKind::DuplicateInput | IoFileRedirectKind::DuplicateOutput,
                    _
                )
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rewrite_prettier_script() {
        // Basic rename: prettier → vp fmt
        assert_eq!(rewrite_prettier_script("prettier ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --write ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --check ."), "vp fmt --check .");
        assert_eq!(rewrite_prettier_script("prettier --list-different ."), "vp fmt --check .");
        assert_eq!(rewrite_prettier_script("prettier -l ."), "vp fmt --check .");

        // Styling flags stripped
        assert_eq!(
            rewrite_prettier_script("prettier --write --single-quote --tab-width 4 ."),
            "vp fmt ."
        );
        assert_eq!(rewrite_prettier_script("prettier --cache --write ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --config .prettierrc --write ."), "vp fmt .");
        assert_eq!(
            rewrite_prettier_script("prettier --plugin prettier-plugin-tailwindcss --write ."),
            "vp fmt ."
        );
        assert_eq!(
            rewrite_prettier_script("prettier --ignore-path .gitignore --write ."),
            "vp fmt --ignore-path .gitignore ."
        );
        assert_eq!(
            rewrite_prettier_script("prettier --ignore-path=.gitignore --write ."),
            "vp fmt --ignore-path=.gitignore ."
        );

        // --experimental-cli stripped
        assert_eq!(rewrite_prettier_script("prettier --experimental-cli --write ."), "vp fmt .");

        // cross-env wrapper
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test prettier --write ."),
            "cross-env NODE_ENV=test vp fmt ."
        );

        // compound: only prettier segments rewritten, other commands untouched
        assert_eq!(
            rewrite_prettier_script("prettier --write . && eslint --fix ."),
            "vp fmt . && eslint --fix ."
        );

        // pipe: only prettier segment rewritten
        assert_eq!(
            rewrite_prettier_script("prettier --write . | tee report.txt"),
            "vp fmt . | tee report.txt"
        );

        // env var prefix
        assert_eq!(
            rewrite_prettier_script("NODE_ENV=test prettier --write ."),
            "NODE_ENV=test vp fmt ."
        );

        // if clause
        assert_eq!(
            rewrite_prettier_script("if [ -f .prettierrc ]; then prettier --write .; fi"),
            "if [ -f .prettierrc ]; then vp fmt .; fi"
        );

        // non-Bun package executors remain outside this migration rule
        assert_eq!(rewrite_prettier_script("npx prettier --write ."), "npx prettier --write .");

        // already rewritten (no-op)
        assert_eq!(rewrite_prettier_script("vp fmt ."), "vp fmt .");

        // no-error-on-unmatched-pattern is kept
        assert_eq!(
            rewrite_prettier_script("prettier --write --no-error-on-unmatched-pattern ."),
            "vp fmt --no-error-on-unmatched-pattern ."
        );
    }

    #[test]
    fn test_rewrite_prettier_stdin_filepath() {
        for (script, expected) in [
            (
                "json2ts a.json | prettier --stdin --stdin-filepath a.ts --single-quote > src/a.ts",
                "json2ts a.json | vp fmt --stdin-filepath a.ts > src/a.ts",
            ),
            (
                "prettier --stdin-filepath=a.ts < a.ts > b.ts",
                "vp fmt --stdin-filepath=a.ts < a.ts > b.ts",
            ),
        ] {
            assert_eq!(rewrite_prettier_script(script), expected);
        }
    }

    #[test]
    fn test_keep_prettier_that_uses_stdin_or_stdout() {
        for script in [
            "prettier src/a.json > dist/a.json",
            "prettier src/a.json >> dist/a.json",
            "prettier --parser json < in.json",
            "json2ts a.json | prettier --parser typescript > src/a.ts",
            "prettier src/a.json | pbcopy",
            "cross-env A=1 prettier src/a.json > dist/a.json",
            "json2ts a.json | bunx --bun prettier --parser typescript",
            "dotenv -e .env -- bunx prettier src/a.json > dist/a.json",
            "git show :a.ts | prettier --check --stdin-filepath a.ts",
            "prettier -l --stdin-filepath=a.ts < a.ts",
        ] {
            assert_eq!(rewrite_prettier_script(script), script);
            assert!(keeps_prettier(script), "{script}");
        }
        assert!(!keeps_prettier("prettier --write . | tee report.txt"));
        for (script, expected) in [
            ("prettier --check . > report.txt", "vp fmt --check . > report.txt"),
            ("prettier -l . | wc -l", "vp fmt --check . | wc -l"),
            ("prettier . 2> errors.txt", "vp fmt . 2> errors.txt"),
            ("cat a | grep b && prettier .", "cat a | grep b && vp fmt ."),
            (
                "prettier --write . && prettier a.json > b.json",
                "vp fmt . && prettier a.json > b.json",
            ),
        ] {
            assert_eq!(rewrite_prettier_script(script), expected);
        }
    }

    #[test]
    fn test_rewrite_prettier_compound_commands() {
        // subshell (brush-parser adds spaces inside parentheses)
        assert_eq!(rewrite_prettier_script("(prettier --write .)"), "( vp fmt . )");

        // brace group
        assert_eq!(rewrite_prettier_script("{ prettier --write .; }"), "{ vp fmt .; }");

        // if clause
        assert_eq!(
            rewrite_prettier_script("if [ -f .prettierrc ]; then prettier --write .; fi"),
            "if [ -f .prettierrc ]; then vp fmt .; fi"
        );

        // while loop
        assert_eq!(
            rewrite_prettier_script("while true; do prettier --write .; done"),
            "while true; do vp fmt .; done"
        );
    }

    #[test]
    fn test_rewrite_prettier_cross_env() {
        // cross-env with prettier
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test prettier --write --cache ."),
            "cross-env NODE_ENV=test vp fmt ."
        );

        // cross-env with prettier and --check
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test prettier --check ."),
            "cross-env NODE_ENV=test vp fmt --check ."
        );

        // cross-env without prettier — passes through unchanged
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test jest"),
            "cross-env NODE_ENV=test jest"
        );

        // multiple env vars before prettier
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test CI=true prettier --write --cache ."),
            "cross-env NODE_ENV=test CI=true vp fmt ."
        );

        // prettier passed as an argument to another command under cross-env stays untouched
        assert_eq!(
            rewrite_prettier_script("cross-env NODE_ENV=test echo prettier --write"),
            "cross-env NODE_ENV=test echo prettier --write"
        );
    }

    #[test]
    fn test_rewrite_prettier_bunx() {
        assert_eq!(
            rewrite_prettier_script("bunx --bun prettier --write --single-quote ."),
            "bunx --bun vp fmt ."
        );
        assert_eq!(
            rewrite_prettier_script("dotenv -e .env -- bunx --bun prettier --check ."),
            "dotenv -e .env -- bunx --bun vp fmt --check ."
        );
        assert_eq!(
            rewrite_prettier_script("bunx --bun prettier-plugin-foo"),
            "bunx --bun prettier-plugin-foo"
        );
    }

    #[test]
    fn test_rewrite_prettier_list_different_to_check() {
        // --list-different → --check
        assert_eq!(rewrite_prettier_script("prettier --list-different ."), "vp fmt --check .");
        // -l → --check
        assert_eq!(rewrite_prettier_script("prettier -l ."), "vp fmt --check .");

        // --list-different with other flags
        assert_eq!(
            rewrite_prettier_script("prettier --list-different --single-quote ."),
            "vp fmt --check ."
        );

        // --check + --list-different → single --check (no duplicate)
        assert_eq!(
            rewrite_prettier_script("prettier --check --list-different ."),
            "vp fmt --check ."
        );

        // --list-different + --check (the other order) → still a single --check
        assert_eq!(
            rewrite_prettier_script("prettier --list-different --check ."),
            "vp fmt --check ."
        );

        // `-u` is --ignore-unknown
        for flags in ["-cu", "-uc", "-lu", "-ul", "-u -c"] {
            assert_eq!(
                rewrite_prettier_script(&format!("prettier {flags} .")),
                "vp fmt --check .",
                "{flags}"
            );
        }

        // with --write, Prettier formats the files and lists the changed ones
        for flags in
            ["--write --list-different", "--check --write", "-w -l", "-c -w", "--write -lu"]
        {
            assert_eq!(
                rewrite_prettier_script(&format!("prettier {flags} .")),
                "vp fmt .",
                "{flags}"
            );
        }

        // two literal --check → still a single --check
        assert_eq!(rewrite_prettier_script("prettier --check --check ."), "vp fmt --check .");
    }

    #[test]
    fn test_rewrite_prettier_short_flags() {
        // -w is short for --write (stripped)
        assert_eq!(rewrite_prettier_script("prettier -w ."), "vp fmt .");
        // -c is short for --check (converted)
        assert_eq!(rewrite_prettier_script("prettier -c ."), "vp fmt --check .");
        // Combined with other flags
        assert_eq!(rewrite_prettier_script("prettier -w --single-quote ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier -c --single-quote ."), "vp fmt --check .");
    }

    #[test]
    fn test_rewrite_prettier_ignore_unknown_stripped() {
        // --ignore-unknown is a prettier-only flag, should be stripped
        assert_eq!(
            rewrite_prettier_script(
                "prettier . --cache --write --ignore-unknown --experimental-cli"
            ),
            "vp fmt ."
        );
        // -u is short for --ignore-unknown
        assert_eq!(rewrite_prettier_script("prettier --write -u ."), "vp fmt .");
        // --ignore-unknown with --check
        assert_eq!(
            rewrite_prettier_script("prettier --ignore-unknown --check ."),
            "vp fmt --check ."
        );
        // --no-color stripped
        assert_eq!(rewrite_prettier_script("prettier --no-color --write ."), "vp fmt .");
        // --no-plugin-search stripped
        assert_eq!(rewrite_prettier_script("prettier --no-plugin-search --write ."), "vp fmt .");
    }

    #[test]
    fn test_rewrite_prettier_value_flags() {
        // --flag=value form
        assert_eq!(rewrite_prettier_script("prettier --tab-width=4 --write ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --print-width=120 --write ."), "vp fmt .");

        // Multiple value flags
        assert_eq!(
            rewrite_prettier_script(
                "prettier --config .prettierrc --plugin prettier-plugin-tailwindcss --write ."
            ),
            "vp fmt ."
        );

        // --parser flag
        assert_eq!(rewrite_prettier_script("prettier --parser typescript --write ."), "vp fmt .");

        // Newer Prettier value flags that Oxfmt rejects
        assert_eq!(
            rewrite_prettier_script("prettier --object-wrap collapse --write src/"),
            "vp fmt src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --experimental-operator-position=start --write src/"),
            "vp fmt src/"
        );
    }

    #[test]
    fn test_rewrite_prettier_boolean_style_flags_keep_paths() {
        // Boolean flags must not consume the path that follows them
        assert_eq!(
            rewrite_prettier_script("prettier --write --experimental-ternaries src/"),
            "vp fmt src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --check --no-experimental-ternaries src/"),
            "vp fmt --check src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --write --single-attribute-per-line src/"),
            "vp fmt src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --write --vue-indent-script-and-style src/"),
            "vp fmt src/"
        );
    }

    #[test]
    fn test_rewrite_prettier_explicit_boolean_values() {
        // Prettier accepts `=true` and `=false` on boolean flags
        assert_eq!(
            rewrite_prettier_script("prettier --check --experimental-ternaries=false src/"),
            "vp fmt --check src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --write --experimental-ternaries=true src/"),
            "vp fmt src/"
        );
        assert_eq!(
            rewrite_prettier_script("prettier --single-quote=true --cache=false --write ."),
            "vp fmt ."
        );
        // Other values are not boolean forms, so they are left for Oxfmt to report
        assert_eq!(
            rewrite_prettier_script("prettier --check --single-quote=yes ."),
            "vp fmt --check --single-quote=yes ."
        );
    }

    #[test]
    fn test_rewrite_prettier_keeps_check_ignore_pragma_commands() {
        // Oxfmt has no `--check-ignore-pragma`, so `vp fmt` would format files
        // marked `@noformat` or `@noprettier`. Leave those commands to Prettier.
        for script in [
            "prettier --write --check-ignore-pragma src/",
            "prettier --check-ignore-pragma=true --check .",
            "cross-env CI=1 prettier --check-ignore-pragma --write .",
            "bunx --bun prettier --check-ignore-pragma --write .",
        ] {
            assert_eq!(rewrite_prettier_script(script), script);
        }
        // Only the segment that needs Prettier is kept
        assert_eq!(
            rewrite_prettier_script("prettier --write --check-ignore-pragma src/ && prettier -c ."),
            "prettier --write --check-ignore-pragma src/ && vp fmt --check ."
        );
        // `=false` turns the check off, which is what Oxfmt does
        assert_eq!(
            rewrite_prettier_script("prettier --check-ignore-pragma=false --write src/"),
            "vp fmt src/"
        );
    }
}
