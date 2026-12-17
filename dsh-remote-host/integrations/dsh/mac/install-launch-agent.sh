#!/usr/bin/env bash
# Run as your normal macOS GUI user, NOT with sudo.
set -euo pipefail
if [[ "$(uname -s)" != "Darwin" ]]; then echo 'This script requires macOS.' >&2; exit 1; fi
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then echo 'Node.js >=22 required (e.g. brew install node).' >&2; exit 1; fi
mkdir -p "$HOME/.dsh-cloudflare" "$HOME/Library/LaunchAgents"
chmod 700 "$HOME/.dsh-cloudflare"
KEY_FILE="$HOME/.dsh-cloudflare/bridge.key"
if [[ ! -s "$KEY_FILE" ]]; then umask 077; openssl rand -hex 32 > "$KEY_FILE"; fi
chmod 600 "$KEY_FILE"
KEY="$(cat "$KEY_FILE")"
DASHBOARD_HOST="${DSH_DASHBOARD_HOST:?set DSH_DASHBOARD_HOST to the Worker dashboard hostname, e.g. dsh-devices.example.workers.dev}"
PLIST="$HOME/Library/LaunchAgents/dev.dsh.cloudflare-bridge.plist"
BRIDGE="$DIR/bridge.mjs"
DATA="$HOME/.dsh-cloudflare"
MANAGED=0
if [[ "${DSH_MANAGED_UPDATES:-0}" == 1 || -f "$DATA/bridge-updates/supervisor.mjs" || -f "$DATA/updates/supervisor.mjs" ]]; then
  GIT_BIN="$(command -v git)"
  "$NODE_BIN" - "$DATA" "$DASHBOARD_HOST" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const [directory, dashboardHost] = process.argv.slice(2);
const sharedKey = fs.readFileSync(path.join(directory, 'bridge.key'), 'utf8').trim();
const configPath = path.join(directory, 'bridge.config.json');
let previous = {};
try { previous = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
fs.writeFileSync(configPath, JSON.stringify({...previous, sharedKey, dashboardHost}), {mode:0o600});
JS
  "$NODE_BIN" "$DIR/../device/install.mjs" "$DATA" "$GIT_BIN"
  BRIDGE="$DATA/bridge-updates/supervisor.mjs"
  MANAGED=1
fi
# Plist fields are fixed and installation paths must not contain XML markup.
"$NODE_BIN" - "$PLIST" "$NODE_BIN" "$BRIDGE" "$DATA" "$MANAGED" "$KEY" "$DASHBOARD_HOST" <<'JS'
const fs=require('fs');
const [out,node,bridge,data,managed,key,dashboardHost]=process.argv.slice(2);
const x=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const launch=managed==='1' ? '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' : `
<key>RunAtLoad</key><false/><key>KeepAlive</key><false/>
<key>inetdCompatibility</key><dict><key>Wait</key><true/></dict>
<key>Sockets</key><dict><key>Listener</key><dict><key>SockNodeName</key><string>127.0.0.1</string><key>SockServiceName</key><string>39391</string><key>SockType</key><string>stream</string><key>SockFamily</key><string>IPv4</string></dict></dict>`;
const environment=managed==='1' ? '' : `
<key>EnvironmentVariables</key><dict>
<key>DSH_BRIDGE_LAUNCHD_SOCKET</key><string>1</string>
<key>DSH_BRIDGE_SHARED_KEY</key><string>${x(key)}</string>
<key>DSH_DASHBOARD_HOST</key><string>${x(dashboardHost)}</string>
</dict>`;
const plist=`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>dev.dsh.cloudflare-bridge</string>
<key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(bridge)}</string><string>${x(data)}</string></array>
${launch}
${environment}
<key>StandardErrorPath</key><string>${x(process.env.HOME)}/.dsh-cloudflare/bridge.stderr.log</string>
</dict></plist>`;
fs.writeFileSync(out,plist,{mode:0o600});
JS
chmod 600 "$PLIST"
plutil -lint "$PLIST"
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo 'Bridge installed: localhost:39391'
echo "Per-machine key: $KEY_FILE (copy its CONTENT into Wrangler secret BRIDGE_KEY_MAC1 or BRIDGE_KEY_MAC2)"
echo "Test: curl -H \"x-dsh-bridge-key: \$(cat '$KEY_FILE')\" http://127.0.0.1:39391/bridge/status"
