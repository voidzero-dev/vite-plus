use std::{collections::BTreeMap, process::Stdio, sync::Arc};

use console::style;
use petgraph::prelude::DiGraphMap;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::Mutex,
};
use vp_error::Error;
use vp_shared::{PrependOptions, ToolPathEnv};
use vt::ExitStatus;
use vt_path::AbsolutePathBuf;
use vt_workspace::{PackageNodeIndex, package_graph::IndexedPackageGraph};

use super::args::ExecArgs;

/// Forward output as it arrives. Lines of different packages do not mix, except lines that are
/// longer than the buffer.
async fn forward_output(
    header: String,
    from: Option<impl AsyncRead + Unpin>,
    mut to: impl AsyncWrite + Unpin,
    turn: Arc<Mutex<()>>,
) -> std::io::Result<()> {
    const BUFFER_SIZE: usize = 64 * 1024;

    let Some(mut from) = from else { return Ok(()) };
    let mut buffer = Vec::with_capacity(BUFFER_SIZE);
    let mut written = write_batch(&mut to, header.as_bytes(), &turn).await;
    while from.read_buf(&mut buffer).await? > 0 {
        let end = match buffer.iter().rposition(|byte| *byte == b'\n') {
            Some(newline) => newline + 1,
            None if buffer.len() >= BUFFER_SIZE => buffer.len(),
            None => continue,
        };
        // After a failed write, keep draining the pipe so that the command can finish.
        if written.is_ok() {
            written = write_batch(&mut to, &buffer[..end], &turn).await;
        }
        buffer.drain(..end);
    }
    if written.is_ok() {
        written = write_batch(&mut to, &buffer, &turn).await;
    }
    match written {
        // The reader went away, like `head` does.
        Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
        written => written,
    }
}

async fn write_batch(
    to: &mut (impl AsyncWrite + Unpin),
    batch: &[u8],
    turn: &Mutex<()>,
) -> std::io::Result<()> {
    let _turn = turn.lock().await;
    to.write_all(batch).await?;
    to.flush().await
}

