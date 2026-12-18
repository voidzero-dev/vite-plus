//! Task suggestions must work before a user has agreed to run any project code.
//! Read manifests and statically known tasks, never the task runner's output.

use std::{collections::BTreeSet, ffi::OsStr};

use clap_complete::CompletionCandidate;
use serde_json::Value;
use vp_static_config::{FieldValue, resolve_static_config_entries};
use vt_path::AbsolutePath;
use vt_str::Str;
use vt_workspace::{discover_package_graph, package_graph::IndexedPackageGraph};

pub(crate) fn complete(current: &OsStr) -> Vec<CompletionCandidate> {
    // The launcher has already applied a leading -C for this request.
    let Ok(cwd) = vt_path::current_dir() else { return Vec::new() };
    candidates(&cwd, &task_prefix(current))
}

fn task_prefix(current: &OsStr) -> Str {
    current
        .to_string_lossy()
        .replace("\\#", "#")
        .replace("\\:", ":")
        .trim_matches(['"', '\''])
        .into()
}

// Only insert plain names. The completer supplies the '#' separator itself.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.starts_with("//")
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '.' | '_' | ':' | '@' | '/' | '+' | '-'))
}

fn is_static_command(value: &FieldValue) -> bool {
    match value {
        FieldValue::Json(Value::String(_)) => true,
        FieldValue::Json(Value::Array(parts)) => parts.iter().all(Value::is_string),
        _ => false,
    }
}

