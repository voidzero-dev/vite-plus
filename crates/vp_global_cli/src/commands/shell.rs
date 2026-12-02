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

/// Whether the profile content contains an uncommented line that sources one of
/// the accepted env path spellings.
///
/// `accepted` holds normalized spellings of the env file: the absolute path and
/// every home-relative form (`$HOME/…`, `~…`). Shells expand `$HOME`, `${HOME}`
/// and `~` identically, and quoting may close around the variable, so the
/// sourcing argument is normalized before comparison. That way
/// `. "$HOME"/.config/vite-plus/env` and `. ${HOME}/.config/vite-plus/env`
/// count, while `# . "$HOME/.config/vite-plus/env"` and lines that only mention
/// the path do not.
pub(crate) fn sources_env(content: &str, accepted: &[String]) -> bool {
    // Accepted spellings go through the same normalization as the sourcing
    // argument, so backslash escapes written by the installer keep matching.
    let accepted: Vec<String> =
        accepted.iter().map(|accepted| normalize_sourcing_argument(accepted)).collect();
    content.lines().any(|line| line_sources_env(line, &accepted))
}

/// Whether a single line sources one of the accepted spellings.
fn line_sources_env(line: &str, accepted: &[String]) -> bool {
    let line = strip_comment(line.trim_start());
    for command in [". ", "source "] {
        let mut search = 0;
        while let Some(offset) = line[search..].find(command) {
            let start = search + offset;
            if starts_command(&line[..start])
                && command_argument(line, start + command.len()).is_some_and(|argument| {
                    accepted
                        .iter()
                        .any(|accepted| normalize_sourcing_argument(argument) == *accepted)
                })
            {
                return true;
            }
            search = start + 1;
        }
    }
    false
}

/// Whether a sourcing command at the end of `prefix` starts a shell command.
///
/// Commands begin at the start of a line and after list or group operators
/// (`;`, `&`, `|`, `(`, `{`), after `!`, and after the `then`, `else` and `do`
/// keywords, so `[ -f … ] && . …` and `if …; then . …; fi` count while prose
/// that merely mentions `. ` does not.
fn starts_command(prefix: &str) -> bool {
    let prefix = prefix.trim_end();
    prefix.is_empty()
        || prefix.ends_with([';', '&', '|', '(', '{', '!'])
        || prefix.ends_with(" then")
        || prefix.ends_with(" else")
        || prefix.ends_with(" do")
}

/// Read the first argument of the command whose source line continues after
/// `after_command`. Returns `None` for a missing argument or word-position comment.
fn command_argument(line: &str, after_command: usize) -> Option<&str> {
    let start = line[after_command..]
        .find(|character: char| !character.is_whitespace())
        .map_or(line.len(), |offset| after_command + offset);
    let bytes = line.as_bytes();
    let mut end = start;
    let mut quote = None;
    let mut seen = false;
    while end < bytes.len() {
        let byte = bytes[end];
        if let Some(open) = quote {
            // Inside double quotes, `\` escapes the next character; single quotes
            // keep every character literal.
            if byte == b'\\' && open == b'"' && end + 1 < bytes.len() {
                end += 2;
                continue;
            }
            if byte == open {
                quote = None;
            }
        } else {
            match byte {
                b'"' | b'\'' => {
                    quote = Some(byte);
                    seen = true;
                }
                b' ' | b'\t' | b';' | b'&' | b'|' => break,
                b'#' if end == start => return None,
                b'\\' if end + 1 < bytes.len() => {
                    end += 2;
                    seen = true;
                    continue;
                }
                _ => seen = true,
            }
        }
        end += 1;
    }
    seen.then(|| &line[start..end])
}

/// Truncate a line at an unquoted comment: outside quotes, `#` starts a comment
/// at a word boundary.
fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut quote = None;
    let mut word_start = true;
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if let Some(open) = quote {
            // Inside double quotes, `\` escapes the next character; single quotes
            // keep every character literal.
            if byte == b'\\' && open == b'"' && index + 1 < bytes.len() {
                index += 2;
                continue;
            }
            if byte == open {
                quote = None;
            }
        } else {
            match byte {
                b'"' | b'\'' => {
                    quote = Some(byte);
                    word_start = false;
                }
                b'#' if word_start => return &line[..index],
                b' ' | b'\t' | b';' | b'&' | b'|' | b'(' | b')' | b'{' | b'}' | b'!' => {
                    word_start = true;
                }
                b'\\' if index + 1 < bytes.len() => {
                    index += 2;
                    word_start = false;
                    continue;
                }
                _ => word_start = false,
            }
        }
        index += 1;
    }
    line
}

/// Normalize a sourcing argument for comparison with accepted spellings: unify
/// `${HOME}` with `$HOME` and drop quotes, which may close around the variable.
fn normalize_sourcing_argument(argument: &str) -> String {
    argument.replace("${HOME}", "$HOME").replace(['"', '\''], "")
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

    #[test]
    fn test_sources_env_matches_every_valid_spelling() {
        let accepted = &[
            "/home/user/.config/vite-plus/env".to_string(),
            "$HOME/.config/vite-plus/env".to_string(),
            "~/.config/vite-plus/env".to_string(),
        ];
        for content in [
            // Canonical spellings.
            ". \"/home/user/.config/vite-plus/env\"\n",
            ". $HOME/.config/vite-plus/env\n",
            "source \"$HOME/.config/vite-plus/env\"\n",
            "source '~/.config/vite-plus/env'\n",
            // The issue's spelling: the quote closes around $HOME.
            "[ -f \"$HOME\"/.config/vite-plus/env ] && . \"$HOME\"/.config/vite-plus/env\n",
            ". \"$HOME\"/.config/vite-plus/env\n",
            // Brace expansion and compound commands.
            ". ${HOME}/.config/vite-plus/env\n",
            "source \"${HOME}/.config/vite-plus/env\"\n",
            "[ -f ~/.config/vite-plus/env ] || . ~/.config/vite-plus/env\n",
            "if [ -f x ]; then . \"$HOME/.config/vite-plus/env\"; fi\n",
            // Inline comments and redirects after the path still count.
            ". \"$HOME/.config/vite-plus/env\" # existing setup\n",
            ". \"$HOME/.config/vite-plus/env\" >/dev/null 2>&1\n",
        ] {
            assert!(sources_env(content, accepted), "missed: {content:?}");
        }
    }

    #[test]
    fn test_sources_env_rejects_comments_and_mentions() {
        let accepted = &[
            "/home/user/.config/vite-plus/env".to_string(),
            "$HOME/.config/vite-plus/env".to_string(),
            "~/.config/vite-plus/env".to_string(),
        ];
        for content in [
            // Commented-out sourcing never counts.
            "# . \"$HOME/.config/vite-plus/env\"\n",
            "  # source \"$HOME/.config/vite-plus/env\"\n",
            "echo done # && . \"$HOME/.config/vite-plus/env\"\n",
            // Mentions without a sourcing command do not count.
            "echo . \"$HOME/.config/vite-plus/env\"\n",
            "[ -f \"$HOME/.config/vite-plus/env\" ]\n",
            "export VP_ENV=\"$HOME/.config/vite-plus/env\"\n",
            "echo \"run: . $HOME/.config/vite-plus/env\" yourself\n",
            // Related but different paths do not count.
            ". \"$HOME/.config/vite-plus/env.fish\"\n",
            ". \"$HOME/other-install/env\"\n",
            "",
        ] {
            assert!(!sources_env(content, accepted), "accepted: {content:?}");
        }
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
