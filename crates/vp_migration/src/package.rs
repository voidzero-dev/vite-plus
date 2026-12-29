use ast_grep_config::RuleConfig;
use ast_grep_language::SupportLang;
use serde_json::{Map, Value};
use vp_error::Error;

use crate::{
    ast_grep,
    eslint::rewrite_eslint_script,
    prettier::rewrite_prettier_script,
    script_rewrite::{rewrite_bunx_commands, rewrite_pack_flags},
    vite_command::{move_vite_command, rewrite_launched_vite},
};

// Marker to replace "cross-env " before ast-grep processing
// Using a fake env var assignment that won't match our rules
const CROSS_ENV_MARKER: &str = "__CROSS_ENV__=1 ";
const CROSS_ENV_REPLACEMENT: &str = "cross-env ";

/// rewrite a single script command string using rules
fn rewrite_script(script: &str, rules: &[RuleConfig<SupportLang>]) -> String {
    // Only handle cross-env replacement if it's present in the script
    let has_cross_env = script.contains(CROSS_ENV_REPLACEMENT);

    // Step 1: Replace "cross-env " with marker so ast-grep can see the actual commands
    let preprocessed = if has_cross_env {
        script.replace(CROSS_ENV_REPLACEMENT, CROSS_ENV_MARKER)
    } else {
        script.to_string()
    };

    // Step 2: Rewrite commands behind bunx only when their inner command
    // matches an active rule, then process ordinary commands.
    let rewrites_vite = rules.iter().any(|rule| rule.id == "replace-vite-subcommand");
    let apply_rules = |script: &str| {
        if rewrites_vite {
            ast_grep::apply_loaded_rules(&move_vite_command(script), rules)
        } else {
            ast_grep::apply_loaded_rules(script, rules)
        }
    };
    let rewritten_bunx = rewrite_bunx_commands(&preprocessed, apply_rules);
    let result = rewrite_pack_flags(&apply_rules(&rewritten_bunx));

    // Step 3: Replace cross-env marker back with "cross-env " (only if we replaced it)

    if has_cross_env { result.replace(CROSS_ENV_MARKER, CROSS_ENV_REPLACEMENT) } else { result }
}

/// Transform all script strings in a JSON object using the provided function.
/// Handles both string values and arrays of strings (lint-staged format).
/// Returns the updated JSON if any scripts were modified, or None if unchanged.
fn transform_scripts_json(
    scripts_json: &str,
    mut transform_fn: impl FnMut(&str) -> String,
) -> Result<Option<String>, Error> {
    let mut scripts: Map<String, Value> = serde_json::from_str(scripts_json)?;
    let mut updated = false;

    for value in scripts.values_mut() {
        if value.is_array() {
            // lint-staged scripts can be an array of strings
            // https://github.com/lint-staged/lint-staged?tab=readme-ov-file#packagejson-example
            if let Some(sub_scripts) = value.as_array_mut() {
                for sub_script in sub_scripts.iter_mut() {
                    if sub_script.is_string()
                        && let Some(raw_script) = sub_script.as_str()
                    {
                        let new_script = transform_fn(raw_script);
                        if new_script != raw_script {
                            updated = true;
                            *sub_script = Value::String(new_script);
                        }
                    }
                }
            }
        } else if value.is_string()
            && let Some(raw_script) = value.as_str()
        {
            let new_script = transform_fn(raw_script);
            if new_script != raw_script {
                updated = true;
                *value = Value::String(new_script);
            }
        }
    }

    if updated {
        let new_content = serde_json::to_string_pretty(&scripts)?;
        Ok(Some(new_content))
    } else {
        Ok(None)
    }
}

/// Rewrite `ESLint` scripts in JSON content: rename `eslint` → `vp lint` and strip ESLint-only flags.
///
/// Uses brush-parser to parse shell commands, so it correctly handles env var prefixes,
/// compound commands (`&&`, `||`, `|`), and quoted arguments.
///
/// `appends_files`: the scripts are lint-staged rules, which always get file names.
pub fn rewrite_eslint(scripts_json: &str, appends_files: bool) -> Result<Option<String>, Error> {
    transform_scripts_json(scripts_json, |script| rewrite_eslint_script(script, appends_files))
}

/// Rewrite Prettier scripts in JSON content: rename `prettier` → `vp fmt` and strip Prettier-only flags.
///
/// Uses brush-parser to parse shell commands, so it correctly handles env var prefixes,
/// compound commands (`&&`, `||`, `|`), and quoted arguments.
///
/// `appends_files`: the scripts are lint-staged rules, which always get file names.
pub fn rewrite_prettier(scripts_json: &str, appends_files: bool) -> Result<Option<String>, Error> {
    transform_scripts_json(scripts_json, |script| rewrite_prettier_script(script, appends_files))
}

/// rewrite scripts json content using rules from `rules_yaml`, for a lint-staged config or a part
/// of the scripts of a `package.json`; `rewrite_package_scripts` takes all of them
pub fn rewrite_scripts(scripts_json: &str, rules_yaml: &str) -> Result<Option<String>, Error> {
    let rules = ast_grep::load_rules(rules_yaml)?;
    transform_scripts_json(scripts_json, |raw_script| rewrite_script(raw_script, &rules))
}

