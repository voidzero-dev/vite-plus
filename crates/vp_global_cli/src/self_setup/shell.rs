//! Persist shell entrypoints using the same profiles that env doctor and implode inspect.

use std::io::Write;

use vp_shared::EnvConfig;

use crate::{
    commands::{
        env::setup,
        shell::{
            ALL_SHELL_PROFILES, ShellProfileKind, ShellProfileRoot, resolve_profile_path,
            sources_env,
        },
    },
    error::Error,
};

/// Whether the profile already sources the env file in any recognized spelling.
///
/// The absolute and `$HOME`-relative spellings, raw and escaped for the
/// profile's shell, all count. Quoting that splits `$HOME` from the path
/// (`. "$HOME"/.config/vite-plus/env`) and `${HOME}` are normalized during the
/// match, while commented-out lines never count, so a working line is never
/// duplicated and a comment never suppresses the block.
fn profile_configured(
    existing: &str,
    absolute: &str,
    escaped: &str,
    relative: Option<&str>,
    escape: fn(&str) -> String,
) -> bool {
    let mut accepted = vec![absolute.to_string(), escaped.to_string()];
    if let Some(relative) = relative {
        accepted.push(relative.to_string());
        accepted.push(setup::escape_home_relative_double_quoted_path(relative, escape));
        // `~` expands to the same directory as `$HOME`.
        accepted.push(relative.replacen("$HOME", "~", 1));
    }
    sources_env(existing, &accepted)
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
        let escape = match shell {
            "fish" => setup::escape_fish_double_quoted_string,
            "nu" => setup::escape_nu_double_quoted_string,
            _ => setup::escape_posix_double_quoted_string,
        };
        let escaped = escape(&env);
        let source = if shell == "bash" || shell == "zsh" { "." } else { "source" };
        let line = format!("{source} \"{escaped}\"");
        let content = format!("# Vite+ bin (https://viteplus.dev)\n{line}\n");
        let relative = config
            .dirs
            .config
            .as_path()
            .strip_prefix(config.user_home.as_path())
            .ok()
            .map(|suffix| format!("$HOME/{}/{}", suffix.display(), profile.env_file));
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
                if profile_configured(&existing, &env, &escaped, relative.as_deref(), escape) {
                    continue;
                }
                let parent = path.parent().ok_or(Error::CliBinaryNotFound)?;
                tokio::fs::create_dir_all(parent).await?;
                let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
                write!(file, "\n{content}")?;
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

    const ABSOLUTE: &str = "/home/user/.config/vite-plus/env";
    const RELATIVE: Option<&str> = Some("$HOME/.config/vite-plus/env");
    const ESCAPE: fn(&str) -> String = setup::escape_posix_double_quoted_string;

    #[test]
    fn profile_configured_accepts_alternate_spellings() {
        for content in [
            // The block this setup writes itself.
            ". \"/home/user/.config/vite-plus/env\"\n",
            // User-written spellings that source the same file.
            "[ -f \"$HOME\"/.config/vite-plus/env ] && . \"$HOME\"/.config/vite-plus/env\n",
            ". \"$HOME\"/.config/vite-plus/env\n",
            ". ${HOME}/.config/vite-plus/env\n",
            ". \"${HOME}/.config/vite-plus/env\"\n",
            ". ~/.config/vite-plus/env\n",
        ] {
            assert!(
                profile_configured(content, ABSOLUTE, ABSOLUTE, RELATIVE, ESCAPE),
                "{content:?}"
            );
        }
    }

    #[test]
    fn profile_configured_rejects_comments_mentions_and_escapes() {
        for content in [
            // Commented-out lines never suppress the block.
            "# . \"$HOME/.config/vite-plus/env\"\n",
            "  # source \"$HOME/.config/vite-plus/env\"\n",
            // Mentions without a sourcing command do not configure the profile.
            "[ -f \"$HOME/.config/vite-plus/env\" ]\n",
            "echo . \"$HOME/.config/vite-plus/env\"\n",
            // Different installs never match.
            ". \"$HOME/other-install/env\"\n",
        ] {
            assert!(
                !profile_configured(content, ABSOLUTE, ABSOLUTE, RELATIVE, ESCAPE),
                "{content:?}"
            );
        }
    }

    #[test]
    fn profile_configured_matches_previously_written_escaped_paths() {
        // A path with a space is written backslash-escaped inside the block.
        let escaped = "/home/user/a\\ b/.config/vite-plus/env";
        let content = ". \"/home/user/a\\ b/.config/vite-plus/env\"\n";
        assert!(profile_configured(content, escaped, escaped, None, ESCAPE));
    }
}
