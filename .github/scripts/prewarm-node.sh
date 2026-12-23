#!/usr/bin/env bash
# Install the managed Node.js runtimes that the snapshot cases select.
#
# Usage: prewarm-node.sh <vp>            all selectors, four at a time
#        prewarm-node.sh <vp> <selector> one selector
set -euo pipefail

vp_bin="$1"

prewarm_node() {
  local version="$1" output status=0
  local TIMEFORMAT="Node.js ${version}: %3R seconds elapsed"
  printf 'Preparing Node.js %s\n' "$version"
  # Print each log in one piece, because the installs run at the same time.
  output="$({ time VP_NODE_VERSION="$version" "$vp_bin" node --version; } 2>&1)" || status="$?"
  printf '\n%s\n' "$output"
  return "$status"
}

if [ "$#" -gt 1 ]; then
  prewarm_node "$2"
  exit
fi

# Fill the shared version index first: the other aliases and ranges read it.
prewarm_node lts

# Development, CI, and the installer all use the .node-version pin.
# `vp` locks each version, so two selectors can resolve to the same one.
{
  printf '%s\n' "$(< .node-version)" latest
  cat crates/vp_cli_snapshots/tests/cli_snapshots/node-versions.txt
} | xargs -P 4 -n 1 bash "$0" "$vp_bin"
