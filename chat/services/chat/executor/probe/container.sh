#!/bin/sh
# Invoke as "sh -s -- IMAGE_ID UID CPU [--sudo]" with this file on stdin.
# IMAGE_ID must be a local, trusted Node image without declared volumes.
set -eu

usage() {
  echo 'usage: container.sh IMAGE_ID UID CPU [--sudo]' >&2
  exit 64
}

[ "$#" -ge 3 ] && [ "$#" -le 4 ] || usage
image=${1#sha256:}
uid=$2
cpu=$3
case "$image" in ''|*[!0-9a-f]*) usage ;; esac
case "${#image}" in 12|64) ;; *) usage ;; esac
case "$uid" in 61[0-9][0-9][0-9]) ;; *) usage ;; esac
case "$cpu" in ''|*[!0-9]*) usage ;; esac
case "${4:-}" in ''|--sudo) ;; *) usage ;; esac
use_sudo=${4:-}

docker_cli() {
  if [ "$use_sudo" = --sudo ]; then
    sudo -n /usr/local/bin/docker "$@"
  else
    docker "$@"
  fi
}

image_config=$(docker_cli image inspect --format '{{.Id}} {{json (index .Config "Volumes")}}' "$1")
case "$image_config" in
  'sha256:'*' null'|'sha256:'*' {}') image_id=${image_config%% *} ;;
  *) echo 'Expected exactly one local Node image without declared volumes.' >&2; exit 65 ;;
esac
case "${image_id#sha256:}" in *[!0-9a-f]*) exit 65 ;; esac
[ "${#image_id}" -eq 71 ] || exit 65

docker_cli run --rm --interactive --pull=never --restart=no \
  --label org.ibobby.agent.chat.executor.probe=true \
  --user "$uid:$uid" --network none --ipc private --read-only --workdir / \
  --cap-drop ALL --security-opt no-new-privileges=true --log-driver none \
  --memory 128m --memory-swap 128m --cpuset-cpus "$cpu" \
  --ulimit nproc=16:16 --ulimit core=0:0 \
  --tmpfs "/tmp:rw,noexec,nosuid,nodev,size=16m,uid=$uid,gid=$uid,mode=0700" \
  --env NODE_OPTIONS= --entrypoint node "$image_id" - "$uid" "$cpu" <<'PROBE'
'use strict';
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EINVAL', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

function mountEntry(line) {
  const [prefix, suffix] = line.split(' - ');
  const [, , , root, destination, options] = prefix.split(' ');
  const [type, , superOptions] = suffix.split(' ');
  return { root, destination, options: options.split(','), type, superOptions: superOptions.split(',') };
}

const mounts = read('/proc/self/mountinfo').split('\n').map(mountEntry);
const cgroups = read('/proc/self/cgroup').split('\n').map(line => {
  const [, controllers, directory] = line.split(':');
  return { controllers: controllers.split(','), directory };
});

function cgroupMount(controller) {
  return mounts.find(mount => controller === ''
    ? mount.type === 'cgroup2'
    : mount.type === 'cgroup' && mount.superOptions.includes(controller));
}

function control(controller, filename) {
  const mount = cgroupMount(controller);
  const entry = cgroups.find(group => group.controllers.includes(controller));
  if (!mount || !entry) return null;
  const relative = path.posix.relative(mount.root, entry.directory);
  // A private cgroup namespace reports "/" for the exposed mount root.
  if (entry.directory === '/') return read(path.posix.join(mount.destination, filename));
  if (relative === '..' || relative.startsWith('../')) return null;
  return read(path.posix.join(mount.destination, relative, filename));
}

function check(ok, observed) {
  return { ok: Boolean(ok), observed };
}

const uid = Number(process.argv[2]);
const cpu = process.argv[3];
const status = Object.fromEntries(read('/proc/self/status').split('\n').map(line => {
  const delimiter = line.indexOf(':');
  return [line.slice(0, delimiter), line.slice(delimiter + 1).trim()];
}));

const checks = {};
const apparmor = read('/proc/self/attr/apparmor/current') ?? read('/proc/self/attr/current');
// Early Linux kernels support the prctl but omit the proc status field.
const noNewPrivileges = status.NoNewPrivs ??
  spawnSync('/usr/bin/setpriv', ['--dump'], { encoding: 'utf8', timeout: 1000 })
    .stdout?.match(/^no_new_privs:\s+([01])$/m)?.[1] ?? null;
