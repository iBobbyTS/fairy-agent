#!/bin/sh
set -eu
umask 077
app_dir="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$app_dir/src/main.mjs" "$@"
