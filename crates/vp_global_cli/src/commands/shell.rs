//! Shared shell detection and profile helpers.

use std::str::FromStr;

use directories::BaseDirs;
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

/// Whether `content` has a line that sources `env_file`.
///
/// Each line is split into shell words. A `.` or `source` word in command
/// position counts when its argument expands to `env_file`, so quoting and the
/// home spelling do not matter: `. "$HOME"/.config/vite-plus/env`,
/// `. ${HOME}/.config/vite-plus/env` and `. ~/.config/vite-plus/env` all count.
/// Comments and lines that only mention the path, such as
/// `# . "$HOME/.config/vite-plus/env"` or `echo ". $HOME/.config/vite-plus/env"`,
/// do not.
pub(crate) fn profile_sources_env(content: &str, env_file: &str, home: &str) -> bool {
    content.lines().any(|line| {
        let mut command_start = true;
        let mut tokens = split_shell_line(line, home).into_iter().peekable();
        while let Some(token) = tokens.next() {
            let ShellToken::Word(word) = token else {
                command_start = true;
                continue;
            };
            if command_start
                && matches!(word.as_str(), "." | "source")
                && matches!(tokens.peek(), Some(ShellToken::Word(path)) if same_path(path, env_file))
            {
                return true;
            }
            // Reserved words keep the next word in command position:
            // `if …; then . …`, and Fish's `test -f …; and source …`.
            command_start = command_start
                && matches!(
                    word.as_str(),
                    "!" | "{" | "if" | "then" | "elif" | "else" | "while" | "until" | "do" | "and"
                        | "or" | "not" | "begin" | "builtin" | "command"
                );
        }
        false
    })
}

enum ShellToken {
    Word(String),
    /// `;`, `&`, `|`, `(` or `)`: the next word starts a new command.
    Operator,
}

/// Split one profile line into words, stopping at a comment.
///
/// Each word is expanded as far as needed to compare it with a path: quotes
/// are removed, backslash escapes are resolved, and `$HOME`, `${HOME}` and a
/// leading `~` become `home`. A quoted leading `~` also expands, as it does
/// for Nushell's `source '~/…'`. Other variables stay literal.
fn split_shell_line(line: &str, home: &str) -> Vec<ShellToken> {
    fn finish_word(tokens: &mut Vec<ShellToken>, word: &mut String, in_word: &mut bool) {
        if std::mem::take(in_word) {
            tokens.push(ShellToken::Word(std::mem::take(word)));
        }
    }

    let mut tokens = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut chars = line.chars().peekable();
    while let Some(character) = chars.next() {
        match character {
            ' ' | '\t' | '<' | '>' => finish_word(&mut tokens, &mut word, &mut in_word),
            ';' | '&' | '|' | '(' | ')' => {
                finish_word(&mut tokens, &mut word, &mut in_word);
                tokens.push(ShellToken::Operator);
            }
            '#' if !in_word => break,
            // Windows paths use `\` as a separator, and Nushell keeps it literal
            // in bare words.
            '\\' if cfg!(windows) => {
                word.push(character);
                in_word = true;
            }
            '\\' => {
                word.extend(chars.next());
                in_word = true;
            }
            '\'' | '"' => {
                let word_start = !in_word;
                in_word = true;
                while let Some(quoted) = chars.next() {
                    match quoted {
                        _ if quoted == character => break,
                        '~' if word_start
                            && word.is_empty()
                            && chars
                                .peek()
                                .is_some_and(|&next| is_separator(next) || next == character) =>
                        {
                            word.push_str(home);
                        }
                        '\\' if character == '"'
                            && matches!(chars.peek(), Some('$' | '`' | '"' | '\\')) =>
                        {
                            word.extend(chars.next());
                        }
                        '$' if character == '"' => push_variable(&mut chars, &mut word, home),
                        _ => word.push(quoted),
                    }
                }
            }
            '$' => {
                push_variable(&mut chars, &mut word, home);
                in_word = true;
            }
            '~' if !in_word && chars.peek().is_none_or(|&next| is_separator(next)) => {
                word.push_str(home);
                in_word = true;
            }
            _ => {
                word.push(character);
                in_word = true;
            }
        }
    }
    finish_word(&mut tokens, &mut word, &mut in_word);
    tokens
}

/// Expand `$HOME` or `${HOME}` after a `$`. Keep other variables literal.
fn push_variable(
    chars: &mut std::iter::Peekable<std::str::Chars<'_>>,
    word: &mut String,
    home: &str,
) {
    let braced = chars.next_if_eq(&'{').is_some();
    let mut name = String::new();
    while let Some(character) =
        chars.next_if(|&c| if braced { c != '}' } else { c.is_ascii_alphanumeric() || c == '_' })
    {
        name.push(character);
    }
    let closed = braced && chars.next_if_eq(&'}').is_some();
    if name == "HOME" && closed == braced {
        word.push_str(home);
    } else {
        word.push('$');
        if braced {
            word.push('{');
        }
        word.push_str(&name);
        if closed {
            word.push('}');
        }
    }
}

/// Whether `character` separates path components.
fn is_separator(character: char) -> bool {
    character == '/' || (cfg!(windows) && character == '\\')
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
            // Nushell expands a quoted `~`.
            "source '~/.config/vite-plus/env'",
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
            assert!(profile_sources_env(content, ENV_FILE, HOME), "missed: {content:?}");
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
            assert!(!profile_sources_env(content, ENV_FILE, HOME), "accepted: {content:?}");
        }
    }

    #[test]
    #[cfg(not(windows))]
    fn test_profile_sources_env_resolves_unquoted_backslash_escapes() {
        assert!(profile_sources_env(". /home/user/.config/vite\\-plus/env", ENV_FILE, HOME));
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
            assert!(profile_sources_env(line, env_file, home), "{line}");
        }
    }

    #[test]
    fn test_profile_sources_env_matches_escaped_special_characters() {
        // Setup escapes `$`, backticks, quotes and backslashes in double quotes.
        let home = "/home/a$b`c\\d\"e";
        let env_file = format!("{home}/.config/vite-plus/env");
        let line = ". \"/home/a\\$b\\`c\\\\d\\\"e/.config/vite-plus/env\"";
        assert!(profile_sources_env(line, &env_file, home), "{line}");
        assert!(profile_sources_env(". \"$HOME/.config/vite-plus/env\"", &env_file, home));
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
