#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
project=/volume1/docker/fairy-model-management
action=${1:-}
ssh_args=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8)
if [[ -n ${FAIRY_NAS_SSH_CONFIG:-} ]]; then ssh_args+=(-F "$FAIRY_NAS_SSH_CONFIG"); fi
if [[ -n ${FAIRY_NAS_SSH_PORT:-} ]]; then ssh_args+=(-p "$FAIRY_NAS_SSH_PORT"); fi
nas() { ssh "${ssh_args[@]}" "$host" "$@"; }

case "$action" in
  build)
    # Check the whole monorepo, but keep the Docker context component-local.
    status=$(git -C "$root" status --porcelain)
    [[ $# == 2 && ! -e "$2" && -z "$status" ]] ||
      { echo 'Build from a clean commit into a new directory.' >&2; exit 64; }
    sha=$(git -C "$root" rev-parse HEAD)
    release="models-${sha:0:12}"
    bundle=$2
    mkdir -m 700 -p "$bundle"
    docker buildx build --platform linux/amd64 --provenance=false \
      --label "org.opencontainers.image.revision=$sha" -t "fairy/model-management:$release" \
      --output "type=docker,dest=$bundle/model-management.tar" "$root"
    python3 - "$bundle/model-management.tar" > "$bundle/image-id" <<'PY'
import hashlib, json, sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    image, = json.load(archive.extractfile("manifest.json"))
    config = archive.extractfile(image["Config"]).read()
details = json.loads(config)
if (details["os"], details["architecture"]) != ("linux", "amd64"):
    raise SystemExit("Incorrect NAS image platform.")
print("sha256:" + hashlib.sha256(config).hexdigest())
PY
    gzip "$bundle/model-management.tar"
    cp "$root/compose.yaml" "$bundle/compose.yaml"
    printf '%s\n' "$release" > "$bundle/release"
    (cd "$bundle" && shasum -a 256 compose.yaml image-id release model-management.tar.gz > SHA256SUMS)
    ;;
  nas-apply)
    [[ $# == 3 && "$2" =~ ^[A-Za-z0-9_.@-]+$ && "$2" != -* ]] || exit 64
    bundle=$3
    (cd "$bundle" && shasum -a 256 -c SHA256SUMS)
    release=$(cat "$bundle/release")
    image_id=$(cat "$bundle/image-id")
    [[ "$release" =~ ^models-[a-f0-9]{12}$ && "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 64
    ;;
  codex-login | codex-login-local)
    if [[ "$action" == codex-login-local ]]; then
      [[ $# == 1 || ( $# == 2 && "$2" == --force ) ]] || exit 64
      force=${2:-}
      container=$(docker --context colima-fairy ps -q \
        --filter label=com.docker.compose.project=fairy-model-management \
        --filter label=com.docker.compose.service=model-management)
      [[ "$container" =~ ^[a-f0-9]{12,64}$ ]] || { echo 'Expected one running local model manager.' >&2; exit 65; }
      target() { docker --context colima-fairy exec -i "$container" "$@"; }
    else
      [[ ( $# == 2 || ( $# == 3 && "$3" == --force ) ) && "$2" =~ ^[A-Za-z0-9_.@-]+$ && "$2" != -* ]] || exit 64
      host=$2
      force=${3:-}
      compose="sudo -n sh -ec 'export MODEL_RELEASE=\$(cat $project/release);
        exec /usr/local/bin/docker compose --project-directory $project --env-file $project/.env \
          -f $project/compose.yaml exec -T model-management \"\$@\"' sh"
      target() {
        local arg cmd=$compose
        for arg in "$@"; do
          [[ "$arg" != *"'"* ]] || return 64
          cmd+=" '$arg'"
        done
        nas "$cmd"
      }
    fi
    status() {
      local result rc=0
      result=$(target node /app/node_modules/dsh-codex/lib/bin.js status --json </dev/null) || rc=$?
      case "$rc:$result" in
        0:*'"signed-in"'*) echo 'Codex signed in.' ;;
        1:*'"signed-out"'*) return 1 ;;
        *) echo 'Cannot verify Codex status in Model Management.' >&2; return 65 ;;
      esac
    }
    if status; then
      [[ "$force" == --force ]] || exit 0
    else
      rc=$?
      [[ $rc == 1 ]] || exit "$rc"
    fi
    umask 077
    tmp="$root/.agent-work/tmp/codex-login-$(date +%Y%m%d-%H%M)"
    mkdir -p "$tmp"
    home=$(mktemp -d "$tmp/profile.XXXXXXXX")
    trap 'rm -rf -- "${home:?}"' EXIT
    export DSH_HOME=$home
    cli="$root/node_modules/dsh-codex/lib/bin.js"
    echo 'Complete Codex sign-in in the browser on this computer.' >&2
    # login opens the browser and also prints the OAuth URL. Do not capture it in deployment logs.
    node "$cli" login >/dev/null 2>&1 || { echo 'Codex login failed.' >&2; exit 1; }
    node "$cli" status --json >/dev/null
    # Keep credential bytes off the command line. Parse the entire transfer before taking the
    # same file lock used by the running manager. The remote shell single-quotes this script.
    import_script=$(cat <<'JS'
try {
  const { text } = await import("node:stream/consumers");
  const { version, credential } = JSON.parse(await text(process.stdin));
  if (version !== 1 || credential?.type !== "oauth" ||
      ![credential.access, credential.refresh, credential.accountId].every(value => typeof value === "string" && value.trim()) ||
      !Number.isFinite(credential.expires) || credential.expires <= Date.now()) {
    throw new Error("Invalid Codex credential");
  }
  const { OpenAICodexCredentialStore } = await import("dsh-codex");
  await new OpenAICodexCredentialStore().modify("openai-codex", async () => credential);
} catch {
  // Parsing errors can include the sensitive input.
  console.error("Could not import Codex credentials.");
  process.exitCode = 1;
}
JS
    )
    target node --input-type=module -e "$import_script" < "$home/.openai-codex-auth.json"
    status
    ;;
  *) echo 'Usage: release.sh build BUNDLE | nas-apply SSH_HOST BUNDLE | codex-login SSH_HOST [--force] | codex-login-local [--force]' >&2; exit 64 ;;
esac

if [[ "$action" == nas-apply ]]; then
  host=$2
  existing=$(nas "sudo -n /usr/local/bin/docker image ls --format '{{.Repository}}:{{.Tag}}' 'fairy/model-management:$release'")
  if [[ -z "$existing" ]]; then
    nas 'sudo -n /usr/local/bin/docker image load' < "$bundle/model-management.tar.gz"
  fi
  actual=$(nas "sudo -n /usr/local/bin/docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' 'fairy/model-management:$release'")
  [[ "$actual" == "linux/amd64 $image_id" ]] || { echo 'NAS image failed verification.' >&2; exit 65; }
  stage=$(nas 'umask 077; mktemp -d /tmp/fairy-model-release.XXXXXXXX')
  [[ "$stage" =~ ^/tmp/fairy-model-release\.[A-Za-z0-9]+$ ]] || exit 65
  cleanup() { nas "rm -rf '$stage'"; }
  trap cleanup EXIT
  nas "cat > '$stage/compose.yaml'" < "$bundle/compose.yaml"
  nas "cat > '$stage/nas.sh'" < "$root/deploy/nas.sh"
  nas "sudo -n sh '$stage/nas.sh' '$project' '$stage/compose.yaml' '$release'"
fi
