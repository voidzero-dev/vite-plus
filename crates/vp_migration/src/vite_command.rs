use brush_parser::ast::{CommandPrefixOrSuffixItem, Word};

use crate::{
    script_rewrite::{parse_program, split_combined_flags, visit_simple_commands},
    shell_command::parse_literal_commands,
};

/// The commands of Vite, each with its options that take no value. Vite's CLI tries them in
/// this order and runs the last one that matches.
const VITE_COMMANDS: &[(&[&str], &[&str])] = &[
    (&["serve", "dev"], &["cors", "strictPort", "force", "experimentalBundle"]),
    (&["build"], &["emptyOutDir", "w", "watch", "app"]),
    (&["optimize"], &["force"]),
    (&["preview"], &["strictPort"]),
];
const COMMON_SWITCHES: &[&str] = &["bypassLock", "clearScreen", "h", "help", "v", "version"];

/// Move the command of `vite --mode production build` in front of the options. Vite accepts
/// both, `vp` needs the command first.
pub(crate) fn move_vite_command(script: &str) -> String {
    let Some(mut program) = parse_program(script) else {
        return script.to_owned();
    };
    let mut moves = Vec::new();
    visit_simple_commands(&mut program, &mut |command, _| {
        let args: Vec<&Word> = command
            .suffix
            .iter()
            .flat_map(|suffix| &suffix.0)
            .filter_map(|item| match item {
                CommandPrefixOrSuffixItem::Word(word)
                | CommandPrefixOrSuffixItem::AssignmentWord(_, word) => Some(word),
                _ => None,
            })
            .collect();
        if let Some(vite) = command.word_or_name.as_ref().filter(|name| name.value == "vite")
            && let Some((index, name)) = vite_command(&args)
            // `vp` has no such command.
            && name != "optimize"
            && let (Some(vite), Some(from)) =
                (word_range(script, vite), word_range(script, args[index]))
            && !script[vite.end..from.start].trim().is_empty()
        {
            moves.push((vite.end, from, name));
        }
        false
    });
    let mut result = script.to_owned();
    for (to, from, name) in moves.into_iter().rev() {
        // `--mode 0 build>log` must not become `--mode 0>log`.
        let removes_space =
            script[..from.start].ends_with(' ') && !script[from.end..].starts_with(['<', '>']);
        result.replace_range(from.start - usize::from(removes_space)..from.end, "");
        result.insert_str(to, &format!(" {name}"));
    }
    result
}

/// Apply `rewrite` to each `vite` command that `pnpm` or `yarn` starts, and keep the launcher.
/// With `keep_short_forms`, only `pnpm exec vite` counts, not `pnpm vite` and `yarn vite`.
pub(crate) fn rewrite_launched_vite(
    script: &str,
    keep_short_forms: bool,
    rewrite: impl Fn(&str) -> String,
) -> String {
    // Parse only scripts with these words, not each that runs `pnpm vitest` or `pnpm build:vite`.
    let mut words = script.split([' ', '\t', ';', '&', '|', '"', '\'']);
    if !words.any(|word| matches!(word, "pnpm" | "yarn")) || !words.any(|word| word == "vite") {
        return script.to_owned();
    }
    let mut ranges = Vec::new();
    for command in parse_literal_commands(script, true).unwrap_or_default() {
        let words: Vec<&str> = command.iter().map(|word| word.value.as_str()).collect();
        // The other folder can be a project that is not migrated and still has Vite.
        if changes_directory(&words) {
            break;
        }
        // `A=b` and `cross-env A=b` can stand in front of the launcher.
        let mut cross_env = false;
        let launcher = command.iter().position(|word| {
            cross_env |= word.value == "cross-env";
            !(word.is_assignment || cross_env && is_cross_env_argument(&word.value))
        });
        if let Some(launcher) = launcher
            && let Some(vite) = launched_vite(&words, launcher, keep_short_forms)
            && !command[launcher..vite].iter().any(|word| is_pattern(&script[word.range.clone()]))
        {
            ranges.push(command[vite].range.start..command[command.len() - 1].range.end);
        }
    }
    let mut result = script.to_owned();
    for range in ranges.into_iter().rev() {
        result.replace_range(range.clone(), &rewrite(&script[range]));
    }
    result
}

/// Whether a command can change the directory of the ones after it, also as `A=b command cd web`.
fn changes_directory(words: &[&str]) -> bool {
    let is_prefix = |word: &str| {
        word.contains('=')
            || word.starts_with('-')
            || matches!(word, "builtin" | "command" | "time")
    };
    words.iter().find(|word| !is_prefix(word)).is_some_and(|name| {
        matches!(*name, "." | "cd" | "chdir" | "eval" | "popd" | "pushd" | "source")
    })
}

