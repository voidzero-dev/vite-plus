#!/bin/sh
# Like Corepack with an empty cache, this needs the network to run Yarn.
if [ "$COREPACK_ENABLE_NETWORK" = 0 ]; then
  echo "Network access disabled by the environment" >&2
  exit 1
fi
echo yarn >>corepack-downloads
echo 1.22.22
