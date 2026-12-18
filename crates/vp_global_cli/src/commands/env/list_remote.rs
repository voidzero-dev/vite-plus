#![deny(clippy::print_stdout)]

use std::{collections::BTreeMap, io, process::ExitStatus};

use console::style;
use futures::future::try_join_all;
use serde::Serialize;
use vp_js_runtime::{LtsInfo, NodeProvider, NodeVersionEntry, find_absolute_latest_version};
use vp_pm_cli::{
    PackageManagerType, fetch_package_manager_versions_for_cwd,
    resolve_package_manager_version_for_cwd,
};
use vt_path::{AbsolutePath, AbsolutePathBuf};

use super::{
    config,
    list::{list_complete_package_manager_versions, list_installed_versions, use_color},
    package_manager,
    spec::EnvScope,
};
use crate::{cli::SortingMethod, error::Error};

const DEFAULT_MAJOR_VERSIONS: usize = 10;

fn print_stdout(message: &str) {
    vp_shared::output::print_and_flush(&mut io::stdout().lock(), message);
}

#[derive(Serialize)]
struct RemoteEnvironmentJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<Vec<NodeVersionJson>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    package_managers: Option<BTreeMap<String, Vec<PackageManagerVersionJson>>>,
}

#[derive(Serialize)]
struct NodeVersionJson {
    version: String,
    lts: Option<String>,
    latest: bool,
    latest_lts: bool,
    installed: bool,
    current: bool,
    default: bool,
}

#[derive(Serialize)]
struct PackageManagerVersionJson {
    version: String,
    latest: bool,
    installed: bool,
    current: bool,
    default: bool,
}

pub async fn execute(
    cwd: AbsolutePathBuf,
    values: Vec<String>,
    lts_only: bool,
    show_all: bool,
    json: bool,
    sort: SortingMethod,
) -> Result<ExitStatus, Error> {
    let (mut scope, pattern) = parse_scope_and_pattern(&values)?;
    if lts_only {
        if matches!(scope, EnvScope::PackageManagers | EnvScope::PackageManager(_)) {
            return Err(Error::Other("--lts can only be used with Node.js".into()));
        }
        scope = EnvScope::Node;
    }

    let provider = NodeProvider::new();
    let package_manager_types = package_manager::selected(scope);
    let node_future = async {
        if scope.includes_node() {
            provider.fetch_version_index().await.map(Some).map_err(|error| {
                Error::Other(format!("failed to fetch Node.js versions: {error}").into())
            })
        } else {
            Ok(None)
        }
    };
    let cwd_ref = &cwd;
    let package_manager_future =
        try_join_all(package_manager_types.iter().copied().map(|kind| async move {
            fetch_package_manager_versions_for_cwd(cwd_ref, kind)
                .await
                .map(|versions| (kind, versions))
                .map_err(|error| {
                    Error::Other(format!("failed to fetch {kind} versions: {error}").into())
                })
        }));
    let (node_versions, package_manager_versions) =
        futures::join!(node_future, package_manager_future);
    let node_versions = node_versions?;
    let package_manager_versions = package_manager_versions?;

    let config = config::load_config().await?;
    let current_node = if scope.includes_node() {
        config::resolve_version(&cwd).await.ok().map(|resolution| resolution.version)
    } else {
        None
    };
    let current_pm = if scope.includes_package_managers() {
        match scope.package_manager() {
            Some(kind) => package_manager::resolve_shim_for(&cwd, kind).await?,
            None => package_manager::resolve_current(&cwd).await?,
        }
    } else {
        None
    };
    let default_node = if scope.includes_node() {
        match config.default_node_version.as_deref() {
            Some(selector) => Some(config::resolve_version_alias(selector, &provider).await?),
            None => None,
        }
    } else {
        None
    };
    let default_package_manager_versions =
        resolve_package_manager_defaults(&cwd, &config, &package_manager_types).await?;
    let home = vp_shared::EnvConfig::get().dirs.data.clone();

    let node = node_versions.map(|versions| {
        build_node_versions(
            &versions,
            pattern.as_deref(),
            lts_only,
            show_all,
            &sort,
            current_node.as_deref(),
            default_node.as_deref(),
            &list_installed_versions(
                vp_js_runtime::JsRuntime::managed_dir(vp_js_runtime::JsRuntimeType::Node).as_path(),
            ),
        )
    });
    let package_managers = scope.includes_package_managers().then(|| {
        package_manager_versions
            .into_iter()
            .map(|(kind, versions)| {
                let installed = list_complete_package_manager_versions(&home, kind);
                let entries = build_package_manager_versions(
                    versions,
                    pattern.as_deref(),
                    show_all,
                    &sort,
                    &installed,
                    current_pm.as_ref().and_then(|current| {
                        (current.package_manager_type == kind).then_some(current.version.as_str())
                    }),
                    default_package_manager_versions.get(&kind.to_string()).map(String::as_str),
                );
                (kind.to_string(), entries)
            })
            .collect()
    });

    if json {
        let output =
            serde_json::to_string_pretty(&RemoteEnvironmentJson { node, package_managers })?;
        print_stdout(&format!("{output}\n"));
        return Ok(ExitStatus::default());
    }
    if let Some(node) = node {
        print_stdout("Node.js\n");
        print_node_versions(&node);
    }
    if let Some(mut package_managers) = package_managers {
        for kind in package_manager_types {
            let name = kind.to_string();
            let versions = package_managers.remove(&name).unwrap_or_default();
            print_stdout(&format!("\n{}\n", package_manager::title(kind)));
            for entry in versions {
                print_stdout(&format!(
                    "  {}\n",
                    format_package_manager_version(&entry, use_color())
                ));
            }
        }
    }
    Ok(ExitStatus::default())
}

