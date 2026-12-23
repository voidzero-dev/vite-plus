# RFC: JavaScript Runtime Management (`vp_js_runtime`)

## Background

Currently, vite-plus relies on the user's system-installed Node.js runtime. This creates several challenges:

1. **Version inconsistency**: Different team members may have different Node.js versions installed, leading to subtle bugs and "works on my machine" issues
2. **CI/CD complexity**: Build pipelines need explicit Node.js version management
3. **No runtime pinning**: Projects cannot specify and enforce a specific Node.js version
4. **Future extensibility**: As alternatives like Bun and Deno mature, projects may want to use different runtimes

The PackageManager implementation in `vp_pm_cli` successfully handles automatic downloading and caching of package managers (pnpm, yarn, npm). We can apply the same pattern to JavaScript runtimes.

## Goals

1. **Pure library design**: A library crate that receives runtime name and version as input, downloads and caches the runtime, and returns the installation path
2. **Cross-platform support**: Handle Windows, macOS, and Linux with appropriate binaries
3. **Consistent caching**: Use the same global cache directory pattern as PackageManager
4. **Extensible design**: Support Node.js initially, with architecture ready for Bun and Deno

## Non-Goals (Initial Version)

- ~~Configuration auto-detection (no reading from package.json, .nvmrc, etc.)~~ **Now supported via `.node-version`, `devEngines.runtime`, `engines.node`, and `.nvmrc`**
- Managing multiple runtime versions simultaneously
- Providing a version manager CLI (like nvm/fnm)
- Supporting custom/unofficial Node.js builds

## Input Format

The library accepts runtime specification as a string parameter:

```
<runtime>@<version>
```

### Examples

| Runtime       | Example        |
| ------------- | -------------- |
| Node.js       | `node@22.13.1` |
| Bun (future)  | `bun@1.2.0`    |
| Deno (future) | `deno@2.0.0`   |

Both exact versions and semver ranges are supported:

- Exact: `22.13.1`
- Caret range: `^22.0.0` (>=22.0.0 <23.0.0)
- Tilde range: `~22.13.0` (>=22.13.0 <22.14.0)
- Latest: omit version to get the latest release

## Architecture

### Crate Structure

```
crates/vp_js_runtime/
├── Cargo.toml
└── src/
    ├── lib.rs              # Public API exports
    ├── dev_engines.rs      # devEngines.runtime parsing from package.json
    ├── error.rs            # Error types
    ├── platform.rs         # Platform detection (Os, Arch, Platform)
    ├── provider.rs         # JsRuntimeProvider trait and types
    ├── providers/          # Provider implementations
    │   ├── mod.rs
    │   └── node.rs         # NodeProvider with version resolution
    ├── download.rs         # Generic download utilities
    └── runtime.rs          # JsRuntime struct and download orchestration
```

### Core Types

```rust
/// Supported JavaScript runtime types
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsRuntimeType {
    Node,
    // Future: Bun, Deno
}

/// Represents a downloaded JavaScript runtime
pub struct JsRuntime {
    pub runtime_type: JsRuntimeType,
    pub version: Str,                   // Resolved version (e.g., "22.13.1")
    pub install_dir: AbsolutePathBuf,
    binary_relative_path: Str,          // e.g., "bin/node" or "node.exe"
    bin_dir_relative_path: Str,         // e.g., "bin" or ""
}

/// Archive format for runtime distributions
pub enum ArchiveFormat {
    TarGz,  // .tar.gz (Linux, macOS)
    Zip,    // .zip (Windows)
}

/// How to verify the integrity of a downloaded archive
pub enum HashVerification {
    ShasumsFile {
        url: Str,                          // plain SHASUMS file
        signature: Option<ShasumsSignature>, // PGP-verify the clearsigned SHASUMS when set
    },
    None,                                  // No verification
}

/// PGP signature verification details for a SHASUMS file.
pub struct ShasumsSignature {
    pub url: Str,          // clearsigned SHASUMS256.txt.asc
    pub detached_url: Str, // SHASUMS256.txt.sig, tried when the .asc download fails
    pub required: bool,    // mandatory for the official source; best-effort for mirrors
}

/// Information needed to download a runtime
pub struct DownloadInfo {
    pub archive_url: Str,
    pub archive_filename: Str,
    pub archive_format: ArchiveFormat,
    pub hash_verification: HashVerification,
    pub extracted_dir_name: Str,
}
```

