//! Shared shell detection and profile helpers.

use std::{
    path::{Path, is_separator},
    str::FromStr,
};

use directories::BaseDirs;
use rustc_hash::{FxHashMap, FxHashSet};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::Str;

/// Detected shell type for output formatting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    /// POSIX shell (bash, zsh, sh)
    Posix,
    /// Fish shell
    Fish,
    /// Nushell
    NuShell,
    /// PowerShell
    PowerShell,
    /// Windows cmd.exe
    Cmd,
}

impl FromStr for Shell {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "sh" | "bash" | "zsh" => Ok(Shell::Posix),
            "fish" => Ok(Shell::Fish),
            "nu" | "nushell" => Ok(Shell::NuShell),
            "pwsh" | "powershell" => Ok(Shell::PowerShell),
            "cmd" => Ok(Shell::Cmd),
            _ => Err(()),
        }
    }
}

/// Detect the current shell:
/// 1. `VP_SHELL` environment variable
/// 2. Platform default
#[must_use]
pub fn detect_shell() -> Shell {
    let config = vp_shared::EnvConfig::get();

    // 1. Check VP_SHELL environment variable
    if let Some(vp_shell) = &config.vp_shell {
        if let Ok(shell) = Shell::from_str(vp_shell) {
            return shell;
        }
    }

    // 2. Platform default
    if cfg!(windows) { Shell::Cmd } else { Shell::Posix }
}

/// All shell profile files that interactive terminal sessions may source.
/// This matches the files that `install.sh` writes to and `vp implode` cleans.
#[cfg(not(windows))]
pub const ALL_SHELL_PROFILES: &[ShellProfile] = &[
    ShellProfile {
        root: ShellProfileRoot::Zsh,
        path: ".zshenv",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Zsh,
        path: ".zshrc",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Home,
        path: ".bash_profile",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Home,
        path: ".bashrc",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Home,
        path: ".profile",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Fish,
        path: "fish/config.fish",
        env_file: "env.fish",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Fish,
        path: "fish/conf.d/vite-plus.fish",
        env_file: "env.fish",
        kind: ShellProfileKind::Snippet,
    },
    ShellProfile {
        root: ShellProfileRoot::NushellConfig,
        path: "nushell/config.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::NushellConfig,
        path: "nushell/env.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::NushellData,
        path: "nushell/vendor/autoload/vite-plus.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Snippet,
    },
];

#[cfg(windows)]
pub const ALL_SHELL_PROFILES: &[ShellProfile] = &[
    ShellProfile {
        root: ShellProfileRoot::NushellConfig,
        path: "nushell/config.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::NushellConfig,
        path: "nushell/env.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::NushellData,
        path: "nushell/vendor/autoload/vite-plus.nu",
        env_file: "env.nu",
        kind: ShellProfileKind::Snippet,
    },
];

/// IDE-relevant profile files that GUI-launched applications can see.
/// GUI apps don't run through an interactive shell, so only login/environment
/// files reliably affect them.
/// - macOS: `.zshenv` is sourced for all zsh invocations (including IDE env resolution)
/// - Linux: `.profile` is sourced by X11 display managers; `.zshenv` covers Wayland + zsh
#[cfg(target_os = "macos")]
pub const IDE_SHELL_PROFILES: &[ShellProfile] = &[
    ShellProfile {
        root: ShellProfileRoot::Zsh,
        path: ".zshenv",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Home,
        path: ".profile",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
];

#[cfg(target_os = "linux")]
pub const IDE_SHELL_PROFILES: &[ShellProfile] = &[
    ShellProfile {
        root: ShellProfileRoot::Home,
        path: ".profile",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
    ShellProfile {
        root: ShellProfileRoot::Zsh,
        path: ".zshenv",
        env_file: "env",
        kind: ShellProfileKind::Main,
    },
];

#[cfg(windows)]
pub const IDE_SHELL_PROFILES: &[ShellProfile] = &[];

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub const IDE_SHELL_PROFILES: &[ShellProfile] = &[ShellProfile {
    root: ShellProfileRoot::Home,
    path: ".profile",
    env_file: "env",
    kind: ShellProfileKind::Main,
}];

pub struct ShellProfile {
    pub root: ShellProfileRoot,
    pub path: &'static str,
    pub env_file: &'static str,
    pub kind: ShellProfileKind,
}

impl ShellProfile {
    /// The shell that reads this profile.
    pub(crate) const fn shell(&self) -> Shell {
        match self.root {
            ShellProfileRoot::Home | ShellProfileRoot::Zsh => Shell::Posix,
            ShellProfileRoot::Fish => Shell::Fish,
            ShellProfileRoot::NushellConfig | ShellProfileRoot::NushellData => Shell::NuShell,
        }
    }

    /// Whether `content` of this profile sources `<env_dir>/<env_file>`.
    pub(crate) fn sources_env(&self, content: &str, env_dir: &Path, home: &Path) -> bool {
        let env_file = env_dir.join(self.env_file).display().to_string();
        profile_sources_env(content, self.shell(), &env_file, &home.display().to_string())
    }

    /// The indexes of the lines in `content` that source `<env_dir>/<env_file>`
    /// and that a removal can take without a change to other commands.
    ///
    /// A line qualifies when it sources the env file on its own and each other
    /// command on it names the env file, as in
    /// `[ -f "$HOME"/.vite-plus/env ] && . "$HOME"/.vite-plus/env`. Block words
    /// such as `if`, `then` and `fi` can be on the line when the block opens and
    /// closes on it. These lines do not qualify:
    /// - a line in a block branch that an earlier line opens, when no other
    ///   command stays in the branch and the shell rejects an empty branch.
    ///   Bash rejects `then fi` and `{ }`. Zsh, Fish and Nushell accept an
    ///   empty body, but a short Zsh body such as `for f in …; command` needs
    ///   its command, or the next line becomes the body;
    /// - a line that continues a command from an earlier line or onto the next
    ///   line, also across blank and comment lines after `&&`, `||` or `|`;
    /// - a command that reads a variable from an earlier line, such as `. "$vp_env"`.
    pub(crate) fn env_source_lines(
        &self,
        content: &str,
        env_dir: &Path,
        home: &Path,
    ) -> Vec<usize> {
        let env_file = env_dir.join(self.env_file).display().to_string();
        let shell = self.shell();
        let syntax = self.block_syntax();
        // The scan state at the start of a line, where only `HOME` has a value.
        let start = ProfileScan::new(shell, &home.display().to_string());
        // Whether an earlier line continues its command on this line.
        let mut continued = false;
        // The blocks that earlier lines opened and did not close.
        let mut blocks = BlockStack::default();
        // The branches with a command that stays after the removal.
        let mut kept_branches = FxHashSet::default();
        // The removable lines. A line with a branch goes only if the branch
        // keeps a command.
        let mut candidates = Vec::new();
        for (index, line) in content.lines().enumerate() {
            let tokens = split_shell_words(&vt_str::format!("{line}\n"), shell);
            // A blank or comment line keeps a pending `&&`, `||` or `|`.
            if matches!(tokens.as_slice(), [ShellToken::Operator('\n')]) {
                continue;
            }
            let continues = !matches!(tokens.last(), Some(ShellToken::Operator('\n')));
            let in_block = blocks.len() > 0;
            let scan = scan_profile_line(&tokens, syntax, &mut blocks, &env_file, &start.variables);
            let removable = !continued
                && !continues
                && scan.only_env_file
                && start.clone().sources(tokens, &env_file);
            continued = continues;
            if !removable {
                kept_branches.extend(scan.branches.iter().map(|open| open.branch));
            } else if !in_block {
                candidates.push((index, None));
            } else if let Some(open) = scan.branches.first() {
                let needs_command = !syntax.allows_empty(open.block);
                candidates.push((index, needs_command.then_some(open.branch)));
            }
        }
        candidates
            .into_iter()
            .filter(|(_, branch)| branch.is_none_or(|branch| kept_branches.contains(&branch)))
            .map(|(index, _)| index)
            .collect()
    }

    /// The block syntax of the shell that reads this profile.
    const fn block_syntax(&self) -> BlockSyntax {
        match self.root {
            ShellProfileRoot::Home => BlockSyntax::Posix,
            ShellProfileRoot::Zsh => BlockSyntax::Zsh,
            ShellProfileRoot::Fish => BlockSyntax::Fish,
            ShellProfileRoot::NushellConfig | ShellProfileRoot::NushellData => BlockSyntax::Nushell,
        }
    }
}

#[derive(Clone, Copy)]
pub enum ShellProfileRoot {
    #[cfg_attr(windows, allow(dead_code))]
    Home,
    #[cfg_attr(windows, allow(dead_code))]
    Zsh,
    #[cfg_attr(windows, allow(dead_code))]
    Fish,
    NushellConfig,
    NushellData,
}

#[derive(Clone, Copy)]
pub enum ShellProfileKind {
    Main,
    Snippet,
}

/// Whether `content` has a line that sources `env_file` in `shell`.
///
/// The profile is split into shell commands. A backslash before a newline, or a trailing `&&`,
/// `||` or `|`, continues a command on the next line. A `.` or `source` word in command position
/// counts when its argument expands to `env_file`, so quoting and the home spelling do not matter:
/// `. "$HOME"/.config/vite-plus/env`, `. ${HOME}/.config/vite-plus/env`,
/// `. ~/.config/vite-plus/env` and `source -- "$HOME/.config/vite-plus/env"` all count. A variable
/// expands to every value that it can hold: the values of earlier POSIX `NAME=value` and
/// `export NAME=value` assignments, and the listed values in a `for NAME in …` loop. Comments and
/// lines that only mention the path, such as `# . "$HOME/.config/vite-plus/env"` or
/// `echo ". $HOME/.config/vite-plus/env"`, do not count.
fn profile_sources_env(content: &str, shell: Shell, env_file: &str, home: &str) -> bool {
    ProfileScan::new(shell, home).sources(split_shell_words(content, shell), env_file)
}

/// The block syntax of the shell that reads a profile.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockSyntax {
    Posix,
    /// POSIX blocks, plus brace bodies such as `if [[ … ]] {` and short bodies
    /// such as `for f (…) command`.
    Zsh,
    Fish,
    Nushell,
}

impl BlockSyntax {
    /// Whether the shell accepts a `block` with an empty body.
    const fn allows_empty(self, block: Block) -> bool {
        match self {
            // Bash rejects `then fi` and `{ }`.
            Self::Posix => false,
            // Without its command, a short body takes the next line.
            Self::Zsh => !matches!(block, Block::Short),
            Self::Fish | Self::Nushell => true,
        }
    }
}

/// A block that a profile line opened and did not close.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Block {
    /// `if`, `while`, `until`, `for` or `select` before its `then`, `do` or Zsh body.
    Head,
    /// `case WORD` before its `in` or Zsh `{`.
    CaseHead,
    /// A Zsh `for` loop after its words, as in `for f (…)` or `for f in …;`.
    /// The body can start after `;` or a newline.
    LoopHead,
    /// A block that `fi`, `done`, `esac` or Fish `end` closes.
    Keyword,
    /// A block that `}` closes.
    Brace,
    /// A short Zsh body, as in `for f (…) command` or `if [[ … ]] command`,
    /// which ends with its command.
    Short,
}