async fn resolve_package_manager_defaults(
    cwd: &AbsolutePath,
    config: &config::Config,
    kinds: &[PackageManagerType],
) -> Result<BTreeMap<String, String>, Error> {
    let mut lookups = Vec::new();
    for &kind in kinds {
        let Some((_, selector, _)) = package_manager::configured_default_for(config, kind)? else {
            continue;
        };
        lookups.push(async move {
            let version = resolve_package_manager_version_for_cwd(cwd, kind, &selector).await?;
            Ok::<_, Error>((kind.to_string(), version.to_string()))
        });
    }
    Ok(try_join_all(lookups).await?.into_iter().collect())
}

fn print_node_versions(versions: &[NodeVersionJson]) {
    if versions.is_empty() {
        eprintln!("  {}", style("No versions were found!").for_stderr().red());
        return;
    }

    let colorize = use_color();
    for entry in versions {
        print_stdout(&format!("  {}\n", format_node_version(entry, colorize)));
    }
}

fn format_package_manager_version(entry: &PackageManagerVersionJson, colorize: bool) -> String {
    format_remote_version(
        &entry.version,
        "",
        entry.installed,
        entry.current,
        entry.default,
        colorize,
    )
}

fn format_node_version(entry: &NodeVersionJson, colorize: bool) -> String {
    let display = format!("v{}", entry.version);
    let lts = entry.lts.as_ref().map(|name| format!(" ({name})")).unwrap_or_default();
    format_remote_version(&display, &lts, entry.installed, entry.current, entry.default, colorize)
}

fn format_remote_version(
    display: &str,
    annotation: &str,
    installed: bool,
    current: bool,
    default: bool,
    colorize: bool,
) -> String {
    let mut labels = Vec::new();
    if current {
        labels.push("current");
    }
    if default {
        labels.push("default");
    }
    let labels = if labels.is_empty() { String::new() } else { format!(" {}", labels.join(" ")) };

    if colorize {
        let display = if current {
            style(&display).blue().bright().to_string()
        } else if installed {
            style(&display).green().to_string()
        } else {
            display.to_string()
        };
        let annotation = if annotation.is_empty() {
            String::new()
        } else {
            style(&annotation).blue().bright().to_string()
        };
        let labels = if labels.is_empty() { labels } else { style(&labels).dim().to_string() };
        format!("{display}{annotation}{labels}")
    } else {
        // Preserve installed state in redirected output, where color is unavailable.
        let marker = if installed { "* " } else { "  " };
        format!("{marker}{display}{annotation}{labels}")
    }
}

