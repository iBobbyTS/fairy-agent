#!/bin/sh
# Run as root in a disposable Linux test VM with Docker, ext4 and loop support.
set -eu

if [ "$#" -ne 1 ] || [ "$(id -u)" -ne 0 ]; then
  echo 'usage (disposable Linux test VM only): sudo sh workspace-slot.sh LOCAL_NODE_IMAGE_ID' >&2
  exit 64
fi
image=${1#sha256:}
case "$image" in ''|*[!0-9a-f]*) exit 64 ;; esac
case "${#image}" in 12|64) ;; *) exit 64 ;; esac
config=$(docker image inspect --format '{{.Id}} {{json (index .Config "Volumes")}}' "$1")
case "$config" in
  'sha256:'*' null'|'sha256:'*' {}') image_id=${config%% *} ;;
  *) echo 'Expected one local Node image without declared volumes.' >&2; exit 65 ;;
esac
case "${image_id#sha256:}" in *[!0-9a-f]*) exit 65 ;; esac
[ "${#image_id}" -eq 71 ] || exit 65

uid=61124
if getent passwd "$uid" >/dev/null || ps -eo uid= | awk -v uid="$uid" '$1 == uid { found = 1 } END { exit !found }'; then
  echo "Test UID $uid is already in use." >&2
  exit 65
fi
dir=$(mktemp -d /tmp/chat-executor-slot.XXXXXXXX)
slot=$dir/slot
disk=$dir/workspace.ext4
container="$(basename "$dir")"
mounted=0
attempted=0
owned_containers() {
  docker ps -aq --no-trunc --filter "name=^/$container$" \
    --filter "label=org.ibobby.agent.chat.executor.slot-probe=$container"
}
cleanup() {
  status=$?
  trap - EXIT
  if [ "$attempted" -ne 0 ]; then
    if ! live=$(owned_containers); then
      echo "Probe workspace retained at $slot because Docker could not confirm cleanup." >&2
      exit 1
    fi
    if [ -n "$live" ]; then
      docker rm -f "$live" >/dev/null || true
      if ! live=$(owned_containers) || [ -n "$live" ]; then
        echo "Probe workspace retained at $slot because a task could still hold it." >&2
        exit 1
      fi
    fi
  fi
  if [ "$mounted" -ne 0 ] && ! umount "$slot"; then
    echo "Probe mount retained for inspection at $slot." >&2
    exit 1
  fi
  if [ -f "$disk" ]; then unlink "$disk" || status=1; fi
  if [ -d "$slot" ]; then rmdir "$slot" || status=1; fi
  rmdir "$dir" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir "$slot"
dd if=/dev/zero of="$disk" bs=1048576 count=64 conv=fsync status=none
mkfs.ext4 -q -F -m 0 -N 256 -E lazy_itable_init=0,lazy_journal_init=0 "$disk"
mount -t ext4 -o loop,nodev,nosuid "$disk" "$slot"
mounted=1
[ "$(findmnt -n -o FSTYPE --mountpoint "$slot")" = ext4 ]
install -d -m 0700 -o "$uid" -g "$uid" "$slot/work" "$slot/out"

run() {
  attempted=1
  timeout -k 3s 20s docker run --rm --interactive --pull=never \
    --name "$container" --label "org.ibobby.agent.chat.executor.slot-probe=$container" \
    --user "$uid:$uid" --network none --ipc private --read-only --cap-drop ALL \
    --security-opt no-new-privileges=true --memory 128m --memory-swap 128m \
    --pids-limit 16 --log-driver none \
    --mount "type=bind,src=$slot/work,dst=/work" \
    --mount "type=bind,src=$slot/out,dst=/out" --entrypoint node "$image_id" -
}

run <<'PROBE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.equal(fs.statSync('/work').dev, fs.statSync('/out').dev);
assert.notEqual(fs.statSync('/work').dev, fs.statSync('/').dev);
assert.throws(() => fs.statSync('/workspace.ext4'), {code: 'ENOENT'});

fs.writeFileSync('/work/retained.txt', 'previous task');
const block = Buffer.alloc(1024 * 1024, 1);
let written = 0;
let hitByteLimit = false;
for (let step = 0; step < 65; step++) {
  try {
    fs.appendFileSync(step % 2 === 0 ? '/work/fill' : '/out/fill', block);
    written += block.length;
  } catch (error) {
    assert.equal(error.code, 'ENOSPC');
    hitByteLimit = true;
    break;
  }
}
assert.ok(hitByteLimit && written > 32 * block.length);
fs.unlinkSync('/work/fill');
fs.unlinkSync('/out/fill');

let files = 0;
let hitInodeLimit = false;
for (let step = 0; step < 512; step++) {
  try {
    fs.writeFileSync(`/work/probe-${step}`, '', {flag: 'wx'});
    files++;
  } catch (error) {
    assert.equal(error.code, 'ENOSPC');
    hitInodeLimit = true;
    break;
  }
}
assert.ok(hitInodeLimit && files > 0);
assert.equal(fs.statfsSync('/work').ffree, 0);
assert.ok(fs.statfsSync('/work').bavail > 0);
for (let step = 0; step < files; step++) fs.unlinkSync(`/work/probe-${step}`);
console.log(JSON.stringify({ hitByteLimit, written, hitInodeLimit, files }));
PROBE

run <<'PROBE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.equal(fs.readFileSync('/work/retained.txt', 'utf8'), 'previous task');
console.log('Workspace retained after removal of the first task container.');
PROBE
