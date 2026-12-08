# TLS and CA Certificates

`vp` verifies HTTPS certificates against the trust store of the operating system. This page describes where each platform finds trusted certificates and how to add a corporate CA.

These rules apply to the HTTPS requests that `vp` sends itself: Node.js and package manager downloads, package registry requests, and `vp upgrade`. Tools that run on Node.js, such as npm, pnpm, and Vite, follow the [Node.js settings](https://nodejs.org/api/cli.html#node_extra_ca_certsfile) instead.

## Platforms

| Platform | Verification       | Trusted certificates                                                       |
| -------- | ------------------ | -------------------------------------------------------------------------- |
| Windows  | SChannel           | Windows certificate stores                                                 |
| macOS    | Security.framework | System roots and the Keychain, with their trust settings                   |
| Linux    | rustls             | CA files of the distribution, such as `/etc/ssl/certs/ca-certificates.crt` |

On Windows and macOS, `vp` trusts an enterprise CA that is installed in the system store without extra configuration.

## Add a CA certificate

Set `NODE_EXTRA_CA_CERTS` to a PEM file. On every platform, `vp` trusts the certificates in the file together with the system store, as Node.js does:

```bash
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
```

`SSL_CERT_FILE` also names a PEM file, but its effect depends on the platform:

- **Windows and macOS**: `vp` trusts the certificates in the file together with the system store.
- **Linux**: `SSL_CERT_FILE` and `SSL_CERT_DIR` replace the system store, as in OpenSSL and curl. `vp` trusts only the certificates from these locations and from `NODE_EXTRA_CA_CERTS`.

On Linux, if `SSL_CERT_FILE` or `SSL_CERT_DIR` supplies no certificates, for example because the file does not exist, `vp` stops with an error that names the variable.

## Images without CA certificates

Some minimal Linux images, such as `debian:bookworm-slim` and `node:24-bookworm-slim`, do not include the `ca-certificates` package. When `vp` finds no CA certificates on Linux, it uses the Mozilla root certificates that are built into `vp`, the same list that Node.js includes. Windows and macOS builds do not include these certificates, because the system store is always available there.

`vp` does not use the built-in certificates in these cases:

- The system store contains at least one certificate.
- `SSL_CERT_FILE` or `SSL_CERT_DIR` is set.
- `NODE_EXTRA_CA_CERTS` supplies a certificate. `vp` then trusts only that certificate.

To use the trust store of the distribution instead, install the `ca-certificates` package.

## Rejected certificates

`vp` does not retry a rejected certificate with other trusted certificates. To diagnose a TLS problem, set `VP_LOG=vp_shared=debug`: `vp` then logs the CA files that it loaded and whether it used the built-in certificates. `VP_INSECURE_TLS=1` disables certificate verification. Use it only to diagnose a problem, never in production.

[Remote cache](/guide/remote-caching) requests use the system trust store and do not read `NODE_EXTRA_CA_CERTS`. On Linux, they read `SSL_CERT_FILE` and `SSL_CERT_DIR` like other requests, and they have no built-in fallback.
