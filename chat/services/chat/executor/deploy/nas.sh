#!/bin/sh
set -eu
exec python3 -u -B "$(dirname "$0")/nas.py" "$@"
