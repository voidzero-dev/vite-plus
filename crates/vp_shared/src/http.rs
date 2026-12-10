//! Process-wide shared `reqwest::Client` instances.
//!
//! Built lazily and reused for HTTP calls vp makes. The default client follows
//! redirects; a second client lets package-registry callers recheck credentials
//! on each redirect. Both use the same proxy and custom-CA setup so
//! HTTPS-intercepting tools like Socket Firewall Free (sfw) and corporate MITM
//! proxies work without per-call setup.
//!
//! Configuration sources (read when the pair is first built):
//! - `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` — honored automatically by
//!   reqwest. With the `system-proxy` feature enabled, macOS System Settings
//!   proxies and Windows registry proxies are also picked up.
//! - `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`: each may point to a PEM bundle.
//!   vp parses both with `reqwest::Certificate::from_pem_bundle` and adds the
//!   certificates as extra roots. On macOS and Windows the system store stays
//!   in use. By default, Node.js adds `NODE_EXTRA_CA_CERTS` to its bundled
//!   roots instead; `--use-system-ca` or `NODE_USE_SYSTEM_CA=1` adds the
//!   system CAs to them. On Linux and other non-Apple Unix targets,
//!   rustls-platform-verifier loads the system roots through
//!   rustls-native-certs, which reads only `SSL_CERT_FILE` and `SSL_CERT_DIR`
//!   when either is set. On Android, vp loads filesystem CA roots directly
//!   through rustls-native-certs (including Android's system CA directories
//!   when neither override is set) and passes them to rustls via
//!   `tls_certs_only`, because rustls-platform-verifier requires an Android
//!   app's JVM and `Context`. On all non-Apple Unix targets, `SSL_CERT_FILE`
//!   and `SSL_CERT_DIR` replace the system store, as in OpenSSL and curl, and
//!   `NODE_EXTRA_CA_CERTS` still adds roots.
//! - `VP_INSECURE_TLS` — when set to a *truthy* value (`1`, `true`, `yes`,
//!   `on`, case-insensitive), disables cert verification entirely. Diagnostic
//!   escape hatch only; emits a loud stderr warning. Any other value
//!   (including `0`, `false`, `no`, `off`, empty string) leaves verification
//!   enabled.
//!
//! On non-Apple Unix targets, the client build fails when no root certificate
//! loads: Debian slim images ship no `ca-certificates` package. vp then retries
//! the build once with the `webpki-root-certs` snapshot of the Mozilla root
//! store compiled into vp. That list can differ from the one in the Node.js
//! release that vp runs. Like Node, the fallback is silent apart from a
//! debug-level trace. A populated system store is used as-is; the bundled
//! roots are never merged over it. If `SSL_CERT_FILE` or `SSL_CERT_DIR` replaced the system
//! store, vp does not fall back: the build fails and names the variable.
//! macOS and Windows verify each chain through the OS (Security.framework,
//! SChannel) during the handshake, so an empty store cannot fail the build,
//! and their binaries do not contain the bundled roots. The retry happens only
//! while the clients are built: vp never retries a rejected certificate with
//! more roots.
//!
//! [`shared_tls_settings`] returns the certificates and the `VP_INSECURE_TLS`
//! switch that the clients were built with, for HTTP clients that vp does not
//! build here, such as the remote cache client of `vp run`.
//!
//! Note: both clients read env vars once when first built. In long-lived
//! processes (e.g. the NAPI binding embedded in Node), later
//! `process.env.SSL_CERT_FILE = ...` mutations do *not* re-configure them.

use std::{ffi::OsStr, path::Path, sync::OnceLock, time::Duration};

use vt_str::Str;

use crate::{env_vars, error::format_error_chain, output};

/// The process-wide HTTP client could not be built.
///
/// Building the client is where TLS and proxy configuration is first resolved,
/// so every failure here is an environment condition the user can fix: an
/// unusable proxy setting, an unparsable extra CA bundle, or an
/// `SSL_CERT_FILE` / `SSL_CERT_DIR` override that supplied no certificates.
/// An empty system CA store does not reach this error; the bundled-roots
/// fallback handles it. `cause` carries the full `source()` chain, flattened by
/// [`crate::format_error_chain`] because `reqwest::Error` is not `Clone`.
#[derive(Debug, Clone, thiserror::Error)]
#[error(
    "could not initialize the HTTP client: {cause}\nCheck that HTTPS_PROXY / HTTP_PROXY and any \
     bundle named by SSL_CERT_FILE or NODE_EXTRA_CA_CERTS are valid."
)]
pub struct HttpClientError {
    cause: Str,
}

/// How the shared clients verify certificates.
#[derive(Clone, Debug, Default)]
pub struct TlsSettings {
    /// Certificates trusted as roots together with the system store: those in
    /// the bundles that `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` name, and
    /// the bundled Mozilla roots when the system store was empty.
    pub extra_roots: Vec<reqwest::Certificate>,
    /// The system store's roots when vp loads them itself: on Android, where
    /// rustls-platform-verifier needs an app's JVM. The clients then trust
    /// these and `extra_roots` alone. `None` on other targets, where the
    /// clients verify through the system store.
    pub system_roots: Option<Vec<reqwest::Certificate>>,
    /// `VP_INSECURE_TLS` turned off certificate verification.
    pub danger_accept_invalid_certs: bool,
}

/// The outcome of building the shared clients, and what they trust.
struct SharedClients {
    clients: Result<(reqwest::Client, reqwest::Client), HttpClientError>,
    tls: TlsSettings,
}

/// Per-request total timeout. Long enough for slow tarball downloads on
/// constrained CI runners, short enough that a single stuck stream doesn't
/// silently hang a build.
const REQUEST_TIMEOUT: Duration = Duration::from_mins(2);

/// Total time budget for a metadata request, including redirects.
#[must_use]
pub const fn request_timeout() -> Duration {
    REQUEST_TIMEOUT
}