fn parse_scope_and_pattern(values: &[String]) -> Result<(EnvScope, Option<String>), Error> {
    match values {
        [] => Ok((EnvScope::All, None)),
        [value] => match EnvScope::parse(Some(value)) {
            Ok(scope) => Ok((scope, None)),
            Err(_) => Ok((EnvScope::All, Some(value.clone()))),
        },
        [scope, pattern] => Ok((EnvScope::parse(Some(scope))?, Some(pattern.clone()))),
        _ => Err(Error::Other("list-remote accepts at most a scope and version pattern".into())),
    }
}

fn build_node_versions(
    versions: &[NodeVersionEntry],
    pattern: Option<&str>,
    lts_only: bool,
    show_all: bool,
    sort: &SortingMethod,
    current: Option<&str>,
    default: Option<&str>,
    installed: &[String],
) -> Vec<NodeVersionJson> {
    // Mark the same version that the `latest` alias resolves to, so pre-releases are skipped.
    let latest = find_absolute_latest_version(versions).ok();
    let latest_lts =
        versions.iter().find(|entry| entry.is_lts()).map(|entry| entry.version.as_str());
    let mut filtered = filter_recent(
        versions.iter().filter(|entry| {
            (!lts_only || entry.is_lts())
                && pattern.is_none_or(|pattern| matches_pattern(&entry.version, pattern))
        }),
        show_all || pattern.is_some(),
        |entry| &entry.version,
    );
    if matches!(sort, SortingMethod::Asc) {
        filtered.reverse();
    }
    filtered
        .into_iter()
        .map(|entry| {
            let version = entry.version.strip_prefix('v').unwrap_or(&entry.version).to_string();
            NodeVersionJson {
                lts: match &entry.lts {
                    LtsInfo::Codename(name) => Some(name.to_string()),
                    _ => None,
                },
                latest: latest.as_deref() == Some(version.as_str()),
                latest_lts: latest_lts == Some(entry.version.as_str()),
                installed: installed.contains(&version),
                current: current == Some(version.as_str()),
                default: default == Some(version.as_str()),
                version,
            }
        })
        .collect()
}

fn build_package_manager_versions(
    mut versions: Vec<js_semver::Version>,
    pattern: Option<&str>,
    show_all: bool,
    sort: &SortingMethod,
    installed: &[String],
    current: Option<&str>,
    default: Option<&str>,
) -> Vec<PackageManagerVersionJson> {
    let latest = versions
        .iter()
        .rev()
        .find(|version| version.pre_release.is_empty())
        .map(ToString::to_string);
    versions.retain(|version| {
        version.pre_release.is_empty()
            && pattern.is_none_or(|pattern| matches_pattern(&version.to_string(), pattern))
    });
    if !show_all && pattern.is_none() {
        let recent_majors = versions
            .iter()
            .rev()
            .map(|version| version.major)
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .rev()
            .take(DEFAULT_MAJOR_VERSIONS)
            .collect::<std::collections::BTreeSet<_>>();
        versions.retain(|version| recent_majors.contains(&version.major));
    }
    if matches!(sort, SortingMethod::Desc) {
        versions.reverse();
    }
    versions
        .into_iter()
        .map(|version| {
            let version = version.to_string();
            PackageManagerVersionJson {
                latest: latest.as_deref() == Some(version.as_str()),
                installed: installed.contains(&version),
                current: current == Some(version.as_str()),
                default: default == Some(version.as_str()),
                version,
            }
        })
        .collect()
}

fn filter_recent<'a, T: 'a>(
    values: impl Iterator<Item = &'a T>,
    show_all: bool,
    version: impl Fn(&T) -> &str,
) -> Vec<&'a T> {
    let values = values.collect::<Vec<_>>();
    if show_all {
        return values;
    }
    let majors = values
        .iter()
        .filter_map(|value| major(version(value)))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .rev()
        .take(DEFAULT_MAJOR_VERSIONS)
        .collect::<std::collections::BTreeSet<_>>();
    values
        .into_iter()
        .filter(|value| major(version(value)).is_some_and(|v| majors.contains(&v)))
        .collect()
}

