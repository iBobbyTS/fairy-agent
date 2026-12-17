#!/bin/sh
set -eu
app_dir="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
profile="${DSH_HOME:?DSH_HOME is required}/profiles/fairy-ambient"
mkdir -p "$profile/node_modules"
cp "$app_dir/runtime/ambient-profile.json" "$profile/package.json"
sed "s|/app/src/plugin.mjs|$app_dir/src/plugin.mjs|" "$app_dir/runtime/ambient.patch.yml" > "$profile/fairy-ambient.patch.yml"
# dsh-codex is a profile bundle. Link it beside the profile so a DSH_HOME outside
# the repository resolves it from the DSH installation, as the Chat runtime does.
dsh_bin="${DSH_BIN:-dsh}"
dsh_path="$(command -v "$dsh_bin" 2>/dev/null || true)"
if [ -n "$dsh_path" ]; then
  dsh_target="$(realpath "$dsh_path" 2>/dev/null || printf '%s' "$dsh_path")"
  dsh_modules="$(CDPATH= cd -- "$(dirname -- "$dsh_target")/../../.." 2>/dev/null && pwd || true)"
  if [ -n "$dsh_modules" ] && [ -e "$dsh_modules/dsh-codex" ]; then
    ln -sfn "$dsh_modules/dsh-codex" "$profile/node_modules/dsh-codex"
  elif [ -e /opt/fairy/dsh/node_modules/dsh-codex ]; then
    ln -sfn /opt/fairy/dsh/node_modules/dsh-codex "$profile/node_modules/dsh-codex"
  fi
fi
exec "${DSH_BIN:-dsh}" --profile fairy-ambient --patch "$profile/fairy-ambient.patch.yml" "$@"
