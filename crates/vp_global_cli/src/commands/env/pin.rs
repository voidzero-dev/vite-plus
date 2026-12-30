//! Pin command for per-directory Node.js version management.
//!
//! Handles `vp env pin [VERSION]` to pin a Node.js version in the current directory.
//! The write target follows the compatibility-first rule from rfcs/dev-engines.md:
//! an existing `.node-version` or effective `.nvmrc` keeps being updated; otherwise
//! the pin is written to `package.json#devEngines.runtime`, or `.node-version` when
//! the directory has no package.json. An explicit `--target` overrides the selection.
//! An existing `engines.node` is never deleted or modified.

use std::{io::Write, process::ExitStatus};

use vp_js_runtime::{NodeProvider, VersionSource, nvmrc_version_spans, resolve_node_version};
use vp_pm_cli::{
    PackageManagerSpec, PackageManagerType, download_package_manager_for_cwd,
    resolve_package_manager_from_package_json, resolve_package_manager_version_for_cwd,
};
use vp_shared::output;
use vt_path::AbsolutePathBuf;

use super::{
    config::{get_config_path, load_config, resolve_project_version_source, resolve_version_alias},
    ensure_managed_command_allowed, package_manager,
    spec::{EnvScope, EnvSpecs},
};
use crate::{cli::PinTarget, error::Error};

/// Node version file name
const NODE_VERSION_FILE: &str = ".node-version";

const NVMRC_FILE: &str = ".nvmrc";

/// Package manifest file name
const PACKAGE_JSON_FILE: &str = "package.json";

/// Execute the pin command.
pub async fn execute(
    cwd: AbsolutePathBuf,
    specs: Vec<String>,
    unpin: bool,
    no_install: bool,
    force: bool,
    target: Option<PinTarget>,
) -> Result<ExitStatus, Error> {
    // Handle --unpin flag
    if unpin {
        let scope = match specs.as_slice() {
            [] => EnvScope::All,
            [scope] => EnvScope::parse(Some(scope))?,
            _ => return Err(Error::Other("pin --unpin accepts at most one scope".into())),
        };
        return do_unpin_scope(&cwd, scope, target).await;
    }

    if specs.is_empty() {
        let pinned = pinned_message(&cwd).await?;
        vp_shared::output::print_stdout_line(format_args!("{pinned}\n"));
        return show_package_manager_pin(&cwd).await;
    }

    ensure_managed_command_allowed("vp env pin <version>")?;
    let mut specs = EnvSpecs::parse(&specs)?;
    let package_manager_root = if specs.package_manager.is_some() {
        workspace_root(&cwd)?.ok_or_else(|| {
            Error::Other("cannot pin a package manager without package.json".into())
        })?
    } else {
        cwd.clone()
    };
    if specs.node.is_some()
        && specs.package_manager.is_some()
        && matches!(
            target,
            Some(PinTarget::NodeVersion | PinTarget::Nvmrc | PinTarget::PackageManager)
        )
    {
        return Err(Error::Other(
            "mixed Node.js and package-manager pins require the default targets or --target dev-engines"
                .into(),
        ));
    }

    if let Some((_, _, Some(hash))) = &mut specs.package_manager {
        *hash = vp_pm_cli::semver_integrity_hash(hash)?;
    }
    if let Some(version) = specs.node {
        do_pin(&cwd, &version, no_install, force, target).await?;
    }
    if let Some(spec) = specs.package_manager {
        pin_package_manager(&package_manager_root, &cwd, spec, no_install, force, target).await?;
    }
    Ok(ExitStatus::default())
}

async fn show_package_manager_pin(cwd: &AbsolutePathBuf) -> Result<ExitStatus, Error> {
    match resolve_package_manager_from_package_json(cwd) {
        Err(vp_error::Error::UnsupportedDeclaration(declaration)) => {
            vp_shared::output::print_stdout_line(format_args!(
                "Pinned package manager: {} (not managed by Vite+)",
                declaration.declared
            ));
            vp_shared::output::print_stdout_line(format_args!(
                "  Source: {} ({})",
                declaration.package_json_path.as_path().display(),
                declaration.field
            ));
        }
        Err(error) => return Err(error.into()),
        Ok(Some(resolution)) => {
            vp_shared::output::print_stdout_line(format_args!(
                "Pinned package manager: {}@{}",
                resolution.package_manager_type, resolution.version
            ));
            vp_shared::output::print_stdout_line(format_args!(
                "  Source: {} ({})",
                resolution.source_path.as_path().display(),
                resolution.source
            ));
        }
        Ok(None) => {
            vp_shared::output::print_stdout_line(format_args!("No package manager pinned."));
        }
    }
    Ok(ExitStatus::default())
}

/// Describe the current pinned version.
async fn pinned_message(cwd: &AbsolutePathBuf) -> Result<String, Error> {
    let node_version_path = cwd.join(NODE_VERSION_FILE);

    // Check if .node-version exists in current directory
    if tokio::fs::try_exists(&node_version_path).await.unwrap_or(false) {
        let content = tokio::fs::read_to_string(&node_version_path).await?;
        let version = content.trim();
        return Ok(format!(
            "Pinned version: {version}\n  Source: {}",
            node_version_path.as_path().display()
        ));
    }

    // Check devEngines.runtime in the current directory's package.json
    if let Some(version) = read_dev_engines_node_version(cwd).await {
        return Ok(format!(
            "Pinned version: {version}\n  Source: {} (devEngines.runtime)",
            cwd.join(PACKAGE_JSON_FILE).as_path().display()
        ));
    }

    if let Some(resolution) = resolve_node_version(cwd, true).await? {
        if resolution.source == VersionSource::NvmrcFile
            && resolution.project_root.as_ref() == Some(cwd)
        {
            return Ok(format!(
                "Pinned version: {}\n  Source: {}",
                resolution.version,
                cwd.join(NVMRC_FILE).as_path().display()
            ));
        }
        if resolution.source == VersionSource::EnginesNode {
            let path = resolution.source_path.unwrap_or_else(|| cwd.join(PACKAGE_JSON_FILE));
            return Ok(format!(
                "No version pinned.\n  Node.js constraint: {} from {} (engines.node)",
                resolution.version,
                path.as_path().display()
            ));
        }
    }

    // Check for inherited version from parent directories
    if let Some((version, source)) = find_inherited_version(cwd).await? {
        return Ok(format!(
            "No version pinned in current directory.\n  Inherited: {version} from {source}"
        ));
    }

    // No .node-version anywhere - show default
    let config = load_config().await?;
    Ok(match config.default_node_version {
        Some(version) => format!(
            "No version pinned.\n  Using default: {version} (from {})",
            get_config_path()?.as_path().display()
        ),
        // VP_ENV_FORBIDDEN=1 rejects `vp env pin <version>`.
        None if vp_shared::EnvConfig::get().env_forbidden => "No version pinned.".to_string(),
        None => "No version pinned.\n  Run 'vp env pin <version>' to pin a version.".to_string(),
    })
}

/// Find an inherited pin (`.node-version`, `devEngines.runtime`, or `.nvmrc`)
/// in parent directories.
///
/// Mirrors the resolution order within each directory: `.node-version` first,
/// then the devEngines.runtime node entry, then an effective `.nvmrc`.
/// Returns the version and a display
/// string describing the source.
async fn find_inherited_version(cwd: &AbsolutePathBuf) -> Result<Option<(String, String)>, Error> {
    let mut current: Option<AbsolutePathBuf> = cwd.parent().map(|p| p.to_absolute_path_buf());

    while let Some(dir) = current {
        let node_version_path = dir.join(NODE_VERSION_FILE);
        if tokio::fs::try_exists(&node_version_path).await.unwrap_or(false) {
            let content = tokio::fs::read_to_string(&node_version_path).await?;
            return Ok(Some((
                content.trim().to_string(),
                node_version_path.as_path().display().to_string(),
            )));
        }
        if let Some(version) = read_dev_engines_node_version(&dir).await {
            return Ok(Some((
                version,
                format!("{} (devEngines.runtime)", dir.join(PACKAGE_JSON_FILE).as_path().display()),
            )));
        }
        if let Some(resolution) = resolve_node_version(&dir, false).await? {
            if resolution.source == VersionSource::NvmrcFile {
                return Ok(Some((
                    resolution.version.to_string(),
                    dir.join(NVMRC_FILE).as_path().display().to_string(),
                )));
            }
            // A nearer runtime constraint blocks more distant pins, even if
            // this command does not treat that source as a writable pin.
            return Ok(None);
        }
        current = dir.parent().map(|p| p.to_absolute_path_buf());
    }

    Ok(None)
}

/// Preserve an existing local pin without selecting a source that a manifest
/// declaration would shadow. Do not follow parent pins: pin writes to cwd.
async fn existing_node_file_target(cwd: &AbsolutePathBuf) -> Result<Option<PinTarget>, Error> {
    if tokio::fs::try_exists(cwd.join(NODE_VERSION_FILE)).await.unwrap_or(false) {
        return Ok(Some(PinTarget::NodeVersion));
    }
    if let Some(resolution) = resolve_node_version(cwd, false).await?
        && resolution.source == VersionSource::NvmrcFile
    {
        return Ok(Some(PinTarget::Nvmrc));
    }
    Ok(None)
}