/// TCP connect timeout. Distinct from the request timeout above — without
/// this, a black-holed proxy can stall every HTTP call for kernel-level
/// retries (multiple minutes).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Default per-request timeout for large file downloads (Node.js runtimes,
/// package-manager tarballs). Those archives are tens of megabytes, so on
/// slow or flaky connections the shared [`REQUEST_TIMEOUT`] aborts an
/// otherwise healthy transfer; this budget is far more forgiving while still
/// bounding a stuck stream. Overridable via `VP_DOWNLOAD_TIMEOUT`.
const DEFAULT_DOWNLOAD_TIMEOUT: Duration = Duration::from_mins(10);

/// Largest accepted `VP_DOWNLOAD_TIMEOUT` value. Longer budgets are
/// absurd for a download — and extreme values (e.g. `u64::MAX`) overflow when
/// reqwest computes the request deadline: `Instant + Duration` panics, which
/// the release profile turns into an abort.
const MAX_DOWNLOAD_TIMEOUT: Duration = Duration::from_hours(24);

/// Per-request timeout for large file downloads.
///
/// Returns [`DEFAULT_DOWNLOAD_TIMEOUT`] unless `VP_DOWNLOAD_TIMEOUT` is
/// set to a positive integer number of seconds no larger than
/// [`MAX_DOWNLOAD_TIMEOUT`]. A set-but-invalid value (non-numeric, zero,
/// negative, above the maximum) warns and falls back to the default. The
/// value is a plain number of seconds today; duration formats like `10m`
/// may be supported later.
///
/// Call sites apply this per request rather than raising the shared client's
/// [`REQUEST_TIMEOUT`], which stays short so a single stuck metadata fetch
/// cannot hang a build.
#[must_use]
pub fn download_timeout() -> Duration {
    let Some(value) = std::env::var_os(env_vars::VP_DOWNLOAD_TIMEOUT) else {
        return DEFAULT_DOWNLOAD_TIMEOUT;
    };
    if os_str_is_blank(&value) {
        return DEFAULT_DOWNLOAD_TIMEOUT;
    }
    match value.to_str().and_then(|s| s.trim().parse::<u64>().ok()) {
        Some(secs) if secs > 0 && secs <= MAX_DOWNLOAD_TIMEOUT.as_secs() => {
            Duration::from_secs(secs)
        }
        _ => {
            output::warn(&vt_str::format!(
                "ignoring invalid {}={value:?}: expected a number of seconds between 1 and {}",
                env_vars::VP_DOWNLOAD_TIMEOUT,
                MAX_DOWNLOAD_TIMEOUT.as_secs()
            ));
            DEFAULT_DOWNLOAD_TIMEOUT
        }
    }
}

/// A URL whose username and password were replaced with `***`.
///
/// Error fields that show a mirror or registry URL take this type, so they
/// cannot hold a URL that skipped [`RedactedUrl::new`].
#[derive(Debug)]
pub struct RedactedUrl(Str);

impl RedactedUrl {
    #[must_use]
    pub fn new(url: &str) -> Self {
        match reqwest::Url::parse(url) {
            Ok(mut parsed) if !parsed.username().is_empty() || parsed.password().is_some() => {
                // These only fail for URLs without a host, which cannot carry credentials.
                let _ = parsed.set_username("***");
                let _ = parsed.set_password(None);
                Self(parsed.as_str().into())
            }
            _ => Self(url.into()),
        }
    }
}

impl std::fmt::Display for RedactedUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Vite+ version reported in the `User-Agent` header.
static USER_AGENT_VERSION: OnceLock<&'static str> = OnceLock::new();

/// Record the Vite+ version for the `User-Agent` header of the shared clients.
///
/// `vp_shared` is versioned `0.0.0`, so each executable passes its own
/// `CARGO_PKG_VERSION`. Call this before the first request: the clients read
/// the value once when they are built. Later calls have no effect.
pub fn set_user_agent_version(version: &'static str) {
    let _ = USER_AGENT_VERSION.set(version);
}

/// Some servers reject requests without a `User-Agent`. For example,
/// `mirrors.aliyun.com/nodejs-release` returns 403 (issue #3422). npm and pnpm
/// send `<name>/<version>`, so vp does the same.
fn user_agent(version: Option<&str>) -> Str {
    version.map_or_else(|| Str::from("vp"), |version| vt_str::format!("vp/{version}"))
}

/// Get the process-wide `reqwest::Client`.
///
/// The client is built on first call and reused thereafter. See module docs
/// for the env vars it honors.
///
/// Returns [`HttpClientError`] if the client cannot be built (unusable
/// `HTTPS_PROXY`, bad `SSL_CERT_FILE`, …). The outcome is cached, so later
/// calls report the same error without retrying.
pub fn shared_http_client() -> Result<&'static reqwest::Client, HttpClientError> {
    Ok(&shared_clients()?.0)
}

/// Shared client for callers that must inspect each redirect before sending another request.
pub fn shared_http_client_without_redirects() -> Result<&'static reqwest::Client, HttpClientError> {
    Ok(&shared_clients()?.1)
}

/// How the shared clients verify certificates.
///
/// Builds the clients on the first call, like [`shared_http_client`], so it
/// warns about the same variables once. If the build failed, the settings
/// hold what the variables configured, without the bundled roots.
pub fn shared_tls_settings() -> TlsSettings {
    shared().tls.clone()
}

fn shared_clients() -> Result<&'static (reqwest::Client, reqwest::Client), HttpClientError> {
    shared().clients.as_ref().map_err(Clone::clone)
}

fn shared() -> &'static SharedClients {
    static SHARED: OnceLock<SharedClients> = OnceLock::new();
    SHARED.get_or_init(build_clients)
}

