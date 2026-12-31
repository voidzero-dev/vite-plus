use std::ops::Range;

use ast_grep_core::{Node, tree_sitter::StrDoc};
use ast_grep_language::{LanguageExt, SupportLang};

/// A decoded shell word and its original UTF-8 byte range, including quotes.
#[derive(Debug, PartialEq, Eq)]
pub struct LiteralCommandToken {
    pub value: String,
    pub range: Range<usize>,
    /// Whether the shell reads it as `A=b`. It runs `"A=b"`, `1=2` and `./a=b` as programs.
    pub is_assignment: bool,
}

type BashNode<'a> = Node<'a, StrDoc<SupportLang>>;

/// Read the restricted command syntax used by migrations, without evaluating
/// shell state. Assignments and package-manager wrappers remain in argv so each
/// caller can apply its own policy.
///
/// Use the same Bash AST as source-range script rewrites. Unlike brush-parser's
/// command formatter, this retains source spelling and byte ranges directly.
/// Only simple commands separated by `&&`, `||`, or `;` are supported when
/// `allow_lists` is true. More Bash syntax must not imply more rewrite authority.
/// The only group that is read is `vp config` with an `echo` or `true` fallback, as `vp config`.
pub fn parse_literal_commands(
    source: &str,
    allow_lists: bool,
) -> Option<Vec<Vec<LiteralCommandToken>>> {
    // Preserve the existing restriction on escapes, even in single quotes.
    if source.contains('\\') {
        return None;
    }
    let ast = SupportLang::Bash.ast_grep(source);
    let root = ast.root();
    if root.dfs().any(|node| node.is_error() || node.is_missing()) {
        return None;
    }
    let mut nodes = Vec::new();
    collect_commands(root, &mut nodes)?;
    if nodes.is_empty() {
        return (!allow_lists && is_spacing(source)).then(|| vec![vec![]]);
    }
    if !allow_lists && nodes.len() != 1 {
        return None;
    }
    let mut commands = Vec::new();
    let mut end = 0;
    for (node, outer) in nodes {
        let gap = &source[end..outer.start];
        if commands.is_empty() {
            if !is_spacing(gap) {
                return None;
            }
        } else if !matches!(gap.trim_matches([' ', '\t']), "&&" | "||" | ";") {
            return None;
        }
        let mut tokens = Vec::new();
        let mut word_end = node.range().start;
        let words = if node.kind() == "variable_assignment" {
            vec![node.clone()]
        } else {
            node.children().collect()
        };
        for word in words {
            let range = word.range();
            if !is_spacing(&source[word_end..range.start]) {
                return None;
            }
            let value = literal_value(&word, allow_lists)?;
            word_end = range.end;
            // The parser also reads `1=2` as an assignment.
            let is_assignment = word.kind() == "variable_assignment"
                && !value.starts_with(|c: char| c.is_ascii_digit());
            tokens.push(LiteralCommandToken { value, range, is_assignment });
        }
        if tokens.is_empty() {
            return None;
        }
        commands.push(tokens);
        end = outer.end;
    }
    // Reject comments, newlines and trailing separators, including a single
    // command followed by `;`, even when the parser accepts them.
    is_spacing(&source[end..]).then_some(commands)
}

