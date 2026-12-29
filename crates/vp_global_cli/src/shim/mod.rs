//! Shim module for intercepting Node.js, package-manager, and package binary commands.
//!
//! This module provides the functionality for the vp binary to act as a shim
//! when invoked as a managed tool or any globally installed package binary.
//!
//! Detection methods:
//! - Unix: Symlinks to vp binary preserve argv[0], allowing tool detection
//! - Windows: Trampoline `.exe` files set `VP_SHIM_TOOL` env var and spawn vp.exe
//! - Legacy: `.cmd` wrappers call `vp env exec <tool>` directly (deprecated)

mod bypass;
mod cache;
pub(crate) mod dispatch;
pub(crate) mod exec;
mod global_install_tip;
mod npm_launcher;
pub(crate) mod system_node;

use std::{
    fs,
    hash::{Hash, Hasher},
    path::Path,
};

pub(crate) use cache::invalidate_cache;
pub use dispatch::dispatch;
pub(crate) use dispatch::find_system_tool;
use vp_shared::env_vars;

/// Default shims created by `vp env setup`.
pub const DEFAULT_SHIM_TOOLS: &[&str] = &[
    "node", "npm", "npx", "pnpm", "pnpx", "pn", "pnx", "yarn", "yarnpkg", "bun", "bunx", "vpx",
    "vpr",
];

/// A name for the files that belong to `path`, so all commands find the same files.
pub(crate) fn path_key(path: &Path) -> String {
    let mut hash = rustc_hash::FxHasher::default();
    path.hash(&mut hash);
    format!("{:016x}", hash.finish())
}

/// Extract the tool name from argv[0].
/// Core tool shims can live in either the main or fallback bin directory.
///
/// Handles various formats:
/// - `node` (Unix)
/// - `/usr/bin/node` (Unix full path)
/// - `node.exe` (Windows)
/// - `C:\path\node.exe` (Windows full path)
pub fn extract_tool_name(argv0: &str) -> String {
    let path = std::path::Path::new(argv0);

    // Handle Windows: strip .exe, .cmd extensions if present in stem
    // (file_stem already strips the extension)
    let stem = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
    // Shims created by `vp env setup` and `vp` itself are always lowercase,
    // so their real file name needs no case-insensitive lookup.
    if stem == "vp" || DEFAULT_SHIM_TOOLS.contains(&stem.as_str()) {
        return stem;
    }
    if cfg!(target_os = "linux") {
        stem
    } else {
        let dirs = &vp_shared::EnvConfig::get().dirs;
        let fallback = dirs.fallback_bin();
        for bin_dir in [&dirs.bin, &fallback] {
            if let Ok(read_dir) = fs::read_dir(bin_dir) {
                for bin in read_dir.flatten() {
                    if bin.path().file_stem().unwrap_or_default().to_string_lossy().to_lowercase()
                        == stem.to_lowercase()
                    {
                        return bin
                            .path()
                            .file_stem()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .to_string();
                    }
                }
            }
        }

        stem
    }
}

/// Check if the given tool name is managed directly by the core shim path.
#[must_use]
pub fn is_core_shim_tool(tool: &str) -> bool {
    tool == "node" || vp_pm_cli::PackageManagerType::from_tool(tool).is_some()
}

/// Check if the given tool name is a shim tool (core or package binary).
///
/// This is a quick check that returns true if:
/// 1. The tool is a core shim, OR
/// 2. The tool name is not "vp" (package binaries are detected later via metadata)
#[must_use]
pub fn is_shim_tool(tool: &str) -> bool {
    // Core tools are always shims
    if is_core_shim_tool(tool) {
        return true;
    }
    // "vp" is not a shim - it's the main CLI
    if tool == "vp" {
        return false;
    }
    // For other tools, we need to check if they're package binaries
    // This is a heuristic - we'll check metadata in dispatch
    // We assume anything invoked from the bin directory is a shim
    is_potential_package_binary(tool)
}

