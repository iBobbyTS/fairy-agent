#!/bin/bash
# Fairy local stack: every Compose project runs in one Colima VM (profile "fairy").
#
#   fairy-stack.sh up                    build what is missing, start every project and the Portal
#   fairy-stack.sh build                 rebuild images and Portal bundles from the current sources, then start
#   fairy-stack.sh down                  stop the Portal and every project; data volumes are kept
#   fairy-stack.sh restart               down, then up
#   fairy-stack.sh codex-login [--force] sign in to the local model manager
#   fairy-stack.sh status                containers, health and local addresses
#   fairy-stack.sh features [--planned] [--json]  live or next-start feature configuration
#   fairy-stack.sh logs PROJECT          follow one project's logs
#   fairy-stack.sh compose PROJECT ARGS  any docker compose command for one project
#
# PROJECT is chat, model-management, memory, connector or ambient. The Portal is the
# web-frontend Worker served by wrangler on the host; it reaches the services through
# the loopback ports they publish.
#
# Images are tagged with the source state of their repository, so a repository that
# changed is rebuilt on the next start and unchanged ones are reused.
#
# Internal tokens and per-machine settings are created once in FAIRY_STACK_HOME/local.env
# (default: <workspace>/.fairy-stack). That directory is never committed.

set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
workspace=${FAIRY_WORKSPACE:-$(cd "$here/../.." && pwd -P)}
state=${FAIRY_STACK_HOME:-$workspace/.fairy-stack}
profile=fairy
portal_url=http://localhost:8780
order='model-management memory chat connector ambient'

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'fairy-stack: %s\n' "$*" >&2; exit 1; }
dk() { docker --context "colima-$profile" "$@"; }
setting() { grep "^$1=" "$state/local.env" | head -n 1 | cut -d= -f2-; }
vm_running() { colima list --json | grep "\"name\":\"$profile\"" | grep -q '"status":"Running"'; }

# A short identity of the repository's current source: its commit, plus a digest of
# uncommitted changes when there are any.
src_id() {
  local repo=$1 id
  id=$(git -C "$repo" rev-parse --short=12 HEAD) || die "not a git repository: $repo"
  if [ -n "$(git -C "$repo" status --porcelain --untracked-files=all)" ]; then
    id="$id-$( { git -C "$repo" diff HEAD
      git -C "$repo" ls-files --others --exclude-standard -z |
        while IFS= read -r -d '' file; do cat "$repo/$file"; done
    } | shasum | cut -c1-10)"
  fi
  printf '%s' "$id"
}

ensure_vm() {
  command -v colima >/dev/null 2>&1 || die 'Colima is not installed.'
  if vm_running; then return; fi
  log "Starting Colima VM $profile"
  if colima list --json | grep -q "\"name\":\"$profile\""; then
    colima start --profile "$profile" --activate=false
  else
    colima start --profile "$profile" --activate=false --cpu 6 --memory 16 --disk 120
  fi
}