fn build_clients() -> SharedClients {
    crate::ensure_tls_provider();

    let mut tls = TlsSettings {
        extra_roots: extra_certs_from_env(),
        system_roots: None,
        danger_accept_invalid_certs: is_env_truthy(env_vars::VP_INSECURE_TLS),
    };
    if tls.danger_accept_invalid_certs {
        output::warn(
            "VP_INSECURE_TLS is set — TLS certificate verification is disabled. \
             Do not use this in production.",
        );
    }

    #[cfg(target_os = "android")]
    let clients = build_clients_android(&mut tls);
    #[cfg(not(target_os = "android"))]
    let clients = match build_pair(tls.extra_roots.clone(), tls.danger_accept_invalid_certs) {
        Ok(clients) => Ok(clients),
        Err(err) => retry_with_bundled_roots(&mut tls, &err),
    };
    SharedClients { clients, tls }
}

/// Extra root certs named by `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS`.
/// An unreadable or unparsable bundle warns and is skipped.
fn extra_certs_from_env() -> Vec<reqwest::Certificate> {
    let mut extra_certs = Vec::new();
    for var in [env_vars::SSL_CERT_FILE, env_vars::NODE_EXTRA_CA_CERTS] {
        let Some(value) = std::env::var_os(var) else { continue };
        if value.is_empty() || os_str_is_blank(&value) {
            continue;
        }
        let path = Path::new(&value);
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(err) => {
                output::warn(&vt_str::format!(
                    "failed to read CA bundle from {var}={}: {err}",
                    path.display()
                ));
                continue;
            }
        };
        match reqwest::Certificate::from_pem_bundle(&bytes) {
            Ok(certs) if certs.is_empty() => {
                output::warn(&vt_str::format!(
                    "no PEM certificate blocks found in {var}={}",
                    path.display()
                ));
            }
            Ok(certs) => {
                tracing::debug!("added {} extra root certs from {var}", certs.len());
                extra_certs.extend(certs);
            }
            Err(err) => {
                output::warn(&vt_str::format!(
                    "failed to parse CA bundle from {var}={}: {err}",
                    path.display()
                ));
            }
        }
    }
    extra_certs
}

#[cfg(not(target_os = "android"))]
fn build_pair(
    extra_certs: Vec<reqwest::Certificate>,
    insecure: bool,
) -> Result<(reqwest::Client, reqwest::Client), reqwest::Error> {
    let default = build_with(extra_certs.clone(), insecure, true)?;
    let without_redirects = build_with(extra_certs, insecure, false)?;
    Ok((default, without_redirects))
}

#[cfg(target_os = "android")]
fn build_clients_android(
    tls: &mut TlsSettings,
) -> Result<(reqwest::Client, reqwest::Client), HttpClientError> {
    if tls.danger_accept_invalid_certs {
        // Verification is off, so the clients need no roots.
        tls.system_roots = Some(Vec::new());
        return build_pair_android(Vec::new(), true)
            .map_err(|err| HttpClientError { cause: format_error_chain(&err).into() });
    }

    let system_roots = android_system_root_certs();
    tls.system_roots = Some(system_roots.clone());
    if system_roots.is_empty() && tls.extra_roots.is_empty() {
        let bundled: Vec<reqwest::Certificate> = bundled_root_certs().collect();
        let clients = build_pair_android(bundled.clone(), false)
            .map_err(|err| HttpClientError { cause: format_error_chain(&err).into() })?;
        if let Some(cause) = empty_trust_store_override() {
            return Err(HttpClientError { cause });
        }
        tracing::debug!(
            "system CA store is empty; using the bundled Mozilla root certificates for TLS \
             verification"
        );
        tls.extra_roots = bundled;
        return Ok(clients);
    }

    let mut roots = system_roots;
    roots.extend(tls.extra_roots.iter().cloned());
    build_pair_android(roots, false)
        .map_err(|err| HttpClientError { cause: format_error_chain(&err).into() })
}

#[cfg(target_os = "android")]
fn build_pair_android(
    roots: Vec<reqwest::Certificate>,
    insecure: bool,
) -> Result<(reqwest::Client, reqwest::Client), reqwest::Error> {
    let default = build_with_android_roots(roots.clone(), insecure, true)?;
    let without_redirects = build_with_android_roots(roots, insecure, false)?;
    Ok((default, without_redirects))
}

/// Load root certificates from the Android filesystem for rustls.
///
/// When `SSL_CERT_FILE` or a non-empty `SSL_CERT_DIR` entry is set,
/// `rustls-native-certs` reads only those locations (matching Linux and
/// OpenSSL). Otherwise it probes standard paths (including Termux's CA bundle)
/// and also reads Android's system CA directory
/// (`/apex/com.android.conscrypt/cacerts` on Android 14+, falling back to
/// `/system/etc/security/cacerts`).
#[cfg(target_os = "android")]
fn android_system_root_certs() -> Vec<reqwest::Certificate> {
    const SYSTEM_CA_DIRS: &[&str] =
        &["/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts"];

    let mut native = rustls_native_certs::load_native_certs();
    if empty_trust_store_override().is_none() {
        for dir in SYSTEM_CA_DIRS {
            let dir = Path::new(dir);
            if dir.is_dir() {
                let system = rustls_native_certs::load_certs_from_paths(None, Some(dir));
                native.certs.extend(system.certs);
                native.errors.extend(system.errors);
                break;
            }
        }
    }

    for err in &native.errors {
        tracing::debug!(?err, "error loading Android CA certificate");
    }

    // Filter out system certificates that rustls rejects so a single invalid
    // entry in the system store does not fail client construction, matching
    // `rustls-platform-verifier`'s behavior on Linux.
    let mut store = rustls::RootCertStore::empty();
    let mut seen = std::collections::BTreeSet::new();
    let mut roots = Vec::with_capacity(native.certs.len());
    let mut ignored = 0usize;
    for cert in native.certs {
        if !seen.insert(cert.as_ref().to_vec()) {
            continue;
        }
        if store.add(cert.clone()).is_ok() {
            if let Ok(reqwest_cert) = reqwest::Certificate::from_der(cert.as_ref()) {
                roots.push(reqwest_cert);
            }
        } else {
            ignored += 1;
        }
    }
    if ignored > 0 {
        tracing::debug!(ignored, "ignored invalid Android CA root certificates");
    }
    roots
}