impl Block {
    /// Whether the block waits for its body.
    const fn is_head(self) -> bool {
        matches!(self, Self::Head | Self::CaseHead | Self::LoopHead)
    }
}

/// The open blocks at a point in a profile.
#[derive(Default)]
struct BlockStack {
    open: Vec<OpenBlock>,
    /// The number of branches so far. Each branch gets the next number.
    branches: usize,
}

#[derive(Clone, Copy)]
struct OpenBlock {
    block: Block,
    /// The branch that the next commands of the block belong to, such as the
    /// `then` or the `else` branch of an `if`.
    branch: usize,
}

impl BlockStack {
    const fn len(&self) -> usize {
        self.open.len()
    }

    fn top(&self) -> Option<Block> {
        self.open.last().map(|open| open.block)
    }

    const fn next_branch(&mut self) -> usize {
        self.branches += 1;
        self.branches
    }

    fn push(&mut self, block: Block) {
        let branch = self.next_branch();
        self.open.push(OpenBlock { block, branch });
    }

    fn pop(&mut self) {
        self.open.pop();
    }

    /// Start a new branch of the innermost block, which becomes `block`.
    fn start_branch(&mut self, block: Block) {
        let branch = self.next_branch();
        if let Some(open) = self.open.last_mut() {
            *open = OpenBlock { block, branch };
        }
    }

    /// The branch that a command at this point belongs to. A command in a
    /// block head, such as the condition of an `if`, belongs to no branch.
    fn command_branch(&self) -> Option<OpenBlock> {
        self.open.last().copied().filter(|open| !open.block.is_head())
    }

    /// Close the short Zsh bodies at the top, which end with their command.
    /// Return false when one of them is among the `floor` blocks that earlier
    /// lines opened.
    fn close_short_bodies(&mut self, floor: usize) -> bool {
        let mut own = true;
        while self.top() == Some(Block::Short) {
            own &= self.len() > floor;
            self.pop();
        }
        own
    }
}

/// The part of a Zsh `for NAME…` loop head that the scan is in.
#[derive(Clone, Copy)]
enum ZshFor {
    Names,
    /// The words in `(WORD…)`, at this depth of parentheses.
    List(usize),
    /// The words after `in`, at this depth of parentheses.
    InList(usize),
}

/// How a word changes the open blocks.
#[derive(Clone, Copy)]
enum BlockWord {
    Open(Block),
    /// Close the innermost block.
    Close,
    /// Start a body of the innermost block. A head block becomes this kind of block.
    Body(Block),
    /// `else` or `elif`, which start another branch of an open block.
    Inside,
}

/// The words of one command, apart from block words and command prefixes.
#[derive(Default)]
struct CommandWords {
    has_words: bool,
    /// Whether one of the words is the env file.
    names_env_file: bool,
}

impl CommandWords {
    /// End the command. Return whether it names the env file or has no words.
    fn finish(&mut self) -> bool {
        let words = std::mem::take(self);
        words.names_env_file || !words.has_words
    }
}