/// Whether a word behind `cross-env` is not the program it runs: `A=b`, or `cross-env` again.
/// The program can have a `=` too, for example `./[a=b]`.
fn is_cross_env_argument(word: &str) -> bool {
    word == "cross-env"
        || word.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// Whether the shell can turn a word into others, for example a package and `exec`, because it has
/// a wildcard or a brace outside quotes.
fn is_pattern(source: &str) -> bool {
    let mut quote = None;
    source.chars().any(|c| {
        if quote.is_none() && matches!(c, '"' | '\'') {
            quote = Some(c);
        } else if quote == Some(c) {
            quote = None;
        }
        quote.is_none() && matches!(c, '*' | '?' | '[' | '{')
    })
}

/// The index of the `vite` that the `pnpm` or `yarn` at `launcher` starts.
fn launched_vite(words: &[&str], launcher: usize, keep_short_forms: bool) -> Option<usize> {
    let next = launcher + 1;
    let (index, keep) = match words[launcher] {
        "pnpm" => {
            pnpm_exec_command(words, next).map_or((next, keep_short_forms), |index| (index, false))
        }
        "yarn" => (next + usize::from(words.get(next) == Some(&"run")), keep_short_forms),
        _ => return None,
    };
    // Yarn 1 removes the first `--`, so the word after it can be the subcommand.
    let runs_vite = words.get(index) == Some(&"vite") && !words[index..].contains(&"--");
    (runs_vite && !keep).then_some(index)
}

/// The index of the command behind `pnpm [options] exec [--]`.
fn pnpm_exec_command(words: &[&str], mut index: usize) -> Option<usize> {
    loop {
        index += match *words.get(index)? {
            "exec" => return Some(index + 1 + usize::from(words.get(index + 1) == Some(&"--"))),
            "-F" | "--filter" => 2,
            "--parallel" | "--recursive" | "--silent" | "--stream" => 1,
            word if word.starts_with("--filter=") => 1,
            // `-rs` stands for `-r -s`.
            word if split_combined_flags(word, "rs").iter().all(|f| f == "-r" || f == "-s") => 1,
            // `-C` and `--dir` pick a folder that may not be migrated, `-w` one that can need
            // other rules, and the value of an unknown option could be a word like `exec`.
            _ => return None,
        };
    }
}

/// The command among the arguments of `vite`, and its index.
fn vite_command(args: &[&Word]) -> Option<(usize, &'static str)> {
    let args: Vec<&str> = args.iter().map(|word| unquoted(&word.value)).collect();
    let (index, name) = VITE_COMMANDS.iter().rev().find_map(|(names, switches)| {
        let (index, word) = first_positional(&args, switches)?;
        names.iter().find(|name| **name == word).map(|name| (index, *name))
    })?;
    Some((index?, name))
}

/// The text of a word without the pair of quotes around it.
fn unquoted(word: &str) -> &str {
    ['"', '\'']
        .iter()
        .find_map(|quote| word.strip_prefix(*quote)?.strip_suffix(*quote))
        .unwrap_or(word)
}

/// The first word that is neither an option nor the value of one, as Vite's option parser
/// reads them, and its index. In `--force=1`, the `1` is such a word without an index.
fn first_positional<'a>(args: &[&'a str], switches: &[&str]) -> Option<(Option<usize>, &'a str)> {
    let mut index = 0;
    loop {
        let arg = *args.get(index)?;
        let name = arg.trim_start_matches('-');
        let dashes = arg.len() - name.len();
        if dashes == 0 {
            return Some((Some(index), arg));
        }
        if arg == "--" {
            return None;
        }
        index += 1;
        if name.starts_with("no-") {
            continue;
        }
        let (name, value) =
            name.split_once('=').filter(|(name, _)| !name.is_empty()).unwrap_or((name, ""));
        let name = match name.char_indices().next_back() {
            // `-dw` stands for `-d -w`.
            Some((last, _)) if dashes != 2 => &name[last..],
            _ => name,
        };
        let is_switch = switches.contains(&name) || COMMON_SWITCHES.contains(&name);
        let takes = |value: &str| !is_switch || matches!(value, "true" | "false");
        let value = unquoted(value);
        if value.is_empty() {
            index += usize::from(
                args.get(index).is_some_and(|next| !next.starts_with('-') && takes(next)),
            );
        } else if !takes(value) {
            return Some((None, value));
        }
    }
}

/// The position of a word, unless the script has another text there.
fn word_range(script: &str, word: &Word) -> Option<std::ops::Range<usize>> {
    let location = word.loc.as_ref()?;
    let range = location.start.byte_offset..location.end.byte_offset;
    (script.get(range.clone())? == word.value).then_some(range)
}
