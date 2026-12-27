use brush_parser::{
    ParserOptions,
    ast::{CommandPrefixOrSuffixItem, IoFileRedirectKind, IoRedirect, SimpleCommand},
    word::{self, WordPiece},
};

use crate::script_rewrite::{
    FlagConversion, NO_UNMATCHED_ERROR_FLAG, ScriptRewriteConfig, parse_program, rewrite_script,
    split_combined_flags, visit_simple_commands, words_of_command,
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
        "--bracket-spacing",
        "--no-bracket-spacing",
        "--single-quote",
        "--semi",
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
        "--ignore-unknown=false",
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
    combinable_flags: "cluw",
    // With `--write`, Prettier formats the files, also next to `--check` or `--list-different`.
    // Oxfmt rejects these combinations, and formats without a flag.
    flag_conversions: &[
        FlagConversion {
            source_flags: &["-c"],
            target_flag: "--check",
            dedup_flag: "--check",
            overridden_by: &["--write", "-w"],
        },
        FlagConversion {
            source_flags: &["-l"],
            target_flag: "--list-different",
            dedup_flag: "--list-different",
            overridden_by: &["--write", "-w", "--check", "-c"],
        },
        // Oxfmt skips unsupported files, but fails when that leaves nothing to format.
        FlagConversion {
            source_flags: &["--ignore-unknown", "--ignore-unknown=true", "-u"],
            target_flag: NO_UNMATCHED_ERROR_FLAG,
            dedup_flag: NO_UNMATCHED_ERROR_FLAG,
            overridden_by: &[],
        },
    ],
    keeps_command: |cmd, is_piped| needs_prettier(cmd, is_piped, false),
    appends_files: false,
};

/// The same for a lint-staged rule, which gets the staged files as extra arguments.
const LINT_STAGED_CONFIG: ScriptRewriteConfig = ScriptRewriteConfig {
    keeps_command: |cmd, is_piped| needs_prettier(cmd, is_piped, true),
    appends_files: true,
    ..PRETTIER_CONFIG
};

/// Rewrite a single script: rename `prettier` → `vp fmt`, strip Prettier-only flags,
/// and keep whether the command writes, checks, or lists files. Commands that `needs_prettier`
/// matches stay.
pub fn rewrite_prettier_script(script: &str, appends_files: bool) -> String {
    rewrite_script(script, if appends_files { &LINT_STAGED_CONFIG } else { &PRETTIER_CONFIG })
}

/// Whether a script has a command that stays on Prettier.
pub fn keeps_prettier(script: &str, appends_files: bool) -> bool {
    parse_program(script).is_some_and(|mut program| {
        visit_simple_commands(&mut program, &mut |cmd, is_piped| {
            needs_prettier(cmd, is_piped, appends_files)
        })
    })
}

/// Whether a command uses Prettier in a way that `vp fmt` does not support.
/// `appends_files`: the caller always adds file names to the command, as lint-staged does.
fn needs_prettier(cmd: &SimpleCommand, is_piped: bool, appends_files: bool) -> bool {
    let Some(words) = words_of_command(cmd, "prettier") else {
        return false;
    };
    let words: Vec<_> = words
        .iter()
        .flat_map(|word| split_combined_flags(word, PRETTIER_CONFIG.combinable_flags))
        .collect();
    let has_flag = |flags: &[&str]| words.iter().any(|word| flags.contains(&word.as_str()));
    let writes = has_flag(&["--write", "-w"]);
    let lists = has_flag(&["--list-different", "-l"]);
    let checks = lists || has_flag(&["--check", "-c"]);
    // Oxfmt would format files marked `@noformat` or `@noprettier`.
    has_flag(&["--check-ignore-pragma", "--check-ignore-pragma=true"])
        || if words.iter().any(|word| word.starts_with("--stdin-filepath")) {
            // Oxfmt rejects `--stdin-filepath` with `--check`.
            checks
        } else {
            // Without a file, `prettier --write` changes nothing. Oxfmt formats the whole project.
            (writes && !appends_files && !always_has_path(&words))
                // Prettier prints the code or, with `--write -l`, the files that it changed.
                // Oxfmt only writes to the source files.
                || (is_piped || redirects_stdin_or_stdout(cmd))
                    && if writes { lists } else { !checks }
        }
}

