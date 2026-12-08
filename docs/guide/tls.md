# TLS and CA Certificates

`vp` verifies HTTPS certificates against the trust store of the operating system. This page describes where each platform finds trusted certificates and how to add a corporate CA.

These rules apply to the HTTPS requests that `vp` sends itself: Node.js and package manager downloads, package registry requests, [remote cache](/guide/remote-caching) requests, and `vp upgrade`. Tools that run on Node.js, such as npm, pnpm, and Vite, follow the [Node.js settings](https://nodejs.org/api/cli.html#node_extra_ca_certsfile) instead.

## Platforms

| Platform | Verification       | Trusted certificates                                                       |
| -------- | ------------------ | -------------------------------------------------------------------------- |
| Windows  | SChannel           | Windows certificate stores                                                 |
| macOS    | Security.framework | System roots and the Keychain, with their trust settings                   |
| Linux    | rustls             | CA files of the distribution, such as `/etc/ssl/certs/ca-certificates.crt` |

On Windows and macOS, `vp` trusts an enterprise CA that is installed in the system store without extra configuration.

## Add a CA certificate

Set `NODE_EXTRA_CA_CERTS` to a PEM file. On every platform, `vp` trusts the certificates in the file together with the system store:

```bash
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
```

Node.js also adds these certificates to its own default CA list, but this variable does not make Node.js trust the system store. To trust system CAs in addition to the bundled roots of Node.js, use [`--use-system-ca`](https://nodejs.org/api/cli.html#--use-system-ca) or set `NODE_USE_SYSTEM_CA=1`. With the default settings, a CA that is installed only in the macOS Keychain or the Windows certificate store can work for `vp` and fail in a tool that runs on Node.js.

`SSL_CERT_FILE` also names a PEM file, but its effect depends on the platform:

- **Windows and macOS**: `vp` trusts the certificates in the file together with the system store.
- **Linux**: `SSL_CERT_FILE` and `SSL_CERT_DIR` replace the system store, as in OpenSSL and curl. `vp` trusts only the certificates from these locations and from `NODE_EXTRA_CA_CERTS`.

On Linux, if `SSL_CERT_FILE` or `SSL_CERT_DIR` supplies no certificates, for example because the file does not exist, `vp` trusts only the certificates from `NODE_EXTRA_CA_CERTS`. If that variable supplies none either, `vp` cannot create its HTTPS client, and each request fails with an error that names `SSL_CERT_FILE` or `SSL_CERT_DIR`. Commands that download files or query a registry then fail. When a [remote cache](/guide/remote-caching) request fails, `vp run` runs the task locally.

On every platform, `vp` prints a warning and skips the file when it cannot read or parse the file that `SSL_CERT_FILE` or `NODE_EXTRA_CA_CERTS` names.

## Images without CA certificates

Some minimal Linux images, such as `debian:bookworm-slim` and `node:24-bookworm-slim`, do not include the `ca-certificates` package. When `vp` finds no CA certificates on Linux, it uses a snapshot of the Mozilla root certificates that is built into `vp`. This list can differ from the list in Node.js, so `vp` and tools that run on Node.js can accept different certificate chains. Windows and macOS builds do not include these certificates, because the system store is always available there.

`vp` does not use the built-in certificates in these cases:

- The system store contains at least one certificate.
- `SSL_CERT_FILE` or `SSL_CERT_DIR` is set.
- `NODE_EXTRA_CA_CERTS` supplies a certificate. `vp` then trusts only that certificate.

To use the trust store of the distribution instead, install the `ca-certificates` package.

## Rejected certificates

`vp` does not retry a rejected certificate with other trusted certificates. To diagnose a TLS problem, set `VP_LOG=vp_shared=debug`. `vp` then logs these messages when it creates its HTTPS client:

- `added <count> extra root certs from <variable>`, for `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` when they supply certificates.
- `system CA store is empty; using the bundled Mozilla root certificates for TLS verification`, when `vp` uses the built-in certificates.

`VP_INSECURE_TLS=1` disables certificate verification. Use it only to diagnose a problem, never in production.