### Provider Trait

The `JsRuntimeProvider` trait abstracts runtime-specific logic, making it easy to add new runtimes:

```rust
#[async_trait]
pub trait JsRuntimeProvider: Send + Sync {
    /// Get the name of this runtime (e.g., "node", "bun", "deno")
    fn name(&self) -> &'static str;

    /// Get the platform string used in download URLs
    fn platform_string(&self, platform: Platform) -> Str;

    /// Get download information for a specific version and platform
    fn get_download_info(&self, version: &str, platform: Platform) -> DownloadInfo;

    /// Get the relative path to the runtime binary from the install directory
    fn binary_relative_path(&self, platform: Platform) -> Str;

    /// Get the relative path to the bin directory from the install directory
    fn bin_dir_relative_path(&self, platform: Platform) -> Str;

    /// Parse a SHASUMS file to extract the hash for a specific filename
    fn parse_shasums(&self, shasums_content: &str, filename: &str) -> Result<Str, Error>;
}
```

### Adding a New Runtime

To add support for a new runtime (e.g., Bun):

1. Create `src/providers/bun.rs` implementing `JsRuntimeProvider`
2. Add `Bun` variant to `JsRuntimeType` enum
3. Add match arm in `download_runtime()` to use the new provider
4. Export the provider from `src/providers/mod.rs`

### Public API

```rust
/// Download and cache a JavaScript runtime by exact version
pub async fn download_runtime(
    runtime_type: JsRuntimeType,
    version: &str,           // Exact version (e.g., "22.13.1")
) -> Result<JsRuntime, Error>;

/// Download runtime based on project's version configuration
/// Reads from .node-version, devEngines.runtime, or engines.node (in priority order)
/// Resolves semver ranges, downloads the matching version
pub async fn download_runtime_for_project(
    project_path: &AbsolutePath,
) -> Result<JsRuntime, Error>;

impl JsRuntime {
    /// Get the path to the runtime binary (e.g., node, bun)
    pub fn get_binary_path(&self) -> AbsolutePathBuf;

    /// Get the bin directory containing the runtime
    pub fn get_bin_prefix(&self) -> AbsolutePathBuf;

    /// Get the runtime type
    pub fn runtime_type(&self) -> JsRuntimeType;

    /// Get the resolved version string (always exact, e.g., "22.13.1")
    pub fn version(&self) -> &str;
}

impl NodeProvider {
    /// Fetch version index from nodejs.org/dist/index.json (with HTTP caching)
    pub async fn fetch_version_index(&self) -> Result<Vec<NodeVersionEntry>, Error>;

    /// Resolve version requirement (e.g., "^24.4.0") to exact version
    pub async fn resolve_version(&self, version_req: &str) -> Result<Str, Error>;

    /// Get latest LTS version
    pub async fn resolve_latest_version(&self) -> Result<Str, Error>;

    /// Get absolute latest version (including non-LTS)
    pub async fn resolve_absolute_latest_version(&self) -> Result<Str, Error>;
}
```

### Usage Examples

**Direct version download:**

```rust
use vp_js_runtime::{JsRuntimeType, download_runtime};

let runtime = download_runtime(JsRuntimeType::Node, "22.13.1").await?;
println!("Node.js installed at: {}", runtime.get_binary_path());
println!("Version: {}", runtime.version()); // "22.13.1"
```

**Project-based download (reads from .node-version, devEngines.runtime, or engines.node):**

```rust
use vp_js_runtime::download_runtime_for_project;
use vt_path::AbsolutePathBuf;

let project_path = AbsolutePathBuf::new("/path/to/project".into()).unwrap();
let runtime = download_runtime_for_project(&project_path).await?;
// Version is resolved from .node-version > devEngines.runtime > engines.node
```

## Runtime Directory Structure