/// Execute `vp exec` across workspace packages.
///
/// When no filter flags are given, selects the current package (containing `cwd`).
/// With `--recursive` or `--filter`, selects matching workspace packages.
pub(super) async fn execute_exec_workspace(
    args: ExecArgs,
    cwd: &AbsolutePathBuf,
) -> Result<ExitStatus, Error> {
    // Find workspace root and load package graph
    let (workspace_root, _) =
        vt_workspace::find_workspace_root(cwd).map_err(|e| Error::Anyhow(e.into()))?;
    let graph =
        vt_workspace::load_package_graph(&workspace_root).map_err(|e| Error::Anyhow(e.into()))?;

    // Index the graph for O(1) lookups
    let indexed = IndexedPackageGraph::index(graph);

    // Build the query from exec flags
    let fail_if_no_match = args.packages.fail_if_no_match;
    let cwd_arc: Arc<vt_path::AbsolutePath> = cwd.clone().into();
    let (query, is_cwd_only) = match args.packages.into_package_query(None, &cwd_arc) {
        Ok(result) => result,
        Err(e) => {
            vp_shared::output::error(&vt_str::format!("{e}"));
            return Ok(ExitStatus(1));
        }
    };

    // Resolve query into a package subgraph
    let resolution = match indexed.resolve_query(&query) {
        Ok(result) => result,
        Err(e) => {
            vp_shared::output::error(&vt_str::format!("{e}"));
            return Ok(ExitStatus(1));
        }
    };

    if fail_if_no_match && !resolution.unmatched_selectors.is_empty() {
        let unmatched_selectors = resolution
            .unmatched_selectors
            .iter()
            .map(vt_str::Str::as_str)
            .collect::<Vec<_>>()
            .join(", ");
        vp_shared::output::error(&vt_str::format!(
            "No packages matched the filter: {unmatched_selectors}"
        ));
        return Ok(ExitStatus(1));
    }

    // Warn about unmatched selectors
    for selector in &resolution.unmatched_selectors {
        vp_shared::output::warn(&vt_str::format!("No packages matched the filter '{}'", selector));
    }

    let package_graph = indexed.package_graph();
    let subgraph = resolution.package_subgraph;

    // Topological sort on the subgraph
    let mut selected = topological_sort_packages(&subgraph);

    // Apply --reverse: reverse the execution order
    if args.reverse {
        selected.reverse();
    }

    // Apply --resume-from: skip packages until the named one
    if let Some(ref resume_pkg) = args.resume_from {
        if let Some(pos) = selected
            .iter()
            .position(|&idx| package_graph[idx].package_json.name.as_str() == resume_pkg.as_str())
        {
            selected = selected[pos..].to_vec();
        } else {
            vp_shared::output::error(&vt_str::format!(
                "Package '{}' not found in selected packages",
                resume_pkg
            ));
            return Ok(ExitStatus(1));
        }
    }

    if selected.is_empty() {
        vp_shared::output::warn("No packages matched the filter(s)");
        return Ok(ExitStatus::SUCCESS);
    }

    let single_package = selected.len() == 1;
    // Suppress the "pkg_name$ cmd" prefix when only 1 package is selected
    let show_prefix = !single_package;

    // When no package-selection flags were set (is_cwd_only), execute from the
    // caller's exact working directory — not the package root.  This matches
    // `pnpm exec` behaviour.
    let use_caller_cwd = is_cwd_only;

    // Build base PATH: <pm_bin>:<workspace_root/node_modules/.bin>:<original_PATH>
    let mut base_env = ToolPathEnv::from_env();
    let ws_bin = workspace_root.path.join("node_modules").join(".bin");
    if ws_bin.as_path().is_dir() {
        base_env.prepend(&ws_bin, &[], PrependOptions::default())?;
    }
    // An unverified package manager stops the run; other resolution failures
    // leave the inherited tools available.
    match vp_pm_cli::PackageManager::builder(&*workspace_root.path).for_local_cli().build().await {
        Ok(pm) => base_env.prepend(
            pm.get_bin_prefix(),
            &pm.bin_names(),
            crate::cli::package_manager_prepend(&pm),
        )?,
        Err(error) if error.is_integrity_failure() => return Err(error),
        Err(error) => {
            tracing::debug!(?error, "failed to resolve package manager for exec PATH setup");
        }
    }
    let [(_, base_path), (_, injected_tools)] = base_env.into_envs();
    let base_path_dirs: Vec<_> = std::env::split_paths(&base_path).collect();

    let cmd_display = args.command.join(" ");

    // Track per-package results for --report-summary
    let mut summary: BTreeMap<String, serde_json::Value> = BTreeMap::new();

    let mut forwarded = Ok(());
    let exit_status = if args.parallel && !single_package {
        // Parallel: spawn all processes with independent timing via tokio::spawn
        let mut handles = Vec::with_capacity(selected.len());
        // Large writes to a pipe are not atomic. With `2>&1`, both streams must take turns.
        let stdout_turn = Arc::new(Mutex::new(()));
        let one_destination = same_file::Handle::stdout()
            .and_then(|stdout| Ok(stdout == same_file::Handle::stderr()?))
            .unwrap_or(false);
        let stderr_turn = if one_destination { Arc::clone(&stdout_turn) } else { Arc::default() };
        for &idx in &selected {
            let pkg = &package_graph[idx];
            let pkg_name = pkg.package_json.name.to_string();
            let pkg_path = &pkg.absolute_path;

            let path_env = build_package_path_env(pkg_path, &base_path_dirs, &base_path);
            let exec_dir: &vt_path::AbsolutePath =
                if use_caller_cwd { cwd.as_ref() } else { pkg_path };
            let start = std::time::Instant::now();
            let spawned = build_exec_command(
                args.shell_mode,
                &args.command,
                &cmd_display,
                &path_env,
                exec_dir,
            )
            .and_then(|mut cmd| {
                cmd.env("PATH", &path_env)
                    .env(vp_shared::env_vars::VP_PATH_INJECTED_TOOLS, &injected_tools)
                    .env("VP_PACKAGE_NAME", &pkg_name);

                // Node.js makes a pipe non-blocking for every process that shares it, and then
                // other commands can fail to write. Give each command its own pipes, except on a
                // terminal.
                let header = if vp_shared::is_stdout_terminal() {
                    vp_shared::output::raw(&vt_str::format!("{pkg_name}$ {cmd_display}"));
                    String::new()
                } else {
                    // A full pipe would block this loop, so the forwarder writes the line.
                    cmd.stdout(Stdio::piped());
                    format!("{pkg_name}$ {cmd_display}\n")
                };
                if !vp_shared::is_stderr_terminal() {
                    cmd.stderr(Stdio::piped());
                }
                let child = cmd.spawn().map_err(|e| Error::Anyhow(e.into()))?;
                Ok((child, header))
            });
            let (mut child, header) = match spawned {
                Ok(spawned) => spawned,
                Err(error) => {
                    vp_shared::output::error(&vt_str::format!("{pkg_name}: {error}"));
                    handles.push((pkg_name, None));
                    continue;
                }
            };
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let (stdout_turn, stderr_turn) = (Arc::clone(&stdout_turn), Arc::clone(&stderr_turn));
            let handle = tokio::spawn(async move {
                let wait = async { (child.wait().await, start.elapsed()) };
                // `biased` lets the header take the first turn when both streams share it.
                let ((status, duration), stdout, stderr) = tokio::join!(
                    biased;
                    wait,
                    forward_output(header, stdout, tokio::io::stdout(), stdout_turn),
                    forward_output(String::new(), stderr, tokio::io::stderr(), stderr_turn),
                );
                status.map(|status| (status, duration, stdout.and(stderr)))
            });
            handles.push((pkg_name, Some(handle)));
        }

        let mut worst_exit = 0u8;
        for (name, handle) in handles {
            let (code, duration) = if let Some(handle) = handle {
                let (status, duration, output) = handle
                    .await
                    .map_err(|e| Error::Anyhow(e.into()))?
                    .map_err(|e| Error::Anyhow(e.into()))?;
                forwarded = forwarded.and(output);
                (vp_shared::exit_code_from_status(status) as u8, duration)
            } else {
                (1, std::time::Duration::ZERO)
            };
            if code > worst_exit {
                worst_exit = code;
            }
            if args.report_summary {
                let status = if code == 0 { "passed" } else { "failed" };
                summary.insert(
                    name,
                    serde_json::json!({
                        "status": status,
                        "duration": duration.as_secs_f64() * 1000.0,
                    }),
                );
            }
        }

        ExitStatus(worst_exit)
    } else {
        // Sequential execution
        let mut final_status = ExitStatus::SUCCESS;
        for &idx in &selected {
            let pkg = &package_graph[idx];
            let pkg_name = pkg.package_json.name.as_str();
            let pkg_path = &pkg.absolute_path;

            let path_env = build_package_path_env(pkg_path, &base_path_dirs, &base_path);

            if show_prefix {
                vp_shared::output::raw(&vt_str::format!("{pkg_name}$ {cmd_display}"));
            }

            let start = std::time::Instant::now();

            let exec_dir: &vt_path::AbsolutePath =
                if use_caller_cwd { cwd.as_ref() } else { pkg_path };
            let mut cmd = match build_exec_command(
                args.shell_mode,
                &args.command,
                &cmd_display,
                &path_env,
                exec_dir,
            ) {
                Ok(cmd) => cmd,
                Err(Error::CannotFindBinaryPath(_)) if single_package => {
                    let command = style(&args.command[0]).for_stderr().blue().bright().to_string();
                    let vp_install = style("`vp install`").for_stderr().blue().bright().to_string();
                    let vpx = style("`vpx`").for_stderr().blue().bright().to_string();
                    vp_shared::output::error(&vt_str::format!(
                        "Command '{}' not found in node_modules/.bin\n\n\
                         Run {} to install dependencies, or use {} for invoking remote commands.",
                        command,
                        vp_install,
                        vpx
                    ));
                    return Ok(ExitStatus(1));
                }
                Err(e) => return Err(e),
            };
            cmd.env("PATH", &path_env)
                .env(vp_shared::env_vars::VP_PATH_INJECTED_TOOLS, &injected_tools)
                .env("VP_PACKAGE_NAME", pkg_name);

            let mut child = cmd.spawn().map_err(|e| Error::Anyhow(e.into()))?;
            let status = child.wait().await.map_err(|e| Error::Anyhow(e.into()))?;
            let duration = start.elapsed();
            let code = vp_shared::exit_code_from_status(status) as u8;

            if args.report_summary {
                let pkg_status = if code == 0 { "passed" } else { "failed" };
                summary.insert(
                    pkg_name.to_string(),
                    serde_json::json!({
                        "status": pkg_status,
                        "duration": duration.as_secs_f64() * 1000.0,
                    }),
                );
            }

            if code != 0 {
                final_status = ExitStatus(code);
                break;
            }
        }

        final_status
    };

    // Write report summary if requested
    if args.report_summary {
        let report = serde_json::json!({ "executionStatus": summary });
        let report_path = cwd.join("vp-exec-summary.json");
        if let Err(e) =
            std::fs::write(report_path.as_path(), serde_json::to_string_pretty(&report).unwrap())
        {
            vp_shared::output::error(&vt_str::format!(
                "Failed to write vp-exec-summary.json: {}",
                e
            ));
        }
    }

    // Report lost output only after every command finished and the summary is written.
    forwarded.map_err(|e| Error::Anyhow(e.into()))?;

    Ok(exit_status)
}

