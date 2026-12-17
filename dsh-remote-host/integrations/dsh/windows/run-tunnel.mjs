#!/usr/bin/env node
/** Windows launcher for the per-device cloudflared connector.
 *
 * A scheduled task has no console, so cloudflared output would be lost; this wrapper appends
 * it to cloudflared.log and restarts the child if it exits. The task's own repeat trigger
 * (see install-tunnel.ps1) covers this process dying.
 *
 * Usage: node run-tunnel.mjs <config.yml> [cloudflared.exe]
 */
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const configPath = process.argv[2];
if (!configPath) {
  console.error('usage: node run-tunnel.mjs <config.yml> [cloudflared.exe]');
  process.exit(2);
}
const exe = process.argv[3] || join(homedir(), '.dsh-cloudflare', 'bin', 'cloudflared.exe');
const logPath = join(dirname(configPath), 'cloudflared.log');
const MAX_LOG_BYTES = 2_000_000;
const RESTART_DELAY_MS = 5000;

function log(line) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    if ((statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) truncateSync(logPath, 0);
  } catch { /* logging must never stop the connector */ }
  try { appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ }
}

let child = null;
let stopping = false;

function start() {
  child = spawn(exe, ['--config', configPath, 'tunnel', 'run'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', data => log(String(data).replace(/\s+$/, '')));
  child.stderr.on('data', data => log(String(data).replace(/\s+$/, '')));
  child.on('error', error => {
    log(`cannot start ${exe}: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    log(`cloudflared exited code=${code} signal=${signal}`);
    child = null;
    if (stopping) return;
    log(`restarting in ${RESTART_DELAY_MS}ms`);
    setTimeout(start, RESTART_DELAY_MS);
  });
}

for (const shutdown of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(shutdown, () => { stopping = true; child?.kill(); process.exit(0); });
}

log(`starting cloudflared with ${configPath}`);
start();
