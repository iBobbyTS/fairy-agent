#!/usr/bin/env bash
# Development only. No real provider key, production volume or DSM connection.
set -euo pipefail
umask 077
action=${1:-start}
here=$(cd "$(dirname "$0")" && pwd -P)
service=$(cd "$here/../.." && pwd -P)
repo=$(cd "$service/../../.." && pwd -P)
cd "$service"
export PATH="$HOME/.local/replay/bin:$HOME/.local/bin:$repo/chat/node_modules/.bin:$PATH"
export PLAYWRIGHT_BROWSERS_PATH="$HOME/.agent-work/tooling/playwright/transfer" PYTHONDONTWRITEBYTECODE=1
tooling=$repo/.agent-work/tooling/windows-dev
vendor=$tooling/vendor-8ffd58929c4b/node_modules
runtime=sha256:8ffd58929c4bedac83ff826b15a36fb81fba8cd45eab4c7cb31c3c61675a4e1b
docker=(docker.exe --context desktop-linux)
case $action in
  shell) cd "$repo"; exec bash --noprofile --norc -i ;;
  setup|doctor|build|test|smoke|start|debug|bench) ;;
  *) echo "Usage: setup | doctor | build | test | smoke | start | debug | bench | shell" >&2; exit 2 ;;
esac
history_runner=()
if [[ $action == bench && ${2:-} =~ ^dream-(retrieval|continuity|transfer|lineage|grounding)$ ]]; then
  # These offline replays require unprivileged bubblewrap (WSL); no live fallback.
  root=${FAIRY_HISTORY_LOG_ROOT:-"$repo/.agent-work/archive"}
  mkdir -p "$root"
  logs=$(mktemp -d "$root/history-$2-XXXXXX")
  export TMPDIR=$logs
  history_runner=(python -B -m replay.grounding_history)
  if [[ $2 == dream-grounding ]]; then history_runner+=(--grounding); fi
  trap 'echo "$?" >"$logs/session.exit"' EXIT
else
  mkdir -p "$repo/.agent-work/tmp" "$repo/.agent-work/archive" "$tooling"
  session=$(mktemp -d "$repo/.agent-work/tmp/dev-$(date +%Y%m%d-%H%M)-XXXXXX")
  export TMPDIR=$session
  logs="$repo/.agent-work/archive/${session##*/}"
  mkdir "$logs"
  finish(){
    local rc=$?; trap - EXIT; echo "$rc" >"$logs/session.exit"
    if [[ $(realpath "$session") == "$repo"/.agent-work/tmp/dev-* && ! -L $session ]]; then rm -r -- "$session"; fi
    exit "$rc"
  }
  trap finish EXIT
  git -C "$repo" rev-parse HEAD >"$logs/revision"
fi
echo "Logs: $logs"
run(){
  local name=$1 rc=0; shift
  echo "Running: $name"
  "${history_runner[@]}" "$@" >"$logs/$name.log" 2>&1 || rc=$?
  echo "$rc" >"$logs/$name.exit"
  if (( rc )); then echo "Failed: $name ($rc) - $logs/$name.log" >&2; return "$rc"; fi
}
task=$service/executor/task
key=$(cd "$task"; sha256sum Dockerfile runner.py capabilities.py file-guide.md | sha256sum | cut -c1-64)
tag=fairy-dev-local:task-$key
if [[ $action == setup ]]; then
  if [[ ! -e $vendor/dsh-codex ]]; then
    mkdir -p "$vendor" "$session/vendor"
    "${docker[@]}" run --rm --pull never --read-only --network none --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --entrypoint tar "$runtime" -C /opt/fairy/dsh/node_modules/dsh-codex -cf - package.json cordis.patch.yml lib node_modules LICENSE | tar --no-same-owner -xf - -C "$session/vendor"
    [[ -d $session/vendor/lib && ! -e $vendor/dsh-codex ]]
    mv -T "$session/vendor" "$vendor/dsh-codex"
    ln -s "$repo/chat/node_modules/@deepseek-ai" "$vendor/@deepseek-ai"
  fi
  build_task(){
    tar -C "$task" -cf - Dockerfile runner.py capabilities.py file-guide.md |
      "${docker[@]}" build --progress plain --tag "$tag" -
  }
  if [[ ! -s $tooling/$key.id ]] || ! "${docker[@]}" image inspect "$tag" --format "{{.Id}}" 2>/dev/null | tr -d "\r" | cmp -s - "$tooling/$key.id"; then
    run task-build build_task
  fi
  "${docker[@]}" image inspect "$tag" --format "{{.Id}}" | tr -d "\r" >"$session/image"
  [[ $(<"$session/image") =~ ^sha256:[0-9a-f]{64}$ ]]
  if ! cmp -s "$session/image" "$tooling/$key.id"; then cp "$session/image" "$tooling/$key.id"; fi