/// What a scan of one profile line finds.
struct LineScan {
    /// Each command on the line names the env file, and each block word on the
    /// line belongs to a block that opens and closes on the line.
    only_env_file: bool,
    /// The branches of the commands on the line, in order.
    branches: Vec<OpenBlock>,
}

/// Scan the `tokens` of one profile line and update the open `blocks`.
fn scan_profile_line(
    tokens: &[ShellToken],
    syntax: BlockSyntax,
    blocks: &mut BlockStack,
    env_file: &str,
    variables: &FxHashMap<String, Vec<String>>,
) -> LineScan {
    let zsh = syntax == BlockSyntax::Zsh;
    // The blocks that earlier lines opened.
    let floor = blocks.len();
    let mut only_env_file = true;
    let mut branches = Vec::new();
    let mut command_start = true;
    let mut previous = "";
    let mut command = CommandWords::default();
    // The words after POSIX `function` name the function, up to its `{`.
    let mut function_head = false;
    let mut zsh_for = None;
    // The open parentheses. An entry is true for parentheses that start a
    // command, as in `( … )` and `(( … ))`, and false for `$( … )`.
    let mut parens = Vec::new();
    // Whether a `[[ … ]]` test is open.
    let mut test_open = false;
    // Whether the last token completes a Zsh condition: `]]`, `))`, `)` or `}`.
    let mut condition_end = false;
    for token in tokens {
        let after_condition = std::mem::take(&mut condition_end);
        let word = match token {
            ShellToken::Word(word) => word,
            ShellToken::Operator(operator) => {
                match (zsh_for, operator) {
                    (Some(ZshFor::Names), '(') => {
                        zsh_for = Some(ZshFor::List(1));
                        only_env_file = false;
                        continue;
                    }
                    (Some(ZshFor::List(1)), ')') => {
                        zsh_for = None;
                        blocks.start_branch(Block::LoopHead);
                        continue;
                    }
                    (Some(ZshFor::List(depth)), _) => {
                        zsh_for = Some(ZshFor::List(match operator {
                            '(' => depth + 1,
                            ')' => depth - 1,
                            _ => depth,
                        }));
                        continue;
                    }
                    (Some(ZshFor::InList(depth)), '(') => {
                        zsh_for = Some(ZshFor::InList(depth + 1));
                        continue;
                    }
                    (Some(ZshFor::InList(depth)), ')') if depth > 0 => {
                        zsh_for = Some(ZshFor::InList(depth - 1));
                        continue;
                    }
                    (Some(ZshFor::InList(depth)), ';' | '\n') if depth > 0 => continue,
                    // `for f in …;` and `for f;` wait for the body.
                    (Some(ZshFor::Names | ZshFor::InList(0)), ';' | '\n') => {
                        zsh_for = None;
                        only_env_file = false;
                        blocks.start_branch(Block::LoopHead);
                    }
                    (Some(_), _) => zsh_for = None,
                    (None, _) => {}
                }
                match operator {
                    '(' => parens.push(command_start),
                    ')' => condition_end = parens.pop() == Some(true) && parens.is_empty(),
                    _ => {}
                }
                only_env_file &= command.finish();
                command_start = true;
                previous = "";
                function_head = false;
                if matches!(operator, ';' | '\n') {
                    only_env_file &= blocks.close_short_bodies(floor);
                }
                continue;
            }
        };
        let text = word.plain_text().unwrap_or_default();
        match zsh_for {
            Some(ZshFor::Names) => {
                if text == "in" {
                    zsh_for = Some(ZshFor::InList(0));
                }
                command_start = false;
                command.has_words = true;
                previous = text;
                continue;
            }
            Some(ZshFor::List(_) | ZshFor::InList(_)) => continue,
            None => {}
        }
        // In Zsh, the next word after a `for` loop head or a complete condition
        // starts the body: `{`, `do`, `then`, or the command of a short body.
        let starts_body = zsh
            && match blocks.top() {
                Some(Block::LoopHead) => true,
                Some(Block::Head) => after_condition,
                _ => false,
            };
        if starts_body {
            let body = match text {
                "{" => Block::Brace,
                "do" | "then" => Block::Keyword,
                _ => Block::Short,
            };
            only_env_file &= command.finish() && blocks.len() > floor;
            blocks.start_branch(body);
            command_start = true;
            if body != Block::Short {
                previous = text;
                continue;
            }
        }
        if function_head && text != "{" {
            previous = text;
            continue;
        }
        function_head = false;
        if command_start
            && text == "function"
            && matches!(syntax, BlockSyntax::Posix | BlockSyntax::Zsh)
        {
            only_env_file = false;
            function_head = true;
            previous = text;
            continue;
        }
        match block_word(syntax, text, command_start, previous, blocks.top()) {
            Some(BlockWord::Open(block)) => {
                // A new block is a command of the branch around it. Zsh
                // `} elif` continues the `if` that the `}` closed.
                if !(zsh && text == "elif")
                    && let Some(branch) = blocks.command_branch()
                {
                    branches.push(branch);
                }
                blocks.push(block);
                if zsh && text == "for" {
                    zsh_for = Some(ZshFor::Names);
                }
            }
            Some(BlockWord::Close) => {
                only_env_file &= blocks.close_short_bodies(floor) && blocks.len() > floor;
                blocks.pop();
                // `}` ends a condition group, as in `if { … } command`.
                condition_end = blocks.top() == Some(Block::Head);
            }
            Some(BlockWord::Body(block)) => {
                only_env_file &= blocks.len() > floor;
                let block = match blocks.top() {
                    Some(top) if !top.is_head() => top,
                    _ => block,
                };
                blocks.start_branch(block);
                command_start |= block == Block::Brace;
            }
            Some(BlockWord::Inside) => {
                only_env_file &= blocks.len() > floor;
                // Zsh `} else {` opens a new brace for the branch.
                if !(zsh && previous == "}")
                    && let Some(top) = blocks.top()
                {
                    blocks.start_branch(top);
                }
            }
            None if command_start && COMMAND_PREFIXES.contains(&text) => {}
            None => {
                if let Some(open) = blocks.command_branch() {
                    branches.push(open);
                }
                if command_start && text == "[[" {
                    test_open = true;
                } else if test_open && text == "]]" {
                    test_open = false;
                    condition_end = true;
                }
                command_start = false;
                command.has_words = true;
                command.names_env_file = command.names_env_file
                    || word.expand(variables).iter().any(|value| same_path(value, env_file));
            }
        }
        previous = text;
    }
    LineScan { only_env_file: only_env_file && command.finish() && blocks.len() == floor, branches }
}