fn major(version: &str) -> Option<u64> {
    version.strip_prefix('v').unwrap_or(version).split('.').next()?.parse().ok()
}

fn matches_pattern(version: &str, pattern: &str) -> bool {
    version.strip_prefix('v').unwrap_or(version).starts_with(pattern)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolves_package_manager_defaults_concurrently() {
        use std::time::Duration;

        use tokio::{
            io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };
        use vp_shared::{EnvConfig, env_vars};

        let home = tempfile::tempdir().unwrap();
        let cwd = AbsolutePath::new(home.path()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let registry = format!("http://{}", listener.local_addr().unwrap());
        let mut config = config::Config::default();
        config.set_default_package_manager_version(PackageManagerType::Npm, "latest".into());
        config.set_default_package_manager_version(PackageManagerType::Pnpm, "latest".into());

        // Hold both responses until both requests arrive, without comparing elapsed times.
        let serve = async {
            let mut requests = Vec::new();
            for _ in 0..2 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(socket);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
                }
                requests.push((reader.into_inner(), headers));
            }
            for (mut socket, headers) in requests {
                let version =
                    if headers.starts_with("GET /npm/latest ") { "11.0.0" } else { "10.0.0" };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{{\"version\":\"{version}\"}}"
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        };
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, home.path().as_os_str()),
                (env_vars::NPM_CONFIG_REGISTRY, std::ffi::OsStr::new(&registry)),
            ],
            |_| async {
                let resolve =
                    resolve_package_manager_defaults(cwd, &config, &PackageManagerType::ALL);
                let (defaults, ()) = tokio::time::timeout(Duration::from_secs(5), async {
                    tokio::join!(resolve, serve)
                })
                .await
                .expect("both lookups should start before either responds");
                assert_eq!(
                    defaults.unwrap(),
                    BTreeMap::from([
                        ("npm".to_string(), "11.0.0".to_string()),
                        ("pnpm".to_string(), "10.0.0".to_string()),
                    ])
                );
            },
        )
        .await;
    }

    #[test]
    fn human_node_version_keeps_prefix_and_lts_codename() {
        let entry = NodeVersionJson {
            version: "22.11.0".into(),
            lts: Some("Jod".into()),
            latest: false,
            latest_lts: false,
            installed: false,
            current: false,
            default: false,
        };

        assert_eq!(format_node_version(&entry, false), "  v22.11.0 (Jod)");
    }

    #[test]
    fn human_package_manager_version_keeps_plain_text_markers() {
        let entry = PackageManagerVersionJson {
            version: "10.18.0".into(),
            latest: false,
            installed: true,
            current: true,
            default: true,
        };

        assert_eq!(format_package_manager_version(&entry, false), "* 10.18.0 current default");
    }

    #[test]
    fn node_latest_marker_skips_prerelease() {
        let versions = vec![
            NodeVersionEntry {
                version: "v27.0.0-alpha.0.0.0".into(),
                lts: LtsInfo::Boolean(false),
            },
            NodeVersionEntry {
                version: "v26.13.0".into(),
                lts: LtsInfo::Codename("Lithium".into()),
            },
            NodeVersionEntry { version: "v26.12.1".into(), lts: LtsInfo::Boolean(false) },
        ];

        let entries = build_node_versions(
            &versions,
            None,
            false,
            false,
            &SortingMethod::Desc,
            None,
            None,
            &[],
        );

        let latest: Vec<_> = entries
            .iter()
            .filter(|entry| entry.latest)
            .map(|entry| entry.version.as_str())
            .collect();
        assert_eq!(latest, ["26.13.0"]);
        // The pre-release is still listed so it can be installed by its exact version.
        assert_eq!(entries[0].version, "27.0.0-alpha.0.0.0");
    }

    #[test]
    fn version_patterns_match_partial_components() {
        assert!(matches_pattern("v22.11.0", "22.1"));
        assert!(matches_pattern("10.18.0", "1"));
        assert!(!matches_pattern("v22.11.0", "22.2"));
    }

    #[test]
    fn legacy_pattern_keeps_all_components_selected() {
        assert_eq!(
            parse_scope_and_pattern(&["20".into()]).unwrap(),
            (EnvScope::All, Some("20".into()))
        );
    }
}
