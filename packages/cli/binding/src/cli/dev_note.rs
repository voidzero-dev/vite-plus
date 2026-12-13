//! Suggest one alternative to bare `vp dev` in the package Vite will use.

use console::style;
use serde_json::Value;
use vp_app_target::root_has_intent_signal;
use vp_cli_help::script_note;
use vp_static_config::{FieldValue, resolve_static_config};
use vt_path::AbsolutePath;
use vt_str::{Str, format};

pub(super) fn resolve(cwd: &AbsolutePath) -> Option<Str> {
    let (dir, manifest) = script_note::package_for_note(cwd)?;
    let (action, command) = suggestion(cwd, dir, &manifest)?;
    let builtin = style("`vp dev`").for_stderr().blue().bright();
    let command = style(format!("`{command}`")).for_stderr().blue().bright();
    // The caller's shell stays in its original directory after package selection.
    Some(format!(
        "{builtin} starts Vite. To {action}, run {command} in `{}`.",
        dir.as_path().display()
    ))
}

fn suggestion(
    cwd: &AbsolutePath,
    dir: &AbsolutePath,
    manifest: &Value,
) -> Option<(&'static str, &'static str)> {
    if manifest["scripts"]["dev"].is_string() {
        return Some(("use the package's dev script", "vp run dev"));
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
            return Some(("use the package's dev task", "vp run dev"));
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
    fn prefers_the_project_command_and_skips_uncertain_tasks() {
        let temp = tempfile::tempdir().unwrap();
        let dir = AbsolutePathBuf::new(temp.path().to_owned()).unwrap();
        let manifest = json!({"dependencies": {"astro": "*"}});
        let config = dir.join("vite.config.ts");
        for (source, expected) in [
            (
                "export default { run: { tasks: { dev: { command: 'astro dev --open' } } } }",
                Some("vp run dev"),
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
        assert_eq!(suggestion(&dir, &dir, &scripts).unwrap().1, "vp run dev");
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
                assert!(resolve(&demo).is_none());
                fs::write(
                    app.join("package.json"),
                    "\u{feff}{\"devDependencies\":{\"nuxt\":\"*\"}}",
                )
                .unwrap();
                let note = resolve(&demo).unwrap();
                assert!(note.contains("vp exec nuxt dev"));
                assert!(note.contains(app.as_path().to_str().unwrap()));
                fs::write(demo.join("vite.config.ts"), "export default { root: 'playground' }")
                    .unwrap();
                assert!(resolve(&demo).is_none());
                fs::write(app.join("index.html"), "").unwrap();
                assert!(resolve(&app).is_none());
            },
        );
    }
}
