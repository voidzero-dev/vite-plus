//! Select the Node.js runtime for first-start dependency installation.

use js_semver::{Range, Version};
use vp_js_runtime::NodeProvider;
use vp_setup::install::NodeVersion;
use vp_shared::{EnvConfig, env_vars, output};
use vt_path::AbsolutePath;

use crate::{
    commands::env::{config, system_node},
    error::Error,
};

pub(super) async fn resolve() -> Result<Option<String>, Error> {
    let env = EnvConfig::get();
    let Some(selector) = env.setup_node_version.as_deref().map(str::trim).filter(|v| !v.is_empty())
    else {
        // Setup chooses the system or pinned runtime. Project overrides do not apply here.
        return Ok(None);
    };
    if env.env_forbidden {
        // The system node installs dependencies; resolving a selector would query the Node.js index.
        output::warn(&format!(
            "{}=1: ignoring {}; Vite+ installs its dependencies with the system Node.js.",
            env_vars::VP_ENV_FORBIDDEN,
            env_vars::VP_SETUP_NODE_VERSION
        ));
        return Ok(None);
    }
    config::resolve_version_alias(selector, &NodeProvider::new()).await.map(Some)
}

/// `engines.node` of the release this binary installs, read from the same
/// package manifest used to publish it.
pub(super) fn cli_node_range() -> String {
    let package: serde_json::Value =
        serde_json::from_str(include_str!("../../../../packages/cli/package.json"))
            .expect("CLI package.json must be valid JSON");
    package["engines"]["node"].as_str().expect("CLI must declare engines.node").to_owned()
}

fn supports_cli(version: &str) -> bool {
    // This binary installs its own release.
    let range = cli_node_range();
    Version::parse(version).is_ok_and(|version| {
        Range::parse(&range).expect("CLI Node range must be valid").satisfies(&version)
    })
}

/// An explicit setup selector takes precedence over the Homebrew preference.
/// `None` lets the installer use its pinned runtime.
pub(super) async fn preferred_for_install<'a>(
    requested: Option<&'a str>,
    mode: config::ShimMode,
    install_dir: &AbsolutePath,
) -> Option<NodeVersion<'a>> {
    if let Some(version) = requested {
        if supports_cli(version) {
            return Some(NodeVersion::Preferred(version));
        }
        output::info(&format!(
            "Requested Node.js {version} does not support this Vite+ release; using a separate installation runtime."
        ));
        return None;
    }

    if mode != config::ShimMode::SystemFirst {
        return None;
    }
    let (binary, version) = system_node(install_dir).await?;
    supports_cli(&version).then_some(NodeVersion::PreferSystem { binary, version })
}

pub(super) async fn write_resolution(version: &str) -> Result<(), Error> {
    if let Some(file) =
        EnvConfig::get().setup_node_version_file.as_deref().filter(|file| !file.is_empty())
    {
        tokio::fs::write(file, version).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn with_selector(selector: Option<&str>) -> Option<String> {
        let root = tempfile::tempdir().unwrap();
        EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, root.path().to_str()),
                (env_vars::VP_SETUP_NODE_VERSION, selector),
                (env_vars::VP_NODE_VERSION, Some("20.18.0")),
                (env_vars::VP_ENV_FORBIDDEN, None),
            ],
            |_| async move {
                config::write_session_version("20.18.0").await.unwrap();
                let mut defaults = config::load_config().await.unwrap();
                defaults.default_node_version = Some("20.18.0".into());
                config::save_config(&defaults).await.unwrap();
                resolve().await.unwrap()
            },
        )
        .await
    }

    #[tokio::test]
    async fn explicit_selector_overrides_normal_node_configuration() {
        assert_eq!(with_selector(Some(" v22.23.1 ")).await.as_deref(), Some("22.23.1"));
    }

    #[tokio::test]
    async fn env_forbidden_ignores_the_selector_without_resolving_it() {
        // An alias needs the Node.js index; resolving it here would fail under VP_ENV_FORBIDDEN.
        let root = tempfile::tempdir().unwrap();
        let resolved = EnvConfig::with_vars_async(
            [
                (env_vars::VP_HOME, root.path().to_str()),
                (env_vars::VP_SETUP_NODE_VERSION, Some("lts")),
                (env_vars::VP_ENV_FORBIDDEN, Some("1")),
            ],
            |_| async { resolve().await.unwrap() },
        )
        .await;
        assert_eq!(resolved, None);
    }

    #[tokio::test]
    async fn absent_or_empty_selector_keeps_the_pinned_default() {
        for selector in [None, Some(""), Some("  ")] {
            assert_eq!(with_selector(selector).await, None);
        }
    }

    #[test]
    fn accepts_supported_project_versions() {
        assert!(supports_cli("22.23.1"));
        assert!(supports_cli("24.11.0"));
        assert!(supports_cli("26.0.0"));
        assert!(!supports_cli("20.18.0"));
        assert!(!supports_cli("22.17.0"));
        assert!(!supports_cli("24.10.0"));
        assert!(!supports_cli("invalid"));
    }

    #[tokio::test]
    async fn returns_the_project_version_even_when_bootstrap_needs_a_fallback() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("selected-node");
        let version = with_selector(Some("20.18.0")).await.unwrap();
        assert!(!supports_cli(&version));
        EnvConfig::with_vars_async([(env_vars::VP_SETUP_NODE_VERSION_FILE, &file)], |_| async {
            write_resolution(&version).await.unwrap();
        })
        .await;
        assert_eq!(tokio::fs::read_to_string(file).await.unwrap(), "20.18.0");
    }
}