ensure_local_env() {
  [ -d "$state" ] || mkdir -m 700 "$state"
  [ -d "$state/env" ] || mkdir -m 700 "$state/env"
  if [ ! -f "$state/local.env" ]; then
    log "Creating $state/local.env"
    (umask 077
    cat >"$state/local.env" <<EOF
# Private settings of this machine's Fairy stack. Edit freely; this file is never committed.
MODEL_ADMIN_TOKEN=$(openssl rand -hex 32)
FAIRY_INTEROP_TOKEN=$(openssl rand -hex 32)
MEMORY_SERVICE_TOKEN=$(openssl rand -hex 32)
# Model management, Chat and Ambient share this token to report search provider cooldowns.
MODEL_SERVICE_TOKEN=$(openssl rand -hex 32)
# Provider keys and OAuth clients come from the workspace .env.
# MODEL_DEFAULT_MEMORY_MODEL seeds the Memory assignment when none is saved yet (for example deepseek-v4.1-flash).
# MODEL_DEFAULT_MEMORY_MODEL=
# Optional Dream service: set endpoint, model, API key and separate client tokens together.
DREAM_API_URL=
DREAM_MODEL=
DREAM_API_KEY=
DREAM_CHAT_TOKEN=
DREAM_AMBIENT_TOKEN=
DREAM_CODE_TOKEN=
CONNECTOR_ENCRYPTION_KEY=$(openssl rand -base64 32)
# MODEL_DEFAULT_PROVIDER selects the models assigned to Chat when Model management first starts.
# MODEL_DEFAULT_PROVIDER=deepseek-official
EOF
    )
  fi
  [ -f "$state/local.env" ] && [ ! -L "$state/local.env" ] && [ "$(stat -f '%Lp' "$state/local.env")" = 600 ] ||
    die "Expected a private regular local.env (0600)"
  if ! grep -q '^FAIRY_CHAT_CONNECTOR_TOKEN=' "$state/local.env"; then
    printf '\nFAIRY_CHAT_CONNECTOR_TOKEN=%s\n' "$(openssl rand -hex 32)" >>"$state/local.env"
  fi
  local name
  for name in FAIRY_CHAT_CONNECTOR_TOKEN MODEL_ADMIN_TOKEN FAIRY_INTEROP_TOKEN MEMORY_SERVICE_TOKEN MODEL_SERVICE_TOKEN CONNECTOR_ENCRYPTION_KEY; do
    [ -n "$(setting "$name")" ] || die "$name is empty in $state/local.env"
  done
}

prepare_env() {
  ensure_local_env
  chat_id=$(src_id "$workspace/chat")
  model_id=$(src_id "$workspace/model-management")
  memory_id=$(src_id "$workspace/memory")
  connector_id=$(src_id "$workspace/connector")
  ambient_id=$(src_id "$workspace/ambient")
  web_id=$(src_id "$workspace/web-frontend")
  local cpus
  cpus=$(dk info --format '{{.NCPU}}')
  render_projects "$cpus"
}

render_projects() {
  local cpus=$1
  compose model-management render-env "MODEL_RELEASE=$model_id"
  compose chat render-env "CHAT_RELEASE=$chat_id" "CHAT_NAS_WORKER_CPU=0-$((cpus - 1))"
  compose memory render-env "MEMORY_RELEASE=$memory_id"
  compose connector render-env "CONNECTOR_IMAGE=fairy-local/connector:$connector_id"
  compose ambient render-env "AMBIENT_IMAGE=fairy-local/ambient:$ambient_id-$chat_id"
}

compose() {
  local project=$1; shift
  local dir files
  files=()
  case "$project" in
    chat)
      dir="$workspace/chat/services/chat"
      files=(-f "$dir/compose.yaml" -f "$dir/compose.nas.yaml" -f "$dir/compose.interop.yaml" -f "$here/compose/chat.local.yaml") ;;
    model-management)
      dir="$workspace/model-management"
      files=(-f "$dir/compose.yaml" -f "$here/compose/model-management.local.yaml") ;;
    memory)
      dir="$workspace/memory"
      files=(-f "$dir/services/memory/compose.nas.yaml" -f "$dir/services/memory/compose.interop.yaml") ;;
    connector)
      dir="$workspace/connector"
      files=(-f "$dir/compose.nas.yaml" -f "$here/compose/connector.local.yaml") ;;
    ambient)
      dir="$workspace/ambient"
      files=(-f "$dir/compose.nas.yaml" -f "$here/compose/ambient.local.yaml") ;;
    *) die "unknown project '$project'; choose one of: $order" ;;
  esac
  if [ "${1:-}" = render-env ]; then
    shift
    local args=() templates=() item
    for item in "${files[@]}"; do
      if [ "$item" != -f ]; then templates+=("$item"); fi
    done
    if [ "$action" = features ]; then
      preview+=(--project "$project" "$dir" "${templates[@]}" --assignments "$@")
      return
    fi
    for item in "${templates[@]}"; do args+=(--template "$item"); done
    for item in "$@"; do args+=(--set "$item"); done
    FAIRY_WORKSPACE="$workspace" python3 -B "$here/../deploy/credentials.py" local "$state" "$project" "${args[@]}"
    return
  fi
  with_local_settings docker --context "colima-$profile" compose --project-directory "$dir" \
    --env-file "$state/env/$project.env" "${files[@]}" "$@"
}