[`VpDirs`](./directory-layout.md#category-mapping) resolves the data directory.
Vite+ installs each runtime under `<DATA>/js_runtime/{runtime}/{version}/`.

### Version Index Cache

The Node.js provider stores its version index alongside the installed versions
at `<DATA>/js_runtime/node/index_cache.json` to avoid repeated network requests.
See the [runtime root](../crates/vp_js_runtime/src/cache.rs) and
[Node.js provider](../crates/vp_js_runtime/src/providers/node.rs).

Cache structure:

```json
{
  "expires_at": 1706400000,
  "etag": null,
  "source_fingerprint": "sha256.93357b432f3b010b9e30b7a2533eb52a59314c96240585b6cafe8d386482bc90",
  "versions": [
    {"version": "v25.5.0", "lts": false},
    {"version": "v24.4.0", "lts": "Jod"},
    ...
  ]
}
```

- Default TTL: 1 hour (3600 seconds)
- Cache is refreshed when expired
- Falls back to full fetch if cache is corrupted
- `source_fingerprint` records a SHA-256 hash of the distribution URL that served the index. The URL itself is not stored, because a private mirror URL can carry credentials or an access token. A cache from another mirror, or one without `source_fingerprint`, is fetched again, because each mirror can publish a different set of versions. If that fetch fails, the cached list is still used, so installed runtimes keep resolving offline.

### Platform Detection

| OS      | Architecture | Platform String |
| ------- | ------------ | --------------- |
| Linux   | x64          | `linux-x64`     |
| Linux   | ARM64        | `linux-arm64`   |
| macOS   | x64          | `darwin-x64`    |
| macOS   | ARM64        | `darwin-arm64`  |
| Windows | x64          | `win-x64`       |
| Windows | ARM64        | `win-arm64`     |

## Version Source Priority

The `download_runtime_for_project` function reads Node.js version from multiple sources with the following priority:

| Priority    | Source               | File            | Example                               | Used By                       |
| ----------- | -------------------- | --------------- | ------------------------------------- | ----------------------------- |
| 1 (highest) | `.node-version`      | `.node-version` | `22.13.1`                             | fnm, nvm, Netlify, Cloudflare |
| 2           | `devEngines.runtime` | `package.json`  | `{"name":"node","version":"^24.4.0"}` | npm, pnpm                     |
| 3 (lowest)  | `engines.node`       | `package.json`  | `">=20.0.0"`                          | Vercel, npm                   |

`devEngines.runtime` ranks above `engines.node` because it declares the development-environment requirement, while `engines.node` is a consumer-facing support range. See [RFC: devEngines Support](./dev-engines.md).

### `.node-version` File Format

Reference: https://github.com/shadowspawn/node-version-usage

**Supported Formats:**

| Format              | Example   | Support Level                    |
| ------------------- | --------- | -------------------------------- |
| Three-part version  | `20.5.0`  | Universal                        |
| With `v` prefix     | `v20.5.0` | Universal                        |
| Two-part version    | `20.5`    | Supported (treated as `^20.5.0`) |
| Single-part version | `20`      | Supported (treated as `^20.0.0`) |

**Format Rules:**

1. Single line with Unix line ending (`\n`)
2. Trim whitespace from both ends
3. Optional `v` prefix - normalized by stripping
4. No comments - entire line is the version

### `engines.node` Format

Standard npm `engines` field in package.json:

```json
{
  "engines": {
    "node": ">=20.0.0"
  }
}
```

### `devEngines.runtime` Format

Following the [npm devEngines RFC](https://github.com/npm/rfcs/blob/main/accepted/0048-devEngines.md):

**Single Runtime:**

```json
{
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "^24.4.0",
      "onFail": "download"
    }
  }
}
```

**Multiple Runtimes (Array):**

```json
{
  "devEngines": {
    "runtime": [
      {
        "name": "node",
        "version": "^24.4.0",
        "onFail": "download"
      },
      {
        "name": "deno",
        "version": "^2.4.3",
        "onFail": "download"
      }
    ]
  }
}
```

**Note:** Currently only the `"node"` runtime is supported. Other runtimes are ignored.

### Version Validation

Before using a version string from any source, it is normalized and validated:

1. **Trim whitespace**: Leading and trailing whitespace is removed
2. **Validate as semver**: The version must be either:
   - An exact version (e.g., `20.18.0`, `v20.18.0`)
   - A valid semver range (e.g., `^20.0.0`, `>=18 <21`, `20.x`, `*`)
3. **Invalid versions are ignored**: If validation fails, a warning is printed and the source is skipped

**Example warning:**

```
warning: invalid version 'latest' in .node-version, ignoring
```

This allows fallthrough to lower-priority sources when a higher-priority source contains an invalid version.

### Version Resolution

The version resolution is optimized to minimize network requests:

| Version Specified  | Local Cache | Network Request | Result                      |
| ------------------ | ----------- | --------------- | --------------------------- |
| Exact (`20.18.0`)  | -           | **No**          | Use exact version directly  |
| Range (`^20.18.0`) | One match   | **No**          | Use installed version       |
| Range (`^20.18.0`) | Several     | Index if needed | Prefer matching LTS install |
| Range (`^20.18.0`) | No match    | Index if needed | Resolve from release index  |
| Empty/None         | Match found | **No**          | Use latest cached version   |
| Empty/None         | No match    | **Yes**         | Get latest LTS version      |

**Exact versions** (e.g., `20.18.0`, `v20.18.0`) are detected using `js_semver::Version::parse()` and used directly without network validation. The `v` prefix is normalized (stripped) since download URLs already add it.

**Partial versions** like `20` or `20.18` are treated as ranges by the `js-semver` crate.

**Semver ranges** (e.g., `^24.4.0`) trigger version resolution:

1. First, check locally installed Node.js releases for versions that satisfy the range
2. If one matches, use it (no network request). If several match, use the highest one, preferring LTS releases according to the version index
3. Otherwise, fetch the version index from `https://nodejs.org/dist/index.json`
4. Cache the index locally with 1-hour TTL (supports ETag-based conditional requests)
5. Use `js-semver` crate for npm-compatible range matching
6. Return the highest version that satisfies the range, preferring LTS releases

### Mismatch Detection

When the resolved version from the highest priority source does NOT satisfy constraints from lower priority sources, a warning is emitted.

| .node-version | engines.node | devEngines | Resolved             | Warning?                         |
| ------------- | ------------ | ---------- | -------------------- | -------------------------------- |
| `22.13.1`     | `>=20.0.0`   | -          | `22.13.1`            | No (22.13.1 satisfies >=20)      |
| `22.13.1`     | `>=24.0.0`   | -          | `22.13.1`            | **Yes** (22.13.1 < 24)           |
| -             | `>=20.0.0`   | `^24.4.0`  | latest matching >=20 | No (if resolved >= 24)           |
| `20.18.0`     | -            | `^24.4.0`  | `20.18.0`            | **Yes** (20 doesn't satisfy ^24) |

### Fallback Behavior

When no version source exists:

1. Check local cache for installed Node.js versions
2. Use the **latest installed version** (if any exist)
3. If no cached versions exist, fetch and use latest LTS from network

This optimizes for:

- Avoiding unnecessary network requests
- Using what the user already has installed

**Note:** `.node-version` is only written explicitly via `vp env pin`.

## Download Sources

### Node.js

Official distribution from nodejs.org:

```
https://nodejs.org/dist/v{version}/node-v{version}-{platform}.{ext}
```

| Platform | Archive Format | Example                             |
| -------- | -------------- | ----------------------------------- |
| Linux    | `.tar.gz`      | `node-v22.13.1-linux-x64.tar.gz`    |
| macOS    | `.tar.gz`      | `node-v22.13.1-darwin-arm64.tar.gz` |
| Windows  | `.zip`         | `node-v22.13.1-win-x64.zip`         |

### Custom Mirror Support

The distribution URL can be overridden using the `VP_NODE_DIST_MIRROR` environment variable. This is useful for corporate environments or regions where nodejs.org might be slow or blocked.

```bash
VP_NODE_DIST_MIRROR=https://example.com/mirrors/node vp build
```

The mirror URL should have the same directory structure as the official distribution. Trailing slashes are automatically trimmed.

### Integrity and Authenticity Verification

Node.js publishes `SHASUMS256.txt` and a PGP-clearsigned `SHASUMS256.txt.asc`
(signed by a Node.js releaser) for each release:

```
https://nodejs.org/dist/v{version}/SHASUMS256.txt
https://nodejs.org/dist/v{version}/SHASUMS256.txt.asc
```

The implementation verifies both authenticity and integrity automatically:

1. Download the clearsigned `SHASUMS256.txt.asc` and verify its PGP signature
   against an embedded copy of the Node.js release keys, then parse the
   verified plaintext (see [verify-node-shasums-signature.md](./verify-node-shasums-signature.md))
2. Extract the SHA256 hash for the target archive filename
3. After downloading the archive, verify it against the expected hash
4. Fail with error if the signature is invalid or the hash doesn't match

Signature verification is mandatory for the official `nodejs.org` source. If
the `.asc` download fails there, the implementation verifies the detached
`SHASUMS256.txt.sig` over `SHASUMS256.txt` instead. The
unofficial musl builds and custom mirrors that publish only `SHASUMS256.txt`
fall back to hash-only verification (`signature: None`, or best-effort when the
`.asc` is absent).

Example SHASUMS256.txt content:

```
a1b2c3d4...  node-v22.13.1-darwin-arm64.tar.gz
e5f6g7h8...  node-v22.13.1-darwin-x64.tar.gz
i9j0k1l2...  node-v22.13.1-linux-arm64.tar.gz
...
```

## Implementation Details

### Download Flow

```
1. Receive runtime type and exact version as input

2. Select the appropriate JsRuntimeProvider
   └── e.g., NodeProvider for JsRuntimeType::Node

3. Get download info from provider
   ├── Platform string (e.g., "linux-x64", "win-x64")
   ├── Archive URL and filename
   ├── Hash verification method
   └── Extracted directory name

4. Check cache for existing installation
   └── If exists: return cached path
   └── If not: continue to download

5. Download with atomic operations
   ├── Create temp directory
   ├── Download SHASUMS (PGP-verify the signed .asc when available) and parse expected hash
   ├── Download archive with retry logic
   ├── Verify archive hash
   ├── Extract archive (tar.gz or zip based on format)
   ├── Acquire file lock (prevent concurrent installs)
   └── Atomic rename to final location

6. Return JsRuntime with install path and relative paths
```

### Concurrent Download Protection

Same pattern as PackageManager:

- Use tempfile for atomic operations
- File-based locking to prevent race conditions
- Check cache after acquiring lock (another process may have completed)

## Integration with vp_pm_cli

The `vp_pm_cli` crate can use `vp_js_runtime` to:

1. Ensure the correct Node.js version before running package manager commands
2. Use the managed Node.js to execute package manager binaries

```rust
// Example integration in vp_pm_cli
use vp_js_runtime::{JsRuntimeType, download_runtime};

async fn run_with_managed_node(
    node_version: &str,
    args: &[&str],
) -> Result<(), Error> {
    // Download/cache the runtime
    let runtime = download_runtime(JsRuntimeType::Node, node_version).await?;

    // Use the managed Node.js binary
    let node_path = runtime.get_binary_path();

    // Execute command with managed Node.js
    Command::new(node_path)
        .args(args)
        .spawn()?
        .wait()?;

    Ok(())
}
```

## Error Handling

Error variants in `vp_js_runtime::Error`:

```rust
pub enum Error {
    /// Version not found in official releases
    VersionNotFound { runtime: Str, version: Str },

    /// Platform not supported for this runtime
    UnsupportedPlatform { platform: Str, runtime: Str },

    /// Download failed after retries
    DownloadFailed { url: Str, reason: Str },

    /// Hash verification failed (download corrupted)
    HashMismatch { filename: Str, expected: Str, actual: Str },

    /// Archive extraction failed
    ExtractionFailed { reason: Str },

    /// SHASUMS file parsing failed
    ShasumsParseFailed { reason: Str },

    /// Hash not found in SHASUMS file
    HashNotFound { filename: Str },

    /// Failed to parse version index
    VersionIndexParseFailed { reason: Str },

    /// No version matching the requirement found
    NoMatchingVersion { version_req: Str },

    /// IO, HTTP, JSON, and semver errors
    Io(std::io::Error),
    Reqwest(reqwest::Error),
    JoinError(tokio::task::JoinError),
    Json(serde_json::Error),
    SemverRange(js_semver::SemverError),
}
```

## Testing Strategy

### Unit Tests

1. **Platform detection**
   - Test all supported platform/arch combinations
   - Test mapping to Node.js distribution names

2. **Cache path generation**
   - Verify correct directory structure

### Integration Tests

1. **Download and cache**
   - Download a specific Node.js version
   - Verify binary exists and is executable
   - Verify cache reuse on second call

2. **Integrity verification**
   - Test successful verification against SHASUMS256.txt
   - Test failure when archive is corrupted (hash mismatch)

3. **Concurrent downloads**
   - Simulate multiple processes downloading same version
   - Verify no corruption or conflicts

## Design Decisions

### 1. Pure Library vs. Configuration-Aware

**Decision**: Pure library that receives runtime name and version as input.

**Rationale**:

- Maximum flexibility - callers decide how to obtain the runtime specification
- No coupling to specific configuration formats (package.json, .nvmrc, etc.)
- Easier to test in isolation
- Clear single responsibility: download and cache runtimes

### 2. Separate Crate vs. Extending vp_pm_cli

**Decision**: Create a new `vp_js_runtime` crate.

**Rationale**:

- Clear separation of concerns (runtime vs. package manager)
- Reusable by other crates without pulling in package manager logic
- Easier to maintain and test independently
- Follows existing crate organization pattern

### 3. Version Specification Format

**Decision**: Support both exact versions and semver ranges.

**Rationale**:

- Mirrors the established `packageManager` format for exact versions
- Semver ranges provide flexibility for automatic updates within constraints
- Version index is cached locally (1-hour TTL) to minimize network requests
- Uses `js-semver` crate for npm-compatible range parsing
- `download_runtime()` takes exact versions; `download_runtime_for_project()` handles range resolution

### 4. Initial Node.js Only

**Decision**: Support only Node.js in the initial version.

**Rationale**:

- Node.js is the most widely used runtime
- Allows focused, well-tested implementation
- Trait-based architecture (`JsRuntimeProvider`) makes adding Bun/Deno straightforward
- Reduces initial complexity and scope

### 5. Trait-Based Provider Architecture

**Decision**: Use a `JsRuntimeProvider` trait to abstract runtime-specific logic.

**Rationale**:

- Clean separation between generic download logic and runtime-specific details
- Each provider encapsulates: platform strings, URL construction, hash verification, binary paths
- Adding a new runtime only requires implementing the trait
- Generic download utilities are reusable across all providers

## Future Enhancements

1. ✅ **Version aliases**: Support `latest` alias with cached version index
2. **Bun support**: Create `BunProvider` implementing `JsRuntimeProvider`
3. **Deno support**: Create `DenoProvider` implementing `JsRuntimeProvider`
4. ✅ **Version ranges**: Support semver ranges like `node@^22.0.0`
5. **Offline mode**: Full offline support (partial: ranges check local cache first)
6. **LTS alias**: Support `lts` alias to download latest LTS version

## Success Criteria

1. ✅ Can download and cache Node.js by exact version specification
2. ✅ Works on Linux, macOS, and Windows (x64 and ARM64)
3. ✅ Verifies download authenticity and integrity (PGP-signed SHASUMS256.txt)
4. ✅ Handles concurrent downloads safely
5. ✅ Returns version and binary path
6. ✅ Comprehensive test coverage
7. ✅ Custom mirrors via `VP_NODE_DIST_MIRROR` environment variable
8. ✅ Support `devEngines.runtime` from package.json
9. ✅ Support semver ranges (^, ~, etc.) with version resolution
10. ✅ Version index caching with 1-hour TTL
11. ✅ Support both single runtime and array of runtimes in devEngines
12. ~~Write resolved version to `.node-version` file~~ (removed — `.node-version` is only written by `vp env pin`)
13. ✅ Optimized version resolution (skip network for exact versions, check local cache for ranges)
14. ✅ Multi-source version reading with priority: `.node-version` > `engines.node` > `devEngines.runtime`
15. ✅ Support `.node-version` file format (with/without v prefix, partial versions)
16. ✅ Support `engines.node` from package.json
17. ✅ Warn when resolved version conflicts with lower-priority source constraints
18. ✅ Use latest cached version when no source specified (avoid network request)
19. ✅ Invalid version strings are ignored with warning, falling through to lower-priority sources

## References

- [Node.js Releases](https://nodejs.org/en/download/releases/)
- [Node.js Distribution Index](https://nodejs.org/dist/index.json)
- [.node-version file usage](https://github.com/shadowspawn/node-version-usage)
- [npm devEngines RFC](https://github.com/npm/rfcs/blob/main/accepted/0048-devEngines.md)
- [Corepack (Node.js Package Manager Manager)](https://nodejs.org/api/corepack.html)
- [fnm (Fast Node Manager)](https://github.com/Schniz/fnm)
- [volta (JavaScript Tool Manager)](https://volta.sh/)
