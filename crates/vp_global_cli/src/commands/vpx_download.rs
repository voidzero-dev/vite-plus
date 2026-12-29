//! The question before `vpx` downloads a package that is not installed.
//!
//! A mistyped name can be the name of somebody else's package, so a person at a terminal
//! decides. Nobody can answer in CI or in a program, and the command there is not typed by
//! hand, so `vpx` downloads the package without a question.

use std::fmt;

use dialoguer::{
    Select,
    theme::{ColorfulTheme, Theme},
};
use vp_shared::{EnvConfig, env_vars, output, progress};
use vt_path::AbsolutePath;

use super::shell::abbreviate_home_path;
use crate::{
    commands::env::{
        config::{self, VpxDownload},
        package_metadata::validate_package_name,
    },
    error::Error,
};

/// The answers: the label, whether it allows this download, and the setting that it saves.
const ANSWERS: [(&str, bool, Option<VpxDownload>); 4] = [
    ("Yes", true, None),
    ("No", false, None),
    ("Always allow downloads", true, Some(VpxDownload::Allow)),
    ("Never allow downloads", false, Some(VpxDownload::Deny)),
];

/// Whether `vpx` may download `spec`, which has no installed command.
pub async fn confirm(cwd: &AbsolutePath, spec: &str) -> Result<bool, Error> {
    // A path, a URL, or a Git repository names its source, as a version does.
    if validate_package_name(spec).is_err() {
        return Ok(true);
    }
    match config::load_config().await?.vpx_download {
        VpxDownload::Allow => return Ok(true),
        VpxDownload::Ask => {}
        VpxDownload::Deny => {
            output::error(&format!("vpx: command '{spec}' is not installed"));
            output::note(&format!("\"vpxDownload\" is \"deny\" in {}.", config_path()?));
            output::note(&format!(
                "Add its package to devDependencies, or run `vpx -y {spec}` to download and run it."
            ));
            return Ok(false);
        }
    }

    if is_installed(cwd, spec) {
        return Ok(true);
    }
    let Some((allowed, setting)) = ask(spec)? else {
        return Ok(true);
    };
    if let Some(setting) = setting {
        // Load the file again, because it can have changed while the question was open.
        let mut config = config::load_config().await?;
        config.vpx_download = setting;
        config::save_config(&config).await?;
        let value = serde_json::to_string(&setting)?;
        output::note(&format!("Saved \"vpxDownload\": {value} in {}.", config_path()?));
    }
    Ok(allowed)
}

fn config_path() -> Result<vt_str::Str, Error> {
    Ok(abbreviate_home_path(&config::get_config_path()?, &EnvConfig::get().user_home))
}

/// Whether the package is in a `node_modules` directory from `cwd` up. The lookup by command
/// misses it if its command has another name, as `tsc` of `typescript` has. The name is not a
/// mistake then. An alias has the directory, but holds a different package.
fn is_installed(cwd: &AbsolutePath, name: &str) -> bool {
    cwd.as_path().ancestors().any(|dir| {
        std::fs::read(dir.join("node_modules").join(name).join("package.json"))
            .ok()
            .and_then(|json| serde_json::from_slice::<serde_json::Value>(&json).ok())
            .is_some_and(|manifest| manifest["name"] == name)
    })
}

/// Ask on stderr, so that stdout has only the output of the command. Escape is a no. Returns
/// `None` if nobody can answer.
fn ask(spec: &str) -> Result<Option<(bool, Option<VpxDownload>)>, Error> {
    // A `dumb` terminal cannot show the list.
    if !crate::can_ask_on_stderr() || std::env::var_os("TERM").is_some_and(|term| term == "dumb") {
        return Ok(None);
    }
    // The list hides the cursor, and does not show it again if Ctrl+C ends the process. This
    // also fails if stdin gives no single keys: in a background job, which the shell stops when
    // it reads, or in a Git Bash window on Windows, where stdin is a pipe.
    let Some(input) = progress::block_input() else {
        return Ok(None);
    };
    input.discard_pending();
    let colors = ColorfulTheme::default();
    let with_milestones = MilestoneTheme(ColorfulTheme::default());
    let emit_milestones = std::env::var(env_vars::VP_EMIT_MILESTONES).as_deref() == Ok("1");
    let theme: &dyn Theme = if emit_milestones { &with_milestones } else { &colors };
    let selected = Select::with_theme(theme)
        .with_prompt(format!("`{spec}` is not installed. Download and run it?"))
        .items(ANSWERS.map(|(label, ..)| label))
        .default(0)
        .interact_opt()
        .map_err(|error| Error::Other(error.to_string().into()))?;
    Ok(Some(selected.map_or((false, None), |index| (ANSWERS[index].1, ANSWERS[index].2))))
}

/// Tells the snapshot runner when the list is on the screen. [`Select`] has no hook after it
/// draws the list, so this theme writes the last line itself.
struct MilestoneTheme(ColorfulTheme);

impl Theme for MilestoneTheme {
    fn format_prompt(&self, f: &mut dyn fmt::Write, prompt: &str) -> fmt::Result {
        self.0.format_prompt(f, prompt)
    }

    fn format_input_prompt_selection(
        &self,
        f: &mut dyn fmt::Write,
        prompt: &str,
        selected: &str,
    ) -> fmt::Result {
        self.0.format_input_prompt_selection(f, prompt, selected)
    }

    fn format_select_prompt_item(
        &self,
        f: &mut dyn fmt::Write,
        text: &str,
        active: bool,
    ) -> fmt::Result {
        if text != ANSWERS[ANSWERS.len() - 1].0 {
            return self.0.format_select_prompt_item(f, text, active);
        }
        let mut line = String::new();
        self.0.format_select_prompt_item(&mut line, text, active)?;
        eprint!("{line}");
        vt_pty_terminal_test_client::mark_milestone("select:vpx-download:ready");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn finds_an_installed_package_from_a_subdirectory() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let src = root.join("src");
        let package = root.join("node_modules/@acme/tool");
        std::fs::create_dir_all(src.as_path()).unwrap();
        std::fs::create_dir_all(package.as_path()).unwrap();
        assert!(!is_installed(&src, "@acme/tool"));

        let manifest = package.join("package.json");
        std::fs::write(manifest.as_path(), r#"{"name":"@acme/tool"}"#).unwrap();
        assert!(is_installed(&src, "@acme/tool"));
        assert!(!is_installed(&src, "@acme/tol"));

        // `"@acme/tool": "npm:@acme/other@1"` installs a different package under this name.
        std::fs::write(manifest.as_path(), r#"{"name":"@acme/other"}"#).unwrap();
        assert!(!is_installed(&src, "@acme/tool"));
    }
}
