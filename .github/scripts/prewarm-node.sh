#!/usr/bin/env bash
# Install the managed Node.js runtimes that the snapshot cases select.
#
# Usage: prewarm-node.sh <vp> <vp-home>
#
# The runtimes go to <vp-home>/js_runtime. Give this script a VP_HOME of its own:
# it can then run in the background while the job installs the global CLI.
set -euo pipefail

prewarm_node() {
  local version="$1" output status=0
  local TIMEFORMAT="Node.js ${version}: %3R seconds elapsed"
  printf 'Preparing Node.js %s\n' "$version"
  # Print each log in one piece, because the installs run at the same time.
  output="$({ time VP_NODE_VERSION="$version" "$PREWARM_VP" node --version; } 2>&1)" || status="$?"
  printf '\n%s\n' "$output"
  return "$status"
}

# xargs starts this script again for each selector.
if [ "$#" -eq 1 ]; then
  prewarm_node "$1"
  exit
fi

export VP_HOME="$2"
export PREWARM_VP="$VP_HOME/${1##*/}"
mkdir -p "$VP_HOME"
cp "$1" "$PREWARM_VP"
# Without this marker beside it, `vp` first installs itself into VP_HOME.
touch "$VP_HOME/.vp-setup-complete"

# Fill the shared version index first: the other aliases and ranges read it.
prewarm_node lts

# Development, CI, and the installer all use the .node-version pin.
# `vp` locks each version, so two selectors can resolve to the same one.
{
  printf '%s\n' "$(< .node-version)" latest
  cat crates/vp_cli_snapshots/tests/cli_snapshots/node-versions.txt
} | xargs -P 4 -n 1 bash "$0"
