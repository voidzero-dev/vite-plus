use brush_parser::ast::{CommandPrefixOrSuffixItem, IoFileRedirectKind, IoRedirect, SimpleCommand};

use crate::script_rewrite::{
    FlagConversion, ScriptRewriteConfig, bunx_target, collect_launched_command_words,
    parse_program, rewrite_script, visit_simple_commands,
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
        "--experimental-ternaries",
    ],
    flag_conversions: &[FlagConversion {
        source_flags: &["--list-different", "-l", "-c"],
        target_flag: "--check",
        dedup_flag: "--check",
    }],
};

/// Rewrite a single script: rename `prettier` → `vp fmt`, strip Prettier-only flags,
/// and convert `--list-different`/`-l` → `--check`.
///
/// Keep a script that prints formatted code to a pipe or a file, because `vp fmt` writes to the
/// source files instead, unless it has `--stdin-filepath`.
pub fn rewrite_prettier_script(script: &str) -> String {
    if prints_formatted_code(script) {
        return script.to_owned();
    }
    rewrite_script(script, &PRETTIER_CONFIG)
}

fn prints_formatted_code(script: &str) -> bool {
    let Some(mut program) = parse_program(script) else {
        return false;
    };
    visit_simple_commands(&mut program, &mut |cmd, is_piped| {
        let words = collect_launched_command_words(cmd);
        let start = bunx_target(&words, 0).unwrap_or(0);
        words.get(start).is_some_and(|command| command.value == "prettier")
            && (is_piped || redirects_stdin_or_stdout(cmd))
            && !words.iter().any(|word| {
                matches!(
                    word.value.as_str(),
                    "--write" | "-w" | "--check" | "-c" | "--list-different" | "-l"
                ) || word.value.starts_with("--stdin-filepath")
            })
    })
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

    // Without `--stdin-filepath`, `vp fmt` would write to the source files instead of stdout.
    #[test]
    fn test_keep_prettier_that_prints_formatted_code() {
        for script in [
            "prettier src/a.json > dist/a.json",
            "prettier src/a.json >> dist/a.json",
            "prettier --parser json < in.json",
            "json2ts a.json | prettier --parser typescript > src/a.ts",
            "prettier src/a.json | pbcopy",
            "cross-env A=1 prettier src/a.json > dist/a.json",
            "json2ts a.json | bunx --bun prettier --parser typescript",
            "prettier --write . && prettier src/a.json > dist/a.json",
        ] {
            assert_eq!(rewrite_prettier_script(script), script);
        }
        for (script, expected) in [
            ("prettier --check . > report.txt", "vp fmt --check . > report.txt"),
            ("prettier -l . | wc -l", "vp fmt --check . | wc -l"),
            ("prettier . 2> errors.txt", "vp fmt . 2> errors.txt"),
            ("cat a | grep b && prettier .", "cat a | grep b && vp fmt ."),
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
    }
}
