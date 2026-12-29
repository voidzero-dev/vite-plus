//! Target elicitation for bare app commands at a workspace root.
//!
//! A bare `vp dev`/`build`/`preview`/`pack` at a workspace root has no target
//! and would silently run against the root. Both CLI entry points call this
//! resolver only for bare app commands without an explicit `-C`. It uses
//! `defaultPackage`, a root intent signal, or the package picker. The global
//! CLI resolves the target first, so the selected directory gets its own
//! Node.js runtime and `vite-plus` installation. See rfcs/cwd-flag.md.

#![deny(clippy::print_stdout)]

use anyhow::Result;
use vp_shared::{env_vars, output};
use vt_path::{AbsolutePath, AbsolutePathBuf};
use vt_str::format;
use vt_workspace::WorkspaceFile;

/// Where a bare app command should run.
pub enum AppTarget {
    /// No elicitation applies; run in the invocation directory as today.
    /// Carries the workspace root found for that directory, when the lookup
    /// succeeded, so the caller can skip a second `find_workspace_root` walk.
    CurrentDir(Option<vt_workspace::WorkspaceRoot>),
    /// Run as if invoked in this directory (implicit `-C`).
    Dir(AbsolutePathBuf),
    /// Elicitation printed its output and decided the exit code.
    Exit(u8),
}

struct PackageRow {
    name: vt_str::Str,
    path: vt_str::Str,
    absolute: AbsolutePathBuf,
    likely_runnable: bool,
}

/// Do these app command arguments leave target selection to the CLI? Any
/// argument skips selection, except a lone `--`, which build and dev pass on
/// to Vite unchanged.
pub fn is_bare_app_command(args: &[impl AsRef<str>]) -> bool {
    match args {
        [] => true,
        [separator] => separator.as_ref() == "--",
        _ => false,
    }
}

/// Does the workspace root have an intent signal for this app command?
/// This signal selects the root. It does not prove that the command succeeds.
/// The `defaultPackage` lookup passes the config that [`classify`] already
/// resolved, so Vite+ reads and parses the file only once for each command.
///
/// A declared field is sufficient. Vite reports invalid values after the
/// command starts. Dev, build, and preview use the same union of configuration
/// and source `index.html` signals.
#[must_use]
pub fn root_has_intent_signal(
    config: &vp_static_config::FieldMap,
    dir: &AbsolutePath,
    command: &str,
) -> bool {
    // Bare `vp pack` accepts tsdown's default entry or a declared `pack` block.
    // A spread that might contain `pack` does not declare the block. A false
    // positive would run tsdown in a package that it cannot pack.
    if command == "pack" {
        return dir.as_path().join("src/index.ts").is_file()
            || config.get_declared("pack").is_some();
    }

    let config_fields = ["root", "build", "input", "environments", "appType"];
    if config_fields.iter().any(|field| config.get_declared(field).is_some()) {
        return true;
    }

    dir.as_path().join("index.html").is_file()
}

/// Member ranking heuristic. It orders picker rows and can auto-select one
/// member, but it never hides a member. This check differs from the root intent
/// signal. A shared root `vite.config.ts` is normal monorepo configuration and
/// does not by itself select the root. Resolve each member config lazily. For
/// `pack`, check the default entry first because config extraction reads and
/// parses a file.
fn member_is_likely_runnable(dir: &AbsolutePath, command: &str) -> bool {
    match command {
        "pack" => {
            dir.as_path().join("src/index.ts").is_file()
                || vp_static_config::resolve_static_config(dir).get_declared("pack").is_some()
        }
        _ => vp_static_config::has_config_file(dir) || dir.as_path().join("index.html").is_file(),
    }
}

