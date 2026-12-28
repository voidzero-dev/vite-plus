//! The question before `vpx` downloads a package that is not installed.
//!
//! A mistyped name can be the name of somebody else's package, so by default the user
//! decides. A yes counts for that package only and for one day, because the name tracks
//! `latest`, which may be other code by then. `--yes` answers in advance.

use std::{
    collections::BTreeMap,
    io::Write,
    time::{SystemTime, UNIX_EPOCH},
};

use vp_shared::{EnvConfig, env_vars, output};
use vt_path::AbsolutePath;

use super::shell::abbreviate_home_path;
use crate::{
    commands::env::config::{self, VpxDownload},
    error::Error,
};

const ANSWERS_FILE_NAME: &str = "vpx-download.json";
const ANSWER_LIFETIME_SECS: u64 = 24 * 60 * 60;

/// The packages that the user agreed to download, with the time of the answer.
type Answers = BTreeMap<String, u64>;

/// Whether `vpx` may download `spec`, which is not installed. `yes` is the `--yes` flag.
pub async fn allow(spec: &str, yes: bool) -> Result<bool, Error> {
    let cache_dir = &EnvConfig::get().dirs.cache;
    if yes {
        remember(cache_dir, spec, now_secs());
        return Ok(true);
    }

    let mut settings = config::load_config().await?;
    let config_path =
        abbreviate_home_path(&config::get_config_path()?, &EnvConfig::get().user_home);

    let answer = match settings.vpx_download {
        VpxDownload::Allow => return Ok(true),
        VpxDownload::Ask if crate::can_ask_on_stderr() => {
            if is_remembered(&read_answers(cache_dir), spec, now_secs()) {
                return Ok(true);
            }
            ask(spec)
        }
        setting => {
            output::error(&format!("vpx: '{spec}' is not installed"));
            if setting == VpxDownload::Deny {
                output::note(&format!("\"vpxDownload\" is \"deny\" in {config_path}."));
            }
            output::note(&format!(
                "Add it to devDependencies, or run `vpx -y {spec}` to download and run it."
            ));
            return Ok(false);
        }
    };

    match answer {
        Answer::Yes => remember(cache_dir, spec, now_secs()),
        Answer::No => {}
        Answer::Never => {
            settings.vpx_download = VpxDownload::Deny;
            config::save_config(&settings).await?;
            output::note(&format!("Saved \"vpxDownload\": \"deny\" in {config_path}."));
        }
    }
    Ok(answer == Answer::Yes)
}

#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Yes,
    No,
    Never,
}

/// Return alone is a yes. Any other text is a no, and so is the end of the input, which
/// has no line ending.
fn parse_answer(input: &str) -> Answer {
    let is = |words: &[&str]| words.iter().any(|word| input.trim().eq_ignore_ascii_case(word));
    if !input.is_empty() && is(&["", "y", "yes"]) {
        Answer::Yes
    } else if is(&["never"]) {
        Answer::Never
    } else {
        Answer::No
    }
}

/// Ask on stderr, so that stdout has only the output of the command.
fn ask(spec: &str) -> Answer {
    let package = console::style(format!("`{spec}`")).for_stderr().blue().bright();
    eprint!("{package} is not installed. Download it from npm and run it? (Yes/no/never): ");
    if std::io::stderr().flush().is_err() {
        return Answer::No;
    }
    if std::env::var(env_vars::VP_EMIT_MILESTONES).as_deref() == Ok("1") {
        vt_pty_terminal_test_client::mark_milestone("text:vpx-download:ready");
    }
    crate::read_confirmation_input().map_or(Answer::No, |input| parse_answer(&input))
}

/// A missing or broken file has no answers, so `vpx` asks again.
fn read_answers(cache_dir: &AbsolutePath) -> Answers {
    std::fs::read(cache_dir.join(ANSWERS_FILE_NAME).as_path())
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

fn is_remembered(answers: &Answers, spec: &str, now: u64) -> bool {
    answers.get(spec).is_some_and(|answered_at| is_current(*answered_at, now))
}

/// A time in the future comes from a changed clock. It does not count, because the answer
/// could stay valid for years.
fn is_current(answered_at: u64, now: u64) -> bool {
    now.checked_sub(answered_at).is_some_and(|age| age < ANSWER_LIFETIME_SECS)
}

/// Save the yes for `spec` and drop the expired ones. The answer already covers this run,
/// so a failed write only means that the next run asks again.
fn remember(cache_dir: &AbsolutePath, spec: &str, now: u64) {
    let mut answers = read_answers(cache_dir);
    answers.retain(|_, answered_at| is_current(*answered_at, now));
    answers.insert(spec.to_owned(), now);
    let result = std::fs::create_dir_all(cache_dir.as_path())
        .and_then(|()| serde_json::to_vec(&answers).map_err(std::io::Error::other))
        .and_then(|data| {
            vp_shared::replace_file(&cache_dir.join(ANSWERS_FILE_NAME), data.as_slice())
        });
    if let Err(error) = result {
        tracing::debug!("vpx: failed to save the answer for {spec}: {error}");
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

#[cfg(test)]
mod tests {
    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn answers_default_to_yes() {
        for input in ["\n", "\r\n", "y\n", "Y\n", " yes \r\n", "YES\n"] {
            assert_eq!(parse_answer(input), Answer::Yes, "{input:?}");
        }
        for input in ["never\n", "NEVER\r\n"] {
            assert_eq!(parse_answer(input), Answer::Never, "{input:?}");
        }
        // The end of the input (Ctrl+D) and other text are not an agreement.
        for input in ["", "n\n", "no\n", "nope\n", "always\n"] {
            assert_eq!(parse_answer(input), Answer::No, "{input:?}");
        }
    }

    #[test]
    fn a_yes_counts_for_one_package_and_one_day() {
        let temp = tempfile::tempdir().unwrap();
        let cache_dir = AbsolutePathBuf::new(temp.path().join("cache")).unwrap();
        let answered_at = 1_800_000_000;
        assert!(!is_remembered(&read_answers(&cache_dir), "cowsay", answered_at));

        remember(&cache_dir, "cowsay", answered_at);
        let answers = read_answers(&cache_dir);
        assert!(is_remembered(&answers, "cowsay", answered_at));
        assert!(is_remembered(&answers, "cowsay", answered_at + ANSWER_LIFETIME_SECS - 1));
        assert!(!is_remembered(&answers, "cowsay", answered_at + ANSWER_LIFETIME_SECS));
        assert!(!is_remembered(&answers, "cowsay", answered_at - 1));
        assert!(!is_remembered(&answers, "cowsya", answered_at));

        // The next answer drops the expired one.
        remember(&cache_dir, "figlet", answered_at + ANSWER_LIFETIME_SECS);
        assert_eq!(read_answers(&cache_dir).into_keys().collect::<Vec<_>>(), ["figlet"]);
    }

    #[test]
    fn a_broken_file_has_no_answers_and_is_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let cache_dir = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        std::fs::write(cache_dir.join(ANSWERS_FILE_NAME).as_path(), "[1").unwrap();
        assert!(read_answers(&cache_dir).is_empty());

        remember(&cache_dir, "cowsay", 1);
        assert!(is_remembered(&read_answers(&cache_dir), "cowsay", 1));
    }
}
