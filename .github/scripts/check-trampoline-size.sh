#!/usr/bin/env bash
set -euo pipefail

# Vite+ copies the release executable once per Windows shim.
shim="$1"
limit_kib=20
bytes=$(wc -c < "$shim")
if (( bytes > limit_kib * 1024 )); then
  echo "::error::$shim is $bytes bytes and exceeds the $limit_kib KiB limit."
  exit 1
fi
echo "$shim is $bytes bytes (limit $limit_kib KiB)."
