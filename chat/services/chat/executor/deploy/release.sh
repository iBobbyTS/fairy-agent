#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: release.sh guest-bootstrap|guest-apply SSH_HOST BUNDLE" >&2
  echo "       release.sh nas-upload SSH_HOST BUNDLE" >&2
  echo "       release.sh nas-apply SSH_HOST BUNDLE NAS_PROJECT_DIR" >&2
  echo "       release.sh guest-rollback SSH_HOST" >&2
  echo "       release.sh nas-rollback SSH_HOST NAS_PROJECT_DIR" >&2
  exit 64
}

[[ $# -ge 2 ]] || usage
action=$1
host=$2
case "$host" in ''|-*|*[!a-zA-Z0-9_.@:-]*) usage ;; esac
case "$action" in
  guest-bootstrap|guest-apply|nas-upload) [[ $# = 3 ]] || usage; bundle=$3;;
  nas-apply) [[ $# = 4 ]] || usage; bundle=$3; project=$4;;
  guest-rollback) [[ $# = 2 ]] || usage;;
  nas-rollback) [[ $# = 3 ]] || usage; project=$3;;
  *) usage;;
esac
if [[ "$action" == nas-apply || "$action" == nas-rollback ]]; then
  case "$project" in /*) ;; *) usage;; esac
  case "$project" in *[!a-zA-Z0-9_@./-]*) usage;; esac
fi

script_dir=$(cd "$(dirname "$0")" && pwd -P)
ssh_options=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8)
if [[ -n ${CHAT_EXEC_SSH_CONFIG:-} ]]; then ssh_options=(-F "$CHAT_EXEC_SSH_CONFIG" "${ssh_options[@]}"); fi
remote() { ssh "${ssh_options[@]}" "$host" "$@"; }
if [[ "$action" == nas-upload ]]; then
  images=$(python3 -B "$script_dir/build_nas.py" check "$bundle")
  image_identity() {
    remote "sudo -n /usr/local/bin/docker image inspect '$1'" |
      python3 -B "$script_dir/build_nas.py" image-identity
  }
  while read -r reference image_id; do
    existing=$(remote "sudo -n /usr/local/bin/docker image ls --format '{{.ID}}' --filter 'reference=$reference'")
    if [[ -n "$existing" && "$(image_identity "$reference")" != "linux/amd64 $image_id" ]]; then
      echo "The existing NAS tag $reference has a different image ID. Choose a new release name." >&2
      exit 65
    fi
  done <<< "$images"
  remote 'sudo -n /usr/local/bin/docker image load' < "$bundle/images.tar.gz"
  while read -r reference image_id; do
    actual=$(image_identity "$reference")
    if [[ "$actual" != "linux/amd64 $image_id" ]]; then
      echo "NAS image $reference does not match the verified linux/amd64 release." >&2
      exit 65
    fi
  done <<< "$images"
  exit 0
fi
stage=$(remote 'umask 077; mktemp -d /tmp/chat-executor-release.XXXXXXXX')
case "$stage" in /tmp/chat-executor-release.*) ;; *) exit 75;; esac
case "${stage##*.}" in ''|*[!a-zA-Z0-9]*) exit 75;; esac
cleanup() {
  remote "python3 -B -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' '$stage'" >/dev/null ||
    echo "Release staging cleanup failed on $host ($stage)." >&2
}
trap cleanup EXIT
remote "umask 077; mkdir '$stage/deploy' '$stage/bundle'"
tar -cf - -C "$script_dir" common.py backup.py guest.py guest.sh nas.py nas.sh vmm-pool.defaults.json chat-executor.service \
  chat-executor-slots.service chat-executor-docker.service chat-executor-documents.service |
  remote "tar -xf - -C '$stage/deploy'"
if [[ "${bundle:-}" ]]; then
  [[ -d "$bundle" ]] || usage
  tar --exclude='./images.tar.gz' -cf - -C "$bundle" . | remote "tar -xf - -C '$stage/bundle'"
fi

case "$action" in
  guest-bootstrap|guest-apply)
    remote "sudo -n sh '$stage/deploy/guest.sh' '${action#guest-}' '$stage/bundle'";;
  nas-apply)
    remote "sudo -n sh '$stage/deploy/nas.sh' apply '$project' '$stage/bundle'";;
  guest-rollback)
    remote "sudo -n sh '$stage/deploy/guest.sh' rollback";;
  nas-rollback)
    remote "sudo -n sh '$stage/deploy/nas.sh' rollback '$project'";;
esac
