//! Show the project in the terminal title while a command runs in it.

use vp_cli_help::script_note::nearest_package;
use vp_shared::{env_vars, terminal_title};
use vt_path::AbsolutePath;
use vt_str::{Str, format};

/// Show the name of the package that `vp <args>` runs in, and the command.
pub(super) fn set(cwd: &AbsolutePath, args: &[String]) {
    // A task keeps the title of its `vp run`.
    if std::env::var_os(env_vars::VP_RUN).is_some() {
        return;
    }
    if let Some(title) = title(cwd, args) {
        terminal_title::set(&title);
    }
}

fn title(cwd: &AbsolutePath, args: &[String]) -> Option<Str> {
    let (command, args) = args.split_first()?;
    let mut command_title = format!("vp {command}");
    let mut directory = cwd.to_absolute_path_buf();
    // Read only the first argument. A later one can be the value of an option.
    if let Some(argument) = args.first().filter(|argument| !argument.starts_with('-')) {
        match command.as_str() {
            "run" => command_title = format!("vp run {argument}"),
            // This argument is the root for Vite. A path that does not exist leads to
            // the package around it.
            "dev" | "build" | "preview" => directory.push(argument),
            _ => {}
        }
    }
    let (_, manifest) = nearest_package(&directory)?;
    let name = manifest["name"].as_str().filter(|name| !name.is_empty())?;
    Some(format!("{name} - {command_title}"))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn names_the_package_and_the_command() {
        let directory = tempfile::tempdir().unwrap();
        let root = AbsolutePath::new(directory.path()).unwrap();
        for (path, manifest) in
            [(".", r#"{"name":"root"}"#), ("web", r#"{"name":"@acme/web"}"#), ("unnamed", "{}")]
        {
            fs::create_dir_all(root.join(path)).unwrap();
            fs::write(root.join(path).join("package.json"), manifest).unwrap();
        }

        for (args, expected) in [
            (&["test", "web"][..], Some("root - vp test")),
            (&["dev", "--port", "3000"], Some("root - vp dev")),
            (&["dev", "web"], Some("@acme/web - vp dev")),
            (&["build", "missing"], Some("root - vp build")),
            (&["preview", "unnamed"], None),
            (&["run"], Some("root - vp run")),
            (&["run", "web#dev", "--port", "3000"], Some("root - vp run web#dev")),
            (&["run", "--filter", "web", "dev"], Some("root - vp run")),
        ] {
            let args: Vec<String> = args.iter().copied().map(String::from).collect();
            assert_eq!(title(root, &args).as_deref(), expected, "{args:?}");
        }
    }
}