/// The block word that `text` is in `syntax`, after the word `previous` in
/// the same command. `top` is the innermost open block.
fn block_word(
    syntax: BlockSyntax,
    text: &str,
    command_start: bool,
    previous: &str,
    top: Option<Block>,
) -> Option<BlockWord> {
    let zsh = syntax == BlockSyntax::Zsh;
    match (syntax, text) {
        // Nushell blocks and records are braces, in any position.
        (BlockSyntax::Nushell, "{") => Some(BlockWord::Open(Block::Brace)),
        (BlockSyntax::Nushell, "}") => Some(BlockWord::Close),
        (BlockSyntax::Nushell, _) => None,
        (BlockSyntax::Fish, _) if !command_start => None,
        // Fish `else if` continues the open `if`.
        (BlockSyntax::Fish, "if") if previous == "else" => Some(BlockWord::Inside),
        (BlockSyntax::Fish, "if" | "for" | "while" | "switch" | "function" | "begin") => {
            Some(BlockWord::Open(Block::Keyword))
        }
        (BlockSyntax::Fish, "end") => Some(BlockWord::Close),
        (BlockSyntax::Fish, "else" | "case") => Some(BlockWord::Inside),
        (BlockSyntax::Fish, _) => None,
        // `case WORD in`, or Zsh `case WORD {`. Both can start on the next line.
        (_, "in") if top == Some(Block::CaseHead) => Some(BlockWord::Body(Block::Keyword)),
        (_, "{") if zsh && top == Some(Block::CaseHead) => Some(BlockWord::Body(Block::Brace)),
        // Zsh reads a lone `}` in any position as the end of a brace block.
        (_, "}") if zsh || command_start => Some(BlockWord::Close),
        // A Zsh `{` can also start the body of `repeat 2 {`. Count it as a
        // block, so that the next lines stay.
        (_, "{") if zsh || command_start => Some(BlockWord::Open(Block::Brace)),
        _ if !command_start => None,
        (_, "if" | "while" | "until" | "for" | "select") => Some(BlockWord::Open(Block::Head)),
        (_, "case") => Some(BlockWord::Open(Block::CaseHead)),
        (_, "then" | "do") => Some(BlockWord::Body(Block::Keyword)),
        // Zsh `} elif [[ … ]] {` starts a new condition after a brace body.
        (_, "elif") if zsh && previous == "}" => Some(BlockWord::Open(Block::Head)),
        (_, "elif" | "else") => Some(BlockWord::Inside),
        (_, "fi" | "done" | "esac") => Some(BlockWord::Close),
        _ => None,
    }
}

/// The most values that one word or variable keeps, so that a profile cannot
/// make the scan slow.
const MAX_VALUES: usize = 64;

/// Reserved words and builtins that keep the next word in command position:
/// `if …; then . …`, and Fish's `test -f …; and source …`.
const COMMAND_PREFIXES: &[&str] = &[
    "!", "{", "if", "then", "elif", "else", "while", "until", "do", "and", "or", "not", "begin",
    "builtin", "command",
];

/// The state of a profile scan.
#[derive(Clone)]
struct ProfileScan {
    shell: Shell,
    /// The values that each variable can hold at the current command.
    variables: FxHashMap<String, Vec<String>>,
    /// The number of open POSIX `if`, `case`, `for`, `select`, `while` and
    /// `until` blocks. An assignment in a block may not run.
    blocks: usize,
}

impl ProfileScan {
    /// A scan at the start of a profile, where only `HOME` has a value.
    fn new(shell: Shell, home: &str) -> Self {
        let variables = FxHashMap::from_iter([("HOME".to_owned(), vec![home.to_owned()])]);
        Self { shell, variables, blocks: 0 }
    }

    /// Whether a command in `tokens` sources `env_file`.
    fn sources(&mut self, tokens: Vec<ShellToken>, env_file: &str) -> bool {
        let mut command_start = true;
        // `export NAME=value` and similar commands assign their arguments.
        let mut declaration = false;
        // A command after `&&`, `||`, `|` or `&` may not run in this shell.
        let mut conditional = false;
        // Assignments apply when their command ends. A command word drops the
        // assignments before it: `NAME=value command` sets `NAME` only for `command`.
        let mut assignments = Vec::new();
        let mut tokens = tokens.into_iter().peekable();
        while let Some(token) = tokens.next() {
            let word = match token {
                ShellToken::Word(word) => word,
                ShellToken::Operator(operator) => {
                    let may_skip = conditional || self.blocks > 0;
                    for (name, values) in assignments.drain(..) {
                        self.assign(name, values, may_skip);
                    }
                    conditional = !matches!(operator, ';' | '\n');
                    command_start = true;
                    declaration = false;
                    continue;
                }
            };
            if let Some(name) = word.assignment.as_ref().filter(|_| command_start || declaration) {
                let values = word.expand(&self.variables);
                let values = values.into_iter().map(|value| value[name.len() + 1..].to_owned());
                assignments.push((name.clone(), values.collect()));
                continue;
            }
            if !command_start {
                continue;
            }
            let values = word.expand(&self.variables);
            let text = match values.as_slice() {
                [text] => text.as_str(),
                _ => "",
            };
            assignments.clear();
            declaration = matches!(text, "export" | "readonly" | "local" | "declare" | "typeset");
            if self.shell == Shell::Posix {
                match text {
                    "if" | "case" | "for" | "select" | "while" | "until" => self.blocks += 1,
                    "fi" | "esac" | "done" => self.blocks = self.blocks.saturating_sub(1),
                    _ => {}
                }
            }
            match text {
                "." | "source" => {
                    let mut path = next_word(&mut tokens).map(|word| word.expand(&self.variables));
                    // `. -- file` ends the options before the file. Nushell has no `--`.
                    if self.shell != Shell::NuShell
                        && path.as_ref().is_some_and(|values| *values == ["--"])
                    {
                        path = next_word(&mut tokens).map(|word| word.expand(&self.variables));
                    }
                    if path
                        .is_some_and(|values| values.iter().any(|path| same_path(path, env_file)))
                    {
                        return true;
                    }
                }
                "for" if self.shell != Shell::NuShell => self.read_for_loop(&mut tokens),
                _ => {}
            }
            command_start = COMMAND_PREFIXES.contains(&text);
        }
        false
    }

    /// Read `NAME in WORD…` after `for`. In the loop body, `NAME` holds each
    /// listed value.
    fn read_for_loop(&mut self, tokens: &mut Tokens) {
        let Some(name) = next_word(tokens)
            .and_then(|word| word.plain_text().filter(|name| is_name(name)).map(str::to_owned))
        else {
            return;
        };
        if next_word(tokens).is_none_or(|word| word.plain_text() != Some("in")) {
            return;
        }
        let mut values = Vec::new();
        while let Some(word) = next_word(tokens) {
            if values.len() < MAX_VALUES {
                values.extend(word.expand(&self.variables));
            }
        }
        self.assign(name, values, false);
    }

    /// Set `name` to `values`. If the assignment may not run, add `values` to
    /// the values that `name` holds.
    fn assign(&mut self, name: String, mut values: Vec<String>, may_skip: bool) {
        if !may_skip {
            values.truncate(MAX_VALUES);
            self.variables.insert(name, values);
            return;
        }
        let current = self.variables.entry(name).or_default();
        for value in values {
            if current.len() < MAX_VALUES && !current.contains(&value) {
                current.push(value);
            }
        }
    }
}

enum ShellToken {
    Word(ShellWord),
    /// `;`, `&`, `|`, `(`, `)` or a newline: the next word starts a new command.
    Operator(char),
}