/// Check if the tool could be a package binary shim.
///
/// Returns true if a shim for the tool exists in the configured bin directory.
/// This check respects the VP_HOME environment variable for custom home directories.
///
/// Note: We check the configured bin directory directly instead of using current_exe()
/// because when running through a wrapper script (e.g., current/bin/vp), the current_exe()
/// returns the wrapper's location, not the original shim's location.
fn is_potential_package_binary(tool: &str) -> bool {
    use crate::commands::env::config;

    // Get the configured bin directory (respects VP_HOME env var)
    let Ok(configured_bin) = config::get_bin_dir() else {
        return false;
    };

    // Check if the shim exists in the configured bin directory.
    // Use symlink_metadata to detect symlinks (even broken ones).
    // On Windows, check .exe first (trampoline shims, the common case),
    // then fall back to extensionless (Unix symlinks or legacy).
    #[cfg(windows)]
    {
        let exe_path = configured_bin.join(format!("{tool}.exe"));
        if std::fs::symlink_metadata(&exe_path).is_ok() {
            return true;
        }
    }

    let shim_path = configured_bin.join(tool);
    std::fs::symlink_metadata(&shim_path).is_ok()
}

/// Environment variable used for shim tool detection via shell wrapper scripts.
const SHIM_TOOL_ENV_VAR: &str = env_vars::VP_SHIM_TOOL;

/// Legacy environment variable name, kept for backward compatibility with
/// older trampoline binaries that still set `VITE_PLUS_SHIM_TOOL`.
const LEGACY_SHIM_TOOL_ENV_VAR: &str = "VITE_PLUS_SHIM_TOOL";

/// Detect the shim tool from environment and argv.
///
/// Detection priority:
/// 1. Check `VP_SHIM_TOOL` env var (set by trampoline exe on Windows)
/// 2. Fall back to `VITE_PLUS_SHIM_TOOL` for older trampoline compatibility
/// 3. If argv[0] is "vp" or "vp.exe", this is a direct CLI invocation - NOT shim mode
/// 4. Fall back to argv[0] detection (primary method on Unix with symlinks)
///
/// IMPORTANT: This function clears both env vars after reading to
/// prevent them from leaking to child processes.
pub fn detect_shim_tool(argv0: &str) -> Option<String> {
    let tool = peek_shim_tool(argv0);
    // Always clear both env vars to prevent them from leaking to child processes.
    // SAFETY: We're at program startup before any threads are spawned.
    unsafe {
        std::env::remove_var(SHIM_TOOL_ENV_VAR);
        std::env::remove_var(LEGACY_SHIM_TOOL_ENV_VAR);
    }
    tool
}

/// Inspect shim mode before setup without consuming an installer's re-exec environment.
pub(crate) fn peek_shim_tool(argv0: &str) -> Option<String> {
    let env_tool = std::env::var(SHIM_TOOL_ENV_VAR)
        .ok()
        .or_else(|| std::env::var(LEGACY_SHIM_TOOL_ENV_VAR).ok());

    // Check VP_SHIM_TOOL env var first (set by trampoline exe on Windows).
    // This takes priority over argv[0] because the trampoline spawns vp.exe
    // (so argv[0] would be "vp"), but the env var carries the real tool name.
    if let Some(tool) = env_tool {
        if !tool.is_empty() {
            let tool = extract_tool_name(&tool);
            // Accept any tool from env var (could be core or package binary)
            if tool != "vp" {
                return Some(tool);
            }
        }
    }

    // If argv[0] is explicitly "vp" or "vp.exe", this is a direct CLI invocation.
    let argv0_tool = extract_tool_name(argv0);
    if argv0_tool == "vp" {
        return None; // Direct vp invocation, not shim mode
    }
    if argv0_tool == "vpx" {
        return Some("vpx".to_string());
    }
    if argv0_tool == "vpr" {
        return Some("vpr".to_string());
    }

    // Fall back to argv[0] detection (Unix symlinks)
    if is_shim_tool(&argv0_tool) { Some(argv0_tool) } else { None }
}

#[cfg(test)]
mod tests {
    use serial_test::serial;

    use super::*;

    #[test]
    fn test_extract_tool_name() {
        assert_eq!(extract_tool_name("node"), "node");
        assert_eq!(extract_tool_name("/usr/bin/node"), "node");
        assert_eq!(extract_tool_name("/home/user/.vite-plus/bin/node"), "node");
        assert_eq!(extract_tool_name("npm"), "npm");
        assert_eq!(extract_tool_name("npx"), "npx");
        assert_eq!(extract_tool_name("vp"), "vp");

        // Files with extensions (works on all platforms)
        assert_eq!(extract_tool_name("node.exe"), "node");
        assert_eq!(extract_tool_name("npm.cmd"), "npm");

        // Windows paths - only test on Windows
        #[cfg(windows)]
        {
            assert_eq!(extract_tool_name("C:\\Users\\user\\.vite-plus\\bin\\node.exe"), "node");
        }
    }

