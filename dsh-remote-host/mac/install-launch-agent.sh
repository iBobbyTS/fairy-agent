#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/../integrations/dsh/mac/install-launch-agent.sh" "$@"
