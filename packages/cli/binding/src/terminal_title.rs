//! Show the project in the terminal title while a command runs in it.

use clap::CommandFactory;
use vp_cli_help::script_note::nearest_package;
use vp_shared::{env_vars, terminal_title};
use vt_path::AbsolutePath;
use vt_str::{Str, format};

/// Show the name of the package around `directory`, and the command. Returns whether the
/// title changed.
pub(crate) fn set(directory: &AbsolutePath, args: &[String]) -> bool {
    // A task keeps the title of its `vp run`.
    std::env::var_os(env_vars::VP_RUN).is_none()
        && title(directory, args).is_some_and(|title| terminal_title::set(&title))
}

fn title(directory: &AbsolutePath, args: &[String]) -> Option<Str> {
    let (command, args) = args.split_first()?;
    let mut command_title = format!("vp {command}");
    match command.as_str() {
        "run" => {
            // The arguments after the task belong to the task.
            let parsed =
                vt::RunCommand::command().no_binary_name(true).try_get_matches_from(args).ok()?;
            if parsed.get_flag("json") {
                return None;
            }
            if let Some(task) = parsed.get_many::<Str>("task_and_args").and_then(|mut it| it.next())
            {
                command_title = format!("vp run {task}");
            }
        }
        "test" if prints_data(args) => return None,
        _ => {}
    }
    let (_, manifest) = nearest_package(directory)?;
    let name = manifest["name"].as_str().filter(|name| !name.is_empty())?;
    Some(format!("{name} - {command_title}"))
}

/// Whether Vitest prints data for a program. A title would be part of that data.
fn prints_data(args: &[String]) -> bool {
    let is_data = |reporter: &str| matches!(reporter, "json" | "junit" | "tap" | "tap-flat");
    args.iter().any(|arg| arg == "--json" || arg.strip_prefix("--reporter=").is_some_and(is_data))
        || args.windows(2).any(|pair| pair[0] == "--reporter" && is_data(&pair[1]))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn names_the_package_and_the_command() {
        let directory = tempfile::tempdir().unwrap();
        let root = AbsolutePath::new(directory.path()).unwrap();
        for (path, manifest) in [("web", r#"{"name":"@acme/web"}"#), ("unnamed", "{}")] {
            fs::create_dir(root.join(path)).unwrap();
            fs::write(root.join(path).join("package.json"), manifest).unwrap();
        }

        for (directory, args, expected) in [
            ("web", &["dev", "--port", "3000"][..], Some("@acme/web - vp dev")),
            ("web/missing", &["build"], Some("@acme/web - vp build")),
            ("unnamed", &["build"], None),
            ("web", &["test", "run", "src"], Some("@acme/web - vp test")),
            ("web", &["test", "--reporter=json"], None),
            ("web", &["test", "run", "--reporter", "junit"], None),
            ("web", &["test", "list", "--json"], None),
            ("web", &["test", "json", "--coverage.reporter=json"], Some("@acme/web - vp test")),
            ("web", &["run"], Some("@acme/web - vp run")),
            ("web", &["run", "--filter", "api", "api#dev"], Some("@acme/web - vp run api#dev")),
            ("web", &["run", "--json"], None),
            ("web", &["run", "--dry-run", "--json", "build"], None),
            ("web", &["run", "build", "--json"], Some("@acme/web - vp run build")),
        ] {
            let args: Vec<String> = args.iter().copied().map(String::from).collect();
            assert_eq!(title(&root.join(directory), &args).as_deref(), expected, "{args:?}");
        }
    }
}