/// Pin a version to the current directory.
async fn do_pin(
    cwd: &AbsolutePathBuf,
    version: &str,
    no_install: bool,
    force: bool,
    target: Option<PinTarget>,
) -> Result<ExitStatus, Error> {
    let provider = NodeProvider::new();

    // Resolve the version (aliases like lts/latest are resolved to exact versions)
    let (resolved_version, was_alias) = resolve_version_for_pin(version, &provider).await?;

    let node_version_exists =
        tokio::fs::try_exists(cwd.join(NODE_VERSION_FILE)).await.unwrap_or(false);
    let package_json_exists =
        tokio::fs::try_exists(cwd.join(PACKAGE_JSON_FILE)).await.unwrap_or(false);

    let target = match target {
        Some(target) => target,
        None => existing_node_file_target(cwd).await?.unwrap_or(if package_json_exists {
            PinTarget::DevEngines
        } else {
            PinTarget::NodeVersion
        }),
    };

    let pinned = match target {
        PinTarget::NodeVersion => {
            pin_node_version_file(cwd, version, &resolved_version, was_alias, force).await?
        }
        PinTarget::Nvmrc => {
            let pinned = pin_nvmrc_file(cwd, version, &resolved_version, was_alias, force).await?;
            if pinned
                && let Some(resolution) = resolve_node_version(cwd, false).await?
                && resolution.source != VersionSource::NvmrcFile
            {
                output::warn(&format!(
                    "{} still takes precedence over {NVMRC_FILE}. Run 'vp env doctor' for details.",
                    resolution.source
                ));
            }
            pinned
        }
        PinTarget::DevEngines => {
            if !package_json_exists {
                return Err(Error::Other(
                    format!(
                        "cannot pin to devEngines: no {} in {}",
                        PACKAGE_JSON_FILE,
                        cwd.as_path().display()
                    )
                    .into(),
                ));
            }
            let pinned = pin_dev_engines(cwd, version, &resolved_version, was_alias, force).await?;
            if pinned && node_version_exists {
                report_node_version_precedence(cwd, &resolved_version).await;
            }
            pinned
        }
        PinTarget::PackageManager => {
            return Err(Error::Other(
                "--target package-manager requires a package-manager spec".into(),
            ));
        }
    };

    if !pinned {
        return Ok(ExitStatus::default());
    }

    // Invalidate resolve cache so the pinned version takes effect immediately
    crate::shim::invalidate_cache();

    // Pre-download the version unless --no-install is specified
    if no_install {
        output::note("Version will be downloaded on first use.");
    } else {
        // Download the runtime
        match vp_js_runtime::download_runtime(vp_js_runtime::JsRuntimeType::Node, &resolved_version)
            .await
        {
            Ok(_) => {
                output::success(&format!("Node.js {resolved_version} installed"));
            }
            Err(e) => {
                output::warn(&format!("Failed to download Node.js {resolved_version}: {e}"));
                output::note("Version will be downloaded on first use.");
            }
        }
    }

    Ok(ExitStatus::default())
}

/// Confirm overwriting an existing pin with a different version.
///
/// Returns `false` when the pin is already at `resolved_version` or when the
/// user declines the overwrite prompt.
fn confirm_overwrite_pin(
    source_label: &str,
    existing_version: &str,
    resolved_version: &str,
    force: bool,
) -> Result<bool, Error> {
    let existing_version = if NodeProvider::is_exact_version(existing_version) {
        existing_version.strip_prefix('v').unwrap_or(existing_version)
    } else {
        existing_version
    };
    if existing_version == resolved_version {
        vp_shared::output::print_stdout_line(format_args!("Already pinned to {resolved_version}"));
        return Ok(false);
    }
    if force || !vp_shared::is_stdin_terminal() {
        return Ok(true);
    }

    // Prompt for confirmation, defaulting to yes (the user explicitly asked to
    // pin a new version, so only an explicit "no" cancels)
    vp_shared::output::print_stdout(format_args!("{source_label} {existing_version}"));
    vp_shared::output::print_stdout_line(format_args!(""));
    vp_shared::output::print_stdout(format_args!("Overwrite with {resolved_version}? (Y/n): "));
    std::io::stdout().flush()?;
    if std::env::var(vp_shared::env_vars::VP_EMIT_MILESTONES).as_deref() == Ok("1") {
        vt_pty_terminal_test_client::mark_milestone("confirm:env-pin:ready");
    }

    let mut input = String::new();
    std::io::stdin().read_line(&mut input)?;

    let answer = input.trim();
    if answer.eq_ignore_ascii_case("n") || answer.eq_ignore_ascii_case("no") {
        vp_shared::output::print_stdout_line(format_args!("Cancelled."));
        return Ok(false);
    }
    Ok(true)
}

/// Print the pin success message.
fn print_pin_success(input_version: &str, resolved_version: &str, was_alias: bool) {
    if was_alias {
        output::success(&format!(
            "Pinned Node.js version to {resolved_version} (resolved from {input_version})"
        ));
    } else {
        output::success(&format!("Pinned Node.js version to {resolved_version}"));
    }
}

/// Print which pin file was written, distinguishing a new file from an overwrite.
fn print_pin_file_written(file_name: &str, existed: bool, cwd: &AbsolutePathBuf) {
    let action = if existed { "Updated" } else { "Created" };
    vp_shared::output::print_stdout_line(format_args!(
        "  {action} {file_name} in {}",
        cwd.as_path().display()
    ));
}

/// Pin by writing the `.node-version` file.
///
/// Returns `true` when the pin was written, `false` when nothing changed
/// (already pinned, or the user cancelled).
async fn pin_node_version_file(
    cwd: &AbsolutePathBuf,
    input_version: &str,
    resolved_version: &str,
    was_alias: bool,
    force: bool,
) -> Result<bool, Error> {
    let node_version_path = cwd.join(NODE_VERSION_FILE);

    // Check if .node-version already exists
    let exists = tokio::fs::try_exists(&node_version_path).await.unwrap_or(false);
    if exists {
        let existing_content = tokio::fs::read_to_string(&node_version_path).await?;
        let existing_version = existing_content.trim();
        if !confirm_overwrite_pin(
            ".node-version already exists with version",
            existing_version,
            resolved_version,
            force,
        )? {
            return Ok(false);
        }
    }

    // Write the version to .node-version
    tokio::fs::write(&node_version_path, format!("{resolved_version}\n")).await?;

    print_pin_success(input_version, resolved_version, was_alias);
    print_pin_file_written(NODE_VERSION_FILE, exists, cwd);

    // If a devEngines.runtime range is declared and no longer satisfied, offer to
    // sync it in interactive terminals and warn otherwise (rfcs/dev-engines.md)
    check_dev_engines_sync(cwd, resolved_version, force, vp_shared::is_stdin_terminal()).await?;

    Ok(true)
}

/// Locate the version token so pinning replaces only it.
/// Keep comments, reserved key/value lines, whitespace, and line endings intact.
fn nvmrc_version_span(content: &str) -> Result<Option<std::ops::Range<usize>>, Error> {
    let mut spans = nvmrc_version_spans(content);
    let span = spans.next();
    if spans.next().is_some() {
        return Err(Error::Other("cannot pin .nvmrc with multiple version declarations".into()));
    }
    Ok(span)
}