/// Resolve the `defaultPackage` value [`classify`] extracted from the
/// invocation root's `vite.config.*` (static extraction, so it works at
/// roots without a vite-plus install). The value must be a static string
/// literal naming an existing directory.
fn resolve_default_package(
    command: &str,
    cwd: &AbsolutePath,
    value: vp_static_config::FieldValue,
    config_file: &str,
) -> AppTarget {
    let fail = |msg: &str| {
        output::error(msg);
        AppTarget::Exit(1)
    };
    match value {
        vp_static_config::FieldValue::Json(serde_json::Value::String(dir)) => {
            let Some(target) = cwd.join(&dir).clean().filter(|p| p.as_path().is_dir()) else {
                return fail(&format!("defaultPackage points to a missing directory: {dir}"));
            };
            output::note(&format!("vp {command}: using {dir} (defaultPackage in {config_file})"));
            AppTarget::Dir(target)
        }
        vp_static_config::FieldValue::Json(other) => {
            fail(&format!("defaultPackage must be a string of a directory, got: {other}"))
        }
        vp_static_config::FieldValue::NonStatic => fail(&format!(
            "defaultPackage in {config_file} must be a static string literal so vp can read it without executing the config"
        )),
    }
}

/// The file name of the config that declared `defaultPackage`, such as
/// `vite.config.cjs`. Falls back to `vite.config.ts` if the path is unknown.
fn config_file_name(config: &vp_static_config::FieldMap) -> vt_str::Str {
    config
        .config_path()
        .and_then(|path| path.as_path().file_name())
        .and_then(|name| name.to_str())
        .map_or_else(|| vt_str::Str::from("vite.config.ts"), vt_str::Str::from)
}

/// Fuzzy package picker on `vt_select`, the same component behind the
/// `vp run` task selector. Returns the selected row index, or `None` on
/// Ctrl+C. When the PTY snapshot runner sets `VP_EMIT_MILESTONES=1`, every
/// render emits a `package-select:<query>:<index>` milestone (an invisible
/// window-title update) for the tests to synchronize on, same gate and
/// protocol as packages/prompts/src/milestone.ts; real terminals never see
/// the marker as content.
fn run_package_picker(command: &str, rows: &[PackageRow]) -> Result<Option<usize>> {
    let emit_milestones =
        std::env::var_os(env_vars::VP_EMIT_MILESTONES).is_some_and(|value| value == "1");
    let items: Vec<vt_select::SelectItem> = rows
        .iter()
        .map(|row| vt_select::SelectItem {
            label: format!("{} {}", row.name, row.path),
            display_name: row.name.clone(),
            description: row.path.clone(),
            group: None,
        })
        .collect();
    let prompt =
        format!("Select a package to {command} (\u{2191}/\u{2193}, Enter to run, type to search):");
    let params = vt_select::SelectParams {
        items: &items,
        query: None,
        header: None,
        prompt: &prompt,
        page_size: 12,
    };
    let result = vt_select::select_interactive(&params, |state| {
        if !emit_milestones {
            return;
        }
        let milestone = format!("package-select:{}:{}", state.query, state.selected_index);
        emit_milestone_title(&milestone);
    })?;
    Ok(match result {
        vt_select::SelectOutcome::Selected(index) => Some(index),
        vt_select::SelectOutcome::Cancelled => None,
    })
}

/// Emits a render-milestone as a window-title update for the PTY snapshot
/// runner, mirroring packages/prompts/src/milestone.ts:
/// `OSC 2 ; vt-pty-terminal-test:<32-hex-id>:<base64url(name)> ST`. The protocol
/// is shared with vite-task's `vt_pty_terminal_test_client`, whose emitting API
/// compiles to a no-op outside its `testing` feature (enabling that feature
/// here would also un-gate vt's own task-picker milestones in
/// production), so the sequence is written by hand. A fresh random id per
/// emission keeps repeated milestones with the same name observable as
/// distinct title changes through Windows ConPTY.
fn emit_milestone_title(name: &str) {
    use std::io::Write as _;
    let id = uuid::Uuid::new_v4();
    let encoded_name = base64_simd::URL_SAFE_NO_PAD.encode_to_string(name.as_bytes());
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "\x1b]2;vt-pty-terminal-test:{}:{encoded_name}\x1b\\", id.simple());
    let _ = out.flush();
}