# Shell variables take precedence over --env-file. Use the same isolation for preview and startup.
with_local_settings() (
  local key
  while IFS= read -r key; do
    if [ -n "$key" ]; then unset "$key"; fi
  done <<< "$managed_switches"
  unset OPENCODE_GO_API_KEY DEEPSEEK_API_KEY CHAT_PROJECT_EMBEDDING_KEY \
    OUTLOOK_CLIENT_ID OUTLOOK_CLIENT_SECRET OUTLOOK_REDIRECT_URI GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET \
    GMAIL_REDIRECT_URI GOOGLE_CHAT_REDIRECT_URI FAIRY_CHAT_CONNECTOR_TOKEN
  "$@"
)

show_features() {
  local preview=(--state "$state" --context "colima-$profile") item planned=
  # Tags and CPU affinity do not affect feature configuration. Do not start the VM or build.
  local chat_id=preview model_id=preview memory_id=preview connector_id=preview ambient_id=preview
  for item in "$@"; do
    case "$item" in
      --planned) planned=1 ;;
      --json) ;;
      *) die "usage: fairy-stack.sh features [--planned] [--json]" ;;
    esac
  done
  if [ -n "$planned" ]; then render_projects 1; fi
  FAIRY_WORKSPACE="$workspace" with_local_settings python3 -B "$here/../deploy/feature_status.py" \
    "$@" "${preview[@]}"
}

build_image() {
  local tag=$1 path=$2; shift 2
  if [ -z "${build:-}" ] && [ -n "$(dk image ls --quiet "$tag")" ]; then return; fi
  log "Building $tag"
  dk build --tag "$tag" "$@" "$path"   # paths in "$@" must be absolute: they resolve against the working directory
}

