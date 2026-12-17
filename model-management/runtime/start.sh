#!/bin/sh
set -eu
app="$(cd "$(dirname "$0")/.." && pwd -P)"
profile="${DSH_HOME:?DSH_HOME is required}/profiles/model-management"
mkdir -p "$profile/node_modules/@fairy"
cp "$app/runtime/profile.json" "$profile/package.json"
ln -sfn "$app/runtime/dsh-profile" "$profile/node_modules/@fairy/model-management-profile"
ln -sfn "$app/node_modules/dsh-codex" "$profile/node_modules/dsh-codex"
# Keep the service source path literal so its Cordis patch is valid even in paths with spaces.
node "$app/runtime/prepare-patch.mjs"
exec "$app/node_modules/.bin/dsh" --profile model-management --patch "$DSH_HOME/.fairy-model-management.patch.yml" "$@"