/// Build a PATH value for a package, prepending its local node_modules/.bin.
fn build_package_path_env(
    pkg_path: &vt_path::AbsolutePath,
    base_path_dirs: &[std::path::PathBuf],
    base_path: &std::ffi::OsStr,
) -> std::ffi::OsString {
    let bin_dir = pkg_path.join("node_modules").join(".bin");
    if bin_dir.as_path().is_dir() {
        std::env::join_paths(
            std::iter::once(bin_dir.as_path().to_path_buf()).chain(base_path_dirs.iter().cloned()),
        )
        .unwrap_or_default()
    } else {
        base_path.to_os_string()
    }
}

/// Build a [`tokio::process::Command`] for the exec invocation in a package directory.
fn build_exec_command(
    shell_mode: bool,
    command: &[String],
    cmd_display: &str,
    path_env: &std::ffi::OsStr,
    pkg_path: &vt_path::AbsolutePath,
) -> Result<tokio::process::Command, Error> {
    if shell_mode {
        Ok(vp_command::build_shell_command(cmd_display, pkg_path))
    } else {
        let bin_path = vp_command::resolve_bin(&command[0], Some(path_env), pkg_path)?;
        let mut cmd = vp_command::build_command(&bin_path, pkg_path);
        if command.len() > 1 {
            cmd.args(&command[1..]);
        }
        Ok(cmd)
    }
}