/// List the simple commands in shell text at any depth, in source order. This is for scans
/// that look for a program and never rewrite, so it also reads scripts that
/// `parse_literal_commands` rejects. An assignment without a program is a command too, and an
/// expansion in a word keeps its source text. `(` and `)` surround commands whose `cd` does not
/// change the directory of the commands after them, or only does so sometimes: those in a
/// subshell, a substitution, a function, a pipeline, the background, a branch, or a loop.
pub fn list_shell_commands(source: &str) -> Vec<Vec<String>> {
    enum Step<'a> {
        Visit { node: BashNode<'a>, in_command: bool },
        Emit(&'static str),
    }
    let ast = SupportLang::Bash.ast_grep(source);
    let mut commands = Vec::new();
    // A long `&&` chain is a deep tree, so recursion could overflow the stack.
    let mut stack = vec![Step::Visit { node: ast.root(), in_command: false }];
    while let Some(step) = stack.pop() {
        let (node, mut in_command) = match step {
            Step::Visit { node, in_command } => (node, in_command),
            Step::Emit(word) => {
                commands.push(vec![word.to_owned()]);
                continue;
            }
        };
        let kind = node.kind();
        match kind.as_ref() {
            "subshell"
            | "command_substitution"
            | "process_substitution"
            | "function_definition"
            | "case_item" => {
                commands.push(vec!["(".to_owned()]);
                stack.push(Step::Emit(")"));
                in_command = false;
            }
            "then" | "do" => commands.push(vec!["(".to_owned()]),
            "elif" | "fi" | "done" => commands.push(vec![")".to_owned()]),
            "else" => commands.extend([vec![")".to_owned()], vec!["(".to_owned()]]),
            "command" | "declaration_command" => {
                let words = node.children().filter(|word| !word.kind().ends_with("_redirect"));
                commands.push(words.map(|word| scanned_word(&word)).collect());
                in_command = true;
            }
            // `[ -x node_modules/.bin/tool ]`
            "test_command" => commands.push(
                node.text()
                    .split_whitespace()
                    .map(|word| word.trim_matches(['"', '\'']).to_owned())
                    .collect(),
            ),
            // `args=(npx tool)`
            "array" => commands.push(
                node.children()
                    .filter(|child| child.is_named())
                    .map(|word| scanned_word(&word))
                    .collect(),
            ),
            "variable_assignment" if !in_command => commands.push(vec![scanned_word(&node)]),
            _ => {}
        }
        let children: Vec<_> = node.children().collect();
        let mut is_background = false;
        for child in children.into_iter().rev() {
            let is_scoped = is_background || (kind == "pipeline" && child.is_named());
            is_background = child.kind() == "&";
            if is_scoped {
                stack.push(Step::Emit(")"));
            }
            stack.push(Step::Visit { node: child, in_command });
            if is_scoped {
                stack.push(Step::Emit("("));
            }
        }
    }
    // `args=()`
    commands.retain(|words| !words.is_empty());
    commands
}

/// A word without its quotes.
fn scanned_word(node: &BashNode<'_>) -> String {
    let text = node.text();
    match node.kind().as_ref() {
        "string" => {
            let text = text.strip_prefix('"').unwrap_or(&text);
            text.strip_suffix('"').unwrap_or(text).replace("\\\"", "\"")
        }
        "raw_string" => text.trim_matches('\'').to_owned(),
        "command_name" | "concatenation" | "variable_assignment" => {
            node.children().map(|child| scanned_word(&child)).collect()
        }
        _ => text.into_owned(),
    }
}

fn is_spacing(source: &str) -> bool {
    source.chars().all(|c| matches!(c, ' ' | '\t'))
}

/// `(vp config || echo skipped)`, which `vp create` and `vp migrate` write to `prepare`.
fn hook_refresh_group<'a>(group: &BashNode<'a>) -> Option<BashNode<'a>> {
    let [_, list, _] = <[_; 3]>::try_from(group.children().collect::<Vec<_>>()).ok()?;
    let [refresh, or, fallback] = <[_; 3]>::try_from(list.children().collect::<Vec<_>>()).ok()?;
    let starts_with = |node: &BashNode<'_>, words: &[&str]| {
        node.kind() == "command"
            && words
                .iter()
                .enumerate()
                .all(|(i, word)| node.child(i).is_some_and(|c| c.text() == *word))
    };
    (or.kind() == "||"
        && starts_with(&refresh, &["vp", "config"])
        && (starts_with(&fallback, &["echo"]) || starts_with(&fallback, &["true"])))
    .then_some(refresh)
}

/// Collect the commands, each with the range that it takes up in its list.
fn collect_commands<'a>(
    node: BashNode<'a>,
    commands: &mut Vec<(BashNode<'a>, Range<usize>)>,
) -> Option<()> {
    match node.kind().as_ref() {
        "program" | "list" => {
            for child in node.children() {
                collect_commands(child, commands)?;
            }
        }
        // An assignment without an executable is still returned to the caller,
        // which decides whether it can reason about the resulting shell state.
        "command" | "variable_assignments" | "variable_assignment" => {
            let range = node.range();
            commands.push((node, range));
        }
        "subshell" => commands.push((hook_refresh_group(&node)?, node.range())),
        "&&" | "||" | ";" => {}
        _ => return None,
    }
    Some(())
}

