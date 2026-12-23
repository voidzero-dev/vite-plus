#!/usr/bin/env bash
# Install the Fish and Zsh packages of Ubuntu 24.04 without the apt indexes.
#
# `apt-get update` downloads 37 MB from azure.archive.ubuntu.com, and that
# mirror can drop below 100 kB/s for CI runners. These four files are 8.6 MB.
# They belong to the frozen release pocket, so their URLs and checksums stay
# valid. Linux keeps Fish 3.7; macOS covers Fish 4 through Homebrew.
set -euo pipefail

packages=(
  pool/universe/f/fish/fish_3.7.0-1_amd64.deb
  pool/universe/f/fish/fish-common_3.7.0-1_all.deb
  pool/main/z/zsh/zsh_5.9-6ubuntu2_amd64.deb
  pool/main/z/zsh/zsh-common_5.9-6ubuntu2_all.deb
)
checksums='da21699b9750e8d90b7306192267e72900c1d51c1849b4fa1a680363a8d50cde  fish_3.7.0-1_amd64.deb
38fdb2f1a820e65b93d6ef99063e8d070998eb70c34e2ddacf35294ddbf935a4  fish-common_3.7.0-1_all.deb
bd5cc8dd3a01a6db38c0a815d75202c356a9c7f378674ba7bed9bc86dcba8af0  zsh_5.9-6ubuntu2_amd64.deb
56d160585b417af0cc04d7372f74a3b734609d7cc43ef8ea6e92bfdfc27f77c3  zsh-common_5.9-6ubuntu2_all.deb'
mirrors=(
  https://archive.ubuntu.com/ubuntu
  http://security.ubuntu.com/ubuntu
  https://mirrors.edge.kernel.org/ubuntu
)

download_dir="$(mktemp -d)"
trap 'rm -rf "$download_dir"' EXIT
cd "$download_dir"

download() {
  local mirror="$1" speed_limit="$2" speed_time="$3"
  curl --fail --fail-early --silent --show-error --location \
    --parallel --parallel-immediate --remote-name-all \
    --connect-timeout 5 --speed-limit "$speed_limit" --speed-time "$speed_time" \
    "${packages[@]/#/$mirror/}" &&
    sha256sum --check --strict <<< "$checksums"
}

download_from_any_mirror() {
  local mirror
  for mirror in "${mirrors[@]}"; do
    if download "$mirror" "$@"; then
      return
    fi
    echo "::warning::Could not download the snapshot shells from $mirror"
  done
  return 1
}

# The limits apply to each of the four transfers. Leave a mirror when one of them
# stays below 60 kB/s for 5 seconds. If no mirror is faster, accept a slow one.
download_from_any_mirror 60000 5 || download_from_any_mirror 1000 30

# Fish needs these three packages only for `man` and `--help` pages. dpkg still
# checks every other dependency.
sudo dpkg --install --ignore-depends=bsdextrautils,groff-base,man-db ./*.deb