    /// A package binary keeps its real file-name casing on case-insensitive
    /// file systems, so dispatch can find it in the package metadata (#1963).
    #[cfg(not(target_os = "linux"))]
    #[test]
    fn test_extract_tool_name_restores_package_binary_case() {
        let temp = tempfile::TempDir::new().unwrap();
        vp_shared::EnvConfig::with_vars([(env_vars::VP_HOME, temp.path())], |config| {
            std::fs::create_dir_all(&config.dirs.bin).unwrap();
            std::fs::write(config.dirs.bin.join("vitePlus"), "").unwrap();
            assert_eq!(extract_tool_name("viteplus"), "vitePlus");
        });
    }

    /// Test that is_potential_package_binary checks the configured bin directory.
    ///
    /// The function now checks if a shim exists in the configured bin directory
    /// (from VP_HOME/bin) instead of relying on current_exe().
    /// This allows it to work correctly with wrapper scripts.
    #[test]
    fn test_is_potential_package_binary_checks_configured_bin() {
        // The function checks config::get_bin_dir() which respects VP_HOME.
        // Without setting VP_HOME, it defaults to ~/.vite-plus/bin.
        //
        // Since we can't easily create test shims in the actual bin directory,
        // we just verify the function doesn't panic and returns false for
        // non-existent tools.
        assert!(!is_potential_package_binary("nonexistent-tool-12345"));
        assert!(!is_potential_package_binary("another-fake-tool"));
    }

    /// Clear both shim env vars to isolate tests.
    /// SAFETY: caller must be `#[serial]` since this mutates process-global state.
    unsafe fn clear_shim_env_vars() {
        unsafe {
            std::env::remove_var(SHIM_TOOL_ENV_VAR);
            std::env::remove_var(LEGACY_SHIM_TOOL_ENV_VAR);
        }
    }

    #[test]
    #[serial]
    fn test_detect_shim_tool_from_env_var() {
        unsafe {
            std::env::set_var(SHIM_TOOL_ENV_VAR, "node");
            std::env::remove_var(LEGACY_SHIM_TOOL_ENV_VAR);
        }
        assert_eq!(peek_shim_tool("vp"), Some("node".to_string()));
        assert_eq!(std::env::var(SHIM_TOOL_ENV_VAR).as_deref(), Ok("node"));
        let result = detect_shim_tool("vp");
        assert_eq!(result, Some("node".to_string()));
        // Env var should be cleared after detection
        assert!(std::env::var(SHIM_TOOL_ENV_VAR).is_err());
    }

    #[test]
    #[serial]
    fn test_detect_shim_tool_from_legacy_env_var() {
        // When only VITE_PLUS_SHIM_TOOL is set (older trampoline), it should
        // fall back to reading the legacy env var.
        unsafe {
            std::env::remove_var(SHIM_TOOL_ENV_VAR);
            std::env::set_var(LEGACY_SHIM_TOOL_ENV_VAR, "npm");
        }
        let result = detect_shim_tool("vp");
        assert_eq!(result, Some("npm".to_string()));
        // Both env vars should be cleared after detection
        assert!(std::env::var(LEGACY_SHIM_TOOL_ENV_VAR).is_err());
    }

    /// Tests that argv0-based tool detection works for a given tool name,
    /// including full path and .exe extension variants.
    fn assert_detect_shim_tool_from_argv0(tool: &str) {
        unsafe { clear_shim_env_vars() };

        assert_eq!(detect_shim_tool(tool), Some(tool.to_string()));
        assert_eq!(
            detect_shim_tool(&vt_str::format!("/home/user/.vite-plus/bin/{tool}")),
            Some(tool.to_string()),
        );
        assert_eq!(detect_shim_tool(&vt_str::format!("{tool}.exe")), Some(tool.to_string()),);
    }

    #[test]
    #[serial]
    fn test_detect_shim_tool_vpx() {
        assert_detect_shim_tool_from_argv0("vpx");
    }

    #[test]
    #[serial]
    fn test_detect_shim_tool_vpr() {
        assert_detect_shim_tool_from_argv0("vpr");
    }

    #[test]
    #[serial]
    fn test_detect_shim_tool_pnpm_short_aliases() {
        assert_detect_shim_tool_from_argv0("pn");
        assert_detect_shim_tool_from_argv0("pnx");
    }
}
