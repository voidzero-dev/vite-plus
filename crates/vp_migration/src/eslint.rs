use crate::script_rewrite::{FlagConversion, ScriptRewriteConfig, rewrite_script};

const ESLINT_CONFIG: ScriptRewriteConfig = ScriptRewriteConfig {
    source_command: "eslint",
    target_subcommand: "lint",
    boolean_flags: &[
        "--cache",
        "--no-eslintrc",
        "--debug",
        "--no-inline-config",
        "--color",
        "--no-color",
        "--exit-on-fatal-error",
        "--stats",
        "--pass-on-unpruned-suppressions",
    ],
    value_flags: &[
        "--ext",
        "--rulesdir",
        "--resolve-plugins-relative-to",
        "--parser",
        "--parser-options",
        "--plugin",
        "-o",
        "--output-file",
        "--env",
        "--cache-location",
        "--cache-file",
        "--cache-strategy",
        "--concurrency",
    ],
    // ESLint only warns about ignored files, but Oxlint fails when they leave nothing to lint.
    flag_conversions: &[FlagConversion {
        source_flags: &["--no-warn-ignored"],
        target_flag: "--no-error-on-unmatched-pattern",
        dedup_flag: "--no-error-on-unmatched-pattern",
    }],
    // ESLint expands glob and brace patterns in positional file arguments;
    // Oxlint only walks directories and literal paths, so those arguments
    // are rewritten to the directories they select.
    positional_rewrites: Some(eslint_glob_paths),
};

/// Convert an ESLint glob file argument into path arguments Oxlint accepts.
///
/// ESLint expands globs and brace patterns (`"{src,apps}/**/*.ts"`), while
/// `vp lint` documents `[PATH]... Single file, single path or list of paths`.
/// Rewrite a pattern to its leading literal directories — `"{src,apps}/**/*.ts"`
/// becomes `src apps` — so the linted set keeps covering every file the glob
/// selected. Patterns without a literal prefix (`"**/*.ts"`, negations) return
/// `None` and stay in the script, where the migration report flags them for
/// review. Plain tokens also return `None` and are kept unchanged.
pub(crate) fn eslint_glob_paths(arg: &str) -> Option<Vec<String>> {
    let (quote, pattern) = split_quotes(arg);
    let paths = expand_glob_paths(pattern)?;
    Some(paths.iter().map(|path| quote_path(path, quote)).collect())
}

/// Split one pair of matching surrounding quotes, keeping the quote character
/// so rewrites can restore the user's quoting style. Escaped or mismatched
/// quotes keep the whole token.
fn split_quotes(arg: &str) -> (char, &str) {
    let Some(first) = arg.chars().next() else { return ('\0', arg) };
    if (first != '"' && first != '\'') || arg.len() < 2 || !arg.ends_with(first) {
        return ('\0', arg);
    }
    let inner = &arg[1..arg.len() - 1];
    if inner.contains(first) {
        return ('\0', arg);
    }
    (first, inner)
}

/// Expand a glob pattern to the directories it selects, or `None` when the
/// pattern has no literal prefix to select with.
fn expand_glob_paths(pattern: &str) -> Option<Vec<String>> {
    let is_glob_char = |c: char| matches!(c, '*' | '?' | '[' | '{');
    // A leading brace group expands when every alternative is a literal
    // segment (`{src,apps}/**/*.ts` and `{src,test}` both expand).
    if let Some(rest) = pattern.strip_prefix('{')
        && let Some((group, tail)) = rest.split_once('}')
    {
        if !tail.is_empty() && !tail.starts_with('/') {
            return None;
        }
        let mut paths = Vec::new();
        for alternative in group.split(',') {
            if alternative.is_empty()
                || alternative.starts_with('!')
                || alternative.contains(is_glob_char)
                || alternative.contains('}')
            {
                return None;
            }
            if tail.is_empty() {
                paths.push(alternative.to_owned());
            } else {
                paths.extend(expand_glob_paths(&format!("{alternative}{tail}"))?);
            }
        }
        return Some(paths);
    }

    if !pattern.contains(is_glob_char) {
        return None; // plain path: keep the token as-is
    }
    // Negated patterns exclude files; they have no directory to lint instead.
    if pattern.starts_with('!') {
        return None;
    }
    // Keep the literal directory prefix before the first glob segment and drop
    // the glob tail: `src/**/*.ts` and `src/*.ts` both become `src`.
    let mut prefix = String::new();
    for segment in pattern.split_inclusive('/') {
        if segment.contains(is_glob_char) || segment.contains('}') {
            break;
        }
        prefix.push_str(segment);
    }
    while prefix.ends_with('/') {
        prefix.pop();
    }
    (!prefix.is_empty()).then(|| vec![prefix])
}

