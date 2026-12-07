#!/bin/sh
set -eu

: "${VP_HOME:?Set VP_HOME to the isolated test installation}"
: "${VP_NODE_VERSION:?Set VP_NODE_VERSION to an exact Node.js version}"

# The published installer resolves the latest LTS independently of VP_NODE_VERSION.
# Pin its release index as well as the runtime used by subsequent commands.
# Archives and checksums still come from the real Node.js distribution server.
# Vite+ reuses the index only for its mirror, recorded as a SHA-256 of the URL without trailing slashes.
mirror=${VP_NODE_DIST_MIRROR:-https://nodejs.org/dist}
while [ "${mirror%/}" != "$mirror" ]; do mirror=${mirror%/}; done
if command -v sha256sum >/dev/null 2>&1; then
  fingerprint=$(printf %s "$mirror" | sha256sum | cut -d ' ' -f 1)
else
  fingerprint=$(printf %s "$mirror" | shasum -a 256 | cut -d ' ' -f 1)
fi
mkdir -p "$VP_HOME/js_runtime/node"
printf '{"expires_at":%s,"source_fingerprint":"sha256.%s","versions":[{"version":"v%s","lts":"Krypton"}]}\n' \
  "$(( $(date +%s) + 86400 ))" "$fingerprint" "$VP_NODE_VERSION" \
  > "$VP_HOME/js_runtime/node/index_cache.json"
