#!/bin/sh
set -eu
if ! command -v python3 >/dev/null; then
  if [ "${1:-}" != bootstrap ] || ! command -v apt-get >/dev/null; then
    echo "Python 3 is required. Use bootstrap on a fresh Debian guest." >&2
    exit 1
  fi
  test "$(id -u)" = 0
  apt-get update
  apt-get install -y --no-install-recommends python3
fi
exec python3 -B "$(dirname "$0")/guest.py" "$@"
