use brush_parser::ast::{CommandPrefixOrSuffixItem, Word};

use crate::script_rewrite::{parse_program, visit_simple_commands};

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