#[cfg(target_os = "android")]
fn build_with_android_roots(
    roots: Vec<reqwest::Certificate>,
    insecure: bool,
    follow_redirects: bool,
) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(user_agent(USER_AGENT_VERSION.get().copied()).as_str());
    if insecure {
        builder = builder.tls_danger_accept_invalid_certs(true);
    } else {
        builder = builder.tls_certs_only(roots);
    }
    if !follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    #[cfg(feature = "test-utils")]
    {
        builder = builder.pool_max_idle_per_host(0);
    }
    builder.build()
}

#[cfg(all(test, target_os = "android"))]
fn build_with(
    extra_certs: Vec<reqwest::Certificate>,
    insecure: bool,
    follow_redirects: bool,
) -> Result<reqwest::Client, reqwest::Error> {
    if insecure {
        return build_with_android_roots(Vec::new(), true, follow_redirects);
    }
    let mut roots = android_system_root_certs();
    roots.extend(extra_certs);
    build_with_android_roots(roots, false, follow_redirects)
}

#[cfg(not(target_os = "android"))]
fn build_with(
    extra_certs: Vec<reqwest::Certificate>,
    insecure: bool,
    follow_redirects: bool,
) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(user_agent(USER_AGENT_VERSION.get().copied()).as_str());
    if !extra_certs.is_empty() {
        builder = builder.tls_certs_merge(extra_certs);
    }
    if insecure {
        builder = builder.tls_danger_accept_invalid_certs(true);
    }
    if !follow_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    // Each `#[tokio::test]` runs on its own runtime, but this client is shared by
    // the whole test binary. An idle connection belongs to the runtime that opened
    // it, and httpmock reuses server ports across tests, so another test can send
    // on it just as that runtime shuts down. The request then fails with "runtime
    // dropped the dispatch task" after the server has counted it, and the retry
    // counts it again.
    #[cfg(feature = "test-utils")]
    {
        builder = builder.pool_max_idle_per_host(0);
    }
    builder.build()
}

/// Retry the build with the Mozilla root store compiled into vp merged in.
///
/// The retry succeeds exactly when the first build failed only because the
/// trust store is empty: rustls-platform-verifier accepts an empty system
/// store once extra roots are present. Any other failure (malformed proxy, bad
/// `SSL_CERT_FILE`) is still present on the retry, so the original error is
/// reported.
///
/// If `SSL_CERT_FILE` or `SSL_CERT_DIR` replaced the system store, the empty
/// store is the user's selection. vp then reports the variable and does not
/// trust roots that the user left out.
///
/// On success, adds the bundled roots to `tls`.
#[cfg(all(unix, not(target_vendor = "apple"), not(target_os = "android")))]
fn retry_with_bundled_roots(
    tls: &mut TlsSettings,
    err: &reqwest::Error,
) -> Result<(reqwest::Client, reqwest::Client), HttpClientError> {
    let mut extra_roots = tls.extra_roots.clone();
    extra_roots.extend(bundled_root_certs());
    let Ok(clients) = build_pair(extra_roots.clone(), tls.danger_accept_invalid_certs) else {
        return Err(HttpClientError { cause: format_error_chain(err).into() });
    };
    if let Some(cause) = empty_trust_store_override() {
        return Err(HttpClientError { cause });
    }
    tracing::debug!(
        "system CA store is empty; using the bundled Mozilla root certificates for TLS \
         verification"
    );
    tls.extra_roots = extra_roots;
    Ok(clients)
}

/// Windows (SChannel) and Apple targets (Security.framework) verify each
/// chain during the handshake, so an empty store cannot fail the build. The
/// bundled roots stay out of these binaries.
#[cfg(not(all(unix, not(target_vendor = "apple"))))]
fn retry_with_bundled_roots(
    _tls: &mut TlsSettings,
    err: &reqwest::Error,
) -> Result<(reqwest::Client, reqwest::Client), HttpClientError> {
    Err(HttpClientError { cause: format_error_chain(err).into() })
}

#[cfg(all(unix, not(target_vendor = "apple")))]
fn bundled_root_certs() -> impl Iterator<Item = reqwest::Certificate> {
    webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|der| reqwest::Certificate::from_der(der.as_ref()).ok())
}

/// The error for a trust store that is empty because `SSL_CERT_FILE` or
/// `SSL_CERT_DIR` replaced the system store, or `None` if neither did.
///
/// Uses the rules of rustls-native-certs: any `SSL_CERT_FILE` value, an empty
/// one included, and an `SSL_CERT_DIR` with a non-empty entry make it read
/// only those paths.
#[cfg(all(unix, not(target_vendor = "apple")))]
fn empty_trust_store_override() -> Option<Str> {
    let file = std::env::var_os(env_vars::SSL_CERT_FILE)
        .map(|value| vt_str::format!("{}={value:?}", env_vars::SSL_CERT_FILE));
    let dir = std::env::var_os(env_vars::SSL_CERT_DIR)
        .filter(|value| std::env::split_paths(value).any(|path| !path.as_os_str().is_empty()))
        .map(|value| vt_str::format!("{}={value:?}", env_vars::SSL_CERT_DIR));
    Some(match (file, dir) {
        (Some(file), Some(dir)) => vt_str::format!(
            "{file} and {dir} replace the system CA store, but no CA certificates were loaded \
             from them"
        ),
        (Some(var), None) | (None, Some(var)) => vt_str::format!(
            "{var} replaces the system CA store, but no CA certificates were loaded from it"
        ),
        (None, None) => return None,
    })
}