/// Rewrite all `scripts` of a `package.json` like `rewrite_scripts`, and also `vite` where `pnpm`
/// or `yarn` starts it. `pnpm vite`, `yarn vite` and `yarn run vite` stay if a script named `vite`
/// (other than `"vite": "vite"`), `previte`, `postvite` or `vp` would run before or after the
/// rewrite, so this needs all scripts at once. Values that are not strings stay too.
pub fn rewrite_package_scripts(
    scripts_json: &str,
    rules_yaml: &str,
) -> Result<Option<String>, Error> {
    let rules = ast_grep::load_rules(rules_yaml)?;
    let mut scripts: Map<String, Value> = serde_json::from_str(scripts_json)?;
    // `"vite": "vite"` runs Vite too.
    let has_vite_script = scripts.get("vite").is_some_and(|script| script != "vite");
    // `pnpm vp` would run a script named `vp`, and neither `previte` nor `postvite`.
    let keep_short_forms = has_vite_script
        || ["previte", "postvite", "vp"].iter().any(|name| scripts.contains_key(*name));
    let mut updated = false;
    for (name, script) in &mut scripts {
        let Value::String(script) = script else { continue };
        // `pnpm vite build` adds `build` to `"vite": "pnpm exec vite"`, so don't add `dev` there.
        let launched = if has_vite_script && name == "vite" {
            script.clone()
        } else {
            rewrite_launched_vite(script, keep_short_forms, |vite| rewrite_script(vite, &rules))
        };
        let new_script = rewrite_script(&launched, &rules);
        if new_script != *script {
            updated = true;
            *script = new_script;
        }
    }
    Ok(if updated { Some(serde_json::to_string_pretty(&scripts)?) } else { None })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn assert_bash_syntax(script: &str) {
        #[cfg(unix)]
        {
            let output = std::process::Command::new("bash")
                .args(["-n", "-c", script])
                .output()
                .expect("bash is required to check migrated script syntax");
            assert!(
                output.status.success(),
                "invalid Bash script: {script}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        #[cfg(not(unix))]
        let _ = script;
    }

    fn assert_conditional_redirects(
        rewrite: impl Fn(&str) -> Result<Option<String>, vp_error::Error>,
        command: &str,
        replacement: &str,
    ) {
        for (input, expected) in [
            ("[[ -d src ]] 2>/dev/null && COMMAND", "[[ -d src ]] 2> /dev/null && REPLACEMENT"),
            (
                "[[ -d src ]] 2>/dev/null 1>&2 && COMMAND",
                "[[ -d src ]] 2> /dev/null 1>& 2 && REPLACEMENT",
            ),
            ("[[ -d src ]] >/dev/null && COMMAND", "[[ -d src ]] > /dev/null && REPLACEMENT"),
            (
                "if [[ -d src ]] 2>/dev/null; then COMMAND; fi",
                "if [[ -d src ]] 2> /dev/null; then REPLACEMENT; fi",
            ),
            (
                "([[ -d src ]] 2>/dev/null && COMMAND)",
                "( [[ -d src ]] 2> /dev/null && REPLACEMENT )",
            ),
            (
                "[[ -d src ]] 2>/dev/null && bunx COMMAND",
                "[[ -d src ]] 2> /dev/null && bunx REPLACEMENT",
            ),
            (
                "echo '[[ -d src ]]2>/dev/null' && [[ -d src ]] 2>/dev/null && COMMAND",
                "echo '[[ -d src ]]2>/dev/null' && [[ -d src ]] 2> /dev/null && REPLACEMENT",
            ),
            (
                "[[ -n ']]2>' ]] 2>/dev/null && COMMAND",
                "[[ -n ']]2>' ]] 2> /dev/null && REPLACEMENT",
            ),
            ("echo \"literal ]]2>\" && COMMAND", "echo \"literal ]]2>\" && REPLACEMENT"),
        ] {
            let input = input.replace("COMMAND", command);
            let expected = expected.replace("REPLACEMENT", replacement);
            assert_bash_syntax(&input);
            let scripts = serde_json::json!({ "check": input }).to_string();
            let rewritten = rewrite(&scripts).unwrap().expect("script should be migrated");
            let value: Value = serde_json::from_str(&rewritten).unwrap();
            let actual = value["check"].as_str().unwrap();
            assert_eq!(actual, expected, "input: {input}");
            assert_bash_syntax(actual);
            assert!(rewrite(&rewritten).unwrap().is_none(), "migration should be idempotent");
        }

        let unchanged =
            serde_json::json!({ "check": "[[ -d src ]] 2>/dev/null && echo  unchanged" })
                .to_string();
        assert!(rewrite(&unchanged).unwrap().is_none());
    }

    #[test]
    fn eslint_preserves_conditional_redirects() {
        assert_conditional_redirects(
            |scripts| crate::rewrite_eslint(scripts, false),
            "eslint --cache .",
            "vp lint .",
        );
    }

    #[test]
    fn prettier_preserves_conditional_redirects() {
        assert_conditional_redirects(
            |scripts| crate::rewrite_prettier(scripts, false),
            "prettier --write .",
            "vp fmt .",
        );
    }

    #[test]
    fn pack_preserves_conditional_redirects() {
        assert_conditional_redirects(
            |scripts| {
                crate::rewrite_scripts(
                    scripts,
                    include_str!("../../../packages/cli/rules/vite-tools.yml"),
                )
            },
            "vp pack --public-dir public",
            "vp pack --copy public",
        );
    }

    #[test]
    fn migrate_pack_copy_flag() {
        let rules =
            ast_grep::load_rules(include_str!("../../../packages/cli/rules/vite-tools.yml"))
                .unwrap();
        for (input, expected) in [
            ("tsdown --public-dir public", "vp pack --copy public"),
            ("vp pack --public-dir=public", "vp pack --copy=public"),
            (
                "MODE=prod vp pack --public-dir 'public files'",
                "MODE=prod vp pack --copy 'public files'",
            ),
            (
                "cross-env MODE=prod tsdown --public-dir public",
                "cross-env MODE=prod vp pack --copy public",
            ),
            ("bunx tsdown --public-dir public", "bunx vp pack --copy public"),
            (
                "vp pack --public-dir one && vp pack --public-dir two",
                "vp pack --copy one && vp pack --copy two",
            ),
            ("vp build --public-dir public", "vp build --public-dir public"),
            ("echo --public-dir public", "echo --public-dir public"),
            ("vp pack -- --public-dir public", "vp pack -- --public-dir public"),
        ] {
            let actual = rewrite_script(input, &rules);
            assert_eq!(actual, expected);
            assert_eq!(rewrite_script(&actual, &rules), actual);
        }
    }

    #[test]
    fn name_the_workspace_root_for_vite() {
        let rules = ast_grep::load_rules(concat!(
            include_str!("../../../packages/cli/rules/vite-workspace-root.yml"),
            include_str!("../../../packages/cli/rules/vite-tools.yml"),
        ))
        .unwrap();
        for (input, expected) in [
            ("vite", "vp -C . dev"),
            ("vite dev", "vp -C . dev"),
            ("vite serve", "vp -C . dev"),
            ("vite build", "vp -C . build"),
            ("vite preview", "vp -C . preview"),
            ("vite build --", "vp -C . build --"),
            ("tsc && vite build 2>&1 | tee log", "tsc && vp -C . build 2>&1 | tee log"),
            ("vite build && vite preview", "vp -C . build && vp -C . preview"),
            ("NODE_ENV=a vite build", "NODE_ENV=a vp -C . build"),
            ("cross-env NODE_ENV=a vite build", "cross-env NODE_ENV=a vp -C . build"),
            ("bunx --bun vite build", "bunx --bun vp -C . build"),
            // These can be empty.
            ("vite build $ARGS $(cat a)", "vp -C . build $ARGS $(cat a)"),
            ("vite build -- \"$@\"", "vp -C . build -- \"$@\""),
            // The variable can hold the subcommand.
            ("vite $COMMAND", "vp $COMMAND"),
            // Vite+ picks no package for a command with arguments.
            ("vite --port 3000", "vp dev --port 3000"),
            ("vite --port $PORT", "vp dev --port $PORT"),
            ("vite .", "vp dev ."),
            ("vite serve --host", "vp dev --host"),
            ("vite build --ssr", "vp build --ssr"),
            ("vite --mode vite build", "vp build --mode vite"),
            ("vite build -- --ssr", "vp build -- --ssr"),
            ("vite build \"$DIR\"", "vp build \"$DIR\""),
            // `cd` selects the package.
            ("cd apps/web && vite", "cd apps/web && vp dev"),
            ("cd ./web; vite build 2>&1 | tee log", "cd ./web; vp build 2>&1 | tee log"),
            ("(cd web && vite build)", "(cd web && vp build)"),
            ("cd web && tsc && cd .. && vite build", "cd web && tsc && cd .. && vp -C . build"),
            ("(cd web && tsc) && vite build", "(cd web && tsc) && vp -C . build"),
            ("cd web && node api.js & vite", "cd web && node api.js & vp -C . dev"),
            // An existing `vp` command may be meant to pick a package.
            ("vp build && vite build", "vp build && vp -C . build"),
            ("vite optimize", "vp optimize"),
            ("vite --version", "vp --version"),
            ("vitest", "vp test"),
            ("echo vite", "echo vite"),
        ] {
            let actual = rewrite_script(input, &rules);
            assert_eq!(actual, expected, "{input}");
            assert_eq!(rewrite_script(&actual, &rules), actual);
        }
    }

    #[test]
    fn migrate_vite_root_and_serve() {
        let rules =
            ast_grep::load_rules(include_str!("../../../packages/cli/rules/vite-tools.yml"))
                .unwrap();
        for (input, expected) in [
            // `vite [root]`: a path is the project root, not a subcommand
            ("vite .", "vp dev ."),
            ("vite ./site --open", "vp dev ./site --open"),
            ("vite ../shared --port 3000", "vp dev ../shared --port 3000"),
            ("vite src/app", "vp dev src/app"),
            ("vite /srv/app", "vp dev /srv/app"),
            ("FOO=bar vite ./site", "FOO=bar vp dev ./site"),
            // `vite serve` is Vite's alias of `vite dev`
            ("vite serve", "vp dev"),
            ("vite serve --port 3000", "vp dev --port 3000"),
            ("vite serve ./site", "vp dev ./site"),
            ("NODE_ENV=development vite serve", "NODE_ENV=development vp dev"),
            ("vite build && vite serve", "vp build && vp dev"),
            // unchanged behavior
            ("vite", "vp dev"),
            ("vite --port 3000", "vp dev --port 3000"),
            ("vite build", "vp build"),
            ("vite build ./site", "vp build ./site"),
            ("vite preview --port 4173", "vp preview --port 4173"),
            ("vite test", "vp test"),
            ("vite --version", "vp --version"),
            ("vite build && serve dist", "vp build && serve dist"),
            ("npx vite serve", "npx vite serve"),
            // Vite also accepts the command after its options
            ("vite --mode production build", "vp build --mode production"),
            (
                "vue-tsc && NODE_ENV=x vite -c \"my config.ts\" --emptyOutDir build --outDir out && serve",
                "vue-tsc && NODE_ENV=x vp build -c \"my config.ts\" --emptyOutDir --outDir out && serve",
            ),
            ("vite --base=/app/ -m=x 'build' ./site", "vp build --base=/app/ -m=x ./site"),
            (
                "vite --base \"/my app/\" --mode $(node mode.js) build",
                "vp build --base \"/my app/\" --mode $(node mode.js)",
            ),
            ("vite --port 4173 preview", "vp preview --port 4173"),
            ("vite --host --port 3000 serve", "vp dev --host --port 3000"),
            ("vite --force dev", "vp dev --force"),
            ("vite --watch build dev", "vp build --watch dev"),
            ("vite --watch true --mode 0 build>log", "vp build --watch true --mode 0 >log"),
            ("vite --mode x build; vite --mode y build", "vp build --mode x; vp build --mode y"),
            ("vite --mode x \\\n  build", "vp build --mode x \\\n "),
            ("vite >log build", "vp build >log"),
            ("vite --base= --clearScreen=false build", "vp build --base= --clearScreen=false"),
            ("vite --bypassLock build", "vp build --bypassLock"),
            ("vite -m=测试 --version build", "vp build -m=测试 --version"),
            ("cross-env A=1 vite --mode x build", "cross-env A=1 vp build --mode x"),
            ("bunx --bun vite --mode x build", "bunx --bun vp build --mode x"),
            // Here `build` is the value of an option, a folder, or another command's argument
            ("vite --mode build", "vp dev --mode build"),
            ("vite --mode x --open build", "vp dev --mode x --open build"),
            ("vite --strictPort build", "vp dev --strictPort build"),
            ("vite --mode x ./build", "vp dev --mode x ./build"),
            ("vite --mode x ./site build", "vp dev --mode x ./site build"),
            ("vite --mode x -- build", "vp dev --mode x -- build"),
            ("vite --mode x '\"build\"'", "vp dev --mode x '\"build\"'"),
            ("vite -m=w false build", "vp dev -m=w false build"),
            ("vite --mode= build", "vp dev --mode= build"),
            ("vite --base='' build", "vp dev --base='' build"),
            ("vite --clearScreen=0 build", "vp dev --clearScreen=0 build"),
            ("vite --strictPort=preview build", "vp dev --strictPort=preview build"),
            ("vite --mode x optimize", "vp dev --mode x optimize"),
            ("vite --port $(node port.js preview 1)", "vp dev --port $(node port.js preview 1)"),
            ("echo vite --mode x build", "echo vite --mode x build"),
        ] {
            let actual = rewrite_script(input, &rules);
            assert_eq!(actual, expected, "{input}");
            assert_eq!(rewrite_script(&actual, &rules), actual, "{input} (idempotent)");
        }
    }

    const RULES_YAML: &str = r#"
# vite serve => vp dev (`serve` is Vite's alias of `dev`; vp has no `serve` command)
---
id: replace-vite-serve
language: bash
rule:
  kind: word
  regex: '^serve$'
  follows:
    kind: command_name
    regex: '^vite$'
fix: dev

# vite --version / vite -v => vp --version / vp -v (global flags, not dev-specific)
---
id: replace-vite-version
language: bash
rule:
  kind: command_name
  regex: '^vite$'
  inside:
    kind: command
    regex: 'vite\s+(-v|--version)'
fix: vp

# vite => vp dev (handles all cases: with/without env var prefix and flag args)
# Match command_name to preserve env var prefix and arguments
# Excludes subcommands like "vite build", "vite test", etc.
---
id: replace-vite
language: bash
rule:
  kind: command_name
  regex: '^vite$'
  inside:
    kind: command
    not:
      # ignore subcommands like build, test, etc. A first argument that is a path
      # (`.`, `./site`, `src/app`) is Vite's `[root]`, so it stays on `vp dev`.
      regex: 'vite\s+[^-./~\s][^\s/]*(\s|$)'
fix: vp dev

# vite <subcommand> => vp <subcommand> (handles vite build, vite test, vite dev, etc.)
# Match command_name when followed by a subcommand, replace only the command name
---
id: replace-vite-subcommand
language: bash
rule:
  kind: command_name
  regex: '^vite$'
  inside:
    kind: command
    regex: 'vite\s+[^-./~\s][^\s/]*(\s|$)'
fix: vp

# oxlint => vp lint (handles all cases: with/without env var prefix and args)
# Match command_name to preserve env var prefix and arguments
---
id: replace-oxlint
language: bash
rule:
  kind: command_name
  regex: '^oxlint$'
fix: vp lint

# oxfmt => vp fmt
---
id: replace-oxfmt
language: bash
rule:
  kind: command_name
  regex: '^oxfmt$'
fix: vp fmt

# vitest => vp test
---
id: replace-vitest
language: bash
rule:
  kind: command_name
  regex: '^vitest$'
fix: vp test

# lint-staged => vp staged
---
id: replace-lint-staged
language: bash
rule:
  kind: command_name
  regex: '^lint-staged$'
fix: vp staged

# tsdown => vp pack
---
id: replace-tsdown
language: bash
rule:
  kind: command_name
  regex: '^tsdown$'
fix: vp pack
    "#;

    #[test]
    fn test_rewrite_script() {
        let rules = ast_grep::load_rules(RULES_YAML).unwrap();
        // vp commands should not be rewritten
        assert_eq!(rewrite_script("vp dev", &rules), "vp dev");
        assert_eq!(rewrite_script("vp build", &rules), "vp build");
        assert_eq!(rewrite_script("vp test", &rules), "vp test");
        assert_eq!(rewrite_script("vp lint", &rules), "vp lint");
        assert_eq!(rewrite_script("vp fmt", &rules), "vp fmt");
        assert_eq!(rewrite_script("vp pack", &rules), "vp pack");
        assert_eq!(rewrite_script("vp dev --port 3000", &rules), "vp dev --port 3000");
        // vite version flags (global, not dev-specific)
        assert_eq!(rewrite_script("vite --version", &rules), "vp --version");
        assert_eq!(rewrite_script("vite -v", &rules), "vp -v");
        // vite commands
        assert_eq!(rewrite_script("vite", &rules), "vp dev");
        assert_eq!(rewrite_script("vite dev", &rules), "vp dev");
        assert_eq!(rewrite_script("vite i", &rules), "vp i");
        assert_eq!(rewrite_script("vite install", &rules), "vp install");
        assert_eq!(rewrite_script("vite test", &rules), "vp test");
        assert_eq!(rewrite_script("vite lint", &rules), "vp lint");
        assert_eq!(rewrite_script("vite fmt", &rules), "vp fmt");
        assert_eq!(rewrite_script("vite pack", &rules), "vp pack");
        assert_eq!(rewrite_script("vite preview", &rules), "vp preview");
        assert_eq!(rewrite_script("vite optimize", &rules), "vp optimize");
        assert_eq!(rewrite_script("vite build -r", &rules), "vp build -r");
        assert_eq!(rewrite_script("vite --port 3000", &rules), "vp dev --port 3000");
        assert_eq!(
            rewrite_script("vite --port 3000 --host 0.0.0.0 --open", &rules),
            "vp dev --port 3000 --host 0.0.0.0 --open"
        );
        assert_eq!(
            rewrite_script("vite --port 3000 || vite --port 3001", &rules),
            "vp dev --port 3000 || vp dev --port 3001"
        );
        assert_eq!(
            rewrite_script("npm run lint && vite --port 3000", &rules),
            "npm run lint && vp dev --port 3000"
        );
        assert_eq!(
            rewrite_script("vite --port 3000 && npm run lint", &rules),
            "vp dev --port 3000 && npm run lint"
        );
        assert_eq!(
            rewrite_script("vite && tsc --check && vite run -r build", &rules),
            "vp dev && tsc --check && vp run -r build"
        );
        assert_eq!(
            rewrite_script("vite && tsc --check && vite run test", &rules),
            "vp dev && tsc --check && vp run test"
        );
        assert_eq!(
            rewrite_script("vite && tsc --check && vite test", &rules),
            "vp dev && tsc --check && vp test"
        );
        assert_eq!(
            rewrite_script("prettier --write src/** vite", &rules),
            "prettier --write src/** vite"
        );
        // complex examples
        assert_eq!(
            rewrite_script("if [ -f file.txt ]; then vite; fi", &rules),
            "if [ -f file.txt ]; then vp dev; fi"
        );
        assert_eq!(
            rewrite_script("if [ -f file.txt ]; then vite --port 3000; fi", &rules),
            "if [ -f file.txt ]; then vp dev --port 3000; fi"
        );
        assert_eq!(
            rewrite_script("if [ -f file.txt ]; then vite --port 3000 && npm run lint; fi", &rules,),
            "if [ -f file.txt ]; then vp dev --port 3000 && npm run lint; fi"
        );
        assert_eq!(
            rewrite_script(
                "if [ -f file.txt ]; then vite dev --port 3000 && npm run lint; fi",
                &rules,
            ),
            "if [ -f file.txt ]; then vp dev --port 3000 && npm run lint; fi"
        );
        // env variable commands
        assert_eq!(
            rewrite_script("NODE_ENV=test VITE_CJS_IGNORE_WARNING=true vite", &rules),
            "NODE_ENV=test VITE_CJS_IGNORE_WARNING=true vp dev"
        );
        assert_eq!(
            rewrite_script("FOO=bar vite --port 3000", &rules),
            "FOO=bar vp dev --port 3000"
        );
        // env variable with oxlint commands
        assert_eq!(rewrite_script("DEBUG=1 oxlint", &rules), "DEBUG=1 vp lint");
        assert_eq!(
            rewrite_script("NODE_ENV=test oxlint --type-aware", &rules),
            "NODE_ENV=test vp lint --type-aware"
        );
        // bunx and its --bun flag are preserved so the user's runtime choice survives
        assert_eq!(rewrite_script("bunx --bun vite build", &rules), "bunx --bun vp build");
        assert_eq!(rewrite_script("bunx --bun vite preview", &rules), "bunx --bun vp preview");
        assert_eq!(rewrite_script("bunx --bun vitest run", &rules), "bunx --bun vp test run");
        assert_eq!(
            rewrite_script("bunx --bun oxlint --type-aware", &rules),
            "bunx --bun vp lint --type-aware"
        );
        assert_eq!(
            rewrite_script("bunx --bun oxfmt --check .", &rules),
            "bunx --bun vp fmt --check ."
        );
        assert_eq!(
            rewrite_script("bunx --bun tsdown --watch", &rules),
            "bunx --bun vp pack --watch"
        );
        assert_eq!(rewrite_script("bunx --bun lint-staged", &rules), "bunx --bun vp staged");
        assert_eq!(
            rewrite_script("NODE_ENV=development portless --tailscale run bunx --bun vite", &rules,),
            "NODE_ENV=development portless --tailscale run bunx --bun vp dev"
        );
        assert_eq!(
            rewrite_script("dotenv -e .env.test -- bunx --bun vitest run", &rules),
            "dotenv -e .env.test -- bunx --bun vp test run"
        );
        // unrelated executor calls and non-launcher arguments stay unchanged
        assert_eq!(
            rewrite_script("bunx --bun playwright test", &rules),
            "bunx --bun playwright test"
        );
        assert_eq!(rewrite_script("bunx --bun jest", &rules), "bunx --bun jest");
        assert_eq!(rewrite_script("bunx --bun vp build", &rules), "bunx --bun vp build");
        assert_eq!(
            rewrite_script("echo bunx --bun vite build", &rules),
            "echo bunx --bun vite build"
        );
        assert_eq!(rewrite_script("npx vite build", &rules), "npx vite build");
        assert_eq!(rewrite_script("bun x vite build", &rules), "bun x vite build");
        // oxlint commands
        assert_eq!(rewrite_script("oxlint", &rules), "vp lint");
        assert_eq!(rewrite_script("oxlint --type-aware", &rules), "vp lint --type-aware");
        assert_eq!(
            rewrite_script("oxlint --type-aware --config .oxlintrc", &rules),
            "vp lint --type-aware --config .oxlintrc"
        );
        assert_eq!(rewrite_script("oxlint && vite dev", &rules), "vp lint && vp dev");
        assert_eq!(
            rewrite_script("npm run type-check && oxlint --type-aware", &rules),
            "npm run type-check && vp lint --type-aware"
        );
        // npx/pnpx/bunx eslint wrappers remain unchanged (no preprocessing)
        assert_eq!(rewrite_script("npx eslint .", &rules), "npx eslint .");
        assert_eq!(rewrite_script("npx eslint --fix .", &rules), "npx eslint --fix .");
        assert_eq!(rewrite_script("pnpx eslint .", &rules), "pnpx eslint .");
        assert_eq!(rewrite_script("bunx eslint .", &rules), "bunx eslint .");
        assert_eq!(rewrite_script("pnpm exec eslint --fix .", &rules), "pnpm exec eslint --fix .");
        assert_eq!(rewrite_script("yarn exec eslint --fix .", &rules), "yarn exec eslint --fix .");
        // npx with non-eslint tools should NOT be affected
        assert_eq!(rewrite_script("npx prettier .", &rules), "npx prettier .");
        // npx eslint-plugin-foo should NOT match
        assert_eq!(rewrite_script("npx eslint-plugin-foo", &rules), "npx eslint-plugin-foo");
        // husky commands should NOT be rewritten by vite-tools rules
        // (husky rule is in separate vite-prepare.yml, applied only to scripts.prepare)
        assert_eq!(rewrite_script("husky", &rules), "husky");
        assert_eq!(rewrite_script("husky install", &rules), "husky install");
        assert_eq!(rewrite_script("husky || true", &rules), "husky || true");
    }

    #[test]
    fn test_rewrite_package_json_scripts_success() {
        let package_json_scripts = r#"
{
    "dev": "vite"
}
        "#;
        let updated = rewrite_scripts(package_json_scripts, &RULES_YAML)
            .expect("failed to rewrite package.json scripts");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "dev": "vp dev"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_package_json_scripts_with_env_variable_success() {
        let package_json_scripts = r#"
{
  "dev:cjs": "VITE_CJS_IGNORE_WARNING=true vite",
  "lint": "VITE_CJS_IGNORE_WARNING=true FOO=bar oxlint --fix"
}
        "#;
        let updated = rewrite_scripts(package_json_scripts, &RULES_YAML)
            .expect("failed to rewrite package.json scripts");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "dev:cjs": "VITE_CJS_IGNORE_WARNING=true vp dev",
  "lint": "VITE_CJS_IGNORE_WARNING=true FOO=bar vp lint --fix"
}
        "#
            .trim()
        );
    }

    #[test]
    fn rewrite_vite_behind_pnpm_and_yarn() {
        for (before, after) in [
            ("pnpm vite", "pnpm vp dev"),
            ("pnpm vite build --mode production", "pnpm vp build --mode production"),
            ("pnpm exec vite --port 3000", "pnpm exec vp dev --port 3000"),
            ("pnpm exec -- vite preview", "pnpm exec -- vp preview"),
            ("pnpm --filter app exec vite", "pnpm --filter app exec vp dev"),
            ("pnpm -rs exec vite build", "pnpm -rs exec vp build"),
            (
                "pnpm -r --filter='./apps/*' exec vite build",
                "pnpm -r --filter='./apps/*' exec vp build",
            ),
            ("DEBUG=vite:* pnpm vite build", "DEBUG=vite:* pnpm vp build"),
            ("yarn vite build", "yarn vp build"),
            ("yarn run vite build", "yarn run vp build"),
            ("eslint . && pnpm vite build", "eslint . && pnpm vp build"),
            (
                "echo 'a |b' && pnpm vite build && cd dist",
                "echo 'a |b' && pnpm vp build && cd dist",
            ),
            (
                "cross-env NODE_ENV=production pnpm exec vite build",
                "cross-env NODE_ENV=production pnpm exec vp build",
            ),
            ("cross-env 'A=b c' pnpm vite build", "cross-env 'A=b c' pnpm vp build"),
            (
                "echo cd && pnpm --filter source exec vite build",
                "echo cd && pnpm --filter source exec vp build",
            ),
        ] {
            let scripts = json!({ "build": before }).to_string();
            let updated = rewrite_package_scripts(&scripts, &RULES_YAML).unwrap().unwrap();
            assert_eq!(serde_json::from_str::<Value>(&updated).unwrap(), json!({ "build": after }));
            assert_eq!(rewrite_package_scripts(&updated, &RULES_YAML).unwrap(), None, "{after}");
        }
        for script in [
            "pnpm run vite build",
            "pnpm --filter app vite build",
            "pnpm --filter exec vite build",
            "pnpm --reporter exec vite build",
            "pnpm -C ../app exec vite build",
            "pnpm --dir=../app exec vite build",
            "pnpm run check -- pnpm vite build",
            "cd frontend && yarn install && yarn vite build",
            "\"cd\" frontend && pnpm exec vite build",
            "(cd frontend && pnpm exec vite build)",
            ". ./enter.sh && pnpm exec vite build",
            "A=b command . ./enter.sh && pnpm exec vite build",
            "time A=b cd frontend && pnpm exec vite build",
            "eval 'cd frontend' && pnpm exec vite build",
            "yarn vite -- build",
            "yarn vite --mode production -- build",
            "pnpm -w exec vite build",
            "pnpm --filter $APP exec vite build",
            "pnpm --filter ./apps/* exec vite build",
            "pnpm --filter './apps/'* exec vite build",
            "pnpm --filter {a,b} exec vite build",
            "./print=argv pnpm exec vite build",
            "'A=b' pnpm exec vite build",
            "1=2 pnpm exec vite build",
            "=1 pnpm exec vite build",
            "cross-env ./[a=1] pnpm exec vite build",
            "pnpm vite build | tee build.log",
            "echo 'a |b' && pnpm vite build # comment",
            "pnpm add vite",
            "pnpm exec vitest run",
            "pnpm exec eslint .",
            "yarn workspace app vite build",
            "yarn exec vite build",
            "npx vite build",
            "npm exec vite build",
            "echo pnpm vite build",
        ] {
            let scripts = json!({ "build": script }).to_string();
            assert_eq!(rewrite_package_scripts(&scripts, &RULES_YAML).unwrap(), None, "{script}");
        }
    }

    #[test]
    fn keep_package_manager_commands_that_run_a_vite_script() {
        let scripts = json!({
            "vite": "node vite.mjs",
            "a": "pnpm vite build",
            "b": "yarn vite build",
            "c": "yarn run vite build",
            "d": "pnpm exec vite build",
        });
        let updated = rewrite_package_scripts(&scripts.to_string(), &RULES_YAML).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({
                "vite": "node vite.mjs",
                "a": "pnpm vite build",
                "b": "yarn vite build",
                "c": "yarn run vite build",
                "d": "pnpm exec vp build",
            })
        );

        for name in ["previte", "postvite", "vp"] {
            let scripts = json!({ name: "node script.mjs", "build": "pnpm vite build" });
            let updated = rewrite_package_scripts(&scripts.to_string(), &RULES_YAML).unwrap();
            assert_eq!(updated, None, "{name}");
        }

        // `pnpm vite build` passes `build` to the script.
        let open = "pnpm exec vite --open";
        let scripts = json!({ "vite": open, "open": open, "build": "pnpm vite build" });
        let updated = rewrite_package_scripts(&scripts.to_string(), &RULES_YAML).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({ "vite": open, "open": "pnpm exec vp dev --open", "build": "pnpm vite build" })
        );

        let scripts = json!({ "vite": "vite", "build": "pnpm vite build" });
        let updated = rewrite_package_scripts(&scripts.to_string(), &RULES_YAML).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&updated).unwrap(),
            json!({ "vite": "vp dev", "build": "pnpm vp build" })
        );
    }

    #[test]
    fn test_rewrite_package_json_scripts_using_cross_env() {
        let package_json_scripts = r#"
{
  "dev:cjs": "cross-env VITE_CJS_IGNORE_WARNING=true vite && cross-env FOO=bar vitest run",
  "lint": "cross-env VITE_CJS_IGNORE_WARNING=true FOO=bar oxlint --fix",
  "test": "vite build && cross-env FOO=bar vitest run && echo ' cross-env test done ' || echo ' cross-env test failed '"
}
        "#;
        let updated = rewrite_scripts(package_json_scripts, &RULES_YAML)
            .expect("failed to rewrite package.json scripts");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "dev:cjs": "cross-env VITE_CJS_IGNORE_WARNING=true vp dev && cross-env FOO=bar vp test run",
  "lint": "cross-env VITE_CJS_IGNORE_WARNING=true FOO=bar vp lint --fix",
  "test": "vp build && cross-env FOO=bar vp test run && echo ' cross-env test done ' || echo ' cross-env test failed '"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_package_json_scripts_lint_staged() {
        let package_json_scripts = r#"
        {
            "*.js": ["oxlint --fix --type-aware", "oxfmt --fix"],
            "*.ts": "oxfmt --fix"
        }
        "#;
        let updated = rewrite_scripts(package_json_scripts, &RULES_YAML)
            .expect("failed to rewrite package.json scripts");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "*.js": [
    "vp lint --fix --type-aware",
    "vp fmt --fix"
  ],
  "*.ts": "vp fmt --fix"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_package_json_scripts_no_update() {
        let package_json_scripts = r#"
        {
            "foo": "bar"
        }
        "#;
        let updated = rewrite_scripts(package_json_scripts, &RULES_YAML)
            .expect("failed to rewrite package.json scripts");
        assert!(updated.is_none());
    }

    #[test]
    fn test_rewrite_eslint_json() {
        let scripts_json = r#"
{
  "lint": "eslint --fix --ext .ts,.tsx .",
  "lint:cached": "eslint --cache --fix .",
  "build": "vite build"
}
        "#;
        let updated = rewrite_eslint(scripts_json, false).expect("failed to rewrite eslint");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "lint": "vp lint --fix .",
  "lint:cached": "vp lint --fix .",
  "build": "vite build"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_eslint_json_no_update() {
        let scripts_json = r#"
{
  "lint": "vp lint --fix .",
  "build": "vite build"
}
        "#;
        let updated = rewrite_eslint(scripts_json, false).expect("failed to rewrite eslint");
        assert!(updated.is_none());
    }

    #[test]
    fn test_rewrite_eslint_json_lint_staged_array() {
        let scripts_json = r#"
{
  "*.js": ["eslint --ext .ts --fix", "oxfmt --fix"],
  "*.ts": "eslint --cache --fix"
}
        "#;
        let updated = rewrite_eslint(scripts_json, true).expect("failed to rewrite eslint");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "*.js": [
    "vp lint --no-error-on-unmatched-pattern --fix",
    "oxfmt --fix"
  ],
  "*.ts": "vp lint --no-error-on-unmatched-pattern --fix"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_prettier_json() {
        let scripts_json = r#"
{
  "format": "prettier --write .",
  "format:check": "prettier --check .",
  "build": "vite build"
}
        "#;
        let updated = rewrite_prettier(scripts_json, false).expect("failed to rewrite prettier");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "format": "vp fmt .",
  "format:check": "vp fmt --check .",
  "build": "vite build"
}
        "#
            .trim()
        );
    }

    #[test]
    fn test_rewrite_prettier_json_no_update() {
        let scripts_json = r#"
{
  "format": "vp fmt .",
  "build": "vite build"
}
        "#;
        let updated = rewrite_prettier(scripts_json, false).expect("failed to rewrite prettier");
        assert!(updated.is_none());
    }

    #[test]
    fn test_rewrite_prettier_json_lint_staged_array() {
        let scripts_json = r#"
{
  "*.js": ["prettier --write", "eslint --fix"],
  "*.ts": "prettier --write --single-quote"
}
        "#;
        let updated = rewrite_prettier(scripts_json, true).expect("failed to rewrite prettier");
        assert!(updated.is_some());
        assert_eq!(
            updated.unwrap(),
            r#"
{
  "*.js": [
    "vp fmt --no-error-on-unmatched-pattern",
    "eslint --fix"
  ],
  "*.ts": "vp fmt --no-error-on-unmatched-pattern"
}
        "#
            .trim()
        );
    }
}
