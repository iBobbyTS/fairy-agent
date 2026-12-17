#!/usr/bin/env node
/** Windows launcher for the platform-neutral bridge (../mac/bridge.mjs).
 *
 * Task Scheduler cannot pass environment variables to an action, and putting the bridge
 * secret on a command line would expose it to every process that can read WMI. So the
 * installer writes a private config next to the key and this launcher turns that config
 * into environment variables before importing the bridge. No secret ever reaches argv.
 *
 * Task diagnostics go to bridge.log because a scheduled task has no console.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = process.argv[2] || process.env.DSH_BRIDGE_DIR || join(homedir(), '.dsh-cloudflare');
const CONFIG_PATH = join(DIR, 'bridge.config.json');
const LOG_PATH = join(DIR, 'bridge.log');
const BRIDGE_PATH = fileURLToPath(new URL('../mac/bridge.mjs', import.meta.url));
const MAX_LOG_BYTES = 1_000_000;

function log(line) {
  try {
    mkdirSync(DIR, { recursive: true });
    if ((statSync(LOG_PATH, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) truncateSync(LOG_PATH, 0);
  } catch { /* logging must never prevent the bridge from starting */ }
  try { appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ }
}

let config;
try {
  config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
} catch (error) {
  log(`cannot read ${CONFIG_PATH}: ${error.message}`);
  console.error(`cannot read ${CONFIG_PATH}: ${error.message}`);
  process.exit(1);
}

const sharedKey = process.env.DSH_BRIDGE_SHARED_KEY || config.sharedKey;
if (!sharedKey) {
  log('config has no sharedKey');
  console.error('config has no sharedKey');
  process.exit(1);
}

// Windows has no socket activation, so the default here is to stay resident (idle sweep off).
process.env.DSH_BRIDGE_SHARED_KEY = sharedKey;
process.env.DSH_BRIDGE_REGISTRY = process.env.DSH_BRIDGE_REGISTRY || config.registry || join(DIR, 'host.json');
process.env.DSH_DASHBOARD_HOST = process.env.DSH_DASHBOARD_HOST || config.dashboardHost || 'agent.example.com';
process.env.DSH_BRIDGE_PORT = process.env.DSH_BRIDGE_PORT || String(config.bridgePort || 39391);
process.env.DSH_BRIDGE_IDLE_MS = process.env.DSH_BRIDGE_IDLE_MS ?? String(config.idleMillis ?? 0);
if (config.appPath && !process.env.DSH_APP_PATH) process.env.DSH_APP_PATH = config.appPath;
if (config.processPattern && !process.env.DSH_PROCESS_PATTERN) process.env.DSH_PROCESS_PATTERN = config.processPattern;

const writeStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, encoding, callback) => {
  if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
  log(String(chunk).replace(/\s+$/, ''));
  return writeStderr(chunk, encoding, callback);
};
for (const signal of ['uncaughtException', 'unhandledRejection']) {
  process.on(signal, error => { log(`${signal}: ${error?.stack || error}`); process.exit(1); });
}

log(`starting bridge (node ${process.version}) on 127.0.0.1:${process.env.DSH_BRIDGE_PORT}, idle_ms=${process.env.DSH_BRIDGE_IDLE_MS}`);
await import(pathToFileURL(BRIDGE_PATH).href);
