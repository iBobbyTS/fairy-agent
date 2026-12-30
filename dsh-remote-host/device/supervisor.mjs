import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, statSync, truncateSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const directory = resolve(process.argv[2]);
const config = JSON.parse(await readFile(join(directory, 'bridge.config.json'), 'utf8'));
const registry = config.registry || join(directory, 'host.json');
const bridgePort = config.bridgePort || 39391;
const updates = join(directory, 'bridge-updates');
const cache = join(updates, 'repository');
const sha = /^[0-9a-f]{40}$/;
const interval = Number(process.env.DSH_UPDATE_INTERVAL_MS || 60_000);
const logfile = join(directory, 'updates.log');
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) delete gitEnv[name];
if (!gitEnv.GIT_SSH_COMMAND) gitEnv.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';

function git(...args) {
  return exec(config.git || 'git', ['-C', cache, ...args], {
    env: gitEnv, windowsHide: true, timeout: 45_000
  }).then(({stdout}) => stdout.trim());
}
async function save(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value), {mode: 0o600});
  await rename(temporary, file);
}
async function read(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function readPin() {
  const value = await read(pinFile);
  if (value === null) return null;
  if (!value || typeof value.commit !== 'string' || !sha.test(value.commit)) {
    throw Error('Invalid bridge update pin; refusing to fall back to main');
  }
  return value;
}
function log(...parts) {
  console.error(...parts);
  try {
    if ((statSync(logfile, {throwIfNoEntry:false})?.size ?? 0) > 1_000_000) truncateSync(logfile, 0);
    appendFileSync(logfile, new Date().toISOString() + ' ' + parts.join(' ') + '\n', {mode:0o600});
  } catch { /* logging must not disrupt forwarding */ }
}
function report(error) {
  // Git stderr may echo an origin that includes a credential.
  log(error.cmd ? 'Git operation failed (' + error.code + ')' : error.message);
}

const bootFile = join(updates, 'active.json');
const pinFile = join(updates, 'pin.json');
const releases = join(updates, 'releases');
await mkdir(releases, {recursive: true, mode: 0o700});
let persisted = await read(bootFile);
let pin = await readPin();
let active;
let standby;
let rejected;
let stopping = false;
const children = new Set();

async function releaseTree(commit) {
  if (!sha.test(commit)) throw Error('Invalid release commit');
  if (!component) return commit;
  const tree = await git('ls-tree', '-d', commit, '--', component);
  if (!tree) throw Error('Missing bridge component in release');
  return tree;
}
async function checkout(commit) {
  const root = join(releases, commit);
  // Detached releases keep long-lived connections and lazy imports on their own commit.
  if (!(await readFile(join(root, '.git'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }))) {
    await git('worktree', 'add', '--detach', ...(component ? ['--no-checkout'] : []), root, commit);
  }
  // A worktree's .git exists even if the separate component checkout was interrupted.
  const marker = join(root, '.bridge-checkout.json');
  if (component && (await read(marker))?.commit !== commit) {
    await git('-C', root, 'checkout', commit, '--', component);
    await save(marker, {commit});
  }
  return join(root, component);
}
async function start(commit, tree) {
  tree ??= await releaseTree(commit);
  const root = await checkout(commit);
  const child = fork(join(root, 'integrations', 'dsh', 'mac', 'bridge.mjs'), [], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
    env: { ...process.env, DSH_BRIDGE_SHARED_KEY: config.sharedKey, DSH_BRIDGE_REGISTRY: registry,
      DSH_DASHBOARD_HOST: config.dashboardHost, DSH_BRIDGE_PORT: '0',
      DSH_BRIDGE_PUBLIC_PORT: String(bridgePort), DSH_BRIDGE_IDLE_MS: '0',
      DSH_BRIDGE_LAUNCHD_SOCKET: '0', DSH_BRIDGE_MANAGED: '1', DSH_BRIDGE_COMMIT: commit,
      ...(config.appPath && {DSH_APP_PATH: config.appPath}),
      ...(config.processPattern && {DSH_PROCESS_PATTERN: config.processPattern}) }
  });
  const backend = {child, commit, tree, sockets: new Set(), port: 0, stopped: false};
  children.add(backend);
  const exited = new Promise(resolveExit => {
    child.once('error', resolveExit);
    child.once('exit', resolveExit);
  }).then(() => {
    backend.stopped = true;
    children.delete(backend);
    if (active === backend && !stopping) {
      rejected = backend.commit;
      if (pin?.commit !== backend.commit && standby && !standby.stopped) {
        active = standby;
        standby = null;
        log('Bridge rolled back to', active.commit);
      }
    }
  });
  try {
    const ready = new Promise((resolveReady, reject) => {
      child.on('message', message => {
        if (Number.isInteger(message?.bridgePort) && message.bridgePort > 0) resolveReady(message.bridgePort);
      });
      void exited.then(() => reject(Error('Bridge candidate exited before readiness')));
    });
    const timer = new AbortController();
    try {
      backend.port = await Promise.race([ready, delay(8000, undefined, {signal: timer.signal})
        .then(() => { throw Error('Bridge candidate failed to listen'); })]);
    } finally { timer.abort(); }
    const response = await fetch('http://127.0.0.1:' + backend.port + '/bridge/health', {
      headers: {'x-dsh-bridge-key': config.sharedKey}, signal: AbortSignal.timeout(3000)
    });
    if (!response.ok || !(await response.json()).ok || backend.stopped) throw Error('Bridge health check failed');
    return backend;
  } catch (error) {
    child.kill();
    throw error;
  }
}
function drain(backend) {
  if (!backend) return;
  backend.draining = true;
  if (!backend.sockets.size) backend.child.kill();
}
const listener = net.createServer(client => {
  const backend = active;
  if (!backend || backend.stopped) return client.destroy();
  const target = net.connect({port: backend.port, host: '127.0.0.1'});
  backend.sockets.add(client);
  client.on('error', () => target.destroy());
  target.on('error', () => client.destroy());
  target.on('close', () => {
    if (!target.readableEnded) client.destroy();
  });
  client.on('close', () => {
    target.destroy();
    backend.sockets.delete(client);
    if (backend.draining && !backend.sockets.size) backend.child.kill();
  });
  client.pipe(target).pipe(client);
});
async function publish({clearPrevious = false} = {}) {
  if (clearPrevious) {
    if (active.commit === persisted?.commit && persisted?.previous == null) return;
    const state = {commit: active.commit, previous: null};
    await save(bootFile, state);
    persisted = state;
    return;
  }
  const state = {commit: active.commit, previous: standby?.commit ?? null};
  // A fresh process has no in-memory standby, but active.json still carries the last
  // release for fallback. Only an explicit pin clears that persisted previous commit.
  if (state.commit === persisted?.commit && (state.previous === null || state.previous === persisted?.previous)) return;
  await save(bootFile, state);
  persisted = state;
}

