use std::ops::Range;

use brush_parser::ast::{self, SourceLocation};

/// Without it, Oxlint and Oxfmt fail if they ignore all files that they get.
pub(crate) const NO_UNMATCHED_ERROR_FLAG: &str = "--no-error-on-unmatched-pattern";

/// Configuration for converting one flag (or set of aliases) into a different flag.
/// Example: Prettier's `-c` → `--check`.
pub struct FlagConversion {
    /// Source flags that should be converted (e.g. `["-c"]`).
    pub(crate) source_flags: &'static [&'static str],
    /// The target flag to emit instead (e.g. `"--check"`).
    pub(crate) target_flag: &'static str,
    /// An existing flag that means the same thing — used for dedup
    /// (e.g. `"--check"` so we don't emit two `--check` flags).
    pub(crate) dedup_flag: &'static str,
    /// Flags that take precedence: next to one of them, the target flag is dropped.
    pub(crate) overridden_by: &'static [&'static str],
}

/// Tool-specific configuration for script rewriting.
pub struct ScriptRewriteConfig {
    /// The source command name to match (e.g. `"prettier"`, `"eslint"`).
    pub(crate) source_command: &'static str,
    /// The `vp` subcommand to emit (e.g. `"fmt"`, `"lint"`).
    pub(crate) target_subcommand: &'static str,
    /// Boolean flags to strip (consumed alone, e.g. `"--cache"`), also in their
    /// `--flag=true` and `--flag=false` forms.
    pub(crate) boolean_flags: &'static [&'static str],
    /// Value flags to strip (consume the next token, e.g. `"--config"`).
    pub(crate) value_flags: &'static [&'static str],
    /// The letters of short flags that the tool also accepts combined, such as `-uc` for `-u -c`.
    pub(crate) combinable_flags: &'static str,
    /// Flags to convert to a different flag.
    pub(crate) flag_conversions: &'static [FlagConversion],
    /// Whether to leave a command unchanged, given whether it is part of a pipe.
    pub(crate) keeps_command: fn(&mut ast::SimpleCommand, bool) -> bool,
    /// Whether lint-staged runs the command. It appends the staged files, and a commit must not
    /// fail because the tool ignores all of them.
    pub(crate) appends_files: bool,
}

/// Rewrite a shell script: find `source_command`, rename to `vp <subcommand>`,
/// and strip tool-specific flags.
pub fn rewrite_script(script: &str, config: &ScriptRewriteConfig) -> String {
    let rewritten_bunx = rewrite_simple_commands(script, |cmd, is_piped| {
        !(config.keeps_command)(cmd, is_piped)
            && rewrite_bunx_in_simple_command(cmd, &mut |inner| {
                rewrite_direct_script(inner, config)
            })
    });
    rewrite_direct_script(&rewritten_bunx, config)
}

/// Rename the removed tsdown copy flag only in `vp pack` invocations. The
/// command rewrite runs first, so this also covers scripts that used tsdown.
pub(crate) fn rewrite_pack_flags(script: &str) -> String {
    let script = rewrite_bunx_commands(script, rewrite_direct_pack_flags);
    rewrite_direct_pack_flags(&script)
}

fn rewrite_direct_pack_flags(script: &str) -> String {
    rewrite_simple_commands(script, |cmd, _| {
        let words = collect_launched_command_words(cmd);
        let [command, subcommand, args @ ..] = words.as_slice() else {
            return false;
        };
        if command.value != "vp" || subcommand.value != "pack" {
            return false;
        }
        let mut changed = false;
        for word in args {
            if word.value == "--" {
                break;
            }
            let replacement = if word.value == "--public-dir" {
                "--copy".to_owned()
            } else if let Some(value) = word.value.strip_prefix("--public-dir=") {
                format!("--copy={value}")
            } else {
                continue;
            };
            if let CommandWordPosition::Suffix(index) = word.position
                && let Some(suffix) = &mut cmd.suffix
                && let ast::CommandPrefixOrSuffixItem::Word(value) = &mut suffix.0[index]
            {
                value.value = replacement;
                changed = true;
            }
        }
        changed
    })
}

