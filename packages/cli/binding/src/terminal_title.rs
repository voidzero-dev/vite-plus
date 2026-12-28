//! Show the project in the terminal title while a command runs in it.

use clap::CommandFactory;
use serde_json::Value;
use vp_cli_help::script_note::nearest_package;
use vp_shared::{env_vars, terminal_title};
use vp_static_config::{FieldValue, read_static_config_entries};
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
        "test" if prints_data(directory, args) => return None,
        _ => {}
    }
    let (_, manifest) = nearest_package(directory)?;
    let name = manifest["name"].as_str().filter(|name| !name.is_empty())?;
    Some(format!("{name} - {command_title}"))
}

/// Whether Vitest prints only data for a program. A title would be part of that data.
fn prints_data(directory: &AbsolutePath, args: &[String]) -> bool {
    let mut reporters: Vec<Str> =
        option_values(args, &["--reporter"]).into_iter().map(Str::from).collect();
    if reporters.is_empty() {
        reporters = configured_reporters(directory, args);
    }
    let is_data = |reporter: &Str| matches!(&**reporter, "json" | "junit" | "tap" | "tap-flat");
    args.iter().any(|arg| arg == "--json")
        || (!reporters.is_empty() && reporters.iter().all(is_data))
}

/// The names of the reporters in the Vitest config, if they are literals. Vitest knows other
/// ones only after it runs the config, which is too late and too slow for a title.
fn configured_reporters(directory: &AbsolutePath, args: &[String]) -> Vec<Str> {
    let last = |names| option_values(args, names).pop();
    let root = directory.join(last(&["--root", "-r"]).unwrap_or_default());
    let config = match last(&["--config", "-c"]) {
        Some(config) => Some(root.join(config)),
        None => ["vitest", "vite"]
            .iter()
            .flat_map(|name| {
                ["ts", "mts", "cts", "js", "mjs", "cjs"].map(|ext| format!("{name}.config.{ext}"))
            })
            .map(|file| root.join(file))
            .find(|file| file.as_path().exists()),
    };
    let reporters = config.and_then(|config| {
        read_static_config_entries(&config, &["test"], "reporters").remove("reporters")
    });
    // Each reporter is a name, or an array of a name and options.
    match reporters {
        Some(FieldValue::Json(Value::String(name))) => vec![name.into()],
        Some(FieldValue::Json(Value::Array(reporters))) => reporters
            .iter()
            .map(|reporter| reporter.as_str().or(reporter[0].as_str()).unwrap_or_default().into())
            .collect(),
        _ => Vec::new(),
    }
}

/// The values of an option in `--name value` and `--name=value`.
fn option_values<'a>(args: &'a [String], names: &[&str]) -> Vec<&'a str> {
    let mut values = Vec::new();
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        let (name, value) =
            arg.split_once('=').map_or((arg, None), |(name, value)| (name, Some(value)));
        if names.contains(&name) {
            values.extend(value.or_else(|| args.next()));
        }
    }
    values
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
        let config =
            |reporters| std::format!("export default {{ test: {{ reporters: {reporters} }} }}");
        for (file, reporters) in [
            ("vite.config.ts", "['default', ['junit', { outputFile: 'junit.xml' }]]"),
            ("data.config.mjs", "[['json', { stdout: true }]]"),
            ("tap/vite.config.ts", "'tap'"),
        ] {
            let file = root.join("web").join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, config(reporters)).unwrap();
        }

        for (directory, args, expected) in [
            ("web", &["dev", "--port", "3000"][..], Some("@acme/web - vp dev")),
            ("web/missing", &["build"], Some("@acme/web - vp build")),
            ("unnamed", &["build"], None),
            ("web", &["test", "run", "src"], Some("@acme/web - vp test")),
            ("web", &["test", "--reporter=json"], None),
            ("web", &["test", "run", "--reporter", "junit"], None),
            ("web", &["test", "--reporter=json", "--reporter=dot"], Some("@acme/web - vp test")),
            ("web", &["test", "-c", "data.config.mjs"], None),
            (
                "web",
                &["test", "--config=data.config.mjs", "--reporter=dot"],
                Some("@acme/web - vp test"),
            ),
            ("web", &["test", "--root", "tap"], None),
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