# Git records only the executable bit, and some agent tools write new files as 0600. An image keeps the
# source mode, so such a file is unreadable to the unprivileged user a service runs as. Give the tracked files
# of the built repositories the read access a fresh checkout has. Git does not see this change.
normalize_modes() {
  local repo entry mode path changed=0
  for repo in chat ambient connector memory model-management; do
    while IFS= read -r -d '' entry; do
      mode=${entry:0:6}; path="$workspace/$repo/${entry#*$'\t'}"
      case "$mode" in 100644 | 100755) ;; *) continue ;; esac
      [ -e "$path" ] && [ ! -L "$path" ] || continue
      mode=$(stat -f '%Lp' "$path")
      if [ $(( (8#$mode) & 4 )) -eq 0 ]; then
        chmod go+r "$path"; changed=$((changed + 1))
      elif [ "${entry:0:6}" = 100755 ] && [ $(( (8#$mode) & 1 )) -eq 0 ]; then
        chmod go+x "$path"; changed=$((changed + 1))
      fi
    done < <(git -C "$workspace/$repo" ls-files -s -z)
  done
  [ "$changed" -eq 0 ] || log "Restored read permission on $changed tracked files that a tool had written as 0600"
}

build_images() {
  local target name
  normalize_modes
  for target in dsh-base chat sandbox documents; do
    case "$target" in
      dsh-base) name=dsh-base ;;
      chat) name=chat ;;
      *) name="chat-$target" ;;
    esac
    build_image "fairy-local/$name:$chat_id" "$workspace/chat" -f "$workspace/chat/services/chat/Dockerfile" --target "$target"
  done
  build_image "fairy-local/ambient:$ambient_id-$chat_id" "$workspace/ambient" \
    --build-arg "DSH_BASE_IMAGE=fairy-local/dsh-base:$chat_id" \
    --build-context "chat-executor=$workspace/chat/services/chat/executor"
  build_image "fairy-local/connector:$connector_id" "$workspace/connector"
  build_image "fairy-memory:$memory_id" "$workspace/memory" -f "$workspace/memory/services/memory/Dockerfile"
  build_image "fairy/model-management:$model_id" "$workspace/model-management"
}

ensure_resources() {
  # Shared pieces that production creates by hand: the service network, the private
  # model network and the three projection volumes that Model management writes into.
  local volume
  dk network inspect fairy-services >/dev/null 2>&1 || dk network create fairy-services >/dev/null
  dk network inspect fairy-models >/dev/null 2>&1 || dk network create --internal fairy-models >/dev/null
  for volume in fairy-models_chat fairy-models_ambient fairy-models_memory; do
    dk volume inspect "$volume" >/dev/null 2>&1 || dk volume create "$volume" >/dev/null
    # Memory runs as uid 10001; the setgid directory lets its group read the 0640 projection Model management writes.
    if [ "$volume" = fairy-models_memory ]; then
      dk run --rm --network none --user 0 -v "$volume:/projection" --entrypoint sh \
        "fairy/model-management:$model_id" -c 'chown 1000:10001 /projection && chmod 2750 /projection'
      continue
    fi
    dk run --rm --network none --user 0 -v "$volume:/projection" --entrypoint sh \
      "fairy/model-management:$model_id" -c 'chown 1000:1000 /projection && chmod 0700 /projection'
  done
}

npm_deps() {
  [ -d "$1/node_modules" ] || (cd "$1" && npm ci)
}

build_portal_bundles() {
  local stamp="$chat_id $model_id $web_id"
  if [ -z "${build:-}" ] && [ "$(cat "$state/portal.built" 2>/dev/null)" = "$stamp" ]; then return; fi
  log "Building Portal bundles"
  npm_deps "$workspace/chat"
  npm_deps "$workspace/model-management"
  npm_deps "$workspace/model-management/web"
  npm_deps "$workspace/web-frontend"
  (cd "$workspace/chat" && npm run build --workspace agent-chat)
  (cd "$workspace/model-management" && npm run build --prefix web)
  (cd "$workspace/web-frontend" && npm run build:portal -- \
    --chat "$workspace/chat/services/chat/dist/chat-portal.js" \
    --models "$workspace/model-management/web/dist/panel.js")
  printf '%s\n' "$stamp" >"$state/portal.built"
}

portal_pid() { cat "$state/portal.pid" 2>/dev/null || true; }

portal_up() {
  local pid tries
  pid=$(portal_pid)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    log "Portal already running (pid $pid)"
    return
  fi
  rm -f "$state/portal.pid"
  if lsof -nP -iTCP:8780 -sTCP:LISTEN >/dev/null 2>&1; then
    die "port 8780 is in use by another process; stop it, then run fairy-stack.sh up again"
  fi
  log "Starting Portal on $portal_url"
  # wrangler reads local secrets from .dev.vars in its project directory. The file is
  # ignored by that repository and keeps the secrets off the command line.
  rm -f "$workspace/web-frontend/.dev.vars"
  (umask 077; printf 'MODEL_ADMIN_TOKEN=%s\nFAIRY_INTEROP_TOKEN=%s\n' \
    "$(setting MODEL_ADMIN_TOKEN)" "$(setting FAIRY_INTEROP_TOKEN)" >"$workspace/web-frontend/.dev.vars")
  # Job control puts wrangler in a process group of its own, so the stop below also
  # reaches the workerd processes it starts.
  (
    set -m
    cd "$workspace/web-frontend"
    WRANGLER_SEND_METRICS=false nohup node node_modules/wrangler/bin/wrangler.js dev \
      --config wrangler.portal-local.jsonc --var "PORTAL_LOCAL_LAN_ORIGIN:$portal_url" --local --ip 127.0.0.1 --port 8780 \
      >"$state/portal.log" 2>&1 &
    echo $! >"$state/portal.pid"
  )
  tries=60
  until curl -fsS -o /dev/null "$portal_url/" 2>/dev/null; do
    tries=$((tries - 1))
    if [ "$tries" -eq 0 ]; then tail -n 40 "$state/portal.log"; die "Portal did not start; see $state/portal.log"; fi
    sleep 2
  done
}

portal_down() {
  local pid tries=20 listeners
  pid=$(portal_pid)
  if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
    log "Stopping Portal"
    kill -- "-$pid" >/dev/null 2>&1 || kill "$pid" >/dev/null 2>&1 || true
    while kill -0 "$pid" >/dev/null 2>&1 && [ "$tries" -gt 0 ]; do sleep 1; tries=$((tries - 1)); done
    listeners=$(lsof -nP -t -iTCP:8780 -sTCP:LISTEN 2>/dev/null || true)
    [ -z "$listeners" ] || kill $listeners >/dev/null 2>&1 || true
  fi
  rm -f "$state/portal.pid"
}

start_projects() {
  local project
  for project in $order; do
    log "Starting $project"
    compose "$project" up --detach --no-build --wait --wait-timeout 300
  done
}

stop_projects() {
  local project
  log "Stopping projects"
  for project in $(printf '%s\n' $order | tail -r); do
    compose "$project" down --remove-orphans
  done
}

show_addresses() {
  local portal=down
  if curl -fsS -o /dev/null "$portal_url/" 2>/dev/null; then portal=up; fi
  printf '\n%-20s %s\n' "Portal" "$portal_url ($portal)" \
    "Chat API" "http://127.0.0.1:8781/api/chat" \
    "Memory admin" "http://127.0.0.1:8782" \
    "Model management" "http://127.0.0.1:8783 (bearer MODEL_ADMIN_TOKEN)" \
    "Settings" "$state/local.env"
}

show_status() {
  {
    printf 'PROJECT\tCONTAINER\tSTATUS\n'
    dk ps -a --filter label=com.docker.compose.project \
      --format '{{.Label "com.docker.compose.project"}}\t{{.Names}}\t{{.Status}}' | sort
  } | column -t -s "$(printf '\t')"
  show_addresses
}

action=${1:-up}
if [ $# -gt 0 ]; then shift; fi
build=
case "$action" in
  codex-login)
    vm_running || die "Run fairy-stack.sh up first"
    npm_deps "$workspace/model-management"
    exec "$workspace/model-management/deploy/release.sh" codex-login-local "$@" ;;
  up) ;;
  build) build=1 ;;
  features) ;;
  down | restart | status | logs | compose) ;;
  -h | --help | help) sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d'; exit 0 ;;
  *) die "unknown command '$action'; try: up, build, down, restart, status, features, logs, compose" ;;
esac

# Validate private overrides before starting the VM or stopping any service.
if [ "$action" != status ]; then
  managed_switches=$(python3 -B "$here/../deploy/feature_registry.py" --managed)
fi

case "$action" in
  features) show_features "$@" ;;
  down)
    portal_down
    if vm_running; then prepare_env; stop_projects; fi ;;
  status)
    if vm_running; then show_status; else die "Colima VM $profile is not running"; fi ;;
  logs | compose)
    ensure_vm
    prepare_env
    project=${1:-}; [ -n "$project" ] || die "usage: fairy-stack.sh $action PROJECT"
    shift
    if [ "$action" = logs ]; then compose "$project" logs --follow --tail 100; else compose "$project" "$@"; fi ;;
  up | build | restart)
    if [ "$action" = restart ]; then portal_down; fi
    ensure_vm
    prepare_env
    if [ "$action" = restart ]; then stop_projects; fi
    build_images
    ensure_resources
    build_portal_bundles
    start_projects
    portal_up
    show_status ;;
esac
