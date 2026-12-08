//! Persist shell entrypoints using the same profiles that env doctor and implode inspect.

use std::io::Write;

use vp_shared::EnvConfig;

use crate::{
    commands::{
        env::setup,
        shell::{ALL_SHELL_PROFILES, ShellProfileKind, ShellProfileRoot, resolve_profile_path},
    },
    error::Error,
};

/// The comment line above each entrypoint that setup and the installers write.
const PROFILE_HEADER: &str = "# Vite+ bin (https://viteplus.dev)";

/// Point the last Vite+ block in `content` at `line` and return the result.
///
/// A block is [`PROFILE_HEADER`] followed by a `. "<dir>/env"` line, the form
/// that setup and the installers write in POSIX profiles. The shell runs the
/// last block after the others, so this update has the effect of an appended
/// block without one more block for each installation. Return `None` when
/// `content` has no such block.
fn replace_last_block(content: &str, line: &str) -> Option<String> {
    let lines: Vec<&str> = content.split_inclusive('\n').collect();
    let source = 1 + lines.windows(2).rposition(|pair| {
        pair[0].trim_end() == PROFILE_HEADER && is_env_source_line(pair[1].trim_end())
    })?;
    let old = lines[source];
    let ending = &old[old.trim_end_matches(['\r', '\n']).len()..];
    let mut updated = String::with_capacity(content.len() + line.len());
    for (index, text) in lines.iter().enumerate() {
        if index == source {
            updated.push_str(line);
            updated.push_str(ending);
        } else {
            updated.push_str(text);
        }
    }
    Some(updated)
}

fn is_env_source_line(line: &str) -> bool {
    line.strip_prefix(". \"")
        .and_then(|rest| rest.strip_suffix("/env\""))
        .is_some_and(|dir| !dir.is_empty())
}

pub(super) async fn configure() -> Result<(), Error> {
    let config = EnvConfig::get();
    for profile in ALL_SHELL_PROFILES {
        let shell = match profile.root {
            ShellProfileRoot::Zsh => "zsh",
            ShellProfileRoot::Home => "bash",
            ShellProfileRoot::Fish => "fish",
            ShellProfileRoot::NushellConfig => continue,
            ShellProfileRoot::NushellData => "nu",
        };
        if super::find_on_path(shell).is_none() {
            continue;
        }
        // Fish and Nushell use managed snippets; never rewrite the user's main config.
        if shell == "fish" && matches!(profile.kind, ShellProfileKind::Main) {
            continue;
        }
        let mut path = resolve_profile_path(profile, &config.user_home);
        if shell == "nu" {
            let result = tokio::process::Command::new("nu")
                .args(["-c", "$nu.vendor-autoload-dirs | last"])
                .output()
                .await?;
            if !result.status.success() {
                return Err(Error::Other(
                    "Could not determine Nushell vendor autoload directory".into(),
                ));
            }
            let directory = String::from_utf8_lossy(&result.stdout).trim().to_string();
            path = vt_path::AbsolutePathBuf::new(directory.into())
                .ok_or_else(|| {
                    Error::Other("Nushell returned a non-absolute autoload directory".into())
                })?
                .join("vite-plus.nu");
        }
        let env = config.dirs.config.join(profile.env_file).to_string();
        let escaped = match shell {
            "fish" => setup::escape_fish_double_quoted_string(&env),
            "nu" => setup::escape_nu_double_quoted_string(&env),
            _ => setup::escape_posix_double_quoted_string(&env),
        };
        let source = if shell == "bash" || shell == "zsh" { "." } else { "source" };
        let line = format!("{source} \"{escaped}\"");
        let content = format!("{PROFILE_HEADER}\n{line}\n");
        match profile.kind {
            ShellProfileKind::Snippet => {
                let parent = path.parent().ok_or(Error::CliBinaryNotFound)?;
                tokio::fs::create_dir_all(parent).await?;
                tokio::fs::write(&path, content).await?;
            }
            ShellProfileKind::Main => {
                if !path.as_path().exists() && profile.path != ".zshenv" {
                    continue;
                }
                let existing = match tokio::fs::read_to_string(&path).await {
                    Ok(content) => content,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
                    Err(error) => return Err(error.into()),
                };
                // Skip a profile that already sources the env file.
                if profile.sources_env(
                    &existing,
                    config.dirs.config.as_path(),
                    config.user_home.as_path(),
                ) {
                    continue;
                }
                let parent = path.parent().ok_or(Error::CliBinaryNotFound)?;
                tokio::fs::create_dir_all(parent).await?;
                if let Some(updated) = replace_last_block(&existing, &line) {
                    // Write through the path, as implode does, so a symlinked profile stays a link.
                    tokio::fs::write(&path, updated).await?;
                } else {
                    let mut file =
                        std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
                    write!(file, "\n{content}")?;
                }
            }
        }
    }
    #[cfg(windows)]
    {
        let bin = setup::escape_powershell_single_quoted_string(&config.dirs.bin.to_string());
        let fallback =
            setup::escape_powershell_single_quoted_string(&config.dirs.fallback_bin().to_string());
        let script = format!(
            "$bin = '{bin}'; $fallback = '{fallback}'; $path = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object {{ $_ -and $_ -ne $bin -and $_ -ne $fallback }}); [Environment]::SetEnvironmentVariable('Path', ((@($bin) + $path + @($fallback)) -join ';'), 'User')"
        );
        let result = tokio::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .await?;
        if !result.status.success() {
            return Err(Error::Other(
                format!(
                    "Could not configure user PATH: {}",
                    String::from_utf8_lossy(&result.stderr)
                )
                .into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NEW: &str = ". \"/new/vite-plus/env\"";

    #[test]
    fn replace_last_block_updates_only_the_last_block() {
        let content = format!(
            "# mine\n\n{PROFILE_HEADER}\n. \"/old/env\"\n\nexport A=1\n\n{PROFILE_HEADER}\n. \"$HOME/.vite-plus/env\"\nexport B=2\n"
        );
        assert_eq!(
            replace_last_block(&content, NEW).as_deref(),
            Some(
                format!(
                    "# mine\n\n{PROFILE_HEADER}\n. \"/old/env\"\n\nexport A=1\n\n{PROFILE_HEADER}\n{NEW}\nexport B=2\n"
                )
                .as_str()
            )
        );
    }

    #[test]
    fn replace_last_block_keeps_line_endings() {
        let crlf = format!("{PROFILE_HEADER}\r\n. \"/old/env\"\r\nexport A=1\r\n");
        assert_eq!(
            replace_last_block(&crlf, NEW),
            Some(format!("{PROFILE_HEADER}\r\n{NEW}\r\nexport A=1\r\n"))
        );
        let no_final_newline = format!("{PROFILE_HEADER}\n. \"/old/env\"");
        assert_eq!(
            replace_last_block(&no_final_newline, NEW),
            Some(format!("{PROFILE_HEADER}\n{NEW}"))
        );
    }

    #[test]
    fn replace_last_block_needs_a_header_and_an_env_source() {
        assert_eq!(replace_last_block("export A=1\n", NEW), None);
        assert_eq!(replace_last_block(". \"/old/env\"\n", NEW), None);
        // A header whose next line is not a plain env source is not a block.
        let edited = format!("{PROFILE_HEADER}\n[ -f /old/env ] && . \"/old/env\"\n");
        assert_eq!(replace_last_block(&edited, NEW), None);
        let other_file = format!("{PROFILE_HEADER}\n. \"/old/env.sh\"\n");
        assert_eq!(replace_last_block(&other_file, NEW), None);
    }
}