/// Returns `true` only for clearly affirmative env-var values
/// (`1`, `true`, `yes`, `on`, case-insensitive).
///
/// Avoids the footgun where `VP_INSECURE_TLS=0` or `VP_INSECURE_TLS=false`
/// is interpreted as "the variable is set, so feature on" — users naturally
/// expect those values to *disable* the flag.
fn is_env_truthy(var: &str) -> bool {
    let Some(value) = std::env::var_os(var) else { return false };
    let Some(s) = value.to_str() else { return false };
    let trimmed = s.trim();
    ["1", "true", "yes", "on"].iter().any(|v| trimmed.eq_ignore_ascii_case(v))
}

fn os_str_is_blank(value: &OsStr) -> bool {
    value.to_str().is_some_and(|s| s.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use super::*;

    #[test]
    fn redacts_url_credentials() {
        assert_eq!(
            RedactedUrl::new("https://user:secret@mirror.example/node/index.json").to_string(),
            "https://***@mirror.example/node/index.json"
        );
        assert_eq!(
            RedactedUrl::new("https://token@mirror.example/node").to_string(),
            "https://***@mirror.example/node"
        );
        assert_eq!(
            RedactedUrl::new("https://mirror.example/node").to_string(),
            "https://mirror.example/node"
        );
    }

    /// Valid PEM, invalid DER: `from_pem_bundle` accepts it, `build` rejects
    /// it. Portable way into the build-failure branch, unlike an empty trust
    /// store.
    const PEM_WITH_INVALID_DER: &[u8] =
        b"-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n";

    /// Writes the invalid-DER fixture, points `SSL_CERT_FILE` at it around
    /// `f`, and cleans up. Callers must hold the `serial(env)` lock.
    fn with_invalid_ssl_cert_file<T>(tag: &str, f: impl FnOnce() -> T) -> T {
        let bundle = std::env::temp_dir()
            .join(vt_str::format!("vp-invalid-ca-{tag}-{}.pem", std::process::id()).as_str());
        std::fs::write(&bundle, PEM_WITH_INVALID_DER).expect("write CA bundle fixture");
        // SAFETY: env access in this module's tests is serialized.
        unsafe {
            std::env::set_var(env_vars::SSL_CERT_FILE, &bundle);
        }
        let result = f();
        unsafe {
            std::env::remove_var(env_vars::SSL_CERT_FILE);
        }
        let _ = std::fs::remove_file(&bundle);
        result
    }

    /// Callers already treat "no HTTP client" as a handled outcome, but a panic
    /// never reaches them: `[profile.release]` sets `panic = "abort"`, so this
    /// is a SIGABRT, not a recoverable unwind. Reported in the wild as
    /// "No CA certificates were loaded from the system" in an image with no CA
    /// bundle. Unwinds here only because the `test` profile unwinds.
    #[test]
    #[serial_test::serial(env)]
    fn client_build_failure_reaches_the_caller_instead_of_panicking() {
        // Discard the value: only *how* the failure is reported is under test.
        let outcome = with_invalid_ssl_cert_file("panic", || {
            std::panic::catch_unwind(|| {
                let _ = shared_http_client();
            })
        });

        assert!(
            outcome.is_ok(),
            "building the shared HTTP client failed and panicked; a build failure has to be \
             returned to the caller so it can be reported or handled"
        );
    }

    /// The fallback passes every bundled root to rustls-platform-verifier,
    /// which adds extra roots strictly: one root that rustls rejects disables
    /// the whole fallback. A root that fails the DER conversion would silently
    /// shrink the trust store.
    #[cfg(all(unix, not(target_vendor = "apple")))]
    #[test]
    fn bundled_roots_are_all_valid_trust_anchors() {
        let total = webpki_root_certs::TLS_SERVER_ROOT_CERTS.len();
        assert!(total > 0);
        assert_eq!(bundled_root_certs().count(), total);
        let mut store = rustls::RootCertStore::empty();
        for root in webpki_root_certs::TLS_SERVER_ROOT_CERTS {
            store.add(root.clone()).expect("bundled root is a valid trust anchor");
        }
        assert_eq!(store.len(), total);
    }

    /// The bundled-roots retry must not paper over failures the bundle cannot
    /// fix: a bad `SSL_CERT_FILE` poisons the retry as well, and the original
    /// error surfaces. Exercises `build_clients` directly because
    /// `shared_http_client` caches its first outcome process-wide.
    #[cfg(all(unix, not(target_vendor = "apple")))]
    #[test]
    #[serial_test::serial(env)]
    fn bundled_roots_fallback_does_not_mask_other_build_failures() {
        let result = with_invalid_ssl_cert_file("fallback", || build_clients().clients);

        assert!(
            result.is_err(),
            "a bad extra CA bundle has to fail the build even with the bundled-roots retry in \
             place"
        );
    }

    /// `SSL_CERT_FILE` and `SSL_CERT_DIR` replace the system store on non-Apple
    /// Unix targets. An override that supplies no certificates must fail the
    /// build and name the variable, not fall back to the bundled roots. macOS
    /// and Windows keep the system store, so the build succeeds there.
    #[test]
    #[serial_test::serial(env)]
    fn empty_ca_override_fails_the_build_where_it_replaces_the_system_store() {
        let dir = tempfile::tempdir().expect("temp dir");
        let missing_file = dir.path().join("missing.pem");
        for (var, value) in [
            (env_vars::SSL_CERT_FILE, missing_file.as_os_str()),
            (env_vars::SSL_CERT_DIR, dir.path().as_os_str()),
        ] {
            let result = temp_env::with_vars(
                [env_vars::SSL_CERT_FILE, env_vars::SSL_CERT_DIR, env_vars::NODE_EXTRA_CA_CERTS]
                    .map(|name| (name, (name == var).then_some(value))),
                || build_clients().clients,
            );
            match result {
                Err(err) if cfg!(all(unix, not(target_vendor = "apple"))) => {
                    let message = err.to_string();
                    assert!(message.contains(var), "{message}");
                    assert!(message.contains("replaces the system CA store"), "{message}");
                }
                Err(err) => panic!("{var} must not replace the system store here: {err}"),
                Ok(_) if cfg!(all(unix, not(target_vendor = "apple"))) => {
                    panic!("an empty {var} override must fail the build");
                }
                Ok(_) => {}
            }
        }
    }

    #[test]
    fn user_agent_names_vp_and_its_version() {
        assert_eq!(user_agent(Some("1.5.1")), "vp/1.5.1");
        assert_eq!(user_agent(None), "vp");
    }

    /// Regression for #3422: `mirrors.aliyun.com` returns 403 to requests
    /// without a `User-Agent`. Both shared clients must send one.
    ///
    /// The client build reads `SSL_CERT_FILE`/`SSL_CERT_DIR`, so the test takes
    /// the `serial(env)` lock: without it, a test that temporarily points those
    /// variables at an empty CA store can leak them into this build and fail it
    /// with "No CA certificates were loaded from the system" (#3768).
    #[tokio::test]
    #[serial_test::serial(env)]
    async fn clients_send_a_user_agent() {
        use std::io::{Read, Write};

        // `build_with` skips the provider setup in `build_clients`.
        crate::ensure_tls_provider();
        let expected = user_agent(USER_AGENT_VERSION.get().copied());
        for follow_redirects in [true, false] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
            let addr = listener.local_addr().expect("local addr");
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0_u8; 4096];
                let len = stream.read(&mut buf).expect("read request");
                stream
                    .write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n")
                    .expect("write response");
                buf[..len].to_vec()
            });
            let client = build_with(Vec::new(), false, follow_redirects).expect("build client");
            client
                .get(vt_str::format!("http://{addr}/").as_str())
                .send()
                .await
                .expect("send request");
            let request = server.join().expect("server thread");
            let request = std::str::from_utf8(&request).expect("UTF-8 request");
            // HTTP field names are case-insensitive; field values are not.
            let actual = request.lines().skip(1).find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("user-agent").then(|| value.trim())
            });
            assert_eq!(actual, Some(expected.as_str()), "{request}");
        }
    }

    /// Certificate parameters valid from yesterday to tomorrow. macOS rejects
    /// server certificates that are valid for more than 825 days, so neither
    /// rcgen's default validity nor a checked-in chain without an expiry date
    /// works there.
    #[cfg(not(target_os = "windows"))]
    fn short_lived_cert_params(common_name: &str) -> rcgen::CertificateParams {
        let epoch = rcgen::date_time_ymd(1970, 1, 1);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock is after the Unix epoch");
        let day = Duration::from_hours(24);
        let mut params = rcgen::CertificateParams::default();
        params.not_before = epoch + now.saturating_sub(day);
        params.not_after = epoch + (now + day);
        params.distinguished_name = rcgen::DistinguishedName::new();
        params.distinguished_name.push(rcgen::DnType::CommonName, common_name);
        params
    }

    /// A self-signed CA for local TLS servers.
    #[cfg(not(target_os = "windows"))]
    fn test_ca(
        common_name: &str,
        alg: &'static rcgen::SignatureAlgorithm,
    ) -> rcgen::CertifiedIssuer<'static, rcgen::KeyPair> {
        use rcgen::{BasicConstraints, IsCa, KeyPair, KeyUsagePurpose};

        let mut params = short_lived_cert_params(common_name);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let key = KeyPair::generate_for(alg).expect("CA key");
        rcgen::CertifiedIssuer::self_signed(params, key).expect("CA certificate")
    }

    /// The certificate as a PEM bundle, the format of `SSL_CERT_FILE` and
    /// `NODE_EXTRA_CA_CERTS`.
    #[cfg(not(target_os = "windows"))]
    fn pem_bundle(der: &[u8]) -> Vec<u8> {
        let base64: Vec<u8> = base64_simd::STANDARD.encode_type(der);
        let mut pem = b"-----BEGIN CERTIFICATE-----\n".to_vec();
        for line in base64.chunks(64) {
            pem.extend_from_slice(line);
            pem.push(b'\n');
        }
        pem.extend_from_slice(b"-----END CERTIFICATE-----\n");
        pem
    }

    /// Serves one HTTPS request on `127.0.0.1` with a leaf certificate that
    /// `ca` signs, and returns the URL. The thread ends after one connection.
    #[cfg(not(target_os = "windows"))]
    fn serve_https_once(
        ca: &rcgen::CertifiedIssuer<'_, rcgen::KeyPair>,
        leaf_alg: &'static rcgen::SignatureAlgorithm,
    ) -> (Str, std::thread::JoinHandle<()>) {
        use std::{
            io::{Read, Write},
            net::{IpAddr, Ipv4Addr},
            sync::Arc,
        };

        use rcgen::{ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, SanType};

        let mut leaf_params = short_lived_cert_params("localhost");
        leaf_params.subject_alt_names = vec![SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST))];
        leaf_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        let leaf_key = KeyPair::generate_for(leaf_alg).expect("leaf key");
        let leaf = leaf_params.signed_by(&leaf_key, ca).expect("leaf certificate");

        // The server names its provider, so it can sign with a P-521 key
        // whichever provider the client installed.
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("protocol versions")
        .with_no_client_auth()
        .with_single_cert(vec![leaf.der().clone()], leaf_key.into())
        .expect("server config");

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let conn = rustls::ServerConnection::new(Arc::new(config)).expect("server connection");
            let mut tls = rustls::StreamOwned::new(conn, stream);
            let mut buf = [0_u8; 4096];
            // A rejected handshake ends this read with an error. The client
            // reports it, so the server only stops.
            if tls.read(&mut buf).is_ok() {
                let _ = tls.write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n");
                tls.conn.send_close_notify();
                let _ = tls.flush();
            }
        });
        (vt_str::format!("https://{addr}/"), server)
    }

    /// Builds the shared clients as a real run does, with `var` set to
    /// `bundle` and the other CA variables removed.
    #[cfg(not(target_os = "windows"))]
    fn build_trusting(var: &str, bundle: &std::path::Path) -> SharedClients {
        temp_env::with_vars(
            [env_vars::SSL_CERT_FILE, env_vars::SSL_CERT_DIR, env_vars::NODE_EXTRA_CA_CERTS]
                .map(|name| (name, (name == var).then_some(bundle.as_os_str()))),
            build_clients,
        )
    }

    /// Regression for #2792: TLS-intercepting proxies such as Cloudflare WARP
    /// Gateway present chains with ECDSA P-521 keys. The ring provider cannot
    /// verify P-521 or SHA-512 ECDSA signatures, so every request failed.
    ///
    /// The P-521 leaf covers the handshake signature, which rustls verifies on
    /// every platform. The P-256 leaf covers the chain signature made by the
    /// P-521 CA: rustls verifies it on Linux, and macOS hands the chain to
    /// Security.framework.
    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    async fn client_accepts_ecdsa_p521_chain() {
        // `build_with` skips the provider setup in `build_clients`.
        crate::ensure_tls_provider();

        let ca = test_ca("vp test root", &rcgen::PKCS_ECDSA_P521_SHA512);
        let ca_cert = reqwest::Certificate::from_der(ca.der()).expect("CA as extra root");

        for (leaf_key_type, leaf_alg) in
            [("P-521", &rcgen::PKCS_ECDSA_P521_SHA512), ("P-256", &rcgen::PKCS_ECDSA_P256_SHA256)]
        {
            let (url, server) = serve_https_once(&ca, leaf_alg);
            let client = build_with(vec![ca_cert.clone()], false, true).expect("build client");
            if let Err(err) = client.get(url.as_str()).send().await {
                panic!(
                    "request to a server with a {leaf_key_type} leaf under a P-521 CA failed: {}",
                    format_error_chain(&err)
                );
            }
            server.join().expect("server thread");
        }
    }

    /// `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` each make the shared clients
    /// trust a CA. On Linux, `SSL_CERT_FILE` replaces the system store, and
    /// the CA it names stays trusted.
    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    #[serial_test::serial(env)]
    async fn ca_variables_add_a_trust_anchor() {
        let ca = test_ca("vp test extra root", &rcgen::PKCS_ECDSA_P256_SHA256);
        let dir = tempfile::tempdir().expect("temp dir");
        let bundle = dir.path().join("ca.pem");
        std::fs::write(&bundle, pem_bundle(ca.der())).expect("write CA bundle");

        for var in [env_vars::SSL_CERT_FILE, env_vars::NODE_EXTRA_CA_CERTS] {
            let (client, _) = build_trusting(var, &bundle).clients.expect("build clients");
            let (url, server) = serve_https_once(&ca, &rcgen::PKCS_ECDSA_P256_SHA256);
            if let Err(err) = client.get(url.as_str()).send().await {
                panic!("{var} did not make its CA a trust anchor: {}", format_error_chain(&err));
            }
            server.join().expect("server thread");
        }
    }

    /// A certificate from a CA outside the trust store fails the request,
    /// even when the clients trust an extra CA.
    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    #[serial_test::serial(env)]
    async fn certificate_from_an_untrusted_ca_is_rejected() {
        let trusted = test_ca("vp test trusted root", &rcgen::PKCS_ECDSA_P256_SHA256);
        let untrusted = test_ca("vp test untrusted root", &rcgen::PKCS_ECDSA_P256_SHA256);
        let dir = tempfile::tempdir().expect("temp dir");
        let bundle = dir.path().join("ca.pem");
        std::fs::write(&bundle, pem_bundle(trusted.der())).expect("write CA bundle");

        let (client, _) =
            build_trusting(env_vars::NODE_EXTRA_CA_CERTS, &bundle).clients.expect("build clients");
        let (url, server) = serve_https_once(&untrusted, &rcgen::PKCS_ECDSA_P256_SHA256);
        let err = client
            .get(url.as_str())
            .send()
            .await
            .expect_err("a certificate from an untrusted CA must fail the request");
        let message = format_error_chain(&err);
        assert!(message.contains("certificate"), "{message}");
        server.join().expect("server thread");
    }

    /// A client that vp builds elsewhere from the TLS settings, as `vp run`
    /// builds its remote cache client, trusts the CA that each variable names.
    #[cfg(not(target_os = "windows"))]
    #[tokio::test]
    #[serial_test::serial(env)]
    async fn tls_settings_carry_the_ca_variables() {
        let ca = test_ca("vp test extra root", &rcgen::PKCS_ECDSA_P256_SHA256);
        let dir = tempfile::tempdir().expect("temp dir");
        let bundle = dir.path().join("ca.pem");
        std::fs::write(&bundle, pem_bundle(ca.der())).expect("write CA bundle");

        for var in [env_vars::SSL_CERT_FILE, env_vars::NODE_EXTRA_CA_CERTS] {
            let tls = build_trusting(var, &bundle).tls;
            assert!(!tls.danger_accept_invalid_certs);
            #[cfg(target_os = "android")]
            let client = {
                let mut roots = tls.system_roots.expect("Android loads the system roots");
                roots.extend(tls.extra_roots);
                reqwest::Client::builder().tls_certs_only(roots).build().expect("build client")
            };
            #[cfg(not(target_os = "android"))]
            let client = {
                assert!(tls.system_roots.is_none());
                reqwest::Client::builder()
                    .tls_certs_merge(tls.extra_roots)
                    .build()
                    .expect("build client")
            };
            let (url, server) = serve_https_once(&ca, &rcgen::PKCS_ECDSA_P256_SHA256);
            if let Err(err) = client.get(url.as_str()).send().await {
                panic!("the TLS settings left out the CA of {var}: {}", format_error_chain(&err));
            }
            server.join().expect("server thread");
        }
    }

    #[cfg(target_os = "android")]
    #[tokio::test]
    #[serial_test::serial(env)]
    async fn android_default_client_loads_system_roots_and_rejects_untrusted_ca() {
        let (system_roots, client) = temp_env::with_vars(
            [
                (env_vars::SSL_CERT_FILE, None::<&str>),
                (env_vars::SSL_CERT_DIR, None),
                (env_vars::NODE_EXTRA_CA_CERTS, None),
                (env_vars::VP_INSECURE_TLS, None),
            ],
            || {
                let roots = android_system_root_certs();
                let (client, _) = build_clients().clients.expect("build clients");
                (roots, client)
            },
        );
        assert!(
            !system_roots.is_empty(),
            "expected Android or Termux CA roots to be loaded from the filesystem"
        );

        let untrusted = test_ca("vp android untrusted root", &rcgen::PKCS_ECDSA_P256_SHA256);
        let (url, server) = serve_https_once(&untrusted, &rcgen::PKCS_ECDSA_P256_SHA256);
        let err = client
            .get(url.as_str())
            .send()
            .await
            .expect_err("a certificate from an untrusted CA must fail the request");
        let message = format_error_chain(&err);
        assert!(message.contains("certificate"), "{message}");
        server.join().expect("server thread");
    }

    #[test]
    #[serial_test::serial(env)]
    fn tls_settings_follow_vp_insecure_tls() {
        for (value, insecure) in [(Some("1"), true), (Some("0"), false), (None, false)] {
            let shared = temp_env::with_vars([(env_vars::VP_INSECURE_TLS, value)], build_clients);
            assert_eq!(
                shared.tls.danger_accept_invalid_certs, insecure,
                "VP_INSECURE_TLS={value:?}"
            );
        }
    }

    #[test]
    fn error_reports_the_cause_and_a_remedy() {
        let cause = "builder error: proxy scheme is not supported";
        let message = HttpClientError { cause: cause.into() }.to_string();
        assert!(message.contains(cause), "{message}");
        assert!(message.contains("HTTPS_PROXY"), "{message}");
        assert!(message.contains(env_vars::NODE_EXTRA_CA_CERTS), "{message}");
    }

    #[test]
    #[serial_test::serial(env)]
    fn download_timeout_defaults_to_ten_minutes() {
        // SAFETY: tests are run serially within this module for env vars.
        unsafe {
            std::env::remove_var(env_vars::VP_DOWNLOAD_TIMEOUT);
        }
        assert_eq!(download_timeout(), DEFAULT_DOWNLOAD_TIMEOUT);
        assert_eq!(download_timeout(), Duration::from_mins(10));
        // The download budget must stay more forgiving than the shared
        // per-request default, or slow tarball downloads keep timing out.
        assert!(DEFAULT_DOWNLOAD_TIMEOUT > REQUEST_TIMEOUT);
    }

    #[test]
    #[serial_test::serial(env)]
    fn download_timeout_honors_override_and_rejects_invalid_values() {
        // SAFETY: tests are run serially within this module for env vars.
        unsafe {
            std::env::set_var(env_vars::VP_DOWNLOAD_TIMEOUT, "1800");
        }
        assert_eq!(download_timeout(), Duration::from_mins(30));
        unsafe {
            std::env::set_var(env_vars::VP_DOWNLOAD_TIMEOUT, " 120 ");
        }
        assert_eq!(download_timeout(), Duration::from_secs(120));
        // Boundary: the maximum itself is accepted...
        unsafe {
            std::env::set_var(env_vars::VP_DOWNLOAD_TIMEOUT, "86400");
        }
        assert_eq!(download_timeout(), MAX_DOWNLOAD_TIMEOUT);
        // ...anything beyond it is not. Regression for extreme parseable
        // values (u64::MAX) overflowing the request-deadline computation
        // (`Instant + Duration` panics; the release profile aborts), which
        // crashed every download instead of falling back with a warning.
        for invalid in ["0", "-1", "abc", "1.5", "", "  ", "86401", "18446744073709551615"] {
            unsafe {
                std::env::set_var(env_vars::VP_DOWNLOAD_TIMEOUT, invalid);
            }
            assert_eq!(
                download_timeout(),
                DEFAULT_DOWNLOAD_TIMEOUT,
                "should fall back to the default: {invalid:?}"
            );
        }
        unsafe {
            std::env::remove_var(env_vars::VP_DOWNLOAD_TIMEOUT);
        }
    }

    #[test]
    fn os_str_is_blank_matches_whitespace_only() {
        assert!(os_str_is_blank(&OsString::from("")));
        assert!(os_str_is_blank(&OsString::from("   ")));
        assert!(os_str_is_blank(&OsString::from("\t\n")));
        assert!(!os_str_is_blank(&OsString::from("/etc/ssl/cert.pem")));
    }

    #[test]
    #[serial_test::serial(env)]
    fn is_env_truthy_accepts_only_affirmative_values() {
        // Use unique var names per case to avoid test-ordering interference
        // when std::env is process-global.
        for affirmative in ["1", "true", "TRUE", "True", "yes", "Yes", "on", "ON", " 1 "] {
            // SAFETY: tests are run serially within this module for env vars.
            unsafe {
                std::env::set_var("VP_TEST_TRUTHY_VALUE", affirmative);
            }
            assert!(is_env_truthy("VP_TEST_TRUTHY_VALUE"), "should be truthy: {affirmative:?}");
        }
        for negative in ["0", "false", "FALSE", "no", "off", "", "  "] {
            unsafe {
                std::env::set_var("VP_TEST_TRUTHY_VALUE", negative);
            }
            assert!(!is_env_truthy("VP_TEST_TRUTHY_VALUE"), "should be falsy: {negative:?}");
        }
        unsafe {
            std::env::remove_var("VP_TEST_TRUTHY_VALUE");
        }
        assert!(!is_env_truthy("VP_TEST_TRUTHY_VALUE"));
    }
}
