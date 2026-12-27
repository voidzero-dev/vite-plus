#!/bin/sh
[ "$COREPACK_ENABLE_AUTO_PIN" = 0 ] || echo '{"packageManager":"yarn@4.19.0"}' >package.json
echo 4.19.0
