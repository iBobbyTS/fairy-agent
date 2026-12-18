#!/bin/bash
# Local-only executor. Invoke after building dsh-base, before starting consumers.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
workspace=${FAIRY_WORKSPACE:-$(cd "$here/../.." && pwd -P)}
src=$workspace/chat/services/chat/executor
dk() { docker --context colima-fairy "$@"; }
usage() { echo "usage: executor.sh up CHAT_RELEASE [chat|ambient|both] | down | status" >&2; exit 64; }

action=${1:-}
target=${3:-both}
case "$action" in
  up)
    [[ $# -ge 2 && $# -le 3 && $2 =~ ^[0-9a-f]{24}$ ]] || usage
    case "$target" in chat|ambient|both) ;; *) usage ;; esac ;;
  status|down) [ $# = 1 ] || usage ;;
  *) usage ;;
esac

# Never build on a remote or implicitly selected daemon. The VM rechecks its identity.
[[ $(docker context inspect colima-fairy --format '{{.Endpoints.docker.Host}}') = "unix://$HOME/.colima/fairy/docker.sock" ]] || exit 1
[[ $(dk info --format '{{.Name}}') = colima-fairy ]] || exit 1
node= task=
if [ "$action" = up ]; then
  node=$(dk image inspect --format '{{.Id}}' "fairy-local/dsh-base:$2")
  arch=$(dk version --format '{{.Server.Arch}}')
  case "$arch" in arm64|amd64) ;; *) echo "Unsupported executor architecture: $arch" >&2; exit 1 ;; esac
  # Use the canonical pinned task Dockerfile. Only the build may need network access.
  tag=fairy-local/chat-executor-task:$2
  if [ -z "$(dk image ls --quiet "$tag")" ]; then
    dk build --platform "linux/$arch" -t "$tag" "$src/task"
  fi
  task=$(dk image inspect --format '{{.Id}}' "$tag")
fi

# Stream only the selected broker sources. No checkout, credentials or host directory
# is mounted into the broker or the tasks. Elevation is confined to the fairy VM.
python3 -I -B - "$here" "$src" "$action" "$target" "$node" "$task" <<'PY' |
import sys
from pathlib import Path

here, src, action, target, node, task = sys.argv[1:]
print((Path(here) / "executor_vm.py").read_text())
sources = {}
probe = ""
if action == "up":
    for name in ("broker", "document-relay", "docker-backend", "scheduler", "storage"):
        path = Path(src) / (name + ".mjs")
        sources[path.name] = path.read_text()
    probe = (Path(src) / "probe/container.sh").read_text()
print("main(*" + repr((action, target, node, task, sources, probe)) + ")")
PY
  colima ssh --profile fairy -- sudo -n /usr/bin/python3 -I -B -
