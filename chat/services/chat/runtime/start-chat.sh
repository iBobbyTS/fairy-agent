#!/bin/sh
set -eu
profile="${DSH_HOME:?DSH_HOME is required}/profiles/agent-chat"
mkdir -p "$profile/node_modules"
cp /app/runtime/chat-profile.json "$profile/package.json"
# dsh-codex is a profile bundle; link it beside the profile so DSH resolves it from any DSH_HOME.
ln -sfn /opt/fairy/dsh/node_modules/dsh-codex "$profile/node_modules/dsh-codex"
exec /app/node_modules/.bin/dsh --profile agent-chat --patch /app/runtime/chat.patch.yml "$@"
