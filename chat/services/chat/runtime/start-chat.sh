#!/bin/sh
set -eu
exec node "$(dirname "$0")/../dist/host/main.mjs" "$@"