fn rewrite_direct_script(script: &str, config: &ScriptRewriteConfig) -> String {
    rewrite_simple_commands(script, |cmd, is_piped| {
        !(config.keeps_command)(cmd, is_piped) && rewrite_in_simple_command(cmd, config)
    })
}

pub(crate) fn parse_program(script: &str) -> Option<ast::Program> {
    brush_parser::Parser::new(script.as_bytes(), &brush_parser::ParserOptions::default())
        .parse_program()
        .ok()
}

/// Apply `visitor` to each command and replace only the commands that it changed. The rest of the
/// script stays as it was written, because brush-parser does not print every script back correctly:
/// `{ a; } >log 2>&1` becomes `{ a; }> log2>& 1`, which writes to `log2`.
fn rewrite_simple_commands(
    script: &str,
    mut visitor: impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> String {
    let Some(mut program) = parse_program(script) else {
        return script.to_owned();
    };
    let mut edits = Vec::new();
    visit_simple_commands(&mut program, &mut |cmd, is_piped| {
        let source = command_source(script, cmd);
        if !visitor(cmd, is_piped) {
            return false;
        }
        let Some((range, trailing_redirects)) = source else {
            return false;
        };
        // The range does not include the prefix and the trailing redirects.
        cmd.prefix = None;
        if let Some(suffix) = &mut cmd.suffix {
            for _ in 0..trailing_redirects {
                suffix
                    .0
                    .pop_if(|item| matches!(item, ast::CommandPrefixOrSuffixItem::IoRedirect(_)));
            }
        }
        cmd.suffix.take_if(|suffix| suffix.0.is_empty());
        edits.push((range, cmd.to_string()));
        true
    });
    let mut result = script.to_owned();
    for (range, command) in edits.into_iter().rev() {
        result.replace_range(range, &command);
    }
    result
}

/// The range of a command in `script`, from its name to its last word, and the number of redirects
/// after that word. brush-parser gives no location for redirects.
fn command_source(script: &str, cmd: &ast::SimpleCommand) -> Option<(Range<usize>, usize)> {
    let name = cmd.word_or_name.as_ref()?.location()?;
    let items = cmd.suffix.as_ref().map_or(&[][..], |suffix| &suffix.0);
    let last = items.iter().enumerate().rev().find_map(|(i, item)| Some((i, item.location()?)));
    let (end, trailing_redirects) = match last {
        Some((index, location)) => (location.end.byte_offset, items.len() - index - 1),
        None => (name.end.byte_offset, items.len()),
    };
    let range = name.start.byte_offset..end;
    script.get(range.clone())?;
    Some((range, trailing_redirects))
}

/// Call `visitor` with each command and whether it is part of a pipe.
pub(crate) fn visit_simple_commands(
    program: &mut ast::Program,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    let mut changed = false;
    for command in &mut program.complete_commands {
        changed |= visit_compound_list(command, visitor);
    }
    changed
}

fn visit_compound_list(
    list: &mut ast::CompoundList,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    let mut changed = false;
    for item in &mut list.0 {
        changed |= visit_and_or_list(&mut item.0, visitor);
    }
    changed
}

fn visit_and_or_list(
    list: &mut ast::AndOrList,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    let mut changed = visit_pipeline(&mut list.first, visitor);
    for and_or in &mut list.additional {
        match and_or {
            ast::AndOr::And(p) | ast::AndOr::Or(p) => {
                changed |= visit_pipeline(p, visitor);
            }
        }
    }
    changed
}

fn visit_pipeline(
    pipeline: &mut ast::Pipeline,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    let is_piped = pipeline.seq.len() > 1;
    let mut changed = false;
    for cmd in &mut pipeline.seq {
        changed |= visit_command(cmd, is_piped, visitor);
    }
    changed
}

fn visit_command(
    cmd: &mut ast::Command,
    is_piped: bool,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    match cmd {
        ast::Command::Simple(simple) => visitor(simple, is_piped),
        ast::Command::Compound(compound, _redirects) => visit_compound_command(compound, visitor),
        ast::Command::Function(_) => false,
    }
}

fn visit_compound_command(
    cmd: &mut ast::CompoundCommand,
    visitor: &mut impl FnMut(&mut ast::SimpleCommand, bool) -> bool,
) -> bool {
    match cmd {
        ast::CompoundCommand::BraceGroup(bg) => visit_compound_list(&mut bg.list, visitor),
        ast::CompoundCommand::Subshell(sub) => visit_compound_list(&mut sub.list, visitor),
        ast::CompoundCommand::Coprocess(coproc) => visit_command(&mut coproc.body, false, visitor),
        ast::CompoundCommand::IfClause(if_cmd) => {
            let mut changed = visit_compound_list(&mut if_cmd.condition, visitor);
            changed |= visit_compound_list(&mut if_cmd.then, visitor);
            if let Some(elses) = &mut if_cmd.elses {
                for else_clause in elses {
                    if let Some(cond) = &mut else_clause.condition {
                        changed |= visit_compound_list(cond, visitor);
                    }
                    changed |= visit_compound_list(&mut else_clause.body, visitor);
                }
            }
            changed
        }
        ast::CompoundCommand::WhileClause(wc) | ast::CompoundCommand::UntilClause(wc) => {
            let mut changed = visit_compound_list(&mut wc.0, visitor);
            changed |= visit_compound_list(&mut wc.1.list, visitor);
            changed
        }
        ast::CompoundCommand::ForClause(fc) => visit_compound_list(&mut fc.body.list, visitor),
        ast::CompoundCommand::ArithmeticForClause(afc) => {
            visit_compound_list(&mut afc.body.list, visitor)
        }
        ast::CompoundCommand::CaseClause(cc) => {
            let mut changed = false;
            for case_item in &mut cc.cases {
                if let Some(cmd_list) = &mut case_item.cmd {
                    changed |= visit_compound_list(cmd_list, visitor);
                }
            }
            changed
        }
        ast::CompoundCommand::Arithmetic(_) | ast::CompoundCommand::ExtendedTest(_) => false,
    }
}

#[derive(Clone, Copy)]
enum CommandWordPosition {
    Name,
    Suffix(usize),
}

struct CommandWord {
    position: CommandWordPosition,
    ordinal: usize,
    value: String,
}

struct BunxInvocation {
    target_suffix_index: usize,
}

fn cross_env_command_index(suffix: &ast::CommandSuffix) -> Option<usize> {
    suffix.0.iter().position(
        |item| matches!(item, ast::CommandPrefixOrSuffixItem::Word(w) if !w.value.contains('=')),
    )
}

fn collect_launched_command_words(cmd: &ast::SimpleCommand) -> Vec<CommandWord> {
    let mut words = Vec::new();
    let Some(name) = &cmd.word_or_name else {
        return words;
    };
    let mut start = 0;
    if matches!(name.value.as_str(), "cross-env" | "cross-env-shell") {
        let Some(index) = cmd.suffix.as_ref().and_then(cross_env_command_index) else {
            return words;
        };
        start = index;
    } else {
        words.push(CommandWord {
            position: CommandWordPosition::Name,
            ordinal: 0,
            value: name.value.clone(),
        });
    }
    if let Some(suffix) = &cmd.suffix {
        for (index, item) in suffix.0.iter().enumerate().skip(start) {
            if let ast::CommandPrefixOrSuffixItem::Word(word) = item {
                words.push(CommandWord {
                    position: CommandWordPosition::Suffix(index),
                    ordinal: index + 1,
                    value: word.value.clone(),
                });
            }
        }
    }
    words
}

fn bunx_target(words: &[CommandWord], start: usize) -> Option<usize> {
    let contiguous = |left: usize, right: usize| {
        words.get(left).zip(words.get(right)).is_some_and(|(a, b)| b.ordinal == a.ordinal + 1)
    };
    let next = |index: usize| contiguous(index, index + 1).then_some(index + 1);

    if words.get(start)?.value != "bunx" {
        return None;
    }
    let mut target = next(start)?;

    // Skip over `--bun` flags to locate the inner command target. The flags are
    // preserved (not removed) so the user's runtime choice survives the rewrite.
    while words.get(target)?.value == "--bun" {
        target = next(target)?;
    }
    Some(target)
}

/// Commands that launch a following command, either env-injection proxies
/// (`dotenv`, `portless`, ...) or package runners (`npm`, `pnpm`,
/// `yarn`, ...). Only when the command name is one of these does a trailing
/// `--`/`run`/`exec` separator turn a subsequent `bunx` into a launcher whose
/// inner command should be rewritten.
///
/// This deliberately excludes commands like `echo`/`printf` that treat
/// `-- bunx --bun vite build` as literal text rather than a command to run, so
/// their arguments are never corrupted by the rewrite.
const KNOWN_RUNNER_WRAPPERS: &[&str] = &[
    // Package runners.
    "npm", "pnpm", "yarn", "yarnpkg", "bun", "npx", "pnpx",
    // Env-injection / proxy wrappers.
    "dotenv", "dotenvx", "portless",
];

/// Whether `name` is a command that launches a following command (see
/// [`KNOWN_RUNNER_WRAPPERS`]).
fn is_known_runner_wrapper(name: &str) -> bool {
    KNOWN_RUNNER_WRAPPERS.contains(&name)
}

fn find_bunx_invocations(cmd: &ast::SimpleCommand) -> Vec<BunxInvocation> {
    let words = collect_launched_command_words(cmd);
    let mut invocations = Vec::new();

    for start in 0..words.len() {
        let Some(target) = bunx_target(&words, start) else {
            continue;
        };
        let CommandWordPosition::Suffix(target_suffix_index) = words[target].position else {
            continue;
        };

        // Only a known launcher can hand off to bunx after a separator.
        // The ordinals keep a redirection between the two from looking adjacent.
        let after_separator = start > 0
            && is_known_runner_wrapper(&words[0].value)
            && words[start - 1].ordinal + 1 == words[start].ordinal
            && matches!(words[start - 1].value.as_str(), "--" | "run" | "exec");
        if start == 0 || after_separator {
            invocations.push(BunxInvocation { target_suffix_index });
        }
    }

    invocations
}

fn parse_single_simple_command(script: &str) -> Option<ast::SimpleCommand> {
    let mut program = parse_program(script)?;
    if program.complete_commands.len() != 1 {
        return None;
    }
    let mut compound_list = program.complete_commands.pop()?;
    if compound_list.0.len() != 1 {
        return None;
    }
    let and_or = compound_list.0.pop()?.0;
    if !and_or.additional.is_empty() || and_or.first.seq.len() != 1 {
        return None;
    }
    match and_or.first.seq.into_iter().next()? {
        ast::Command::Simple(command) if command.prefix.is_none() => Some(command),
        _ => None,
    }
}

/// The words of a command that runs `program`, also through `cross-env` or `bunx`.
pub(crate) fn words_of_command(cmd: &ast::SimpleCommand, program: &str) -> Option<Vec<String>> {
    let words = collect_launched_command_words(cmd);
    let runs_program = words.first().is_some_and(|word| word.value == program)
        || find_bunx_invocations(cmd).iter().any(|invocation| {
            words.iter().any(|word| {
                matches!(word.position, CommandWordPosition::Suffix(index) if index == invocation.target_suffix_index)
                    && word.value == program
            })
        });
    runs_program.then(|| words.into_iter().map(|word| word.value).collect())
}

fn rewrite_bunx_in_simple_command(
    cmd: &mut ast::SimpleCommand,
    rewrite_inner: &mut impl FnMut(&str) -> String,
) -> bool {
    for invocation in find_bunx_invocations(cmd) {
        let Some(suffix) = &cmd.suffix else {
            continue;
        };
        let Some(ast::CommandPrefixOrSuffixItem::Word(target)) =
            suffix.0.get(invocation.target_suffix_index)
        else {
            continue;
        };

        let inner_command = ast::SimpleCommand {
            prefix: None,
            word_or_name: Some(target.clone()),
            suffix: (invocation.target_suffix_index + 1 < suffix.0.len()).then(|| {
                ast::CommandSuffix(suffix.0[invocation.target_suffix_index + 1..].to_vec())
            }),
        };
        let original_inner = inner_command.to_string();
        let rewritten_inner = rewrite_inner(&original_inner);
        if rewritten_inner == original_inner {
            continue;
        }
        let Some(mut replacement) = parse_single_simple_command(&rewritten_inner) else {
            continue;
        };

        let suffix = cmd.suffix.as_mut().expect("executor target is in the suffix");
        let mut replacement_items = Vec::new();
        if let Some(word) = replacement.word_or_name.take() {
            replacement_items.push(ast::CommandPrefixOrSuffixItem::Word(word));
        }
        if let Some(inner_suffix) = replacement.suffix.take() {
            replacement_items.extend(inner_suffix.0);
        }
        suffix.0.splice(invocation.target_suffix_index.., replacement_items);
        return true;
    }
    false
}

/// Rewrite commands launched through `bunx`. The runner and its `--bun` flag are
/// preserved when the inner command becomes `vp`, so the user's runtime choice
/// survives the rewrite (e.g. `bunx --bun vite build` → `bunx --bun vp build`).
pub(crate) fn rewrite_bunx_commands(
    script: &str,
    mut rewrite_inner: impl FnMut(&str) -> String,
) -> String {
    rewrite_simple_commands(script, |cmd, _| {
        rewrite_bunx_in_simple_command(cmd, &mut rewrite_inner)
    })
}

fn make_suffix_word(value: &str) -> ast::CommandPrefixOrSuffixItem {
    ast::CommandPrefixOrSuffixItem::Word(ast::Word { value: value.to_owned(), loc: None })
}

fn rewrite_in_simple_command(cmd: &mut ast::SimpleCommand, config: &ScriptRewriteConfig) -> bool {
    let cmd_name = cmd.word_or_name.as_ref().map(|w| w.value.as_str());

    if cmd_name == Some(config.source_command) {
        if let Some(word) = &mut cmd.word_or_name {
            word.value = "vp".to_owned();
        }
        match &mut cmd.suffix {
            Some(suffix) => suffix.0.insert(0, make_suffix_word(config.target_subcommand)),
            None => {
                cmd.suffix =
                    Some(ast::CommandSuffix(vec![make_suffix_word(config.target_subcommand)]));
            }
        }
        strip_flags_from_suffix(cmd, 1, config);
        return true;
    }

    if cmd_name == Some("cross-env") || cmd_name == Some("cross-env-shell") {
        return rewrite_in_cross_env(cmd, config);
    }

    false
}

fn rewrite_in_cross_env(cmd: &mut ast::SimpleCommand, config: &ScriptRewriteConfig) -> bool {
    let suffix = match &mut cmd.suffix {
        Some(s) => s,
        None => return false,
    };

    let Some(idx) = cross_env_command_index(suffix) else {
        return false;
    };
    let ast::CommandPrefixOrSuffixItem::Word(w) = &mut suffix.0[idx] else {
        return false;
    };
    if w.value != config.source_command {
        return false;
    }

    w.value = "vp".to_owned();
    suffix.0.insert(idx + 1, make_suffix_word(config.target_subcommand));

    strip_flags_from_suffix(cmd, idx + 2, config);
    true
}

/// Split combined short flags, such as `-uc` into `-u` and `-c`. Other words stay whole.
pub(crate) fn split_combined_flags(word: &str, combinable_flags: &str) -> Vec<String> {
    match word.strip_prefix('-') {
        Some(letters)
            if !letters.is_empty()
                && letters.chars().all(|letter| combinable_flags.contains(letter)) =>
        {
            letters.chars().map(|letter| format!("-{letter}")).collect()
        }
        _ => vec![word.to_owned()],
    }
}

/// Whether `val` is a boolean flag, alone or with an explicit `=true`/`=false`.
fn is_boolean_flag(val: &str, config: &ScriptRewriteConfig) -> bool {
    let name = val.strip_suffix("=true").or_else(|| val.strip_suffix("=false")).unwrap_or(val);
    config.boolean_flags.contains(&name) || config.boolean_flags.contains(&val)
}

/// Strip tool-specific flags from the suffix, starting at `start_idx`.
/// Items before `start_idx` are kept unconditionally.
/// Also applies flag conversions defined in the config.
fn strip_flags_from_suffix(
    cmd: &mut ast::SimpleCommand,
    start_idx: usize,
    config: &ScriptRewriteConfig,
) {
    let suffix = cmd.suffix.as_mut().expect("suffix was just set");
    let items: Vec<_> = suffix
        .0
        .split_off(start_idx)
        .into_iter()
        .flat_map(|item| match item {
            ast::CommandPrefixOrSuffixItem::Word(word) => {
                split_combined_flags(&word.value, config.combinable_flags)
                    .iter()
                    .map(|word| make_suffix_word(word))
                    .collect()
            }
            item => vec![item],
        })
        .collect();

    let mut skip_next = false;
    // Per conversion rule: whether to drop the target flag, because another flag
    // overrides it or because it was already emitted.
    let mut drops_target: Vec<bool> = config
        .flag_conversions
        .iter()
        .map(|conversion| {
            items.iter().any(|item| {
                matches!(item, ast::CommandPrefixOrSuffixItem::Word(word)
                    if conversion.overridden_by.contains(&word.value.as_str()))
            })
        })
        .collect();

    for item in items {
        if skip_next {
            skip_next = false;
            continue;
        }
        if let ast::CommandPrefixOrSuffixItem::Word(ref w) = item {
            let val = w.value.as_str();

            // Boolean flags: strip just this token
            if is_boolean_flag(val, config) {
                continue;
            }

            // Value flags: --flag=value form
            if let Some(eq_pos) = val.find('=')
                && config.value_flags.contains(&&val[..eq_pos])
            {
                continue;
            }

            // Value flags: --flag value form (strip flag + next token)
            if config.value_flags.contains(&val) {
                skip_next = true;
                continue;
            }

            // Flag conversions + dedup tracking in a single pass
            let mut converted = false;
            for (ci, conv) in config.flag_conversions.iter().enumerate() {
                if conv.source_flags.contains(&val) {
                    if !drops_target[ci] {
                        suffix.0.push(make_suffix_word(conv.target_flag));
                        drops_target[ci] = true;
                    }
                    converted = true;
                    break;
                }
                if val == conv.dedup_flag {
                    // Keep the first one, unless another flag overrides it.
                    if drops_target[ci] {
                        converted = true;
                    } else {
                        drops_target[ci] = true;
                    }
                    break;
                }
            }
            if converted {
                continue;
            }
        }
        suffix.0.push(item);
    }

    let has_unmatched_flag = || {
        suffix.0.iter().any(|item| {
            matches!(item, ast::CommandPrefixOrSuffixItem::Word(word)
                if word.value.contains(NO_UNMATCHED_ERROR_FLAG))
        })
    };
    if config.appends_files && !has_unmatched_flag() {
        suffix.0.insert(start_idx, make_suffix_word(NO_UNMATCHED_ERROR_FLAG));
    }

    if suffix.0.is_empty() {
        cmd.suffix = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrite_changes_only_the_matching_commands() {
        let config = ScriptRewriteConfig {
            source_command: "eslint",
            target_subcommand: "lint",
            boolean_flags: &["--cache"],
            value_flags: &["--cache-location"],
            combinable_flags: "",
            flag_conversions: &[],
            keeps_command: |_, _| false,
            appends_files: false,
        };
        for (input, expected) in [
            // Redirects of a group.
            ("{ eslint .; tsc; } >log 2>&1", "{ vp lint .; tsc; } >log 2>&1"),
            ("(eslint . && tsc) >log 2>&1", "(vp lint . && tsc) >log 2>&1"),
            // Shell syntax around the command.
            (
                "case $CI in true) eslint .;; *) eslint --fix .;; esac",
                "case $CI in true) vp lint .;; *) vp lint --fix .;; esac",
            ),
            ("f() { tsc; }; eslint . && f", "f() { tsc; }; vp lint . && f"),
            ("eslint . & tsc & wait # both", "vp lint . & tsc & wait # both"),
            // Quoted text and here-documents.
            ("eslint . && grep -E 'a |b' log", "vp lint . && grep -E 'a |b' log"),
            ("eslint . && printf 'a\n  b'", "vp lint . && printf 'a\n  b'"),
            (
                "cat <<E | eslint --stdin\na |b\n  c\nE\n",
                "cat <<E | vp lint --stdin\na |b\n  c\nE\n",
            ),
            // Redirects of the command itself.
            ("eslint --cache . >log 2>&1", "vp lint . >log 2>&1"),
            ("A=1 2>err eslint . >log --cache", "A=1 2>err vp lint . > log"),
            ("eslint . --cache-location >log", "vp lint . >log"),
            ("echo 'é' && eslint 'é' && echo 'é'", "echo 'é' && vp lint 'é' && echo 'é'"),
        ] {
            assert_eq!(rewrite_script(input, &config), expected, "{input}");
        }
    }

    #[test]
    fn rewrite_coprocess_commands() {
        let config = ScriptRewriteConfig {
            source_command: "eslint",
            target_subcommand: "lint",
            boolean_flags: &["--cache"],
            value_flags: &[],
            combinable_flags: "",
            flag_conversions: &[],
            keeps_command: |_, _| false,
            appends_files: false,
        };
        for (input, expected) in [
            ("coproc eslint --cache .", "coproc vp lint ."),
            ("coproc lint { eslint --cache .; }", "coproc lint { vp lint .; }"),
            ("coproc (eslint --cache .)", "coproc (vp lint .)"),
            ("coproc echo  eslint --cache .", "coproc echo  eslint --cache ."),
        ] {
            assert_eq!(rewrite_script(input, &config), expected, "{input}");
        }
    }

    #[test]
    fn rewrite_coprocess_pack_flags() {
        assert_eq!(
            rewrite_pack_flags("coproc pack { vp pack --public-dir public; }"),
            "coproc pack { vp pack --copy public; }"
        );
    }

    /// Minimal inner rewriter for bunx tests: `vite <args>` -> `vp <args>`.
    fn rewrite_vite_to_vp(inner: &str) -> String {
        match inner.split_once(' ') {
            Some(("vite", rest)) => format!("vp {rest}"),
            _ if inner == "vite" => "vp dev".to_owned(),
            _ => inner.to_owned(),
        }
    }

    #[test]
    fn bunx_as_command_name_is_a_launcher() {
        assert_eq!(
            rewrite_bunx_commands("bunx --bun vite build", rewrite_vite_to_vp),
            "bunx --bun vp build"
        );
    }

    #[test]
    fn bunx_in_coprocess_is_a_launcher() {
        assert_eq!(
            rewrite_bunx_commands("coproc bunx --bun vite build", rewrite_vite_to_vp),
            "coproc bunx --bun vp build"
        );
    }

    #[test]
    fn suffix_bunx_launches_only_for_known_wrapper_commands() {
        // Env-injection wrapper using `--` to separate the launched command.
        assert_eq!(
            rewrite_bunx_commands("dotenv -e .env -- bunx --bun vite build", rewrite_vite_to_vp),
            "dotenv -e .env -- bunx --bun vp build"
        );
        // Proxy wrapper using a `run` subcommand to launch the command.
        assert_eq!(
            rewrite_bunx_commands("portless run bunx --bun vite build", rewrite_vite_to_vp),
            "portless run bunx --bun vp build"
        );
        // Package runner using `exec` to launch the command.
        assert_eq!(
            rewrite_bunx_commands("pnpm exec bunx --bun vite build", rewrite_vite_to_vp),
            "pnpm exec bunx --bun vp build"
        );
    }

    #[test]
    fn suffix_bunx_after_non_wrapper_command_stays_literal() {
        // `echo` prints its arguments verbatim: `-- bunx --bun vite build` is
        // literal text, not a command to launch, so it must stay unchanged.
        assert_eq!(
            rewrite_bunx_commands("echo -- bunx --bun vite build", rewrite_vite_to_vp),
            "echo -- bunx --bun vite build"
        );
        assert_eq!(
            rewrite_bunx_commands("printf -- bunx --bun vite build", rewrite_vite_to_vp),
            "printf -- bunx --bun vite build"
        );
    }
}