fn candidates(cwd: &AbsolutePath, prefix: &str) -> Vec<CompletionCandidate> {
    let Ok(graph) = discover_package_graph(cwd) else { return Vec::new() };
    let indexed = IndexedPackageGraph::index(graph);
    let current = indexed.get_package_index_from_cwd(cwd);
    let graph = indexed.package_graph();
    let mut packages: Vec<_> = graph.node_indices().collect();
    // Match the task list's package order and qualify only other packages.
    packages.sort_unstable_by_key(|&idx| &graph[idx].package_json.name);

    let mut result = Vec::new();
    for idx in packages {
        let package = &graph[idx];
        let manifest = &package.package_json;
        let qualifier = if Some(idx) == current {
            Str::default()
        } else {
            let name = &manifest.name;
            if !valid_name(name)
                || indexed.get_package_indices_by_name(name).is_some_and(|ids| ids.len() > 1)
            {
                continue;
            }
            vt_str::format!("{name}#")
        };
        // Skip parsing configs in packages which cannot match a partial name.
        let task_prefix = match prefix.strip_prefix(qualifier.as_str()) {
            Some(rest) => rest,
            None if qualifier.starts_with(prefix) => "",
            None => continue,
        };
        let mut names: BTreeSet<&str> = manifest.scripts.keys().map(Str::as_str).collect();
        let tasks =
            resolve_static_config_entries(&package.absolute_path, &["run", "tasks"], "command");
        for (name, command) in &tasks {
            // A task defined in both sources is a conflict even if its command is dynamic.
            if names.remove(name.as_ref()) {
                continue;
            }
            if is_static_command(command) {
                names.insert(name);
            }
        }
        for name in names {
            if valid_name(name) && name.starts_with(task_prefix) {
                result.push(CompletionCandidate::new(format!("{qualifier}{name}")));
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn project_with_manifest(manifest: &str) -> tempfile::TempDir {
        let project = tempfile::tempdir().unwrap();
        fs::write(project.path().join("package.json"), manifest).unwrap();
        project
    }

    fn labels(cwd: &AbsolutePath, word: &str) -> Vec<String> {
        candidates(cwd, &task_prefix(OsStr::new(word)))
            .into_iter()
            .map(|candidate| {
                assert!(candidate.get_help().is_none(), "never display a script's command");
                candidate.get_value().to_str().unwrap().to_owned()
            })
            .collect()
    }

    #[test]
    fn lists_only_unambiguous_plain_names_from_scripts_and_static_tasks() {
        let project = project_with_manifest(
            r##"{
            "scripts": {
                "test:unit": "run tests",
                "build": "echo build",
                "empty_desc": "",
                "//": "comment",
                "# comment": "comment",
                "with spaces": "",
                "other#task": "",
                "control\u001b": "",
                "multi\nline": "",
                "foo|bar": "",
                "--flag": ""
            }
        }"##,
        );
        let cwd = AbsolutePath::new(project.path()).unwrap();
        fs::write(
            cwd.join("vite.config.ts"),
            r#"
            import { defineConfig } from 'vite-plus';
            export default defineConfig({
                plugins: [somePlugin()],
                run: { tasks: {
                    build: 'conflicts with the manifest',
                    'test:types': { command: 'check types' },
                    lint: ['first', 'second'],
                    dev: 'serve',
                    invalid: null,
                    mixed: ['first', 5],
                    'invalid task': 'skip',
                }, bail: process.env.CI === 'true' },
            });
        "#,
        )
        .unwrap();

        assert_eq!(labels(cwd, ""), ["dev", "empty_desc", "lint", "test:types", "test:unit"]);
        assert_eq!(labels(cwd, r"test\:u"), ["test:unit"]);
        assert_eq!(labels(cwd, "'test:unit'"), ["test:unit"]);
        assert!(labels(cwd, "unknown").is_empty());
    }

    #[test]
    fn completes_literal_commands_independently_of_dynamic_tasks_and_options() {
        let project =
            project_with_manifest(r#"{"scripts":{"check:types":"tsc","check:conflict":"other"}}"#);
        let cwd = AbsolutePath::new(project.path()).unwrap();
        fs::write(
            cwd.join("vite.config.ts"),
            r"
            const command = 'vp test';
            export default { run: { tasks: {
                'check:docs': 'vp build',
                'check:unit': { command },
                'check:lint': { command: 'vp lint', cache: { untrackedEnv: getEnv() } },
                'check:conflict': { command },
                'check:later': 'vp build',
                'check:later': getTask(),
            } } };
            ",
        )
        .unwrap();

        assert_eq!(labels(cwd, "check:"), ["check:docs", "check:lint", "check:types"]);
    }

    #[test]
    fn only_completes_tasks_and_commands_after_the_last_unknown_key() {
        let project = project_with_manifest(r#"{"scripts":{"test":"test"}}"#);
        let cwd = AbsolutePath::new(project.path()).unwrap();
        for unknown in ["...extra", "[name]: value"] {
            fs::write(
                cwd.join("vite.config.ts"),
                format!(
                    "export default {{ run: {{ tasks: {{
                        before: 'before', {unknown}, after: 'after',
                        overridden: {{ command: 'skip', {unknown} }},
                        explicit: {{ {unknown}, command: ['one', 'two'] }},
                    }} }} }}"
                ),
            )
            .unwrap();
            assert_eq!(labels(cwd, ""), ["after", "explicit", "test"], "{unknown}");
        }
    }

    #[test]
    fn identifies_the_current_package_from_nested_directories() {
        let project = project_with_manifest(
            r#"{"name":"root","workspaces":["packages/*"],"scripts":{"lint":"lint"}}"#,
        );
        let root = AbsolutePath::new(project.path()).unwrap();
        let web = root.join("packages/web");
        let nested = web.join("src");
        fs::create_dir_all(&nested).unwrap();
        fs::write(
            web.join("package.json"),
            r#"{"name":"@app/web","scripts":{"test:unit":"test"}}"#,
        )
        .unwrap();
        fs::write(
            web.join("vite.config.mts"),
            "export default { run: { tasks: { build: 'build' } } }",
        )
        .unwrap();

        assert_eq!(labels(root, "@ap"), ["@app/web#build", "@app/web#test:unit"]);
        assert_eq!(labels(root, r"@app/web\#test\:u"), ["@app/web#test:unit"]);
        assert_eq!(labels(root, "\"@app/web#build\""), ["@app/web#build"]);
        assert_eq!(labels(&nested, ""), ["build", "test:unit", "root#lint"]);
        assert!(labels(&nested, "@app/web#").is_empty());
    }

    #[test]
    fn ignores_ambiguous_or_invalid_workspace_package_names() {
        let project = project_with_manifest(r#"{"name":"root","workspaces":["packages/*"]}"#);
        let root = AbsolutePath::new(project.path()).unwrap();
        for (dir, name) in [("a", "dup"), ("b", "dup"), ("c", "bad#name"), ("d", "valid")] {
            let package = root.join("packages").join(dir);
            fs::create_dir_all(&package).unwrap();
            fs::write(
                package.join("package.json"),
                serde_json::json!({
                    "name": name, "scripts": {"test": "test", "//": "comment"}
                })
                .to_string(),
            )
            .unwrap();
        }
        assert_eq!(labels(root, ""), ["valid#test"]);
    }

    #[test]
    fn skips_unknown_configuration_and_silently_declines_a_broken_manifest() {
        let project = project_with_manifest(r#"{"scripts":{"dev":"dev"}}"#);
        let cwd = AbsolutePath::new(project.path()).unwrap();
        for config in [
            "export default { run: { tasks: getTasks() } }",
            "export default { run: { tasks: { build: 'build' }, ...options } }",
            "export default { run: { tasks: { build: 'build' } }, ...config }",
            "export default {",
        ] {
            fs::write(cwd.join("vite.config.ts"), config).unwrap();
            assert_eq!(labels(cwd, ""), ["dev"]);
        }
        fs::write(cwd.join("package.json"), "{").unwrap();
        assert!(labels(cwd, "").is_empty());
    }
}