type Tokens = std::iter::Peekable<std::vec::IntoIter<ShellToken>>;

/// Take the next token if it is a word.
fn next_word(tokens: &mut Tokens) -> Option<ShellWord> {
    match tokens.next_if(|token| matches!(token, ShellToken::Word(_))) {
        Some(ShellToken::Word(word)) => Some(word),
        _ => None,
    }
}

/// One shell word. Variables stay unexpanded until the earlier commands are known.
#[derive(Default)]
struct ShellWord {
    parts: Vec<WordPart>,
    /// `NAME` when the word starts with an unquoted POSIX `NAME=`.
    assignment: Option<String>,
    /// The word has a quote or a backslash escape.
    quoted: bool,
}

enum WordPart {
    Text(String),
    /// `$NAME`, `${NAME}`, or `HOME` for a leading `~`.
    Variable(String),
    /// An expansion that a static check cannot resolve, such as `$(…)` or `${#PATH}`.
    Unknown,
}

impl ShellWord {
    /// Whether the word has no characters and no quotes. A `""` word is not empty.
    const fn is_empty(&self) -> bool {
        !self.quoted && self.parts.is_empty()
    }

    fn push(&mut self, character: char) {
        if let Some(WordPart::Text(text)) = self.parts.last_mut() {
            text.push(character);
        } else {
            self.parts.push(WordPart::Text(character.to_string()));
        }
    }

    /// The text of the word if it has only unquoted literal characters.
    fn plain_text(&self) -> Option<&str> {
        match self.parts.as_slice() {
            _ if self.quoted => None,
            [] => Some(""),
            [WordPart::Text(text)] => Some(text),
            _ => None,
        }
    }

    /// Whether the word is exactly `NAME=`, where POSIX shells expand a `~`.
    fn at_assignment_value(&self) -> bool {
        matches!(
            (&self.assignment, self.plain_text()),
            (Some(name), Some(text)) if text.len() == name.len() + 1
        )
    }

    /// Every value that the word can expand to. A variable with no known
    /// value, or an expansion such as `$(…)`, gives no values.
    fn expand(&self, variables: &FxHashMap<String, Vec<String>>) -> Vec<String> {
        let mut expanded = vec![String::new()];
        for part in &self.parts {
            let values = match part {
                WordPart::Text(text) => std::slice::from_ref(text),
                WordPart::Variable(name) => variables.get(name).map_or(&[][..], Vec::as_slice),
                WordPart::Unknown => &[],
            };
            expanded = expanded
                .iter()
                .flat_map(|prefix| values.iter().map(move |value| prefix.clone() + value))
                .take(MAX_VALUES)
                .collect();
        }
        expanded
    }
}

/// Split a profile into words and operators for `shell`.
///
/// Quotes are removed and backslash escapes are resolved. A backslash before a newline joins the
/// lines, except in single quotes and comments. A quote ends at the end of its line, so that an
/// apostrophe in a heredoc cannot hide the rest of the profile. `$NAME`, `${NAME}` and a leading
/// `~` become variables. Nushell keeps `$` literal, and only Nushell expands a quoted leading `~`,
/// as in `source '~/…'` or ``source `~/…` ``.
fn split_shell_words(content: &str, shell: Shell) -> Vec<ShellToken> {
    fn finish_word(tokens: &mut Vec<ShellToken>, word: &mut ShellWord) {
        if !word.is_empty() {
            tokens.push(ShellToken::Word(std::mem::take(word)));
        }
    }

    let home = || WordPart::Variable("HOME".to_owned());
    let mut tokens = Vec::new();
    let mut word = ShellWord::default();
    let mut chars = content.chars().peekable();
    let mut previous = None;
    while let Some(character) = chars.next() {
        match character {
            ' ' | '\t' | '\r' | '<' | '>' => finish_word(&mut tokens, &mut word),
            // `>&`, `<&` and `&>` redirect file descriptors, and POSIX `>|`
            // overrides `noclobber`. These do not end the command.
            '&' if shell != Shell::NuShell
                && (matches!(previous, Some('<' | '>')) || chars.peek() == Some(&'>')) =>
            {
                finish_word(&mut tokens, &mut word);
            }
            '|' if shell == Shell::Posix && previous == Some('>') => {
                finish_word(&mut tokens, &mut word);
            }
            ';' | '&' | '|' | '(' | ')' => {
                finish_word(&mut tokens, &mut word);
                tokens.push(ShellToken::Operator(character));
            }
            // A Nushell brace is a word of its own, also next to other
            // characters as in `{a: 1}` or `},`.
            '{' | '}' if shell == Shell::NuShell => {
                finish_word(&mut tokens, &mut word);
                word.push(character);
                finish_word(&mut tokens, &mut word);
            }
            '\n' => {
                finish_word(&mut tokens, &mut word);
                // `&&`, `||` and `|` continue the command on the next line.
                if !matches!(
                    tokens.as_slice(),
                    [.., ShellToken::Operator('&'), ShellToken::Operator('&')]
                        | [.., ShellToken::Operator('|')]
                ) {
                    tokens.push(ShellToken::Operator(character));
                }
            }
            // A comment ends at the newline, so its last backslash joins no lines.
            '#' if word.is_empty() => while chars.next_if(|&next| next != '\n').is_some() {},
            // Nushell keeps `\` literal in bare words, as in Windows paths.
            '\\' if shell == Shell::NuShell => word.push(character),
            '\\' if skip_line_break(&mut chars) => {}
            '\\' => {
                if let Some(escaped) = chars.next() {
                    word.push(escaped);
                }
                word.quoted = true;
            }
            // Nushell also quotes with backticks, without escapes.
            '\'' | '"' | '`' if character != '`' || shell == Shell::NuShell => {
                let word_start = word.is_empty();
                word.quoted = true;
                while let Some(quoted) = chars.next_if(|&next| next != '\n') {
                    match quoted {
                        _ if quoted == character => break,
                        '~' if shell == Shell::NuShell
                            && word_start
                            && word.parts.is_empty()
                            && chars
                                .peek()
                                .is_some_and(|&next| is_separator(next) || next == character) =>
                        {
                            word.parts.push(home());
                        }
                        '\\' if character == '"'
                            && shell != Shell::NuShell
                            && skip_line_break(&mut chars) => {}
                        '\\' if character == '"'
                            && matches!(chars.peek(), Some('$' | '`' | '"' | '\\')) =>
                        {
                            if let Some(escaped) = chars.next() {
                                word.push(escaped);
                            }
                        }
                        '$' if character == '"' && shell != Shell::NuShell => {
                            word.parts.push(read_variable(&mut chars));
                        }
                        _ => word.push(quoted),
                    }
                }
            }
            // Nushell keeps `$` literal in strings and paths.
            '$' if shell != Shell::NuShell => word.parts.push(read_variable(&mut chars)),
            '~' if (word.is_empty() || word.at_assignment_value())
                && chars.peek().is_none_or(|&next| is_separator(next)) =>
            {
                word.parts.push(home())
            }
            '=' if shell == Shell::Posix
                && word.assignment.is_none()
                && word.plain_text().is_some_and(is_name) =>
            {
                word.assignment = word.plain_text().map(str::to_owned);
                word.push(character);
            }
            _ => word.push(character),
        }
        previous = Some(character);
    }
    finish_word(&mut tokens, &mut word);
    tokens
}