/// Whether a command names a file, directory, or glob, whatever its variables and `$(...)` give.
fn always_has_path(words: &[String]) -> bool {
    let mut args = words.iter().skip_while(|word| *word != "prettier").skip(1);
    while let Some(arg) = args.next() {
        if arg == "--ignore-path" || PRETTIER_CONFIG.value_flags.contains(&arg.as_str()) {
            args.next();
        } else if !arg.starts_with('-') && is_path(arg) {
            return true;
        }
    }
    false
}

/// Whether an argument is a path that is always there. An unquoted expansion can give no
/// argument, and with only `!` patterns, Oxfmt formats all other files of the project.
fn is_path(arg: &str) -> bool {
    let is_negated = arg.trim_start_matches(['"', '\'', '\\']).starts_with('!');
    !is_negated
        && arg != "\"$@\""
        && word::parse(arg, &ParserOptions::default()).is_ok_and(|pieces| {
            pieces.iter().any(|piece| {
                !matches!(
                    piece.piece,
                    WordPiece::ParameterExpansion(_)
                        | WordPiece::CommandSubstitution(_)
                        | WordPiece::BackquotedCommandSubstitution(_)
                )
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
    fn rewrite_prettier_script(script: &str) -> String {
        super::rewrite_prettier_script(script, false)
    }

    fn keeps_prettier(script: &str) -> bool {
        super::keeps_prettier(script, false)
    }

    #[test]
    fn test_rewrite_prettier_script() {
        // Basic rename: prettier → vp fmt
        assert_eq!(rewrite_prettier_script("prettier ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --write ."), "vp fmt .");
        assert_eq!(rewrite_prettier_script("prettier --check ."), "vp fmt --check .");

        // Styling flags stripped
        assert_eq!(
            rewrite_prettier_script("prettier --write --single-quote --tab-width 4 ."),
            "vp fmt ."
        );
        assert_eq!(
            rewrite_prettier_script("prettier --write --semi --bracket-spacing ."),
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
            "prettier -lu --stdin-filepath a.ts < a.ts",
            "prettier --write --list-different . | xargs git add",
            "prettier -wl . > changed.txt",
        ] {
            assert_eq!(rewrite_prettier_script(script), script);
            assert!(keeps_prettier(script), "{script}");
        }
        assert!(!keeps_prettier("prettier --write . | tee report.txt"));
        for (script, expected) in [
            ("prettier --check . > report.txt", "vp fmt --check . > report.txt"),
            ("prettier --write --check . > report.txt", "vp fmt . > report.txt"),
            ("prettier -l . | wc -l", "vp fmt --list-different . | wc -l"),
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
    fn test_keep_prettier_that_can_get_no_files() {
        for script in [
            "prettier --write",
            "prettier --write --list-different",
            "prettier -uwl --log-level warn --ignore-path .gitignore",
            // Empty if nothing is staged
            "prettier $(git diff --cached --name-only) --write --list-different",
            "prettier --write --check `git diff --name-only`",
            "prettier --write $(git diff --cached --name-only -- '*.ts' '*.md')",
            "prettier --write $FILES ${MORE_FILES}",
            "prettier --write \"$@\"",
            // Only leaves files out
            "prettier --write '!dist/**' $(git diff --name-only)",
            "cross-env CI=1 prettier -wl $(git diff --name-only)",
            "dotenv -e .env -- bunx prettier -cw $(git diff --name-only)",
            "echo prettier | prettier --write",
        ] {
            assert_eq!(rewrite_prettier_script(script), script);
            assert!(keeps_prettier(script), "{script}");
        }
        for (script, expected) in [
            ("prettier --write src/a.ts --list-different", "vp fmt src/a.ts"),
            (
                "prettier --write README.md $(git diff --name-only)",
                "vp fmt README.md $(git diff --name-only)",
            ),
            ("prettier --write $DIR/src", "vp fmt $DIR/src"),
            ("prettier --write \"src/**/*.ts\" '!dist/**'", "vp fmt \"src/**/*.ts\" '!dist/**'"),
            // For an empty argument, Prettier formats the whole project too
            ("prettier --write \"$DIR\"", "vp fmt \"$DIR\""),
            // These never write files
            ("prettier --check $(git diff --name-only)", "vp fmt --check $(git diff --name-only)"),
            ("prettier -l", "vp fmt --list-different"),
            (
                "prettier --write . && prettier --write $(git diff --name-only)",
                "vp fmt . && prettier --write $(git diff --name-only)",
            ),
        ] {
            assert_eq!(rewrite_prettier_script(script), expected);
        }
        // lint-staged adds the files
        for (rule, expected) in [
            ("prettier --write", "vp fmt --no-error-on-unmatched-pattern"),
            ("prettier --write --list-different", "vp fmt --no-error-on-unmatched-pattern"),
            ("prettier -cw '!dist/**'", "vp fmt --no-error-on-unmatched-pattern '!dist/**'"),
        ] {
            assert_eq!(super::rewrite_prettier_script(rule, true), expected);
            assert!(!super::keeps_prettier(rule, true), "{rule}");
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
    fn test_rewrite_prettier_modes() {
        for (flags, expected) in [
            ("--check", "vp fmt --check ."),
            ("-c", "vp fmt --check ."),
            ("--list-different", "vp fmt --list-different ."),
            ("-l", "vp fmt --list-different ."),
            ("-w", "vp fmt ."),
            // Each flag once, because Oxfmt rejects duplicates
            ("--check --check", "vp fmt --check ."),
            ("-l --list-different", "vp fmt --list-different ."),
            // Oxfmt rejects the combination
            ("--check --list-different", "vp fmt --check ."),
            ("-l -c", "vp fmt --check ."),
            // `--write` formats the files in any order
            ("--write --list-different", "vp fmt ."),
            ("--check --write", "vp fmt ."),
            ("-w -l", "vp fmt ."),
            ("-c --single-quote -w", "vp fmt ."),
            // Combined short flags
            ("-cw", "vp fmt ."),
            ("--write -lc", "vp fmt ."),
            ("-uc", "vp fmt --no-error-on-unmatched-pattern --check ."),
            ("-lu", "vp fmt --list-different --no-error-on-unmatched-pattern ."),
            ("-uwl --cache", "vp fmt --no-error-on-unmatched-pattern ."),
        ] {
            assert_eq!(
                rewrite_prettier_script(&format!("prettier {flags} .")),
                expected,
                "{flags}"
            );
        }
        assert_eq!(
            rewrite_prettier_script("cross-env CI=1 bunx prettier -wl ."),
            "cross-env CI=1 bunx vp fmt ."
        );
    }

    #[test]
    fn test_rewrite_prettier_ignore_unknown() {
        for (script, expected) in [
            (
                "prettier . --cache --write --ignore-unknown --experimental-cli",
                "vp fmt . --no-error-on-unmatched-pattern",
            ),
            ("prettier --write -u .", "vp fmt --no-error-on-unmatched-pattern ."),
            (
                "prettier --ignore-unknown --check .",
                "vp fmt --no-error-on-unmatched-pattern --check .",
            ),
            (
                "prettier -u --no-error-on-unmatched-pattern -l .",
                "vp fmt --no-error-on-unmatched-pattern --list-different .",
            ),
            ("prettier --ignore-unknown=true .", "vp fmt --no-error-on-unmatched-pattern ."),
            ("prettier --ignore-unknown=false .", "vp fmt ."),
        ] {
            assert_eq!(rewrite_prettier_script(script), expected);
        }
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

    #[test]
    fn test_rewrite_prettier_lint_staged_rule() {
        for (input, expected) in [
            ("prettier --write", "vp fmt --no-error-on-unmatched-pattern"),
            ("prettier --ignore-unknown --write", "vp fmt --no-error-on-unmatched-pattern"),
            ("prettier --check", "vp fmt --no-error-on-unmatched-pattern --check"),
            (
                "prettier --write --no-error-on-unmatched-pattern",
                "vp fmt --no-error-on-unmatched-pattern",
            ),
            // Commands that stay on Prettier do not get the flag.
            ("prettier --write --check-ignore-pragma", "prettier --write --check-ignore-pragma"),
            ("git add", "git add"),
        ] {
            assert_eq!(super::rewrite_prettier_script(input, true), expected);
        }
    }
}
