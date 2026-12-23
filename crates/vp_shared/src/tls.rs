/// Ensure a TLS crypto provider is installed (no-op on Windows which uses native-tls).
///
/// The provider is aws-lc-rs. ring cannot verify ECDSA P-521 keys or SHA-512
/// ECDSA signatures, which TLS-intercepting proxies such as Cloudflare WARP
/// Gateway use.
#[cfg(not(target_os = "windows"))]
pub fn ensure_tls_provider() {
    static INIT: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    INIT.get_or_init(|| {
        // Err means a provider is already installed, which is fine
        let _ = crypto_provider().install_default();
    });
}

#[cfg(target_os = "windows")]
pub fn ensure_tls_provider() {}

#[cfg(not(target_os = "windows"))]
fn crypto_provider() -> rustls::crypto::CryptoProvider {
    use rustls::crypto::aws_lc_rs::{default_provider, kx_group};

    rustls::crypto::CryptoProvider {
        // Same groups as ring. The aws-lc-rs default also lists X25519MLKEM768;
        // registry.npmjs.org and nodejs.org then reply with a HelloRetryRequest,
        // which costs a round trip and a 1.4 KB ClientHello per new connection.
        kx_groups: vec![kx_group::X25519, kx_group::SECP256R1, kx_group::SECP384R1],
        ..default_provider()
    }
}

#[cfg(all(test, not(target_os = "windows")))]
mod tests {
    use rustls::NamedGroup;

    use super::crypto_provider;

    /// Guards the pinned list: `default_provider()` alone would add
    /// X25519MLKEM768 and change the handshake with every server.
    #[test]
    fn key_exchange_groups_match_ring() {
        let groups: Vec<_> = crypto_provider().kx_groups.iter().map(|group| group.name()).collect();
        assert_eq!(groups, [NamedGroup::X25519, NamedGroup::secp256r1, NamedGroup::secp384r1]);
    }
}