fn literal_value(node: &BashNode<'_>, reject_hash: bool) -> Option<String> {
    let text = node.text();
    match node.kind().as_ref() {
        "word" | "number" | "variable_name" | "=" => {
            if text.contains(['$', '`', '\r', '\n']) || (reject_hash && text.contains('#')) {
                return None;
            }
            Some(text.into_owned())
        }
        "raw_string" => Some(text.strip_prefix('\'')?.strip_suffix('\'')?.to_owned()),
        "string" => {
            // Read the original interior: AST string_content nodes can omit
            // literal newlines. Expansions inside double quotes remain unsafe.
            if node
                .children()
                .any(|child| !matches!(child.kind().as_ref(), "\"" | "string_content"))
                || text.contains(['$', '`'])
            {
                return None;
            }
            Some(text.strip_prefix('"')?.strip_suffix('"')?.to_owned())
        }
        "command_name" | "concatenation" | "variable_assignment" => {
            let mut value = String::new();
            for child in node.children() {
                value.push_str(&literal_value(&child, reject_hash)?);
            }
            Some(value)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{list_shell_commands, parse_literal_commands};

    #[test]
    fn reads_literals_assignments_and_lists_with_original_ranges() {
        let source = "  echo '你好🦀; done' && MODE=\"unit && extra\" pnpm exec v\"itest\" --project='unit*'; vp test";
        let commands = parse_literal_commands(source, true).unwrap();
        let values: Vec<Vec<&str>> = commands
            .iter()
            .map(|command| command.iter().map(|token| token.value.as_str()).collect())
            .collect();
        assert_eq!(
            values,
            [
                vec!["echo", "你好🦀; done"],
                vec!["MODE=unit && extra", "pnpm", "exec", "vitest", "--project=unit*"],
                vec!["vp", "test"],
            ]
        );
        assert_eq!(&source[commands[0][1].range.clone()], "'你好🦀; done'");
        assert_eq!(&source[commands[1][3].range.clone()], "v\"itest\"");
        assert_eq!(&source[commands[1][4].range.clone()], "--project='unit*'");
        assert_eq!(&source[commands[2][0].range.clone()], "vp");
    }

    #[test]
    fn preserves_literal_quoted_text_and_empty_arguments() {
        let source = "vp\t'config' \"\" '$HOME `cmd` && # hi' \"one\ntwo\"";
        let commands = parse_literal_commands(source, false).unwrap();
        let values: Vec<&str> = commands[0].iter().map(|token| token.value.as_str()).collect();
        assert_eq!(values, ["vp", "config", "", "$HOME `cmd` && # hi", "one\ntwo"]);
    }

    #[test]
    fn rejects_unsupported_shell_syntax() {
        for source in [
            "vp config | tee log",
            "vp config & echo done",
            "vp config > log",
            "vp config < input",
            "vp config <<EOF\ntext\nEOF",
            "vp config $(echo --no-hooks)",
            "vp config `echo --no-hooks`",
            "vp config $FLAGS",
            "vp config \"$FLAGS\"",
            "vp config ${FLAGS}",
            "vp config $'--hooks'",
            "vp config $\"--hooks\"",
            "vp config --hooks\\-dir dir",
            "vp config 'a\\b'",
            "vp config\nvp config",
            "vp config\r",
            "vp config &&\nvp config",
            "vp config # comment",
            "vp config;",
            "vp config &&",
            "&& vp config",
            "vp config 'unterminated",
            "(vp config)",
            "(vp config || eslint .)",
            "(vp config-x || echo skipped)",
            "(false && vp config || echo skipped)",
            "$(vp config || echo skipped)",
            "{ vp config; }",
            "if true; then vp config; fi",
            "for x in a; do vp config; done",
            "setup() { vp config; }",
            "! vp config",
            "A=(one two) vp config",
        ] {
            assert_eq!(parse_literal_commands(source, true), None, "{source:?}");
        }
    }

    #[test]
    fn reads_the_hook_refresh_group_as_its_command() {
        for (source, expected) in [
            (
                "tsc && (vp config --no-agent || echo skipped) && tsx a.ts",
                &["tsc", "vp config --no-agent", "tsx a.ts"][..],
            ),
            // brush-parser prints the spaces when a migration rewrites another command.
            ("( vp config || echo skipped ) && tsx a.ts", &["vp config", "tsx a.ts"]),
            ("(vp config || true)", &["vp config"]),
            (
                "echo \"(vp config || echo skipped)\" && vp config",
                &["echo \"(vp config || echo skipped)\"", "vp config"],
            ),
        ] {
            let commands = parse_literal_commands(source, true).unwrap();
            let texts = commands
                .iter()
                .map(|command| &source[command[0].range.start..command.last().unwrap().range.end]);
            assert_eq!(texts.collect::<Vec<_>>(), expected, "{source:?}");
        }
        assert!(parse_literal_commands("(vp config || echo skipped)", false).is_some());
    }

    #[test]
    fn distinguishes_single_commands_and_lists() {
        assert_eq!(parse_literal_commands(" \t", false), Some(vec![vec![]]));
        assert_eq!(parse_literal_commands(" \t", true), None);
        for source in ["vp config && echo done", "vp config || echo failed", "vp config; echo done"]
        {
            assert!(parse_literal_commands(source, true).is_some(), "{source}");
            assert_eq!(parse_literal_commands(source, false), None, "{source}");
        }
    }

    fn listed(source: &str) -> Vec<String> {
        list_shell_commands(source).iter().map(|words| words.join(" ")).collect()
    }

    #[test]
    fn lists_commands_of_whole_scripts() {
        let source = "#!/bin/sh\n# npx a\ncd app \\\n  && NODE_ENV=x npx b \"$dir\" 'c d' > out 2>&1 || true\n(cd e; f | xargs g)\nif ! h; then echo \"i; npx j\"; fi\nk=$(l)\ncat <<EOF\nnpx m\nEOF\n";
        assert_eq!(
            listed(source),
            [
                "cd app",
                "NODE_ENV=x npx b $dir c d",
                "true",
                "(",
                "cd e",
                "(",
                "f",
                ")",
                "(",
                "xargs g",
                ")",
                ")",
                "h",
                "(",
                "echo i; npx j",
                ")",
                "k=$(l)",
                "(",
                "l",
                ")",
                "cat",
            ]
        );
    }

    #[test]
    fn lists_assignments_and_scoped_commands() {
        assert_eq!(listed("A=b/c\nexport D=\"$E/f\""), ["A=b/c", "export D=$E/f"]);
        assert_eq!(listed("sh -c \"a \\\"$b\\\"\""), ["sh -c a \"$b\""]);
        assert_eq!(listed("f() { cd a; }\nb"), ["(", "cd a", ")", "b"]);
        assert_eq!(listed("[ -x \"$a/b\" ]"), ["[ -x $a/b ]"]);
        assert_eq!(listed("a=(npx 'b c')"), ["a=(npx 'b c')", "npx b c"]);
        assert_eq!(listed("a=()"), ["a=()"]);
        assert_eq!(listed("diff <(cd a) b"), ["diff <(cd a) b", "(", "cd a", ")"]);
    }

    #[test]
    fn scopes_commands_that_may_not_change_the_directory() {
        let listed = |source| listed(source).join(" ");
        assert_eq!(
            listed("if a; then cd b; elif c; then d; else e; fi; f"),
            "a ( cd b ) c ( d ) ( e ) f"
        );
        assert_eq!(listed("for a in b; do cd $a; done; c"), "( cd $a ) c");
        assert_eq!(listed("while a; do cd b; done\nc"), "a ( cd b ) c");
        assert_eq!(listed("case $a in b) cd c ;; *) d ;; esac\ne"), "( cd c ) ( d ) e");
        assert_eq!(listed("cd a | b\nc"), "( cd a ) ( b ) c");
        assert_eq!(listed("cd a && b &\nc"), "( cd a b ) c");
        assert_eq!(listed("cd a && b | c; d"), "cd a ( b ) ( c ) d");
        assert_eq!(listed("{ cd a; } && b"), "cd a b");
    }

    #[test]
    fn lists_commands_of_a_deep_tree() {
        assert_eq!(listed(&("a && ".repeat(50_000) + "b")).len(), 50_001);
        let nested = "$(".repeat(5_000) + "b" + &")".repeat(5_000);
        assert!(listed(&nested).contains(&"b".to_owned()));
    }
}