/// Emit a rewritten path unquoted when the shell cannot reinterpret it, and
/// otherwise keep the argument's original quoting.
fn quote_path(path: &str, quote: char) -> String {
    let bare = path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '_' | '-' | '@' | '+'));
    if bare {
        return path.to_owned();
    }
    match quote {
        '"' | '\'' => format!("{quote}{path}{quote}"),
        _ => format!("'{path}'"),
    }
}

/// Rewrite a single script: rename `eslint` → `vp lint` and strip ESLint-only flags.
pub fn rewrite_eslint_script(script: &str) -> String {
    rewrite_script(script, &ESLINT_CONFIG)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rewrite_eslint_script() {
        // Basic rename: eslint → vp lint
        assert_eq!(rewrite_eslint_script("eslint ."), "vp lint .");
        assert_eq!(rewrite_eslint_script("eslint --fix ."), "vp lint --fix .");
        assert_eq!(rewrite_eslint_script("eslint"), "vp lint");

        // Flag stripping + rename combined
        assert_eq!(rewrite_eslint_script("eslint --fix --ext .ts,.tsx ."), "vp lint --fix .");
        assert_eq!(rewrite_eslint_script("eslint --ext .ts ."), "vp lint .");
        assert_eq!(rewrite_eslint_script("eslint --rulesdir ./rules --fix ."), "vp lint --fix .");
        assert_eq!(
            rewrite_eslint_script("eslint --parser @typescript-eslint/parser --fix ."),
            "vp lint --fix ."
        );
        assert_eq!(rewrite_eslint_script("eslint --output-file report.txt ."), "vp lint .");
        assert_eq!(rewrite_eslint_script("eslint --env browser --fix ."), "vp lint --fix .");

        // value flags: --flag=value form
        assert_eq!(rewrite_eslint_script("eslint --ext=.ts,.tsx ."), "vp lint .");

        // boolean flags
        assert_eq!(rewrite_eslint_script("eslint --cache --fix ."), "vp lint --fix .");
        assert_eq!(rewrite_eslint_script("eslint --no-eslintrc --fix ."), "vp lint --fix .");
        assert_eq!(rewrite_eslint_script("eslint --debug ."), "vp lint .");
        // Oxlint supports this flag with the same meaning, so it is kept
        assert_eq!(
            rewrite_eslint_script("eslint --no-error-on-unmatched-pattern --fix ."),
            "vp lint --no-error-on-unmatched-pattern --fix ."
        );
        // ignored-only file lists keep succeeding, as they did with ESLint
        assert_eq!(
            rewrite_eslint_script("eslint --max-warnings 0 --no-warn-ignored --fix"),
            "vp lint --max-warnings 0 --no-error-on-unmatched-pattern --fix"
        );
        assert_eq!(
            rewrite_eslint_script(
                "eslint --no-warn-ignored --no-error-on-unmatched-pattern --fix ."
            ),
            "vp lint --no-error-on-unmatched-pattern --fix ."
        );
        assert_eq!(rewrite_eslint_script("eslint --no-inline-config ."), "vp lint .");
        assert_eq!(rewrite_eslint_script("eslint --no-color --stats --fix ."), "vp lint --fix .");

        // Oxlint has no cache, so cache options go with --cache
        assert_eq!(
            rewrite_eslint_script(
                "eslint --cache --cache-location node_modules/.cache/eslint --cache-strategy content --fix ."
            ),
            "vp lint --fix ."
        );
        assert_eq!(rewrite_eslint_script("eslint -o report.txt ."), "vp lint .");

        // flags Oxlint accepts stay
        assert_eq!(
            rewrite_eslint_script("eslint --quiet --max-warnings 0 --ignore-pattern dist ."),
            "vp lint --quiet --max-warnings 0 --ignore-pattern dist ."
        );

        // multiple flags stripped at once
        assert_eq!(
            rewrite_eslint_script("eslint --fix --ext .ts,.tsx --cache ."),
            "vp lint --fix ."
        );

        // edge case: value flag at end with no value
        assert_eq!(rewrite_eslint_script("eslint --ext"), "vp lint");

        // ESLint globs are rewritten to the directories they select: Oxlint
        // walks directories and literal paths instead of expanding patterns.
        assert_eq!(
            rewrite_eslint_script("eslint \"{src,apps,libs,test}/**/*.ts\" --max-warnings=0"),
            "vp lint src apps libs test --max-warnings=0"
        );
        assert_eq!(
            rewrite_eslint_script("eslint \"{src,apps,libs,test}/**/*.ts\" --fix"),
            "vp lint src apps libs test --fix"
        );
        assert_eq!(rewrite_eslint_script("eslint \"src/**/*.ts\""), "vp lint src");
        assert_eq!(rewrite_eslint_script("eslint 'src/*.ts' --fix"), "vp lint src --fix");
        assert_eq!(rewrite_eslint_script("eslint src/**/*.ts"), "vp lint src");
        assert_eq!(rewrite_eslint_script("eslint \"{src,test}\""), "vp lint src test");
        assert_eq!(rewrite_eslint_script("eslint \"./src/**\""), "vp lint ./src");
        // patterns without a literal prefix stay for the report to flag
        assert_eq!(rewrite_eslint_script("eslint \"**/*.ts\""), "vp lint \"**/*.ts\"");
        assert_eq!(rewrite_eslint_script("eslint \"*.ts\""), "vp lint \"*.ts\"");
        assert_eq!(
            rewrite_eslint_script("eslint \"!dist/**\" \"src/**/*.ts\""),
            "vp lint \"!dist/**\" src"
        );
        // the value of an unknown flag is a pattern for that flag, not a path
        assert_eq!(
            rewrite_eslint_script("eslint --ignore-pattern \"dist/**\" \"src/**/*.ts\""),
            "vp lint --ignore-pattern \"dist/**\" src"
        );
        // known value flags keep consuming their value before the next path
        assert_eq!(rewrite_eslint_script("eslint --ext .ts \"src/**/*.ts\""), "vp lint src");
        // quoting that the shell could reinterpret is preserved
        assert_eq!(rewrite_eslint_script("eslint \"my dir/**\""), "vp lint \"my dir\"");

        // compound: only eslint segments rewritten, other commands untouched
        assert_eq!(
            rewrite_eslint_script("eslint --ext .ts . && vite build --debug"),
            "vp lint . && vite build --debug"
        );
        assert_eq!(
            rewrite_eslint_script("eslint --cache --fix . && other-tool --env production"),
            "vp lint --fix . && other-tool --env production"
        );
        assert_eq!(
            rewrite_eslint_script("some-tool --cache && eslint --ext .ts ."),
            "some-tool --cache && vp lint ."
        );
        assert_eq!(
            rewrite_eslint_script("eslint --ext .ts . && eslint --cache --fix src/"),
            "vp lint . && vp lint --fix src/"
        );
        assert_eq!(rewrite_eslint_script("eslint . && vite build"), "vp lint . && vite build");

        // non-eslint commands pass through unchanged (no-op returns original exactly)
        assert_eq!(rewrite_eslint_script("vp build"), "vp build");
        assert_eq!(rewrite_eslint_script("vp lint --cache --fix ."), "vp lint --cache --fix .");
        assert_eq!(rewrite_eslint_script("echo 'a |b'"), "echo 'a |b'");

        // pipe: only eslint segment rewritten, piped command untouched
        assert_eq!(
            rewrite_eslint_script("eslint --cache . | tee report.txt"),
            "vp lint . | tee report.txt"
        );

        // eslint with env var prefix
        assert_eq!(
            rewrite_eslint_script("NODE_ENV=test eslint --cache --ext .ts ."),
            "NODE_ENV=test vp lint ."
        );
    }

    #[test]
    fn test_rewrite_eslint_strips_flags_oxlint_rejects() {
        // Each value flag must also drop its value; a boolean flag must keep the next token.
        for flags in [
            "-o report.txt",
            "--cache-location .eslintcache",
            "--cache-file .eslintcache",
            "--cache-strategy content",
            "--concurrency 2",
            "--color",
            "--no-color",
            "--stats",
            "--exit-on-fatal-error",
            "--pass-on-unpruned-suppressions",
        ] {
            assert_eq!(
                rewrite_eslint_script(&format!("eslint {flags} --fix .")),
                "vp lint --fix .",
                "{flags}"
            );
        }

        // Stripping these would change what the script checks or fixes, so they stay and fail loudly.
        assert_eq!(
            rewrite_eslint_script("eslint -c eslint.ci.config.mjs src"),
            "vp lint -c eslint.ci.config.mjs src"
        );
        assert_eq!(
            rewrite_eslint_script("eslint --rule 'no-console: error' src"),
            "vp lint --rule 'no-console: error' src"
        );
        for flags in [
            "--no-config-lookup",
            "--global appRuntime",
            "--report-unused-inline-configs error",
            "--suppress-rule no-console",
            "--suppressions-location suppressions.json",
            "--flag v10_config_lookup_from_file",
        ] {
            assert_eq!(
                rewrite_eslint_script(&format!("eslint {flags} --fix src")),
                format!("vp lint {flags} --fix src"),
            );
        }
        assert_eq!(
            rewrite_eslint_script("eslint --fix --pass-on-no-patterns $FILES"),
            "vp lint --fix --pass-on-no-patterns $FILES"
        );
        assert_eq!(
            rewrite_eslint_script("eslint --fix --fix-type layout src"),
            "vp lint --fix --fix-type layout src"
        );
    }

    #[test]
    fn test_rewrite_eslint_compound_commands() {
        // subshell (brush-parser adds spaces inside parentheses)
        assert_eq!(rewrite_eslint_script("(eslint --cache .)"), "( vp lint . )");

        // brace group: must have ; before }
        assert_eq!(rewrite_eslint_script("{ eslint --cache .; }"), "{ vp lint .; }");

        // if clause: must have ; before fi
        assert_eq!(
            rewrite_eslint_script("if [ -f .eslintrc ]; then eslint --cache .; fi"),
            "if [ -f .eslintrc ]; then vp lint .; fi"
        );

        // while loop
        assert_eq!(
            rewrite_eslint_script("while true; do eslint .; done"),
            "while true; do vp lint .; done"
        );
    }

    #[test]
    fn test_rewrite_eslint_cross_env() {
        // cross-env with eslint
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test eslint --cache --ext .ts ."),
            "cross-env NODE_ENV=test vp lint ."
        );

        // cross-env with eslint and --fix
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test eslint --cache --fix ."),
            "cross-env NODE_ENV=test vp lint --fix ."
        );

        // cross-env without eslint — passes through unchanged
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test jest"),
            "cross-env NODE_ENV=test jest"
        );

        // multiple env vars before eslint
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test CI=true eslint --cache ."),
            "cross-env NODE_ENV=test CI=true vp lint ."
        );

        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test bunx --bun eslint --cache ."),
            "cross-env NODE_ENV=test bunx --bun vp lint ."
        );
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test echo -- bunx --bun eslint --cache ."),
            "cross-env NODE_ENV=test echo -- bunx --bun eslint --cache ."
        );
        assert_eq!(
            rewrite_eslint_script("cross-env-shell CI=true pnpm exec bunx --bun eslint ."),
            "cross-env-shell CI=true pnpm exec bunx --bun vp lint ."
        );

        // eslint passed as an argument to another command under cross-env stays untouched
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test vitest run eslint"),
            "cross-env NODE_ENV=test vitest run eslint"
        );
        assert_eq!(
            rewrite_eslint_script("cross-env NODE_ENV=test echo eslint --cache"),
            "cross-env NODE_ENV=test echo eslint --cache"
        );
    }

    #[test]
    fn test_rewrite_eslint_bunx() {
        assert_eq!(
            rewrite_eslint_script("bunx --bun eslint --cache --fix ."),
            "bunx --bun vp lint --fix ."
        );
        assert_eq!(
            rewrite_eslint_script("dotenv -e .env -- bunx --bun eslint --ext .ts ."),
            "dotenv -e .env -- bunx --bun vp lint ."
        );
        assert_eq!(
            rewrite_eslint_script("bunx --bun eslint-plugin-foo"),
            "bunx --bun eslint-plugin-foo"
        );
    }
}