/// Skip a line break after a backslash. Return whether there was one.
fn skip_line_break(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> bool {
    let mut ahead = chars.clone();
    ahead.next_if_eq(&'\r');
    if ahead.next_if_eq(&'\n').is_none() {
        return false;
    }
    *chars = ahead;
    true
}

/// Read the variable after a `$`: `$NAME` or `${NAME}`.
fn read_variable(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> WordPart {
    if chars.peek() == Some(&'(') {
        return WordPart::Unknown;
    }
    let braced = chars.next_if_eq(&'{').is_some();
    let mut name = String::new();
    while let Some(character) =
        chars.next_if(|&c| if braced { c != '}' } else { c.is_ascii_alphanumeric() || c == '_' })
    {
        name.push(character);
    }
    if braced {
        let closed = chars.next_if_eq(&'}').is_some();
        if closed && is_name(&name) { WordPart::Variable(name) } else { WordPart::Unknown }
    } else if name.is_empty() {
        WordPart::Text("$".to_owned())
    } else {
        WordPart::Variable(name)
    }
}

/// Whether `text` is a valid shell variable name.
fn is_name(text: &str) -> bool {
    text.chars().next().is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && text.chars().all(|character| character.is_ascii_alphanumeric() || character == '_')
}

/// Compare paths, accepting either separator on Windows.
fn same_path(left: &str, right: &str) -> bool {
    if cfg!(windows) { left.replace('\\', "/") == right.replace('\\', "/") } else { left == right }
}

/// Abbreviate a path for display: replace `$HOME` prefix with `~`.
pub(crate) fn abbreviate_home_path(path: &AbsolutePath, user_home: &AbsolutePath) -> Str {
    match path.strip_prefix(user_home) {
        Ok(Some(suffix)) => vt_str::format!("~/{suffix}"),
        _ => Str::from(path.to_string()),
    }
}

pub(crate) fn resolve_profile_path(
    profile: &ShellProfile,
    user_home: &AbsolutePathBuf,
) -> AbsolutePathBuf {
    let base_dirs = BaseDirs::new();
    let root = match profile.root {
        ShellProfileRoot::Home => user_home.clone(),
        ShellProfileRoot::Zsh => std::env::var_os("ZDOTDIR")
            .and_then(|value| AbsolutePathBuf::new(value.into()))
            .unwrap_or_else(|| user_home.clone()),
        ShellProfileRoot::Fish => std::env::var_os("XDG_CONFIG_HOME")
            .and_then(|value| AbsolutePathBuf::new(value.into()))
            .unwrap_or_else(|| user_home.join(".config")),
        ShellProfileRoot::NushellConfig => std::env::var_os("XDG_CONFIG_HOME")
            .and_then(|value| AbsolutePathBuf::new(value.into()))
            .or_else(|| AbsolutePathBuf::new(base_dirs?.config_dir().into()))
            .unwrap_or_else(|| user_home.join(".config")),
        ShellProfileRoot::NushellData => std::env::var_os("XDG_DATA_HOME")
            .and_then(|value| AbsolutePathBuf::new(value.into()))
            .or_else(|| AbsolutePathBuf::new(base_dirs?.data_dir().into()))
            .unwrap_or_else(|| user_home.join(".local/share")),
    };
    root.join(profile.path)
}

#[cfg(test)]
mod tests {
    use vp_shared::env_vars;

    use super::*;

    const HOME: &str = "/home/user";
    const ENV_FILE: &str = "/home/user/.config/vite-plus/env";

    /// Whether `content` sources `ENV_FILE` in `shell`, with `HOME` as the home directory.
    fn sources(shell: Shell, content: &str) -> bool {
        profile_sources_env(content, shell, ENV_FILE, HOME)
    }

    #[test]
    fn test_profile_sources_env_matches_every_spelling() {
        for content in [
            // Absolute, `$HOME` and `~` spellings, quoted or not.
            ". \"/home/user/.config/vite-plus/env\"",
            ". /home/user/.config/vite-plus/env",
            "source '/home/user/.config/vite-plus/env'",
            ". \"$HOME/.config/vite-plus/env\"",
            ". $HOME/.config/vite-plus/env",
            ". ~/.config/vite-plus/env",
            // Quotes that close around `$HOME`, and `${HOME}`.
            ". \"$HOME\"/.config/vite-plus/env",
            "[ -f \"$HOME\"/.config/vite-plus/env ] && . \"$HOME\"/.config/vite-plus/env",
            ". ${HOME}/.config/vite-plus/env",
            "source \"${HOME}/.config/vite-plus/env\"",
            // Commands after operators and reserved words.
            "[ -f ~/.config/vite-plus/env ] || . ~/.config/vite-plus/env",
            "if [ -f x ]; then . \"$HOME/.config/vite-plus/env\"; fi",
            "then . \"$HOME/.config/vite-plus/env\"",
            "test -f ~/.config/vite-plus/env; and source ~/.config/vite-plus/env",
            "  .\t\"$HOME/.config/vite-plus/env\"",
            // Trailing comments and redirections.
            ". \"$HOME/.config/vite-plus/env\" # existing setup",
            ". \"$HOME/.config/vite-plus/env\">/dev/null 2>&1",
            "[ ${#PATH} -gt 0 ] && . \"$HOME/.config/vite-plus/env\"",
        ] {
            assert!(sources(Shell::Posix, content), "missed: {content:?}");
        }
    }

    #[test]
    fn test_profile_sources_env_rejects_comments_and_mentions() {
        for content in [
            // Comments never count.
            "# . \"$HOME/.config/vite-plus/env\"",
            "  # source \"$HOME/.config/vite-plus/env\"",
            "echo done # && . \"$HOME/.config/vite-plus/env\"",
            // Mentions without a sourcing command do not count.
            "echo . \"$HOME/.config/vite-plus/env\"",
            "echo then . \"$HOME/.config/vite-plus/env\"",
            "[ -f \"$HOME/.config/vite-plus/env\" ]",
            "export VP_ENV=\"$HOME/.config/vite-plus/env\"",
            "echo \"hint; . $HOME/.config/vite-plus/env\"",
            "alias vpenv='. $HOME/.config/vite-plus/env'",
            // Single quotes keep `$HOME` literal.
            ". '$HOME/.config/vite-plus/env'",
            // Different files and other variables do not count.
            ". \"$HOME/.config/vite-plus/env.fish\"",
            ". \"$HOME/other-install/env\"",
            ". \"$HOMEDIR/.config/vite-plus/env\"",
            ". \"$XDG_CONFIG_HOME/vite-plus/env\"",
            ".",
            "",
        ] {
            assert!(!sources(Shell::Posix, content), "accepted: {content:?}");
        }
    }

    #[test]
    fn test_profile_sources_env_expands_a_quoted_tilde_only_for_nushell() {
        // Bash, Zsh and Fish keep a quoted `~` literal, so these lines do not
        // load the env file.
        for (shell, line) in [
            (Shell::Posix, "source \"~/.config/vite-plus/env\""),
            (Shell::Posix, ". '~/.config/vite-plus/env'"),
            (Shell::Fish, "source \"~/.config/vite-plus/env\""),
        ] {
            assert!(!sources(shell, line), "{shell:?}: {line}");
        }
        for (shell, line) in [
            (Shell::Posix, ". ~/.config/vite-plus/env"),
            (Shell::Fish, "source ~/.config/vite-plus/env"),
            (Shell::NuShell, "source ~/.config/vite-plus/env"),
            (Shell::NuShell, "source '~/.config/vite-plus/env'"),
            (Shell::NuShell, "source \"~/.config/vite-plus/env\""),
        ] {
            assert!(sources(shell, line), "{shell:?}: {line}");
        }
    }

    #[test]
    fn test_profile_sources_env_skips_one_end_of_options_marker() {
        for (shell, line) in [
            (Shell::Posix, "source -- \"$HOME/.config/vite-plus/env\""),
            (Shell::Posix, ". -- \"$HOME/.config/vite-plus/env\""),
            (Shell::Fish, "source -- ~/.config/vite-plus/env"),
        ] {
            assert!(sources(shell, line), "{shell:?}: {line}");
        }
        // The shell reads a second `--` as the file name.
        for line in ["source --", ". --", ". -- -- \"$HOME/.config/vite-plus/env\""] {
            assert!(!sources(Shell::Posix, line), "{line}");
        }
    }

    #[test]
    fn test_profile_sources_env_follows_simple_assignments() {
        for content in [
            "vp_env=\"$HOME/.config/vite-plus/env\"\n. \"$vp_env\"",
            "vp_env=~/.config/vite-plus/env\n. \"$vp_env\"",
            "vp_dir=\"$HOME/.config/vite-plus\"\nsource \"${vp_dir}/env\"",
            "export VP_ENV=\"$HOME/.config/vite-plus/env\"\n. \"$VP_ENV\"",
            "vp_env=\"$HOME/.config/vite-plus/env\"; [ -f \"$vp_env\" ] && . \"$vp_env\"",
        ] {
            assert!(sources(Shell::Posix, content), "missed: {content:?}");
        }
        for content in [
            // An assignment alone does not load the file.
            "vp_env=\"$HOME/.config/vite-plus/env\"",
            // The last assignment wins.
            "vp_env=\"$HOME/.config/vite-plus/env\"\nvp_env=/tmp/other\n. \"$vp_env\"",
            "vp_env=\"$HOME/.config/vite-plus/env\"\nvp_env=\"$(pick_env)\"\n. \"$vp_env\"",
            // The shell expands the argument before a prefix assignment applies.
            "vp_env=\"$HOME/.config/vite-plus/env\" . \"$vp_env\"",
            // A quoted name makes a command word, not an assignment.
            "\"vp_env=$HOME/.config/vite-plus/env\"\n. \"$vp_env\"",
            // A variable without an assignment stays unresolved.
            ". \"$vp_env\"",
        ] {
            assert!(!sources(Shell::Posix, content), "accepted: {content:?}");
        }
    }

    #[test]
    fn test_profile_sources_env_keeps_values_of_conditional_assignments() {
        for content in [
            // `||` skips the fallback when the current env file exists.
            "vp_env=\"$HOME/.config/vite-plus/env\"\n\
             [ -f \"$vp_env\" ] || vp_env=\"$HOME/.vite-plus/env\"\n\
             . \"$vp_env\"",
            "vp_env=\"$HOME/.vite-plus/env\"\n\
             [ -f ~/.config/vite-plus/env ] && vp_env=~/.config/vite-plus/env\n\
             . \"$vp_env\"",
            // An assignment in a block may not run.
            "vp_env=\"$HOME/.config/vite-plus/env\"\n\
             if [ ! -f \"$vp_env\" ]; then\n\
             \x20 vp_env=\"$HOME/.vite-plus/env\"\n\
             fi\n\
             . \"$vp_env\"",
        ] {
            assert!(sources(Shell::Posix, content), "missed: {content:?}");
        }
        for content in [
            // A later unconditional assignment replaces every earlier value.
            "vp_env=\"$HOME/.config/vite-plus/env\"\n\
             [ -f \"$vp_env\" ] || vp_env=\"$HOME/.vite-plus/env\"\n\
             vp_env=/tmp/other\n\
             . \"$vp_env\"",
            "vp_env=\"$HOME/.config/vite-plus/env\"\n\
             if true; then :; fi\n\
             vp_env=/tmp/other\n\
             . \"$vp_env\"",
        ] {
            assert!(!sources(Shell::Posix, content), "accepted: {content:?}");
        }
    }

    #[test]
    fn test_profile_sources_env_follows_for_loop_values() {
        for (shell, content) in [
            (
                Shell::Posix,
                "for f in \"$HOME/.cargo/env\" \"$HOME/.config/vite-plus/env\"; do\n\
                 \x20 [ -r \"$f\" ] && . \"$f\"\n\
                 done",
            ),
            (Shell::Posix, "for f in ~/.cargo/env ~/.config/vite-plus/env; do . \"$f\"; done"),
            (Shell::Fish, "for f in ~/.cargo/env ~/.config/vite-plus/env\n    source $f\nend"),
        ] {
            assert!(sources(shell, content), "missed: {content:?}");
        }
        for content in [
            // A loop that only prints the paths does not load them.
            "for f in \"$HOME/.cargo/env\" \"$HOME/.config/vite-plus/env\"; do\n\
             \x20 echo \"$f\"\n\
             done",
            // The loop variable holds only the listed values.
            "for f in \"$HOME/.cargo/env\"; do . \"$f\"; done",
        ] {
            assert!(!sources(Shell::Posix, content), "accepted: {content:?}");
        }
    }

    #[test]
    fn test_profile_sources_env_reads_nushell_backtick_quotes() {
        let env_file = "/home/user/My Tools/vite-plus/env.nu";
        for line in [
            "source `~/My Tools/vite-plus/env.nu`",
            "source `/home/user/My Tools/vite-plus/env.nu`",
        ] {
            assert!(profile_sources_env(line, Shell::NuShell, env_file, HOME), "{line}");
        }
        // POSIX shells run the text in backticks as a command.
        let line = ". `~/My Tools/vite-plus/env.nu`";
        assert!(!profile_sources_env(line, Shell::Posix, env_file, HOME), "{line}");
    }

    #[test]
    fn test_profile_sources_env_joins_continued_lines() {
        // Each pair holds a wrapped profile and its single-line form.
        for pair in [
            [
                "for f in \\\n  \"$HOME/.cargo/env\" \\\n  \"$HOME/.config/vite-plus/env\"\n\
                 do\n  [ -r \"$f\" ] && . \"$f\"\ndone",
                "for f in \"$HOME/.cargo/env\" \"$HOME/.config/vite-plus/env\"\n\
                 do\n  [ -r \"$f\" ] && . \"$f\"\ndone",
            ],
            [
                "vp_env=\"$HOME/.config/vite-plus/env\"\n\
                 [ -f \"$vp_env\" ] ||\n  vp_env=\"$HOME/.vite-plus/env\"\n\
                 . \"$vp_env\"",
                "vp_env=\"$HOME/.config/vite-plus/env\"\n\
                 [ -f \"$vp_env\" ] || vp_env=\"$HOME/.vite-plus/env\"\n\
                 . \"$vp_env\"",
            ],
            [
                "[ -f ~/.config/vite-plus/env ] &&\n  . ~/.config/vite-plus/env",
                "[ -f ~/.config/vite-plus/env ] && . ~/.config/vite-plus/env",
            ],
            [". \\\n  \"$HOME/.config/vite-plus/env\"", ". \"$HOME/.config/vite-plus/env\""],
            // A backslash before a newline also joins lines in double quotes.
            [". \"$HOME/.config/vite-\\\nplus/env\"", ". \"$HOME/.config/vite-plus/env\""],
            // A comment ends at its line, also with a backslash at the end.
            [
                "# old setup \\\n. \"$HOME/.config/vite-plus/env\"",
                ". \"$HOME/.config/vite-plus/env\"",
            ],
            [
                "vp_env=\"$HOME/.config/vite-plus/env\"\r\n. \"$vp_env\"\r\n",
                "vp_env=\"$HOME/.config/vite-plus/env\"; . \"$vp_env\"",
            ],
        ] {
            for content in pair {
                assert!(sources(Shell::Posix, content), "missed: {content:?}");
            }
        }
        // A backslash in single quotes stays in the path.
        let content = ". '/home/user/.config/vite-plus/env\\\n'";
        assert!(!sources(Shell::Posix, content), "{content:?}");
    }

    #[test]
    #[cfg(not(windows))]
    fn test_profile_sources_env_resolves_unquoted_backslash_escapes() {
        assert!(sources(Shell::Posix, ". /home/user/.config/vite\\-plus/env"));
    }

    #[test]
    #[cfg(windows)]
    fn test_profile_sources_env_keeps_windows_separators() {
        let home = r"C:\Users\me";
        let env_file = r"C:\Users\me\.vite-plus\env.nu";
        for line in [
            r"source C:\Users\me\.vite-plus\env.nu",
            r"source 'C:\Users\me\.vite-plus\env.nu'",
            r#"source "C:\\Users\\me\\.vite-plus\\env.nu""#,
            r"source '~\.vite-plus\env.nu'",
            r"source ~\.vite-plus\env.nu",
            "source ~/.vite-plus/env.nu",
        ] {
            assert!(profile_sources_env(line, Shell::NuShell, env_file, home), "{line}");
        }
    }

    #[test]
    fn test_profile_sources_env_matches_escaped_special_characters() {
        // Setup escapes `$`, backticks, quotes and backslashes in double quotes.
        let home = "/home/a$b`c\\d\"e";
        let env_file = format!("{home}/.config/vite-plus/env");
        let line = ". \"/home/a\\$b\\`c\\\\d\\\"e/.config/vite-plus/env\"";
        assert!(profile_sources_env(line, Shell::Posix, &env_file, home), "{line}");
        // Nushell strings keep `$` and backticks literal.
        let line = "source \"/home/a$b`c\\\\d\\\"e/.config/vite-plus/env\"";
        assert!(profile_sources_env(line, Shell::NuShell, &env_file, home), "{line}");
        assert!(!profile_sources_env(
            "source \"$HOME/.config/vite-plus/env\"",
            Shell::NuShell,
            &env_file,
            home
        ));
        assert!(profile_sources_env(
            ". \"$HOME/.config/vite-plus/env\"",
            Shell::Posix,
            &env_file,
            home
        ));
    }

    #[test]
    fn test_shell_from_str() {
        // POSIX shells
        assert_eq!(Shell::from_str("sh"), Ok(Shell::Posix));
        assert_eq!(Shell::from_str("bash"), Ok(Shell::Posix));
        assert_eq!(Shell::from_str("zsh"), Ok(Shell::Posix));

        // Other shells
        assert_eq!(Shell::from_str("fish"), Ok(Shell::Fish));
        assert_eq!(Shell::from_str("nu"), Ok(Shell::NuShell));
        assert_eq!(Shell::from_str("nushell"), Ok(Shell::NuShell));
        assert_eq!(Shell::from_str("powershell"), Ok(Shell::PowerShell));
        assert_eq!(Shell::from_str("pwsh"), Ok(Shell::PowerShell));
        assert_eq!(Shell::from_str("cmd"), Ok(Shell::Cmd));

        // Case insensitive
        assert_eq!(Shell::from_str("SH"), Ok(Shell::Posix));
        assert_eq!(Shell::from_str("BASH"), Ok(Shell::Posix));
        assert_eq!(Shell::from_str("Fish"), Ok(Shell::Fish));
        assert_eq!(Shell::from_str("POWERSHELL"), Ok(Shell::PowerShell));
        assert_eq!(Shell::from_str("Nu"), Ok(Shell::NuShell));

        // Invalid
        assert!(Shell::from_str("posix").is_err());
        assert!(Shell::from_str("invalid").is_err());
        assert!(Shell::from_str("").is_err());
    }

    #[test]
    fn test_detect_shell_vp_shell_explicit() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_SHELL, std::ffi::OsStr::new("nu")),
            ],
            |_| {
                let shell = detect_shell();
                assert_eq!(shell, Shell::NuShell);
            },
        );
    }

    #[test]
    fn test_detect_shell_vp_shell_case_insensitive() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_SHELL, std::ffi::OsStr::new("POWERSHELL")),
            ],
            |_| {
                let shell = detect_shell();
                assert_eq!(shell, Shell::PowerShell);
            },
        );
    }

    #[test]
    fn test_detect_shell_vp_shell_pwsh_alias() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_SHELL, std::ffi::OsStr::new("pwsh")),
            ],
            |_| {
                let shell = detect_shell();
                assert_eq!(shell, Shell::PowerShell);
            },
        );
    }

    #[test]
    fn test_detect_shell_vp_shell_fish() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_SHELL, std::ffi::OsStr::new("fish")),
            ],
            |_| {
                let shell = detect_shell();
                assert_eq!(shell, Shell::Fish);
            },
        );
    }

    #[test]
    fn test_detect_shell_defaults_without_vp_shell() {
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, std::env::temp_dir())], |_| {
            let shell = detect_shell();
            if cfg!(windows) {
                assert_eq!(shell, Shell::Cmd);
            } else {
                assert_eq!(shell, Shell::Posix);
            }
        });
    }

    #[test]
    fn test_detect_shell_invalid_vp_shell_falls_back_to_default() {
        vp_shared::EnvConfig::with_vars(
            [
                (env_vars::VP_HOME, std::env::temp_dir().as_os_str()),
                (env_vars::VP_SHELL, std::ffi::OsStr::new("invalid")),
            ],
            |_| {
                let shell = detect_shell();
                if cfg!(windows) {
                    assert_eq!(shell, Shell::Cmd);
                } else {
                    assert_eq!(shell, Shell::Posix);
                }
            },
        );
    }
}
