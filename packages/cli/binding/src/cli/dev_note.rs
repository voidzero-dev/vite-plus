//! Suggest one alternative to bare `vp dev` in the package Vite will use.

use std::{borrow::Cow, path::Path};

use console::style;
use cow_utils::CowUtils;
use serde_json::Value;
use vp_app_target::root_has_intent_signal;
use vp_cli_help::{error::format_command_args, script_note};
use vp_static_config::{FieldValue, resolve_static_config};
use vt_path::AbsolutePath;
use vt_str::{Str, format};

pub(super) fn resolve(cwd: &AbsolutePath, invocation_dir: Option<&Path>) -> Option<Str> {
    let (dir, manifest) = script_note::package_for_note(cwd)?;
    let (action, command) = suggestion(cwd, dir, &manifest)?;
    let builtin = style("`vp dev`").for_stderr().blue().bright();
    let (command, location) =
        match invocation_dir.and_then(|origin| command_from(command, origin, dir.as_path())) {
            Some(command) => (command, Str::default()),
            // Keep the directory separate for unsafe paths or an older global CLI.
            None => (command.into(), format!(" in `{}`", dir.as_path().display())),
        };
    let command = style(format!("`{command}`")).for_stderr().blue().bright();
    Some(format!("{builtin} starts Vite. To {action}, run {command}{location}."))
}

fn command_from(command: &str, origin: &Path, dir: &Path) -> Option<Str> {
    if origin == dir {
        return Some(command.into());
    }
    let relative = pathdiff::diff_paths(dir, origin);
    let path = relative.as_deref().unwrap_or(dir).to_str()?;
    // A backslash is a valid filename character on Unix.
    let mut path = if cfg!(windows) { path.cow_replace('\\', "/") } else { Cow::Borrowed(path) };
    // Avoid passing a leading dash as an option.
    if path.starts_with('-') {
        path.to_mut().insert_str(0, "./");
    }
    let chdir = format_command_args(Some(&path), &[])?;
    let (program, args) = command.split_once(' ')?;
    Some(format!("{program} {chdir} {args}"))
}