/// Pure predicate for the vp-script interception: would `resolve_app_target`
/// do anything other than run in `cwd`? Never prints and never runs the
/// picker. Slightly over-approximates (an empty workspace reports true), in
/// which case the script merely spawns the real binary, which then behaves
/// identically to a direct invocation.
pub fn needs_elicitation(command: &str, cwd: &AbsolutePath) -> bool {
    !matches!(classify(command, cwd), Classification::RunInPlace(_))
}

/// Whether a bare `vp dev`, `vp build`, or `vp preview` can pick another package than the one in
/// `cwd`, where Vite runs in place. Unlike [`needs_elicitation`], this loads the package graph, so
/// it is false for a workspace without other packages.
#[must_use]
pub fn can_pick_another_package(cwd: &AbsolutePath) -> bool {
    ["dev", "build", "preview"].iter().any(|command| match classify(command, cwd) {
        Classification::RunInPlace(_) => false,
        Classification::DefaultPackage { .. } => true,
        Classification::WorkspaceRoot(workspace_root) => {
            vt_workspace::load_package_graph(&workspace_root).map_or(true, |graph| {
                graph.node_weights().any(|info| !info.path.as_str().is_empty())
            })
        }
    })
}

/// Outcome of classifying a bare app command.
enum Classification {
    /// Run in `cwd` unchanged. Carries the workspace root found for `cwd`
    /// (when the lookup succeeded) so the caller can reuse it instead of
    /// walking the tree a second time — the hot path for a bare command deep
    /// inside a large monorepo, where the walk is the only per-invocation
    /// cost this feature adds.
    RunInPlace(Option<vt_workspace::WorkspaceRoot>),
    /// The invocation root's config explicitly declares `defaultPackage`
    /// (with this value — possibly invalid, which the resolver reports).
    /// `config_file` names that config in the resolver's messages.
    DefaultPackage { value: vp_static_config::FieldValue, config_file: vt_str::Str },
    /// Bare app command at a real workspace root: picker/listing territory.
    WorkspaceRoot(vt_workspace::WorkspaceRoot),
}

/// Applies a `defaultPackage` declaration to one command. A string covers
/// all four app commands; an object maps commands individually
/// (`{ dev: './apps/web', pack: './packages/ui' }`), and a command absent
/// from the object falls through to the picker/listing resolution. Every
/// other shape (a non-string, a non-static value) passes through for
/// [`resolve_default_package`] to report.
fn default_package_for_command(
    command: &str,
    value: vp_static_config::FieldValue,
) -> Option<vp_static_config::FieldValue> {
    match value {
        vp_static_config::FieldValue::Json(serde_json::Value::Object(map)) => {
            map.get(command).cloned().map(vp_static_config::FieldValue::Json)
        }
        other => Some(other),
    }
}

/// A bare app command uses `defaultPackage` at the invocation root or checks
/// the workspace root itself. `defaultPackage` applies where
/// the invocation directory is its own root (a workspace root, a standalone
/// package, or a framework directory with no package.json ancestry). Below a
/// workspace root, the current directory identifies the target. A member's
/// own config must not redirect.
///
/// The one `find_workspace_root` walk here rides back out on
/// [`Classification::RunInPlace`] whenever the command ends up running in
/// `cwd`, so a bare command in a sub-package walks the tree once, not twice.
fn classify(command: &str, cwd: &AbsolutePath) -> Classification {
    let workspace = vt_workspace::find_workspace_root(cwd);
    let at_invocation_root =
        workspace.as_ref().map_or(true, |(_, rel_from_root)| rel_from_root.as_str().is_empty());
    // Resolved once and reused by `root_has_intent_signal` below, so a bare
    // command at a root reads and parses the config a single time.
    let root_config = at_invocation_root.then(|| vp_static_config::resolve_static_config(cwd));
    if let Some(config) = &root_config
        && let Some(value) = config
            .get_declared("defaultPackage")
            .and_then(|value| default_package_for_command(command, value))
    {
        return Classification::DefaultPackage { value, config_file: config_file_name(config) };
    }
    // The picker/listing needs workspace metadata; anything unresolvable
    // keeps today's behavior (the caller surfaces its own workspace errors).
    let Ok((workspace_root, rel_from_root)) = workspace else {
        return Classification::RunInPlace(None);
    };
    if !rel_from_root.as_str().is_empty()
        || matches!(workspace_root.workspace_file, WorkspaceFile::NonWorkspacePackage(_))
    {
        return Classification::RunInPlace(Some(workspace_root));
    }
    // A workspace root with an intent signal runs in place, TTY or not. The
    // invocation already identifies its configured target. This keeps the
    // existing behavior for repos whose root is the app or library, including
    // a single package with a settings-only pnpm-workspace.yaml.
    // An empty `rel_from_root` means the invocation is at the root, so the
    // config resolved above is present; degrade to running in place rather
    // than panic if that invariant ever breaks.
    let Some(root_config) = root_config else {
        return Classification::RunInPlace(Some(workspace_root));
    };
    if root_has_intent_signal(&root_config, &workspace_root.path, command) {
        return Classification::RunInPlace(Some(workspace_root));
    }
    Classification::WorkspaceRoot(workspace_root)
}