async fn pin_nvmrc_file(
    cwd: &AbsolutePathBuf,
    input_version: &str,
    resolved_version: &str,
    was_alias: bool,
    force: bool,
) -> Result<bool, Error> {
    let path = cwd.join(NVMRC_FILE);
    let (mut content, exists) = match tokio::fs::read_to_string(&path).await {
        Ok(content) => (content, true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (String::new(), false),
        Err(error) => return Err(error.into()),
    };
    if let Some(span) = nvmrc_version_span(&content)? {
        let existing = &content[span.clone()];
        if !confirm_overwrite_pin(
            ".nvmrc already exists with version",
            existing,
            resolved_version,
            force,
        )? {
            return Ok(false);
        }
        content.replace_range(span, resolved_version);
    } else {
        let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
        if !content.is_empty() && !content.ends_with('\n') {
            content.push_str(newline);
        }
        content.push_str(resolved_version);
        content.push_str(newline);
    }
    tokio::fs::write(&path, content).await?;
    print_pin_success(input_version, resolved_version, was_alias);
    print_pin_file_written(NVMRC_FILE, exists, cwd);
    Ok(true)
}

/// Pin by writing `package.json#devEngines.runtime`.
///
/// Returns `true` when the pin was written, `false` when nothing changed
/// (already pinned, or the user cancelled).
async fn pin_dev_engines(
    cwd: &AbsolutePathBuf,
    input_version: &str,
    resolved_version: &str,
    was_alias: bool,
    force: bool,
) -> Result<bool, Error> {
    let package_json_path = cwd.join(PACKAGE_JSON_FILE);

    if let Some(existing_version) = read_dev_engines_node_version(cwd).await
        && !confirm_overwrite_pin(
            "devEngines.runtime already set to",
            &existing_version,
            resolved_version,
            force,
        )?
    {
        return Ok(false);
    }

    write_dev_engines_node_version(cwd, resolved_version).await?;

    print_pin_success(input_version, resolved_version, was_alias);
    vp_shared::output::print_stdout_line(format_args!(
        "  Updated devEngines.runtime in {}",
        package_json_path.as_path().display()
    ));

    Ok(true)
}

/// What `vp env pin` reports when `.node-version` takes precedence in the project.
#[derive(Debug, PartialEq, Eq)]
enum NodeVersionPrecedence {
    /// `.node-version` satisfies the new `devEngines.runtime`, or is not an
    /// exact version that can be checked against it
    Info(String),
    /// `.node-version` is an exact version outside `devEngines.runtime`
    Warn(String),
}

/// Report project file precedence independently of any session override.
async fn report_node_version_precedence(cwd: &AbsolutePathBuf, declared: &str) {
    match node_version_precedence(cwd, declared).await {
        Some(NodeVersionPrecedence::Info(message)) => output::info(&message),
        Some(NodeVersionPrecedence::Warn(message)) => output::warn(&message),
        None => {}
    }
}

/// Describe the `.node-version` that still selects the version over the
/// `declared` devEngines.runtime, or `None` when it does not select it (for
/// example when it is empty or invalid, so the new devEngines pin wins).
///
/// The version is the one the shared project selection reads from the file
/// (first line, trimmed, without a `v` prefix). Like the `vp env doctor`
/// check, only an exact version can fail to satisfy the declared range;
/// partial versions and aliases resolve later, so they are not reported as a
/// conflict here.
async fn node_version_precedence(
    cwd: &AbsolutePathBuf,
    declared: &str,
) -> Option<NodeVersionPrecedence> {
    let selected = resolve_project_version_source(cwd, false).await.ok()??;
    if selected.source != VersionSource::NodeVersionFile {
        return None;
    }
    let node_version = selected.version;

    let conflicts = js_semver::Version::parse(&node_version).is_ok_and(|version| {
        js_semver::Range::parse(declared).is_ok_and(|range| !range.satisfies(&version))
    });
    Some(if conflicts {
        NodeVersionPrecedence::Warn(format!(
            "Node.js {node_version} from {NODE_VERSION_FILE} conflicts with devEngines.runtime \
             \"{declared}\" but still takes precedence in this project. \
             Run 'vp env doctor' for details."
        ))
    } else {
        NodeVersionPrecedence::Info(format!(
            "Node.js {node_version} from {NODE_VERSION_FILE} takes precedence over \
             devEngines.runtime in this project."
        ))
    })
}

/// Read the devEngines.runtime node entry version from the current directory's
/// package.json.
async fn read_dev_engines_node_version(cwd: &AbsolutePathBuf) -> Option<String> {
    let content = tokio::fs::read_to_string(cwd.join(PACKAGE_JSON_FILE)).await.ok()?;
    let pkg: vp_shared::PackageJson = serde_json::from_str(&content).ok()?;
    Some(pkg.dev_engines_runtime("node")?.version.clone()?.to_string())
}

/// After updating `.node-version`, check the declared devEngines.runtime range:
/// if the new version no longer satisfies it, offer to sync when `interactive`
/// (the caller passes stdin TTY-ness) and warn otherwise (rfcs/dev-engines.md).
/// Never syncs silently.
async fn check_dev_engines_sync(
    cwd: &AbsolutePathBuf,
    resolved_version: &str,
    force: bool,
    interactive: bool,
) -> Result<(), Error> {
    let Some(declared) = read_dev_engines_node_version(cwd).await else {
        return Ok(());
    };
    // An invalid declared range is reported by `vp env doctor`, not here
    let Ok(range) = js_semver::Range::parse(&declared) else {
        return Ok(());
    };
    let Ok(version) = js_semver::Version::parse(resolved_version) else {
        return Ok(());
    };
    if range.satisfies(&version) {
        return Ok(());
    }

    if interactive && !force {
        vp_shared::output::print_stdout(format_args!(
            "devEngines.runtime (\"{declared}\") is no longer satisfied. Update it to \
         {resolved_version}? (y/n): "
        ));
        std::io::stdout().flush()?;

        let mut input = String::new();
        std::io::stdin().read_line(&mut input)?;

        if input.trim().eq_ignore_ascii_case("y") {
            write_dev_engines_node_version(cwd, resolved_version).await?;
            output::success(&format!("Updated devEngines.runtime to {resolved_version}"));
            return Ok(());
        }
    }

    output::warn(&format!(
        "Node.js {resolved_version} does not satisfy devEngines.runtime \"{declared}\". Run \
         'vp env doctor' for details."
    ));
    Ok(())
}

/// Create a new devEngines.runtime node entry.
fn new_node_entry(version: &str) -> serde_json::Value {
    vp_shared::dev_engine_entry("node", version)
}

/// Write the node entry version into `package.json#devEngines.runtime`,
/// preserving formatting, key order, sibling runtime entries, and any existing
/// `onFail` value. An existing `engines.node` is never touched; a newly created
/// `devEngines` is placed right after `engines` when present.
async fn write_dev_engines_node_version(cwd: &AbsolutePathBuf, version: &str) -> Result<(), Error> {
    let package_json_path = cwd.join(PACKAGE_JSON_FILE);
    let content = tokio::fs::read_to_string(&package_json_path).await?;
    let updated = vp_shared::edit_json_object(&content, |obj| {
        set_dev_engines_runtime_node(obj, version);
    })
    .map_err(|e| Error::Other(format!("failed to update package.json: {e}").into()))?;
    tokio::fs::write(&package_json_path, updated).await?;
    Ok(())
}

/// Set the node entry version inside a parsed package.json object.
fn set_dev_engines_runtime_node(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    version: &str,
) {
    use serde_json::Value;

    let Some(dev_engines) = obj.get_mut("devEngines").and_then(Value::as_object_mut) else {
        // No (object-shaped) devEngines yet: create it next to engines
        vp_shared::insert_after(
            obj,
            "engines",
            "devEngines",
            serde_json::json!({ "runtime": new_node_entry(version) }),
        );
        return;
    };

    let Some(runtime) = dev_engines.get_mut("runtime") else {
        dev_engines.insert("runtime".into(), new_node_entry(version));
        return;
    };

    match runtime {
        // Single node entry: update its version in place (preserves onFail)
        Value::Object(entry) if entry.get("name").and_then(Value::as_str) == Some("node") => {
            entry.insert("version".into(), Value::String(version.to_string()));
        }
        // Single entry for another runtime: convert to array form and append node
        Value::Object(_) => {
            let existing = std::mem::take(runtime);
            *runtime = Value::Array(vec![existing, new_node_entry(version)]);
        }
        // Array form: update the existing node entry or append one
        Value::Array(entries) => {
            if let Some(entry) = entries
                .iter_mut()
                .filter_map(Value::as_object_mut)
                .find(|entry| entry.get("name").and_then(Value::as_str) == Some("node"))
            {
                entry.insert("version".into(), Value::String(version.to_string()));
            } else {
                entries.push(new_node_entry(version));
            }
        }
        // Malformed value: replace with a single node entry
        _ => {
            *runtime = new_node_entry(version);
        }
    }
}

/// Remove the node entry from `package.json#devEngines.runtime`.
///
/// Cleans up an emptied `runtime` array and an emptied `devEngines` object.
/// Returns `true` when an entry was removed.
async fn remove_dev_engines_runtime_node(cwd: &AbsolutePathBuf) -> Result<bool, Error> {
    let package_json_path = cwd.join(PACKAGE_JSON_FILE);
    if !tokio::fs::try_exists(&package_json_path).await.unwrap_or(false) {
        return Ok(false);
    }
    let content = tokio::fs::read_to_string(&package_json_path).await?;
    let mut removed = false;
    let updated = vp_shared::edit_json_object(&content, |obj| {
        use serde_json::Value;

        let Some(dev_engines) = obj.get_mut("devEngines").and_then(Value::as_object_mut) else {
            return;
        };
        match dev_engines.get_mut("runtime") {
            Some(Value::Object(entry))
                if entry.get("name").and_then(Value::as_str) == Some("node") =>
            {
                dev_engines.shift_remove("runtime");
                removed = true;
            }
            Some(Value::Array(entries)) => {
                let before = entries.len();
                entries.retain(|entry| entry.get("name").and_then(Value::as_str) != Some("node"));
                removed = entries.len() != before;
                if entries.is_empty() {
                    dev_engines.shift_remove("runtime");
                }
            }
            _ => {}
        }
        if removed && dev_engines.is_empty() {
            obj.shift_remove("devEngines");
        }
    })
    .map_err(|e| Error::Other(format!("failed to update package.json: {e}").into()))?;

    if removed {
        tokio::fs::write(&package_json_path, updated).await?;
    }
    Ok(removed)
}

/// Resolve version for pinning.
///
/// Aliases (lts, latest, lts/*, lts/iron) and ranges are resolved to exact versions.
/// Returns (resolved_version, was_alias).
async fn resolve_version_for_pin(
    version: &str,
    provider: &NodeProvider,
) -> Result<(String, bool), Error> {
    if NodeProvider::is_exact_version(version) {
        let resolved = provider.resolve_version(version).await?;
        return Ok((resolved.to_string(), false));
    }
    Ok((resolve_version_alias(version, provider).await?, true))
}

/// Remove the Node.js pin from the current directory.
///
/// Removes the same source that `vp env pin` would write, including an effective
/// `.nvmrc` in the current directory.
/// An explicit `target` overrides the selection.
pub async fn do_unpin(
    cwd: &AbsolutePathBuf,
    target: Option<PinTarget>,
) -> Result<ExitStatus, Error> {
    let target = match target {
        Some(target) => target,
        None => existing_node_file_target(cwd).await?.unwrap_or(PinTarget::DevEngines),
    };

    match target {
        PinTarget::NodeVersion | PinTarget::Nvmrc => {
            let file = if target == PinTarget::Nvmrc { NVMRC_FILE } else { NODE_VERSION_FILE };
            let path = cwd.join(file);
            if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
                vp_shared::output::print_stdout_line(format_args!(
                    "No {file} file in current directory."
                ));
                return Ok(ExitStatus::default());
            }

            tokio::fs::remove_file(&path).await?;

            // Invalidate resolve cache so the unpinned version falls back correctly
            crate::shim::invalidate_cache();

            output::success(&format!("Removed {} from {}", file, cwd.as_path().display()));
        }
        PinTarget::DevEngines => {
            if remove_dev_engines_runtime_node(cwd).await? {
                // Invalidate resolve cache so the unpinned version falls back correctly
                crate::shim::invalidate_cache();

                output::success(&format!(
                    "Removed devEngines.runtime node entry from {}",
                    cwd.join(PACKAGE_JSON_FILE).as_path().display()
                ));
            } else {
                vp_shared::output::print_stdout_line(format_args!(
                    "No Node.js pin found in current directory."
                ));
            }
        }
        PinTarget::PackageManager => {
            return Err(Error::Other(
                "--target package-manager requires package-manager scope".into(),
            ));
        }
    }

    Ok(ExitStatus::default())
}