/// Sort package indices in topological order (dependencies before dependents).
///
/// Uses `petgraph::algo::toposort` for the common acyclic case.
/// When cycles exist, falls back to `petgraph::algo::tarjan_scc` which
/// returns SCCs in reverse topological order — preserving correct ordering
/// for non-cyclic dependencies even when cycles are present.
fn topological_sort_packages(subgraph: &DiGraphMap<PackageNodeIndex, ()>) -> Vec<PackageNodeIndex> {
    match petgraph::algo::toposort(subgraph, None) {
        Ok(mut sorted) => {
            sorted.reverse();
            sorted
        }
        Err(_cycle) => {
            // tarjan_scc returns SCCs in reverse topological order of the
            // condensed DAG.  Edges are dependent → dependency, so reverse
            // topological = dependencies first — exactly the order we want.
            // Within a cycle SCC, no valid linear ordering exists; the
            // intra-SCC order is arbitrary (and correct).
            petgraph::algo::tarjan_scc(subgraph).into_iter().flatten().collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use petgraph::prelude::DiGraphMap;
    use rustc_hash::FxHashSet;
    use vt_path::{AbsolutePathBuf, RelativePathBuf};
    use vt_workspace::{DependencyType, PackageInfo, PackageJson, PackageNodeIndex};

    use super::*;

    /// Create a cross-platform absolute path for tests.
    /// On Unix `/workspace/...`, on Windows `C:\workspace\...`.
    fn test_absolute_path(suffix: &str) -> Arc<vt_path::AbsolutePath> {
        #[cfg(windows)]
        let base = PathBuf::from(format!("C:\\workspace{}", suffix.replace('/', "\\")));
        #[cfg(not(windows))]
        let base = PathBuf::from(format!("/workspace{suffix}"));
        AbsolutePathBuf::new(base).unwrap().into()
    }

    /// Build a test dependency graph:
    /// - app-a depends on lib-c
    /// - app-b has no workspace dependencies
    /// - lib-c has no workspace dependencies
    /// - root (workspace root, empty path)
    fn build_test_graph()
    -> petgraph::graph::DiGraph<PackageInfo, DependencyType, vt_workspace::PackageIx> {
        let mut graph = petgraph::graph::DiGraph::default();

        let root = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "root".into(), ..Default::default() },
            path: RelativePathBuf::default(),
            absolute_path: test_absolute_path(""),
        });
        let app_a = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "app-a".into(), ..Default::default() },
            path: "packages/app-a".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/app-a"),
        });
        let app_b = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "app-b".into(), ..Default::default() },
            path: "packages/app-b".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/app-b"),
        });
        let lib_c = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "lib-c".into(), ..Default::default() },
            path: "packages/lib-c".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/lib-c"),
        });

        // app-a depends on lib-c
        graph.add_edge(app_a, lib_c, DependencyType::Normal);

        let _ = (root, app_b); // suppress unused warnings
        graph
    }

    /// Build a DiGraphMap subgraph from selected node indices and the original graph edges.
    fn build_subgraph(
        graph: &petgraph::graph::DiGraph<PackageInfo, DependencyType, vt_workspace::PackageIx>,
        selected: &[PackageNodeIndex],
    ) -> DiGraphMap<PackageNodeIndex, ()> {
        use petgraph::visit::EdgeRef;
        let selected_set: FxHashSet<PackageNodeIndex> = selected.iter().copied().collect();
        let mut subgraph = DiGraphMap::new();
        for &idx in selected {
            subgraph.add_node(idx);
        }
        for edge in graph.edge_references() {
            let src = edge.source();
            let dst = edge.target();
            if selected_set.contains(&src) && selected_set.contains(&dst) {
                subgraph.add_edge(src, dst, ());
            }
        }
        subgraph
    }

    #[test]
    fn test_topological_sort_simple() {
        let graph = build_test_graph();
        // All non-root packages
        let all: Vec<_> =
            graph.node_indices().filter(|&idx| !graph[idx].path.as_str().is_empty()).collect();
        let subgraph = build_subgraph(&graph, &all);
        let sorted = topological_sort_packages(&subgraph);
        let names: Vec<&str> =
            sorted.iter().map(|&idx| graph[idx].package_json.name.as_str()).collect();
        // lib-c must precede app-a (dependency)
        let lib_c_pos = names.iter().position(|&n| n == "lib-c").unwrap();
        let app_a_pos = names.iter().position(|&n| n == "app-a").unwrap();
        assert!(lib_c_pos < app_a_pos);
        assert_eq!(names.len(), 3);
    }

    #[test]
    fn test_topological_sort_with_cycles() {
        let mut graph = petgraph::graph::DiGraph::default();

        let root = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "root".into(), ..Default::default() },
            path: RelativePathBuf::default(),
            absolute_path: test_absolute_path(""),
        });
        let pkg_a = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "pkg-a".into(), ..Default::default() },
            path: "packages/pkg-a".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/pkg-a"),
        });
        let pkg_b = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "pkg-b".into(), ..Default::default() },
            path: "packages/pkg-b".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/pkg-b"),
        });
        let pkg_c = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "pkg-c".into(), ..Default::default() },
            path: "packages/pkg-c".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/pkg-c"),
        });

        // Circular: pkg-a <-> pkg-b
        graph.add_edge(pkg_a, pkg_b, DependencyType::Normal);
        graph.add_edge(pkg_b, pkg_a, DependencyType::Normal);
        // pkg-c has no dependencies
        let _ = root;

        let selected = vec![pkg_a, pkg_b, pkg_c];
        let subgraph = build_subgraph(&graph, &selected);
        let sorted = topological_sort_packages(&subgraph);
        let names: Vec<&str> =
            sorted.iter().map(|&idx| graph[idx].package_json.name.as_str()).collect();
        // All three packages present; pkg-a/pkg-b are cyclic so no ordering
        // constraint exists between them or relative to independent pkg-c.
        assert_eq!(names.len(), 3);
        assert!(names.contains(&"pkg-a"));
        assert!(names.contains(&"pkg-b"));
        assert!(names.contains(&"pkg-c"));
    }

    #[test]
    fn test_topological_sort_cycle_with_dependent() {
        let mut graph = petgraph::graph::DiGraph::default();

        let _root = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "root".into(), ..Default::default() },
            path: RelativePathBuf::default(),
            absolute_path: test_absolute_path(""),
        });
        let a = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "a".into(), ..Default::default() },
            path: "packages/a".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/a"),
        });
        let b = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "b".into(), ..Default::default() },
            path: "packages/b".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/b"),
        });
        let aa = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "aa".into(), ..Default::default() },
            path: "packages/aa".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/aa"),
        });

        // Cycle: a <-> b
        graph.add_edge(a, b, DependencyType::Normal);
        graph.add_edge(b, a, DependencyType::Normal);
        // aa depends on b (non-cyclic dependent)
        graph.add_edge(aa, b, DependencyType::Normal);

        let selected = vec![a, b, aa];
        let subgraph = build_subgraph(&graph, &selected);
        let sorted = topological_sort_packages(&subgraph);
        let names: Vec<&str> =
            sorted.iter().map(|&idx| graph[idx].package_json.name.as_str()).collect();
        // b must come before aa (aa depends on b). a and b are cyclic so
        // their relative order is unspecified.
        let b_pos = names.iter().position(|&n| n == "b").unwrap();
        let aa_pos = names.iter().position(|&n| n == "aa").unwrap();
        assert!(b_pos < aa_pos);
        assert_eq!(names.len(), 3);
    }

    #[test]
    fn test_topological_sort_cycle_with_non_cyclic_dependency() {
        let mut graph = petgraph::graph::DiGraph::default();

        let _root = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "root".into(), ..Default::default() },
            path: RelativePathBuf::default(),
            absolute_path: test_absolute_path(""),
        });
        // Add c FIRST so it gets a lower node index than a/b.
        // This matters because tarjan_scc's intra-SCC order can depend on
        // graph internals; placing c early verifies that the SCC boundary
        // (not insertion order) determines the final position.
        let c = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "c".into(), ..Default::default() },
            path: "packages/c".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/c"),
        });
        let a = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "a".into(), ..Default::default() },
            path: "packages/a".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/a"),
        });
        let b = graph.add_node(PackageInfo {
            package_json: PackageJson { name: "b".into(), ..Default::default() },
            path: "packages/b".parse::<RelativePathBuf>().unwrap(),
            absolute_path: test_absolute_path("/packages/b"),
        });

        // Cycle: a <-> b
        graph.add_edge(a, b, DependencyType::Normal);
        graph.add_edge(b, a, DependencyType::Normal);
        // a depends on c (non-cyclic dependency)
        graph.add_edge(a, c, DependencyType::Normal);

        // Insert c first so it gets the earliest position in the subgraph's
        // internal IndexMap, ensuring the test is not accidentally passing
        // due to favorable insertion order.
        let selected = vec![c, a, b];
        let subgraph = build_subgraph(&graph, &selected);
        let sorted = topological_sort_packages(&subgraph);
        let names: Vec<&str> =
            sorted.iter().map(|&idx| graph[idx].package_json.name.as_str()).collect();
        // c must come before a (a depends on c). a and b are cyclic so
        // their relative order is unspecified, but c must precede both
        // since it is a dependency of a.
        let c_pos = names.iter().position(|&n| n == "c").unwrap();
        let a_pos = names.iter().position(|&n| n == "a").unwrap();
        assert!(c_pos < a_pos, "c ({c_pos}) should precede a ({a_pos}), got: {names:?}");
        assert_eq!(names.len(), 3);
    }
}