/// Resolve the target of a bare `dev`, `build`, `preview`, or `pack` command.
pub fn resolve_app_target(command: &str, cwd: &AbsolutePath) -> Result<AppTarget> {
    let workspace_root = match classify(command, cwd) {
        Classification::RunInPlace(workspace_root) => {
            return Ok(AppTarget::CurrentDir(workspace_root));
        }
        Classification::DefaultPackage { value, config_file } => {
            return Ok(resolve_default_package(command, cwd, value, &config_file));
        }
        Classification::WorkspaceRoot(workspace_root) => workspace_root,
    };

    let graph = vt_workspace::load_package_graph(&workspace_root)?;
    let mut root_row = None;
    let mut root_dev_script = None;
    let mut rows: Vec<PackageRow> = graph
        .node_weights()
        .filter_map(|info| {
            let absolute = info.absolute_path.to_absolute_path_buf();
            if info.path.as_str().is_empty() {
                root_dev_script = info.package_json.scripts.get("dev");
                root_row = Some(PackageRow {
                    name: info.package_json.name.clone(),
                    path: vt_str::Str::from("."),
                    absolute,
                    likely_runnable: false,
                });
                None
            } else {
                Some(PackageRow {
                    name: info.package_json.name.clone(),
                    path: vt_str::Str::from(info.path.as_str()),
                    likely_runnable: member_is_likely_runnable(&absolute, command),
                    absolute,
                })
            }
        })
        .collect();
    if rows.is_empty() {
        // The workspace root is the only target. Static extraction can miss
        // plugin-provided config, so run the command in place.
        return Ok(AppTarget::CurrentDir(Some(workspace_root)));
    }
    rows.sort_by(|a, b| {
        (!a.likely_runnable, a.path.as_str()).cmp(&(!b.likely_runnable, b.path.as_str()))
    });
    let single_likely_runnable_member = rows.first().is_some_and(|row| row.likely_runnable)
        && rows.get(1).is_none_or(|row| !row.likely_runnable);
    rows.push(root_row.unwrap_or_else(|| PackageRow {
        name: vt_str::Str::from("workspace root"),
        path: vt_str::Str::from("."),
        absolute: workspace_root.path.to_absolute_path_buf(),
        likely_runnable: false,
    }));

    // In an interactive terminal, pick the target: exactly one likely-runnable
    // member auto-selects without a menu. The root fallback does not count.
    if vp_shared::is_interactive_terminal() {
        let picked = if single_likely_runnable_member {
            Some(0)
        } else {
            run_package_picker(command, &rows)?
        };
        let Some(index) = picked else {
            return Ok(AppTarget::Exit(130));
        };
        let row = &rows[index];
        output::print_stdout_line(format_args!(
            "Selected package: {} ({})\nTip: run this directly with `vp -C {} {command}`",
            row.name, row.path, row.path
        ));
        return Ok(AppTarget::Dir(row.absolute.clone()));
    }

    output::error(&format!("`vp {command}` at the workspace root needs a target package."));
    output::raw_stderr("");
    output::raw_stderr("  Packages in this workspace:");
    let name_width = rows.iter().map(|row| row.name.len()).max().unwrap_or(0);
    for row in &rows {
        output::raw_stderr(&format!("    {:<name_width$}  {}", row.name, row.path));
    }
    output::raw_stderr("");
    let example = &rows[0].path;
    output::raw_stderr(&format!("  Pass a directory:  vp -C {example} {command}"));
    // No package was selected, so the dev launcher won't print a script note.
    if command == "dev"
        && root_dev_script.is_some_and(|script| !matches!(script.trim(), "" | "vp dev"))
        && vp_shared::OptionalNote::Correction.should_print(false)
    {
        output::raw_stderr("  Or run the root dev script:  vpr dev");
    }
    output::raw_stderr(&format!("  Or run every package's {command} script:  vp run -r {command}"));
    Ok(AppTarget::Exit(1))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn only_bare_arguments_select_a_target() {
        let no_args: [&str; 0] = [];
        assert!(is_bare_app_command(&no_args));
        assert!(is_bare_app_command(&["--"]));
        for args in [
            &["--", "--mode"][..],
            &["--watch"],
            &["--ssr"],
            &["apps/web"],
            &["--host"],
            &["--help"],
            &["--root", "src"],
        ] {
            assert!(!is_bare_app_command(args), "{args:?}");
        }
    }

    #[test]
    fn vite_commands_share_root_intent_signals() {
        let temp = tempfile::tempdir().expect("temporary directory should exist");
        let dir = AbsolutePathBuf::new(temp.path().to_path_buf()).expect("path should be absolute");

        for field in ["root", "build", "input", "environments", "appType"] {
            fs::write(
                temp.path().join("vite.config.ts"),
                vt_str::format!("const value = {{}}; export default {{ {field}: value }};")
                    .as_bytes(),
            )
            .expect("config should be written");
            let config = vp_static_config::resolve_static_config(&dir);

            for command in ["dev", "build", "preview"] {
                assert!(
                    root_has_intent_signal(&config, &dir, command),
                    "{field} should express root intent for {command}"
                );
            }
        }
    }

    #[test]
    fn notes_name_the_config_file_that_declares_default_package() {
        let temp = tempfile::tempdir().expect("temporary directory should exist");
        let dir = AbsolutePathBuf::new(temp.path().to_path_buf()).expect("path should be absolute");
        assert_eq!(
            config_file_name(&vp_static_config::resolve_static_config(&dir)).as_str(),
            "vite.config.ts",
            "a missing config falls back to the default name"
        );

        fs::write(
            temp.path().join("vite.config.cjs"),
            "module.exports = { defaultPackage: './web' };",
        )
        .expect("config should be written");
        let config = vp_static_config::resolve_static_config(&dir);
        assert!(config.get_declared("defaultPackage").is_some());
        assert_eq!(config_file_name(&config).as_str(), "vite.config.cjs");
    }

    #[test]
    fn vite_commands_share_the_source_index_signal() {
        let temp = tempfile::tempdir().expect("temporary directory should exist");
        let dir = AbsolutePathBuf::new(temp.path().to_path_buf()).expect("path should be absolute");
        fs::write(temp.path().join("index.html"), "").expect("index should be written");
        let config = vp_static_config::resolve_static_config(&dir);

        for command in ["dev", "build", "preview"] {
            assert!(root_has_intent_signal(&config, &dir, command));
        }

        fs::remove_file(temp.path().join("index.html")).expect("source index should be removed");
        fs::create_dir(temp.path().join("dist")).expect("output directory should be created");
        fs::write(temp.path().join("dist/index.html"), "").expect("output index should be written");

        for command in ["dev", "build", "preview"] {
            assert!(!root_has_intent_signal(&config, &dir, command));
        }
    }
}