pub async fn do_unpin_scope(
    cwd: &AbsolutePathBuf,
    scope: EnvScope,
    target: Option<PinTarget>,
) -> Result<ExitStatus, Error> {
    if matches!(scope, EnvScope::Node) && matches!(target, Some(PinTarget::PackageManager)) {
        return Err(Error::Other(
            "--target package-manager is incompatible with node scope".into(),
        ));
    }
    if scope.includes_package_managers()
        && !scope.includes_node()
        && matches!(target, Some(PinTarget::NodeVersion | PinTarget::Nvmrc))
    {
        return Err(Error::Other(
            "Node.js file targets are incompatible with package-manager scope".into(),
        ));
    }
    if scope.includes_node() && !matches!(target, Some(PinTarget::PackageManager)) {
        do_unpin(cwd, target).await?;
    }
    if scope.includes_package_managers() {
        unpin_package_manager(cwd, scope, target).await?;
    }
    Ok(ExitStatus::default())
}

fn package_manager_display_path(
    path: &AbsolutePathBuf,
    cwd: &AbsolutePathBuf,
) -> std::path::PathBuf {
    pathdiff::diff_paths(path.as_path(), cwd.as_path())
        .unwrap_or_else(|| path.as_path().to_path_buf())
}

fn print_package_manager_target(path: &AbsolutePathBuf, cwd: &AbsolutePathBuf, field: &str) {
    vp_shared::output::print_stdout_line(format_args!(
        "  File: {}",
        package_manager_display_path(path, cwd).display()
    ));
    vp_shared::output::print_stdout_line(format_args!("  Field: {field}"));
}

async fn pin_package_manager(
    root: &AbsolutePathBuf,
    cwd: &AbsolutePathBuf,
    (package_manager, version, hash): PackageManagerSpec,
    no_install: bool,
    force: bool,
    target: Option<PinTarget>,
) -> Result<ExitStatus, Error> {
    if matches!(target, Some(PinTarget::NodeVersion | PinTarget::Nvmrc)) {
        return Err(Error::Other("Node.js file targets cannot pin a package manager".into()));
    }
    let resolved = resolve_package_manager_version_for_cwd(root, package_manager, &version).await?;
    package_manager::warn_if_target_differs(root, package_manager).await;
    let package_json_path = root.join(PACKAGE_JSON_FILE);
    let content = tokio::fs::read_to_string(&package_json_path).await?;
    let package_json: serde_json::Value = serde_json::from_str(&content)?;
    let use_top_level = matches!(target, Some(PinTarget::PackageManager))
        || (target.is_none() && package_json.get("packageManager").is_some());
    let field = if use_top_level { "packageManager" } else { "devEngines.packageManager" };
    let hash = match hash {
        Some(hash) => Some(hash),
        None => match existing_hash(&package_json, use_top_level, package_manager, &resolved)
            .map(vp_pm_cli::semver_integrity_hash)
        {
            // `devEngines` also accepts a range such as `10.18.0+build.1 || 10.19.0`.
            Some(Err(_)) if !use_top_level => None,
            hash => hash.transpose()?,
        },
    };
    let pinned_version =
        hash.as_ref().map_or_else(|| resolved.to_string(), |hash| format!("{resolved}+{hash}"));
    let shadows_hash = !use_top_level
        && hash.is_some()
        && existing_hash(&package_json, true, package_manager, &resolved)
            .and_then(|hash| vp_pm_cli::semver_integrity_hash(hash).ok())
            != hash;
    let top_level_pin = existing_top_level_pin(&package_json);
    let (existing_pin, shadowing_top_level) = if use_top_level {
        (top_level_pin, None)
    } else {
        (existing_dev_engines_pin(&content), top_level_pin)
    };
    let shadowing_top_level = shadowing_top_level.filter(|(name, version)| {
        PackageManagerType::from_name(name) == Some(package_manager)
            && (version.as_str() != resolved.as_str() || shadows_hash)
    });
    if let Some((name, version)) = existing_pin {
        let existing = format!("{name}@{version}");
        let next = format!("{package_manager}@{resolved}");
        if existing != next {
            if !force && vp_shared::is_stdin_terminal() {
                print_package_manager_target(&package_json_path, cwd, field);
            }
            if !confirm_overwrite_pin("Package manager already pinned to", &existing, &next, force)?
            {
                return Ok(ExitStatus::default());
            }
        }
    }
    let mut changed = false;
    let updated = vp_shared::edit_json_object(&content, |obj| {
        if use_top_level {
            let next = format!("{package_manager}@{pinned_version}");
            if obj.get("packageManager").and_then(serde_json::Value::as_str) != Some(&next) {
                obj.insert("packageManager".into(), serde_json::Value::String(next));
                changed = true;
            }
        } else {
            set_dev_engines_package_manager(obj, package_manager, &pinned_version);
            changed = true;
        }
    })
    .map_err(|error| Error::Other(format!("failed to update package.json: {error}").into()))?;
    if !changed {
        vp_shared::output::print_stdout_line(format_args!(
            "Already pinned to {package_manager}@{resolved}. No changes made."
        ));
        print_package_manager_target(&package_json_path, cwd, field);
        return Ok(ExitStatus::default());
    }
    tokio::fs::write(&package_json_path, updated).await?;
    crate::shim::invalidate_cache();
    output::success(&format!("Pinned package manager to {package_manager}@{resolved}"));
    print_package_manager_target(&package_json_path, cwd, field);
    if let Some((name, version)) = shadowing_top_level {
        let with_hash = if shadows_hash { " with the integrity hash" } else { "" };
        output::warn(&format!(
            "Top-level packageManager {name}@{version} remains effective; remove or update it to use devEngines.packageManager {package_manager}@{resolved}{with_hash}."
        ));
    }
    if no_install {
        output::note("Package manager will be downloaded on first use.");
    } else if let Err(error) =
        download_package_manager_for_cwd(root, package_manager, &resolved, hash.as_deref()).await
    {
        output::warn(&format!("Failed to download {package_manager} {resolved}: {error}"));
    }
    Ok(ExitStatus::default())
}

fn without_hash(version: &str) -> String {
    version.split('+').next().unwrap_or(version).to_string()
}

fn existing_top_level_pin(package_json: &serde_json::Value) -> Option<(String, String)> {
    let (name, version) = package_json.get("packageManager")?.as_str()?.split_once('@')?;
    Some((name.into(), without_hash(version)))
}

fn existing_dev_engines_pin(content: &str) -> Option<(String, String)> {
    let package_json: vp_shared::PackageJson = serde_json::from_str(content).ok()?;
    let package_manager = package_json.dev_engines?.package_manager?;
    let entry = package_manager.entries().first()?;
    Some((entry.name.to_string(), without_hash(entry.version.as_deref().unwrap_or("*"))))
}

fn existing_hash<'a>(
    package_json: &'a serde_json::Value,
    top_level: bool,
    package_manager: PackageManagerType,
    version: &str,
) -> Option<&'a str> {
    let name = package_manager.to_string();
    let pinned = if top_level {
        package_json["packageManager"].as_str()?.strip_prefix(&name)?.strip_prefix('@')?
    } else {
        let field = &package_json["devEngines"]["packageManager"];
        let entries = field.as_array().map_or(std::slice::from_ref(field), Vec::as_slice);
        entries.iter().find(|entry| entry["name"] == name.as_str())?["version"].as_str()?
    };
    pinned.trim().strip_prefix(version)?.strip_prefix('+')
}