const seed = await git('rev-parse', 'HEAD');
// Bind the layout to the enrolled seed, never to a candidate or dashboard input.
const component = await git('ls-tree', '-d', seed, '--', 'dsh-remote-host') ? 'dsh-remote-host' : '';
const startup = pin ? [pin.commit] : [persisted?.commit, persisted?.previous, seed];
for (const commit of new Set(startup)) {
  if (!commit) continue;
  try { active = await start(commit); break; } catch (error) { report(error); }
}
if (!active) throw Error(pin
  ? 'Pinned bridge release ' + pin.commit + ' is not available or healthy; refusing to run main'
  : 'No healthy bridge release is available');
if (pin) log('Update lock active; pinned to', pin.commit);
await new Promise((ready, reject) => {
  listener.once('error', reject);
  listener.listen({port: bridgePort, host: '127.0.0.1'}, ready);
});
log('Managed bridge listening on', bridgePort, 'at', active.commit);

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  for (const backend of children) backend.child.kill();
  process.exit(0);
});

while (!stopping) {
  try {
    pin = await readPin();
    if (pin) {
      if (!active || active.stopped || active.commit !== pin.commit) {
        const candidate = await start(pin.commit);
        const old = active;
        const oldStandby = standby;
        active = candidate;
        standby = null;
        await publish({clearPrevious: true});
        drain(old);
        drain(oldStandby);
        log('Activated pinned bridge release', pin.commit);
      } else if (standby) {
        const old = standby;
        standby = null;
        await publish({clearPrevious: true});
        drain(old);
      } else {
        await publish({clearPrevious: true});
      }
      await delay(interval);
      continue;
    }
    if (active.stopped) active = await start(persisted?.previous ?? active.commit);
    await publish();
    await git('fetch', '--no-tags', '--no-recurse-submodules', 'origin', 'refs/heads/main:refs/remotes/origin/main');
    const commit = await git('rev-parse', 'refs/remotes/origin/main');
    if (commit !== active.commit && commit !== rejected && commit !== active.unchanged) {
      await git('merge-base', '--is-ancestor', active.commit, commit);
      const tree = await releaseTree(commit);
      if (tree === active.tree) {
        // Keep reporting the actual running commit, not an unrelated monorepo change.
        active.unchanged = commit;
        await delay(interval);
        continue;
      }
      let candidate;
      try {
        candidate = await start(commit, tree);
        if (candidate.stopped) throw Error('Bridge candidate stopped before promotion');
      } catch (error) {
        rejected = commit;
        throw error;
      }
      const oldStandby = standby;
      standby = active;
      active = candidate;
      await publish();
      drain(oldStandby);
      log('Activated bridge release', commit);
    }
  } catch (error) { report(error); }
  await delay(interval);
}