const capabilities = Object.fromEntries(
  ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(key => [key, status[key] ?? null]),
);
const requiredCapsEmpty = Object.entries(capabilities).every(([key, value]) =>
  (key === 'CapAmb' && value === null) || /^0+$/.test(value ?? ''),
);
const rootMount = mounts.find(mount => mount.destination === '/');
const tmpMount = mounts.find(mount => mount.destination === '/tmp');
const tmp = fs.statfsSync('/tmp');
const tmpBytes = tmp.bsize * tmp.blocks;
const tmpOptions = [...(tmpMount?.options ?? []), ...(tmpMount?.superOptions ?? [])];
const interfaces = Object.keys(os.networkInterfaces());
const ipv4Routes = read('/proc/net/route')?.split('\n').slice(1).filter(Boolean) ?? null;
const controlPaths = ['/data', '/volume1', '/run/chat-sandbox/python.sock', '/var/run/docker.sock'];
const presentPaths = controlPaths.filter(file => fs.existsSync(file));
const memoryBytes = 128 * 1024 * 1024;
const tmpExpectedBytes = 16 * 1024 * 1024;
const isV2 = Boolean(cgroupMount(''));
const memory = isV2 ? control('', 'memory.max') : control('memory', 'memory.limit_in_bytes');
const swap = isV2 ? control('', 'memory.swap.max') : control('memory', 'memory.memsw.limit_in_bytes');
const noActiveSwap = read('/proc/swaps')?.split('\n').length === 1;
const swapCapped = isV2 ? swap === '0' : Number(swap) === memoryBytes;

checks.uid = check(process.getuid() === uid && process.getgid() === uid &&
  process.getgroups().every(group => group === uid),
  { uid: process.getuid(), gid: process.getgid(), groups: process.getgroups() });
checks.apparmor = check(!!apparmor && apparmor.endsWith(' (enforce)'), apparmor);
checks.seccomp = check(status.Seccomp === '2', status.Seccomp ?? null);
checks.capabilities = check(requiredCapsEmpty, capabilities);
checks.noNewPrivileges = check(noNewPrivileges === '1', noNewPrivileges);
checks.cpuAffinity = check(status.Cpus_allowed_list === cpu, status.Cpus_allowed_list ?? null);
checks.memory = check(Number(memory) === memoryBytes, memory);
checks.swap = check(swapCapped || (swap === null && noActiveSwap), { limit: swap, noActiveSwap });
checks.network = check(interfaces.length === 1 && interfaces[0] === 'lo' && ipv4Routes?.length === 0,
  { interfaces, ipv4RouteCount: ipv4Routes?.length ?? null });
checks.mounts = check(rootMount?.options.includes('ro') && presentPaths.length === 0,
  { type: rootMount?.type ?? null, readOnly: rootMount?.options.includes('ro') ?? false, presentPaths });
checks.tmpfs = check(tmpMount?.type === 'tmpfs' && tmpBytes === tmpExpectedBytes &&
  ['nosuid', 'nodev', 'noexec'].every(option => tmpOptions.includes(option)),
  { type: tmpMount?.type ?? null, bytes: tmpBytes, options: tmpOptions });

async function processLimit() {
  // Sleep workers take no CPU. The fixed cap applies even when the kernel ignores nproc.
  const attempts = 20;
  const children = [];
  try {
    for (let index = 0; index < attempts; index++) {
      const child = spawn('/bin/sleep', ['3'], { stdio: 'ignore' });
      const started = new Promise(resolve => {
        child.once('spawn', () => resolve('started'));
        child.once('error', error => resolve(error.code));
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      children.push({ child, started, closed });
    }
    const outcomes = await Promise.all(children.map(child => child.started));
    const started = outcomes.filter(value => value === 'started').length;
    const limited = outcomes.filter(value => value === 'EAGAIN').length;
    const limit = read('/proc/self/limits')?.split('\n').find(line => line.startsWith('Max processes'));
    // All failures must be EAGAIN, under a positive lower bound and the expected hard cap.
    return check(started > 0 && started < 16 && started + limited === attempts &&
      /^Max processes\s+16\s+16\s/.test(limit ?? ''), {
      attempts, started, limited, rlimit: limit ?? null, pidsController: Boolean(isV2
        ? control('', 'pids.max') : cgroupMount('pids')),
    });
  } finally {
    for (const { child } of children) {
      if (child.pid) child.kill('SIGTERM');
    }
    await Promise.all(children.map(child => child.closed));
  }
}

async function main() {
  checks.processLimit = await processLimit();
  const containerChecksPass = Object.values(checks).every(result => result.ok);
  console.log(JSON.stringify({ kernel: os.release(), cgroupVersion: isV2 ? 2 : 1,
    containerChecksPass, checks }, null, 2));
  process.exitCode = containerChecksPass ? 0 : 2;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
PROBE