fn set_dev_engines_package_manager(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    package_manager: PackageManagerType,
    version: &str,
) {
    use serde_json::Value;

    let entry = vp_shared::dev_engine_entry(&package_manager.to_string(), version);
    let Some(dev_engines) = obj.get_mut("devEngines").and_then(Value::as_object_mut) else {
        vp_shared::insert_after(
            obj,
            "engines",
            "devEngines",
            serde_json::json!({ "packageManager": entry }),
        );
        return;
    };
    let Some(field) = dev_engines.get_mut("packageManager") else {
        dev_engines.insert("packageManager".into(), entry);
        return;
    };
    match field {
        Value::Object(value)
            if value.get("name").and_then(Value::as_str)
                == Some(package_manager.to_string().as_str()) =>
        {
            value.insert("version".into(), Value::String(version.into()));
        }
        Value::Object(_) => {
            let previous = std::mem::take(field);
            *field = Value::Array(vec![entry, previous]);
        }
        Value::Array(entries) => {
            let name = package_manager.to_string();
            let mut entry = entries
                .iter()
                .position(|value| value.get("name").and_then(Value::as_str) == Some(name.as_str()))
                .map(|index| entries.remove(index))
                .unwrap_or(entry);
            if let Some(value) = entry.as_object_mut() {
                value.insert("version".into(), Value::String(version.into()));
            }
            entries.insert(0, entry);
        }
        _ => *field = entry,
    }
}

async fn unpin_package_manager(
    cwd: &AbsolutePathBuf,
    scope: EnvScope,
    target: Option<PinTarget>,
) -> Result<(), Error> {
    if matches!(target, Some(PinTarget::NodeVersion | PinTarget::Nvmrc)) {
        return Ok(());
    }
    let root = workspace_root(cwd)?.unwrap_or_else(|| cwd.clone());
    let package_json_path = root.join(PACKAGE_JSON_FILE);
    let content = match tokio::fs::read_to_string(&package_json_path).await {
        Ok(content) => content,
        Err(error) => {
            vp_shared::output::print_stdout_line(format_args!(
                "{}",
                package_manager_read_failure(&package_json_path, cwd, &error)
            ));
            return Ok(());
        }
    };
    let effective = match resolve_package_manager_from_package_json(&root) {
        Err(vp_error::Error::UnsupportedDeclaration(declaration)) => Err(declaration),
        effective => Ok(effective?),
    };
    let expected = match scope {
        EnvScope::PackageManager(package_manager) => Some(package_manager),
        _ if matches!(target, Some(PinTarget::DevEngines)) => {
            let package_json: vp_shared::PackageJson = serde_json::from_str(&content)?;
            package_json.dev_engines.and_then(|dev_engines| dev_engines.package_manager).and_then(
                |field| {
                    field
                        .entries()
                        .iter()
                        .find_map(|entry| PackageManagerType::from_name(&entry.name))
                },
            )
        }
        _ => match effective {
            Ok(effective) => effective.map(|resolution| resolution.package_manager_type),
            Err(declaration) => {
                // Keep a pin that `vp env pin` cannot write again.
                vp_shared::output::print_stdout_line(format_args!(
                    "Vite+ does not manage {}. No changes made.",
                    declaration.declared
                ));
                print_package_manager_target(&package_json_path, cwd, declaration.field);
                return Ok(());
            }
        },
    };
    let mut changed = false;
    let mut checked_fields = Vec::new();
    let mut removed_field = None;
    let updated = vp_shared::edit_json_object(&content, |obj| {
        let remove_top_level = matches!(target, Some(PinTarget::PackageManager))
            || (target.is_none() && obj.get("packageManager").is_some());
        checked_fields.push(if remove_top_level {
            "packageManager"
        } else {
            "devEngines.packageManager"
        });
        let top_level_matches = expected.is_none_or(|expected| {
            obj.get("packageManager")
                .and_then(serde_json::Value::as_str)
                .and_then(|value| value.split_once('@'))
                .and_then(|(name, _)| PackageManagerType::from_name(name))
                == Some(expected)
        });
        if remove_top_level && top_level_matches {
            changed = obj.shift_remove("packageManager").is_some();
            removed_field = Some("packageManager");
        } else if !matches!(target, Some(PinTarget::PackageManager))
            && let Some(expected) = expected
        {
            if remove_top_level {
                checked_fields.push("devEngines.packageManager");
            }
            changed = remove_dev_engines_package_manager(obj, expected);
            removed_field = Some("devEngines.packageManager");
        }
    })
    .map_err(|error| Error::Other(format!("failed to update package.json: {error}").into()))?;
    if changed {
        tokio::fs::write(&package_json_path, updated).await?;
        crate::shim::invalidate_cache();
        output::success("Removed package-manager pin");
        if let Some(field) = removed_field {
            print_package_manager_target(&package_json_path, cwd, field);
        }
    } else {
        vp_shared::output::print_stdout_line(format_args!(
            "No matching package-manager pin found. No changes made."
        ));
        vp_shared::output::print_stdout_line(format_args!(
            "  File: {}",
            package_manager_display_path(&package_json_path, cwd).display()
        ));
        vp_shared::output::print_stdout_line(format_args!(
            "  Checked fields: {}",
            checked_fields.join(", ")
        ));
        if let EnvScope::PackageManager(package_manager) = scope {
            vp_shared::output::print_stdout_line(format_args!("  Scope: {package_manager}"));
        }
    }
    Ok(())
}

fn package_manager_read_failure(
    path: &AbsolutePathBuf,
    cwd: &AbsolutePathBuf,
    error: &std::io::Error,
) -> String {
    let display_path = package_manager_display_path(path, cwd);
    let path = display_path.display();
    if error.kind() == std::io::ErrorKind::NotFound {
        format!("No package.json found at {path}. No changes made.")
    } else {
        format!("Could not read {path}: {error}\nNo changes made.")
    }
}