fi
if [[ $action == bench ]]; then
  cd "$repo/../chat-dataset"
  case ${2:-} in
    "") run benchmark python -B -m replay.verified_scope ;;
    dream) run dream-benchmark python -B -m replay.merged_verify ;;
    dream-retrieval)
      run dream-retrieval python -B -m replay.continuity_history --original ;;
    dream-continuity)
      run reader python -B -m replay.continuity_history
      run cold python -B -m replay.lineage_reference cold
      run calendar python -B -m replay.continuity_diagnostics
      run development python -B -m replay.continuity_variant baseline
      run tools python -B -m replay.continuity_variant tools
      run closure python -B -m replay.continuity_closure
      run selective python -B -m replay.continuity_variant selective
      run validation python -B -m replay.continuity_variant validation
      run evidence python -B -m replay.continuity_review ;;
    dream-transfer)
      run baseline-sources python -B -m replay.transfer_sources --baseline
      run original-candidates python -B -m replay.semantic_audit
      run calendar python -B -m replay.lineage_reference current
      run current-candidates python -B -m replay.transfer_semantics
      run consolidation python -B -m replay.lineage_reference consolidation
      run initial python -B -m replay.transfer_focus initial
      run development python -B -m replay.lineage_reference development
      run sources python -B -m replay.transfer_sources
      run ranking python -B -m replay.transfer_focus ablation
      run closure python -B -m replay.transfer_closure
      run tools python -B -m replay.lineage_reference tools
      run seal python -B -m replay.lineage_reference seal
      run control python -B -m replay.lineage_reference control
      run validation python -B -m replay.lineage_reference validation
      run evidence python -B -m replay.lineage_reference evidence ;;
    dream-lineage)
      run prior-sources python -B -m replay.lineage_sources
      run candidate-selection python -B -m replay.lineage_candidates
      run cold python -B -m replay.continuity_cold
      run calendar python -B -m replay.lineage_analysis
      run timing python -B -m replay.lineage_timing
      run migration python -B -m replay.lineage_migration
      run transitions python -B -m replay.lineage_transitions
      run controls python -B -m replay.lineage_controls
      run compact python -B -m replay.lineage_cost_probe
      run development python -B -m replay.lineage_chat development
      run tools python -B -m replay.lineage_tools
      run lock python -B -m replay.lineage_chat lock
      run control python -B -m replay.lineage_chat control
      run validation python -B -m replay.lineage_chat validation
      run evidence python -B -m replay.lineage_evidence ;;
    dream-grounding)
      run diagnosis python -B -m replay.grounding_diagnosis
      run cold python -B -m replay.continuity_cold
      run controls python -B -m replay.grounding_controls
      run calendar python -B -m replay.grounding_audit
      run development python -B -m replay.grounding_chat development
      run tools python -B -m replay.grounding_tools
      run lock python -B -m replay.grounding_chat lock
      run control python -B -m replay.grounding_chat control
      run validation python -B -m replay.grounding_chat validation
      run evidence python -B -m replay.grounding_evidence ;;
    *) echo "Usage: bench [dream|dream-retrieval|dream-continuity|dream-transfer|dream-lineage|dream-grounding]" >&2; exit 2 ;;
  esac
  echo "Offline benchmark verified"; exit
fi
node -e 'if(+process.versions.node.split(".")[0]<24)process.exit(1)'
[[ -x $repo/chat/node_modules/.bin/dsh && -d $vendor/dsh-codex/lib ]] || { echo "Missing Chat dependencies. See Windows setup." >&2; exit 1; }
if [[ $action == setup || $action == doctor || $action == smoke ]]; then
  [[ -f $tooling/$key.id ]] || { echo "Run setup to build the task image." >&2; exit 1; }
  image=$(<"$tooling/$key.id")
  [[ $image =~ ^sha256:[0-9a-f]{64}$ && $("${docker[@]}" image inspect "$tag" --format "{{.Id}}" | tr -d "\r") == "$image" ]]
  printf "%s\n" "$image" >"$logs/image"
fi
if [[ $action == setup || $action == doctor ]]; then
  node -v; npm -v; python -V; git --version
  "${docker[@]}" version --format "Docker Server {{.Server.Version}}"
  "${docker[@]}" compose version
  "${docker[@]}" image inspect "$runtime" --format "Pinned Chat: {{.Id}}"
  echo "Local task: $image"
  node --input-type=module -e 'import {chromium,webkit} from "playwright";for (const engine of [chromium,webkit]){const b=await engine.launch(); console.log(engine.name(),b.version()); await b.close()}'
  run image-tests "${docker[@]}" run -i --rm --pull never --network none --read-only --user 20001:20001 --cap-drop ALL --security-opt no-new-privileges --memory 1g --memory-swap 1g --pids-limit 128 --tmpfs /tmp:rw,noexec,nosuid,nodev,size=128m,uid=20001,gid=20001,mode=0700 --tmpfs /work:rw,nosuid,nodev,size=256m,uid=20001,gid=20001,mode=0700 --entrypoint /usr/bin/python3 "$image" -I -B - <"$task/test_image.py"
  echo "Development checks passed"; exit
fi
# Compile current sources on ext4 without replacing historic benchmark build artifacts.
app=$session/tree/services/chat
mkdir -p "$app" "$session/home"
ln -s "$repo/chat/node_modules" "$repo/chat/packages" "$session/tree/"
cp -a src runtime scripts executor package.json tsconfig.host.json tsconfig.ui.json vite.config.ts "$app/"
export HOME=$session/home npm_config_offline=true
cd "$app"
if [[ $action == debug ]]; then
  run build-host tsc -p tsconfig.host.json --inlineSourceMap --inlineSources --sourceRoot "file://$service/src/host/"
  run build-ui npm run build:ui
else
  run build npm run build
fi
case $action in
  build) run check-ui npm run check:ui ;;
  test)
    cp -a "$service/test" .
    run tests env -i PATH="$PATH" TMPDIR="$TMPDIR" HOME="$HOME" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" PYTHONDONTWRITEBYTECODE=1 node --test --test-concurrency=5 test/*.test.mjs executor/*.test.mjs ;;
  smoke)
    share=$(wslpath -u "${2:?Pass Windows project path}")
    share=$(realpath "$share")/.agent-work/tmp
    mkdir -p "$share"
    run smoke node "$here/local.mjs" smoke "$app" "$vendor" "$share" "$image" ;;
  start|debug) node "$here/local.mjs" "$action" "$app" "$vendor" ;;
esac
echo "$action passed"