fn suggestion(
    cwd: &AbsolutePath,
    dir: &AbsolutePath,
    manifest: &Value,
) -> Option<(&'static str, &'static str)> {
    let scripts = &manifest["scripts"];
    if let Some(script) = scripts["dev"].as_str() {
        // Running the script starts in the package and repeats target selection.
        if script.trim() == "vp dev"
            && cwd == dir
            && !scripts["predev"].is_string()
            && !scripts["postdev"].is_string()
            && !vp_app_target::needs_elicitation("dev", dir)
        {
            return None;
        }
        return Some(("use the package's dev script", "vpr dev"));
    }

    // Only inspect config for direct dependencies with a separate dev CLI.
    let mut frameworks = ["astro", "nuxt", "vitepress"].into_iter().filter(|name| {
        manifest["dependencies"][*name].is_string()
            || manifest["devDependencies"][*name].is_string()
    });
    let framework = frameworks.next()?;
    let config = resolve_static_config(dir);
    match config.get("run") {
        Some(FieldValue::Json(run)) if run["tasks"].get("dev").is_some() => {
            return Some(("use the package's dev task", "vpr dev"));
        }
        // Never execute a dynamic config or recommend bypassing a possible task.
        Some(FieldValue::NonStatic) => return None,
        _ => {}
    }

    // A package may host a Vite app alongside its framework documentation.
    if frameworks.next().is_some()
        || root_has_intent_signal(&config, dir, "dev")
        || (cwd != dir && root_has_intent_signal(&resolve_static_config(cwd), cwd, "dev"))
    {
        return None;
    }
    match framework {
        "astro" => Some(("start Astro", "vp exec astro dev")),
        "nuxt" => Some(("start Nuxt", "vp exec nuxt dev")),
        "vitepress" if dir.join(".vitepress").as_path().is_dir() => {
            Some(("start VitePress", "vp exec vitepress dev"))
        }
        "vitepress" if dir.join("docs/.vitepress").as_path().is_dir() => {
            Some(("start VitePress", "vp exec vitepress dev docs"))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;
    use vp_shared::{EnvConfig, env_vars};
    use vt_path::AbsolutePathBuf;

    use super::*;

    #[test]
    fn formats_commands_relative_to_the_shell() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for (dir, command, expected) in [
            ("", "vpr dev", Some("vpr dev")),
            ("apps/web", "vp exec nuxt dev", Some("vp -C apps/web exec nuxt dev")),
            ("apps/my app", "vpr dev", Some(r#"vpr -C "apps/my app" dev"#)),
            (
                r"apps\my app",
                "vpr dev",
                Some(if cfg!(windows) {
                    r#"vpr -C "apps/my app" dev"#
                } else {
                    r#"vpr -C "apps\my app" dev"#
                }),
            ),
            (
                "packages/site",
                "vp exec vitepress dev docs",
                Some("vp -C packages/site exec vitepress dev docs"),
            ),
            ("-app", "vpr dev", Some("vpr -C ./-app dev")),
            ("apps/$web", "vpr dev", None),
        ] {
            assert_eq!(command_from(command, root, &root.join(dir)).as_deref(), expected, "{dir}");
        }
    }

    #[test]
    fn keeps_the_directory_separate_when_the_shell_cannot_use_the_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let app = root.join("$web");
        fs::create_dir(&app).unwrap();
        fs::write(app.join("package.json"), r#"{"scripts":{"dev":"nuxt dev"}}"#).unwrap();
        EnvConfig::with_vars(
            [(env_vars::VP_RUN, None::<&str>), ("npm_lifecycle_event", None)],
            |_| {
                for origin in [Some(root.as_path()), None] {
                    let note = resolve(&app, origin).unwrap();
                    assert!(note.contains("`vpr dev`"));
                    assert!(
                        note.ends_with(
                            vt_str::format!(" in `{}`.", app.as_path().display()).as_str()
                        )
                    );
                }
            },
        );
    }

    #[test]
    fn skips_only_an_equivalent_dev_script_without_falling_back_to_astro() {
        let temp = tempfile::tempdir().unwrap();
        let dir = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let mut manifest =
            json!({"dependencies": {"astro": "*"}, "scripts": {"dev": "  vp dev  "}});
        assert_eq!(suggestion(&dir, &dir, &manifest), None);
        assert_eq!(suggestion(&dir.join("demo"), &dir, &manifest).unwrap().1, "vpr dev");
        for hook in ["predev", "postdev"] {
            let mut with_hook = manifest.clone();
            with_hook["scripts"][hook] = json!("node setup.js");
            assert_eq!(suggestion(&dir, &dir, &with_hook).unwrap().1, "vpr dev");
        }
        fs::write(dir.join("vite.config.ts"), "export default { defaultPackage: './app' }")
            .unwrap();
        assert_eq!(suggestion(&dir, &dir, &manifest).unwrap().1, "vpr dev");
        fs::remove_file(dir.join("vite.config.ts")).unwrap();
        for script in [
            "vp dev --host",
            "vp dev --mode staging",
            "nuxt dev",
            "astro dev",
            r#"concurrently "vp dev" "node api.js""#,
        ] {
            manifest["scripts"]["dev"] = json!(script);
            assert_eq!(suggestion(&dir, &dir, &manifest).unwrap().1, "vpr dev", "{script}");
        }
    }

    #[test]
    fn prefers_the_project_command_and_skips_uncertain_tasks() {
        let temp = tempfile::tempdir().unwrap();
        let dir = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let manifest = json!({"dependencies": {"astro": "*"}});
        let config = dir.join("vite.config.ts");
        for (source, expected) in [
            ("export default { run: { tasks: { dev: { command: 'vp dev' } } } }", Some("vpr dev")),
            (
                "export default { run: { tasks: { dev: { command: 'astro dev --open' } } } }",
                Some("vpr dev"),
            ),
            (
                "export default { run: { tasks: { build: 'astro build' } } }",
                Some("vp exec astro dev"),
            ),
            ("import tasks from './tasks'; export default { run: { tasks } }", None),
            ("export { default } from './shared'", None),
        ] {
            fs::write(&config, source).unwrap();
            assert_eq!(suggestion(&dir, &dir, &manifest).map(|(_, cmd)| cmd), expected, "{source}");
        }
        let scripts =
            json!({"dependencies": {"astro": "*"}, "scripts": {"dev": "astro dev --open"}});
        assert_eq!(suggestion(&dir, &dir, &scripts).unwrap().1, "vpr dev");
    }

    #[test]
    fn only_suggests_a_single_direct_framework() {
        let temp = tempfile::tempdir().unwrap();
        let dir = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        for manifest in [
            json!({"peerDependencies": {"astro": "*"}}),
            json!({"optionalDependencies": {"nuxt": "*"}}),
            json!({"dependencies": {"@sveltejs/kit": "*", "@nuxt/kit": "*"}}),
            json!({"dependencies": {"astro": "*"}, "devDependencies": {"nuxt": "*"}}),
        ] {
            assert_eq!(suggestion(&dir, &dir, &manifest), None, "{manifest}");
        }
    }

    #[test]
    fn vitepress_requires_a_known_docs_root() {
        let temp = tempfile::tempdir().unwrap();
        let dir = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let manifest = json!({"devDependencies": {"vitepress": "*"}});
        let command = || suggestion(&dir, &dir, &manifest).map(|(_, cmd)| cmd);
        assert_eq!(command(), None);
        fs::create_dir_all(dir.join("docs/.vitepress")).unwrap();
        assert_eq!(command(), Some("vp exec vitepress dev docs"));
        fs::create_dir(dir.join(".vitepress")).unwrap();
        assert_eq!(command(), Some("vp exec vitepress dev"));
        fs::write(dir.join("index.html"), "").unwrap();
        assert_eq!(command(), None);
    }

    #[test]
    fn checks_the_nearest_package_and_respects_vite_apps_in_subdirectories() {
        let temp = tempfile::tempdir().unwrap();
        let root = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let app = root.join("app");
        let demo = app.join("demo");
        fs::create_dir_all(&demo).unwrap();
        fs::write(root.join("package.json"), r#"{"scripts":{"dev":"astro dev"}}"#).unwrap();
        fs::write(app.join("package.json"), "{}").unwrap();
        EnvConfig::with_vars(
            [(env_vars::VP_RUN, None::<&str>), ("npm_lifecycle_event", None)],
            |_| {
                assert!(resolve(&demo, Some(demo.as_path())).is_none());
                fs::write(
                    app.join("package.json"),
                    "\u{feff}{\"devDependencies\":{\"nuxt\":\"*\"}}",
                )
                .unwrap();
                let note = resolve(&demo, Some(demo.as_path())).unwrap();
                assert!(note.contains("vp -C .. exec nuxt dev"));
                fs::write(demo.join("vite.config.ts"), "export default { root: 'playground' }")
                    .unwrap();
                assert!(resolve(&demo, Some(demo.as_path())).is_none());
                fs::write(app.join("index.html"), "").unwrap();
                assert!(resolve(&app, Some(app.as_path())).is_none());
            },
        );
    }
}