fn workspace_root(cwd: &AbsolutePathBuf) -> Result<Option<AbsolutePathBuf>, Error> {
    match vt_workspace::find_workspace_root(cwd) {
        Ok((workspace, _)) => Ok(Some(workspace.path.to_absolute_path_buf())),
        Err(vt_workspace::Error::PackageJsonNotFound(_)) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn remove_dev_engines_package_manager(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    expected: PackageManagerType,
) -> bool {
    let Some(dev_engines) = obj.get_mut("devEngines").and_then(serde_json::Value::as_object_mut)
    else {
        return false;
    };
    let Some(field) = dev_engines.get_mut("packageManager") else {
        return false;
    };
    let expected = expected.to_string();
    let changed = match field {
        serde_json::Value::Object(entry) => {
            entry.get("name").and_then(serde_json::Value::as_str) == Some(expected.as_str())
        }
        serde_json::Value::Array(entries) => {
            let before = entries.len();
            entries.retain(|entry| {
                entry.get("name").and_then(serde_json::Value::as_str) != Some(expected.as_str())
            });
            before != entries.len()
        }
        _ => false,
    };
    let remove_field = changed
        && match field {
            serde_json::Value::Object(_) => true,
            serde_json::Value::Array(entries) => entries.is_empty(),
            _ => false,
        };
    if remove_field {
        dev_engines.shift_remove("packageManager");
        if dev_engines.is_empty() {
            obj.shift_remove("devEngines");
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use vp_shared::env_vars;
    use vt_path::AbsolutePathBuf;

    use super::{super::config::with_mock_node_index, *};

    #[test]
    fn package_manager_read_failure_does_not_claim_fields_were_checked() {
        let temp = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let path = cwd.join("package.json");
        assert_eq!(
            package_manager_read_failure(&path, &cwd, &std::io::ErrorKind::NotFound.into()),
            "No package.json found at package.json. No changes made."
        );
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "access denied");
        assert_eq!(
            package_manager_read_failure(&path, &cwd, &denied),
            "Could not read package.json: access denied\nNo changes made."
        );
        let invalid = std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid UTF-8");
        assert_eq!(
            package_manager_read_failure(&path, &cwd, &invalid),
            "Could not read package.json: invalid UTF-8\nNo changes made."
        );
    }

    #[tokio::test]
    async fn nvmrc_pin_preserves_non_version_content() {
        for (before, after) in [
            (
                "# Node for CI\n  v20.18.0  # keep\nkey=value\n",
                "# Node for CI\n  22.13.0  # keep\nkey=value\n",
            ),
            ("# Node\r\n20.18.0\r\n", "# Node\r\n22.13.0\r\n"),
            ("20.18.0", "22.13.0"),
            ("# Node\nkey=value", "# Node\nkey=value\n22.13.0\n"),
            ("", "22.13.0\n"),
        ] {
            let temp = TempDir::new().unwrap();
            let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
            let path = cwd.join(NVMRC_FILE);
            tokio::fs::write(&path, before).await.unwrap();
            assert!(pin_nvmrc_file(&cwd, "22.13.0", "22.13.0", false, true).await.unwrap());
            assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), after);
            assert!(!pin_nvmrc_file(&cwd, "22.13.0", "22.13.0", false, true).await.unwrap());
            assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), after);
        }
    }

    #[tokio::test]
    async fn nvmrc_pin_does_not_overwrite_ambiguous_declarations() {
        let temp = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let path = cwd.join(NVMRC_FILE);
        let content = "20.18.0\n22.13.0\n";
        tokio::fs::write(&path, content).await.unwrap();
        assert!(pin_nvmrc_file(&cwd, "24.11.0", "24.11.0", false, true).await.is_err());
        assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), content);
    }

    #[tokio::test]
    async fn node_version_pin_treats_existing_v_prefix_as_already_pinned() {
        let temp = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let path = cwd.join(NODE_VERSION_FILE);
        tokio::fs::write(&path, "v22.13.1\n").await.unwrap();
        assert!(!pin_node_version_file(&cwd, "22.13.1", "22.13.1", false, true).await.unwrap());
        assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), "v22.13.1\n");
    }

    #[tokio::test]
    async fn dev_engines_pin_treats_existing_v_prefix_as_already_pinned() {
        let temp = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp.path().to_path_buf()).unwrap();
        let path = cwd.join(PACKAGE_JSON_FILE);
        let content =
            "{\"devEngines\":{\"runtime\":{\"name\":\"node\",\"version\":\"v22.13.1\"}}}\n";
        tokio::fs::write(&path, content).await.unwrap();
        assert!(!pin_dev_engines(&cwd, "22.13.1", "22.13.1", false, true).await.unwrap());
        assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), content);
    }

    #[tokio::test]
    async fn package_manager_pin_preserves_matching_integrity_suffix() {
        let temp_dir = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(
            cwd.join("package.json"),
            "{\n  \"packageManager\": \"pnpm@10.18.0+sha512.keep\"\n}\n",
        )
        .await
        .unwrap();

        pin_package_manager(
            &cwd,
            &cwd,
            (PackageManagerType::Pnpm, "10.18.0".into(), None),
            true,
            true,
            None,
        )
        .await
        .unwrap();

        let content = tokio::fs::read_to_string(cwd.join("package.json")).await.unwrap();
        assert!(content.contains("pnpm@10.18.0+sha512.keep"));
    }

    #[tokio::test]
    async fn package_manager_pin_drops_stale_integrity_suffix() {
        let temp_dir = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(
            cwd.join("package.json"),
            "{\n  \"packageManager\": \"pnpm@10.17.0+sha512.stale\"\n}\n",
        )
        .await
        .unwrap();

        pin_package_manager(
            &cwd,
            &cwd,
            (PackageManagerType::Pnpm, "10.18.0".into(), None),
            true,
            true,
            None,
        )
        .await
        .unwrap();

        let content = tokio::fs::read_to_string(cwd.join("package.json")).await.unwrap();
        assert!(content.contains("pnpm@10.18.0"));
        assert!(!content.contains("sha512.stale"));
    }

    #[tokio::test]
    async fn package_manager_pin_uses_explicit_integrity_suffix() {
        let temp_dir = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(
            cwd.join("package.json"),
            "{\n  \"packageManager\": \"pnpm@10.17.0\"\n}\n",
        )
        .await
        .unwrap();

        pin_package_manager(
            &cwd,
            &cwd,
            (PackageManagerType::Pnpm, "10.18.0".into(), Some("sha512.explicit".into())),
            true,
            true,
            None,
        )
        .await
        .unwrap();

        let content = tokio::fs::read_to_string(cwd.join("package.json")).await.unwrap();
        assert!(content.contains("pnpm@10.18.0+sha512.explicit"));
    }

    #[tokio::test]
    async fn dev_engines_package_manager_pin_handles_integrity_suffix() {
        vp_shared::EnvConfig::scoped_async(|_| async {
            for (existing, hash, expected) in [
                ("10.18.0+sha512.keep", None, "10.18.0+sha512.keep"),
                (" 10.18.0+sha512.keep", None, "10.18.0+sha512.keep"),
                ("10.17.0+sha512.stale", None, "10.18.0"),
                ("10.18.0+build.1 || 10.19.0", None, "10.18.0"),
                ("10.17.0+sha512.stale", Some("sha512.explicit"), "10.18.0+sha512.explicit"),
            ] {
                let pnpm = serde_json::json!({ "name": "pnpm", "version": existing });
                let npm = serde_json::json!({ "name": "npm", "version": "11.0.0" });
                for package_manager in [pnpm.clone(), serde_json::json!([npm, pnpm])] {
                    let temp_dir = TempDir::new().unwrap();
                    let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
                    let path = cwd.join("package.json");
                    let manifest =
                        serde_json::json!({ "devEngines": { "packageManager": package_manager } });
                    tokio::fs::write(&path, manifest.to_string()).await.unwrap();

                    pin_package_manager(
                        &cwd,
                        &cwd,
                        (PackageManagerType::Pnpm, "10.18.0".into(), hash.map(Into::into)),
                        true,
                        true,
                        None,
                    )
                    .await
                    .unwrap();

                    let content = tokio::fs::read_to_string(&path).await.unwrap();
                    let manifest: serde_json::Value = serde_json::from_str(&content).unwrap();
                    let field = &manifest["devEngines"]["packageManager"];
                    let entry = field.get(0).unwrap_or(field);
                    assert_eq!(entry["name"], "pnpm");
                    assert_eq!(entry["version"], expected);
                }
            }
        })
        .await;
    }

    #[tokio::test]
    async fn package_manager_pin_with_sri_can_be_read_back() {
        let home = TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(home.path().as_os_str())),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async {
                for manifest in ["{}", r#"{"packageManager":"pnpm@10.17.0"}"#] {
                    let temp_dir = TempDir::new().unwrap();
                    let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
                    let path = cwd.join("package.json");
                    tokio::fs::write(&path, manifest).await.unwrap();
                    let pin = |hash: &str| {
                        let specs = vec![format!("pnpm@10.18.0+{hash}")];
                        execute(cwd.clone(), specs, false, true, true, None)
                    };

                    for invalid in ["sha512-!!", "sha512-", "sha512.", "sha512.!!", "sha512.abc "] {
                        assert!(pin(invalid).await.is_err(), "{invalid}");
                    }
                    assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), manifest);

                    pin("sha512-+/8=").await.unwrap();
                    let pinned = vp_pm_cli::resolve_package_manager_from_package_json(&cwd)
                        .unwrap()
                        .unwrap();
                    assert_eq!(pinned.version, "10.18.0");
                    assert_eq!(pinned.hash.as_deref(), Some("sha512.fbff"));
                }
            },
        )
        .await;
    }

    #[test]
    fn remove_last_package_manager_array_entry_removes_field() {
        let mut manifest = serde_json::json!({
            "devEngines": {
                "packageManager": [{ "name": "pnpm", "version": "10.18.0" }],
                "runtime": { "name": "node", "version": "22.0.0" }
            }
        });
        assert!(remove_dev_engines_package_manager(
            manifest.as_object_mut().unwrap(),
            PackageManagerType::Pnpm,
        ));
        assert!(manifest["devEngines"].get("packageManager").is_none());
        assert_eq!(manifest["devEngines"]["runtime"]["version"], "22.0.0");
    }

    #[tokio::test]
    async fn package_manager_unpin_target_does_not_remove_node_pin() {
        let temp_dir = TempDir::new().unwrap();
        let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(cwd.join(".node-version"), "22.0.0\n").await.unwrap();
        tokio::fs::write(
            cwd.join("package.json"),
            "{\n  \"packageManager\": \"pnpm@10.18.0\"\n}\n",
        )
        .await
        .unwrap();

        do_unpin_scope(&cwd, EnvScope::All, Some(PinTarget::PackageManager)).await.unwrap();

        assert!(cwd.join(".node-version").as_path().exists());
        let manifest = tokio::fs::read_to_string(cwd.join("package.json")).await.unwrap();
        assert!(!manifest.contains("packageManager"));
    }

    #[tokio::test]
    async fn unpin_keeps_the_order_of_other_package_json_fields() {
        vp_shared::EnvConfig::scoped_async(|_| async {
            let temp_dir = TempDir::new().unwrap();
            let cwd = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
            let path = cwd.join("package.json");
            tokio::fs::write(
                &path,
                r#"{
  "name": "test",
  "packageManager": "pnpm@10.18.0",
  "type": "module",
  "devEngines": { "runtime": { "name": "node", "version": "24.0.0" } },
  "scripts": {},
  "dependencies": {},
  "devDependencies": {}
}
"#,
            )
            .await
            .unwrap();

            do_unpin_scope(&cwd, EnvScope::All, None).await.unwrap();

            let content = tokio::fs::read_to_string(&path).await.unwrap();
            let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
            let keys: Vec<&str> = pkg.as_object().unwrap().keys().map(String::as_str).collect();
            assert_eq!(keys, ["name", "type", "scripts", "dependencies", "devDependencies"]);
        })
        .await;
    }

    #[tokio::test]
    async fn test_pinned_message_no_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        vp_shared::EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, Some(temp_dir.path().as_os_str())),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async {
                assert_eq!(
                    pinned_message(&temp_path).await.unwrap(),
                    "No version pinned.\n  Run 'vp env pin <version>' to pin a version."
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_pinned_message_with_file() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version
        let node_version_path = temp_path.join(".node-version");
        tokio::fs::write(&node_version_path, "20.18.0\n").await.unwrap();

        assert_eq!(
            pinned_message(&temp_path).await.unwrap(),
            format!("Pinned version: 20.18.0\n  Source: {}", node_version_path.as_path().display())
        );
    }

    #[tokio::test]
    async fn test_find_inherited_version() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version in parent
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();

        // Create subdirectory
        let subdir = temp_path.join("subdir");
        tokio::fs::create_dir(&subdir).await.unwrap();

        let result = find_inherited_version(&subdir).await.unwrap();
        assert!(result.is_some());
        let (version, _) = result.unwrap();
        assert_eq!(version, "20.18.0");
    }

    #[tokio::test]
    async fn test_find_inherited_version_from_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Ancestor pin declared via devEngines.runtime instead of .node-version
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();

        let subdir = temp_path.join("subdir");
        tokio::fs::create_dir(&subdir).await.unwrap();

        let (version, source) = find_inherited_version(&subdir).await.unwrap().unwrap();
        assert_eq!(version, "^24.0.0");
        assert!(source.ends_with("package.json (devEngines.runtime)"), "got: {source}");
    }

    #[tokio::test]
    async fn test_find_inherited_version_stops_at_nearer_engines_node() {
        let temp_dir = TempDir::new().unwrap();
        let root = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let middle = root.join("middle");
        let leaf = middle.join("leaf");
        tokio::fs::create_dir_all(&leaf).await.unwrap();
        tokio::fs::write(root.join(".nvmrc"), "20.18.0\n").await.unwrap();
        tokio::fs::write(middle.join("package.json"), r#"{"engines":{"node":"22.13.0"}}"#)
            .await
            .unwrap();

        let runtime = resolve_node_version(&leaf, true).await.unwrap().unwrap();
        assert_eq!(runtime.source, VersionSource::EnginesNode);
        assert!(find_inherited_version(&leaf).await.unwrap().is_none());

        tokio::fs::remove_file(middle.join("package.json")).await.unwrap();
        let (version, source) = find_inherited_version(&leaf).await.unwrap().unwrap();
        assert_eq!(version, "20.18.0");
        assert!(source.ends_with(".nvmrc"));
    }

    #[tokio::test]
    async fn test_find_inherited_version_node_version_wins_over_dev_engines() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Same directory declares both: .node-version wins (resolution order)
        tokio::fs::write(temp_path.join(".node-version"), "20.18.0\n").await.unwrap();
        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();

        let subdir = temp_path.join("subdir");
        tokio::fs::create_dir(&subdir).await.unwrap();

        let (version, source) = find_inherited_version(&subdir).await.unwrap().unwrap();
        assert_eq!(version, "20.18.0");
        assert!(source.ends_with(".node-version"), "got: {source}");
    }

    #[tokio::test]
    async fn test_do_unpin() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Create .node-version
        let node_version_path = temp_path.join(".node-version");
        tokio::fs::write(&node_version_path, "20.18.0\n").await.unwrap();

        // Unpin (scoped VP_HOME isolates the resolve-cache invalidation)
        vp_shared::EnvConfig::scoped_async(|_| async {
            let result = do_unpin(&temp_path, None).await;
            assert!(result.is_ok());
        })
        .await;

        // File should be gone
        assert!(!tokio::fs::try_exists(&node_version_path).await.unwrap());
    }

    #[tokio::test]
    async fn test_do_unpin_invalidates_cache() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        // Pin VP_HOME to the temp dir so invalidate_cache() targets our file
        vp_shared::EnvConfig::with_vars_async(
            [(env_vars::VP_HOME, temp_path.as_path())],
            |_| async {
                // Create cache file manually
                let cache_dir = temp_path.join("cache");
                std::fs::create_dir_all(&cache_dir).unwrap();
                let cache_file = cache_dir.join("resolve_cache.json");
                std::fs::write(&cache_file, r#"{"version":2,"entries":{}}"#).unwrap();
                assert!(
                    std::fs::metadata(cache_file.as_path()).is_ok(),
                    "Cache file should exist before unpin"
                );

                // Create .node-version and unpin
                let node_version_path = temp_path.join(".node-version");
                tokio::fs::write(&node_version_path, "20.18.0\n").await.unwrap();
                let result = do_unpin(&temp_path, None).await;
                assert!(result.is_ok());

                // Cache file should be removed by invalidate_cache()
                assert!(
                    std::fs::metadata(cache_file.as_path()).is_err(),
                    "Cache file should be removed after unpin"
                );
            },
        )
        .await;
    }

    #[tokio::test]
    async fn test_do_pin_invalidates_cache() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        let vp_home = TempDir::new().unwrap();

        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            // Create cache file manually
            let cache_dir = vp_home.path().join("cache");
            std::fs::create_dir_all(&cache_dir).unwrap();
            let cache_file = cache_dir.join("resolve_cache.json");
            std::fs::write(&cache_file, r#"{"version":2,"entries":{}}"#).unwrap();
            assert!(
                std::fs::metadata(cache_file.as_path()).is_ok(),
                "Cache file should exist before pin"
            );

            // Pin an exact version (no_install=true to skip download, force=true to skip prompt)
            let result = do_pin(&temp_path, "20.18.0", true, true, None).await;
            assert!(result.is_ok());

            // .node-version should be created
            let node_version_path = temp_path.join(".node-version");
            assert!(tokio::fs::try_exists(&node_version_path).await.unwrap());
            let content = tokio::fs::read_to_string(&node_version_path).await.unwrap();
            assert_eq!(content.trim(), "20.18.0");

            // Cache file should be removed by invalidate_cache()
            assert!(
                std::fs::metadata(cache_file.as_path()).is_err(),
                "Cache file should be removed after pin"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn test_do_unpin_no_file() {
        vp_shared::EnvConfig::scoped_async(|_| async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            // Should not error when no file exists
            let result = do_unpin(&temp_path, None).await;
            assert!(result.is_ok());
        })
        .await;
    }

    #[tokio::test]
    async fn test_do_pin_targets_dev_engines_when_package_json_exists() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            // package.json without .node-version: the pin goes into devEngines.runtime
            tokio::fs::write(
                temp_path.join("package.json"),
                "{\n  \"name\": \"test\",\n  \"engines\": {\n    \"node\": \">=18.0.0\"\n  }\n}\n",
            )
            .await
            .unwrap();

            let result = do_pin(&temp_path, "20.18.0", true, true, None).await;
            assert!(result.is_ok());

            // .node-version is NOT created
            assert!(!tokio::fs::try_exists(temp_path.join(".node-version")).await.unwrap());

            let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
            let entry = &pkg["devEngines"]["runtime"];
            assert_eq!(entry["name"].as_str().unwrap(), "node");
            assert_eq!(entry["version"].as_str().unwrap(), "20.18.0");
            assert_eq!(entry["onFail"].as_str().unwrap(), "download");
            // existing engines.node is kept unchanged
            assert_eq!(pkg["engines"]["node"].as_str().unwrap(), ">=18.0.0");
            // devEngines is placed right after engines
            let keys: Vec<&str> = pkg.as_object().unwrap().keys().map(String::as_str).collect();
            assert_eq!(keys, ["name", "engines", "devEngines"]);
        })
        .await;
    }

    #[tokio::test]
    async fn test_do_pin_keeps_node_version_file_target_when_it_exists() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            tokio::fs::write(temp_path.join(".node-version"), "18.20.0\n").await.unwrap();
            tokio::fs::write(temp_path.join("package.json"), "{\n  \"name\": \"test\"\n}\n")
                .await
                .unwrap();

            // force=true skips the overwrite prompt
            let result = do_pin(&temp_path, "20.18.0", true, true, None).await;
            assert!(result.is_ok());

            // .node-version keeps winning for writes (compatibility-first)
            let content = tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(content.trim(), "20.18.0");

            // package.json is untouched
            let pkg = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            assert!(!pkg.contains("devEngines"));
        })
        .await;
    }

    #[tokio::test]
    async fn test_do_pin_explicit_dev_engines_target_wins_over_node_version_file() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            tokio::fs::write(temp_path.join(".node-version"), "18.20.0\n").await.unwrap();
            tokio::fs::write(temp_path.join("package.json"), "{\n  \"name\": \"test\"\n}\n")
                .await
                .unwrap();

            let result =
                do_pin(&temp_path, "20.18.0", true, true, Some(PinTarget::DevEngines)).await;
            assert!(result.is_ok());

            // devEngines is written; .node-version stays untouched (a warning is printed)
            let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
            assert_eq!(pkg["devEngines"]["runtime"]["version"].as_str().unwrap(), "20.18.0");
            let node_version =
                tokio::fs::read_to_string(temp_path.join(".node-version")).await.unwrap();
            assert_eq!(node_version.trim(), "18.20.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_do_pin_dev_engines_target_requires_package_json() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            let result =
                do_pin(&temp_path, "20.18.0", true, true, Some(PinTarget::DevEngines)).await;
            assert!(result.is_err());
        })
        .await;
    }

    #[test]
    fn test_set_dev_engines_runtime_node_updates_in_place_preserving_on_fail() {
        let content = r#"{
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "^22.0.0",
      "onFail": "error"
    }
  }
}
"#;
        let updated = vp_shared::edit_json_object(content, |obj| {
            set_dev_engines_runtime_node(obj, "24.1.0");
        })
        .unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&updated).unwrap();
        let entry = &pkg["devEngines"]["runtime"];
        assert_eq!(entry["version"].as_str().unwrap(), "24.1.0");
        // the existing onFail is preserved
        assert_eq!(entry["onFail"].as_str().unwrap(), "error");
    }

    #[test]
    fn test_set_dev_engines_runtime_node_converts_other_runtime_to_array() {
        let content = r#"{"devEngines":{"runtime":{"name":"deno","version":"^2.0.0"}}}"#;
        let updated = vp_shared::edit_json_object(content, |obj| {
            set_dev_engines_runtime_node(obj, "24.1.0");
        })
        .unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&updated).unwrap();
        let entries = pkg["devEngines"]["runtime"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        // the existing deno entry stays first
        assert_eq!(entries[0]["name"].as_str().unwrap(), "deno");
        assert_eq!(entries[1]["name"].as_str().unwrap(), "node");
        assert_eq!(entries[1]["version"].as_str().unwrap(), "24.1.0");
    }

    #[test]
    fn test_set_dev_engines_runtime_node_updates_array_entry() {
        let content = r#"{
  "devEngines": {
    "runtime": [
      {"name": "deno", "version": "^2.0.0"},
      {"name": "node", "version": "^22.0.0", "onFail": "warn"}
    ]
  }
}
"#;
        let updated = vp_shared::edit_json_object(content, |obj| {
            set_dev_engines_runtime_node(obj, "24.1.0");
        })
        .unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&updated).unwrap();
        let entries = pkg["devEngines"]["runtime"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1]["version"].as_str().unwrap(), "24.1.0");
        assert_eq!(entries[1]["onFail"].as_str().unwrap(), "warn");
    }

    #[tokio::test]
    async fn test_do_unpin_dev_engines_default_when_no_node_version_file() {
        vp_shared::EnvConfig::scoped_async(|_| async {
            let temp_dir = TempDir::new().unwrap();
            let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

            tokio::fs::write(
                temp_path.join("package.json"),
                r#"{
  "name": "test",
  "devEngines": {
    "runtime": {"name": "node", "version": "^24.0.0"}
  }
}
"#,
            )
            .await
            .unwrap();

            let result = do_unpin(&temp_path, None).await;
            assert!(result.is_ok());

            let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
            let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
            // the emptied devEngines object is cleaned up entirely
            assert!(pkg.get("devEngines").is_none());
            assert_eq!(pkg["name"].as_str().unwrap(), "test");
        })
        .await;
    }

    #[tokio::test]
    async fn test_remove_dev_engines_runtime_node_keeps_other_entries() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{
  "devEngines": {
    "runtime": [
      {"name": "deno", "version": "^2.0.0"},
      {"name": "node", "version": "^24.0.0"}
    ],
    "packageManager": {"name": "pnpm", "version": "^11.0.0"}
  }
}
"#,
        )
        .await
        .unwrap();

        let removed = remove_dev_engines_runtime_node(&temp_path).await.unwrap();
        assert!(removed);

        let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
        // other runtime entries and the packageManager entry are preserved
        let entries = pkg["devEngines"]["runtime"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"].as_str().unwrap(), "deno");
        assert_eq!(pkg["devEngines"]["packageManager"]["name"].as_str().unwrap(), "pnpm");
    }

    #[tokio::test]
    async fn test_check_dev_engines_sync_warns_without_tty() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();

        // 20.18.0 does not satisfy ^24.0.0: without a TTY this warns and never
        // rewrites the declared range
        check_dev_engines_sync(&temp_path, "20.18.0", false, false).await.unwrap();

        let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(pkg["devEngines"]["runtime"]["version"].as_str().unwrap(), "^24.0.0");
    }

    #[tokio::test]
    async fn test_check_dev_engines_sync_force_skips_prompt() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        tokio::fs::write(
            temp_path.join("package.json"),
            r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#,
        )
        .await
        .unwrap();

        // --force never prompts, even in an interactive terminal: it warns and
        // leaves the declared range untouched
        check_dev_engines_sync(&temp_path, "20.18.0", true, true).await.unwrap();

        let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
        let pkg: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(pkg["devEngines"]["runtime"]["version"].as_str().unwrap(), "^24.0.0");
    }

    #[tokio::test]
    async fn test_check_dev_engines_sync_noop_when_satisfied() {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();

        let original = r#"{"devEngines":{"runtime":{"name":"node","version":"^24.0.0"}}}"#;
        tokio::fs::write(temp_path.join("package.json"), original).await.unwrap();

        // interactive=true must not prompt when the range is already satisfied
        check_dev_engines_sync(&temp_path, "24.2.0", false, true).await.unwrap();

        let content = tokio::fs::read_to_string(temp_path.join("package.json")).await.unwrap();
        assert_eq!(content, original);
    }

    /// Write `.node-version` beside a devEngines.runtime pin of `declared` and
    /// describe which project file takes precedence.
    async fn node_version_precedence_for(
        node_version: &str,
        declared: &str,
    ) -> Option<NodeVersionPrecedence> {
        let temp_dir = TempDir::new().unwrap();
        let temp_path = AbsolutePathBuf::new(temp_dir.path().to_path_buf()).unwrap();
        tokio::fs::write(temp_path.join(NODE_VERSION_FILE), node_version).await.unwrap();
        tokio::fs::write(
            temp_path.join(PACKAGE_JSON_FILE),
            format!(r#"{{"devEngines":{{"runtime":{{"name":"node","version":"{declared}"}}}}}}"#),
        )
        .await
        .unwrap();
        node_version_precedence(&temp_path, declared).await
    }

    #[tokio::test]
    async fn test_node_version_precedence_info_when_satisfied() {
        assert_eq!(
            node_version_precedence_for("22.13.0\n", "22.13.0").await,
            Some(NodeVersionPrecedence::Info(
                "Node.js 22.13.0 from .node-version takes precedence over devEngines.runtime \
                 in this project."
                    .into()
            ))
        );
    }

    #[tokio::test]
    async fn test_node_version_precedence_warn_when_not_satisfied() {
        assert_eq!(
            node_version_precedence_for("20.18.0\n", "22.13.0").await,
            Some(NodeVersionPrecedence::Warn(
                "Node.js 20.18.0 from .node-version conflicts with devEngines.runtime \
                 \"22.13.0\" but still takes precedence in this project. \
                 Run 'vp env doctor' for details."
                    .into()
            ))
        );
    }

    #[tokio::test]
    async fn test_node_version_precedence_reports_the_selected_version() {
        // Whitespace and a `v` prefix are normalized like version selection does
        assert_eq!(
            node_version_precedence_for("  v22.13.0  \n", "22.13.0").await,
            Some(NodeVersionPrecedence::Info(
                "Node.js 22.13.0 from .node-version takes precedence over devEngines.runtime \
                 in this project."
                    .into()
            ))
        );
        // Partial versions and aliases resolve later, so like `vp env doctor`
        // they are reported as written, not as a conflict
        assert_eq!(
            node_version_precedence_for("20\n", "22.13.0").await,
            Some(NodeVersionPrecedence::Info(
                "Node.js 20 from .node-version takes precedence over devEngines.runtime \
                 in this project."
                    .into()
            ))
        );
        assert_eq!(
            node_version_precedence_for("lts/*\n", "22.13.0").await,
            Some(NodeVersionPrecedence::Info(
                "Node.js lts/* from .node-version takes precedence over devEngines.runtime \
                 in this project."
                    .into()
            ))
        );
    }

    #[tokio::test]
    async fn test_node_version_precedence_silent_when_dev_engines_wins() {
        // An empty or invalid .node-version leaves devEngines.runtime in effect for the project.
        assert_eq!(node_version_precedence_for("\n", "22.13.0").await, None);
        assert_eq!(node_version_precedence_for("not-a-version\n", "22.13.0").await, None);
    }

    #[tokio::test]
    async fn test_resolve_version_for_pin_partial_version() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let provider = NodeProvider::new();

            // Partial version "20" resolves to the newest matching release
            let (resolved, was_alias) = resolve_version_for_pin("20", &provider).await.unwrap();
            assert!(was_alias, "partial version should be treated as alias");
            assert_eq!(resolved, "20.19.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_for_pin_lts_aliases() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let provider = NodeProvider::new();

            for (alias, expected) in [("lts/*", "24.11.0"), ("lts/iron", "20.19.0")] {
                let (resolved, was_alias) =
                    resolve_version_for_pin(alias, &provider).await.unwrap();
                assert!(was_alias, "{alias} should be treated as alias");
                assert_eq!(resolved, expected);
            }
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_for_pin_exact_version() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let provider = NodeProvider::new();

            // Exact version should be returned as-is
            let (resolved, was_alias) =
                resolve_version_for_pin("20.18.0", &provider).await.unwrap();
            assert!(!was_alias, "exact version should not be treated as alias");
            assert_eq!(resolved, "20.18.0");
        })
        .await;
    }

    #[tokio::test]
    async fn test_resolve_version_for_pin_strips_v_prefix() {
        let vp_home = TempDir::new().unwrap();
        with_mock_node_index([(env_vars::VP_HOME, vp_home.path().as_os_str())], || async {
            let provider = NodeProvider::new();
            let (resolved, was_alias) =
                resolve_version_for_pin("v20.18.0", &provider).await.unwrap();
            assert!(!was_alias, "exact version should not be treated as alias");
            assert_eq!(resolved, "20.18.0");
        })
        .await;
    }
}
