import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { chmod, chown, lstat, open, readFile, unlink } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, isIP } from 'node:net';
import { posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { documentReady, documentSocket, relayDocument } from './document-relay.mjs';
import { createDockerBackend } from './docker-backend.mjs';
import { assertTrustedTree, createExecutorStorage } from './storage.mjs';

const runFile = promisify(execFile);
const operation = '[a-z0-9][a-z0-9-]{0,47}';
const scope = '[a-f0-9]{64}';
const leaf = '[A-Za-z0-9][A-Za-z0-9._-]{0,127}';
const scopePath = new RegExp(`^/v1/scopes/(${scope})(/revoke|/finish|/files/(${operation}))?(?![\\s\\S])`);
const operationPath = new RegExp(`^/v1/operations/(${operation})(?:(/run|/renew)|/inputs/(${leaf})|/outputs/(${leaf}))?(?![\\s\\S])`);
const maxFileBytes = 10 * 1024 ** 3;
const maxMetadataBytes = 512 * 1024;

function protocolError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function sendJson(res, status, body) {
  if (res.destroyed || res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
  });
  res.end(json);
}

function inputLength(req) {
  const header = req.headers['content-length'];
  if (typeof header !== 'string' || !/^\d{1,11}$/.test(header)) {
    throw protocolError(411, 'content_length_required');
  }
  const bytes = Number(header);
  if (bytes > maxFileBytes) throw protocolError(413, 'input_too_large');
  return bytes;
}

async function requestJson(req, allowed) {
  const chunks = [];
  let bytes = 0;
  if (Number(req.headers['content-length']) > maxMetadataBytes) throw protocolError(413, 'metadata_too_large');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxMetadataBytes) throw protocolError(413, 'metadata_too_large');
    chunks.push(chunk);
  }
  let body;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    body = JSON.parse(json);
  } catch {
    throw protocolError(400, 'invalid_request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    throw protocolError(400, 'invalid_request');
  }
  return body;
}

const prepareFields = [
  'scope', 'operationId', 'expectedGeneration', 'recreate', 'inputs', 'outputs', 'command', 'timeoutSeconds',
];

function fingerprintBytes(fingerprint) {
  if (typeof fingerprint !== 'string') return undefined;
  const hex = fingerprint.replaceAll(':', '');
  return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : undefined;
}

function privateHost(host) {
  const ip = isIP(host);
  if (ip === 6) return host === '::1' || /^f[cd][\da-f]{2}:/i.test(host) || /^fe[89ab][\da-f]:/i.test(host);
  if (ip !== 4) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || first === 127 || first === 192 && second === 168 ||
    first === 172 && second >= 16 && second <= 31 || first === 100 && second >= 64 && second <= 127;
}

function validateListener(backend, listen) {
  if (!listen || typeof listen !== 'object') throw new TypeError('The broker needs a private listener.');
  if (backend === 'vmm') {
    const pin = fingerprintBytes(listen.clientFingerprint256);
    if (!privateHost(listen.host) || !Number.isInteger(listen.port) || listen.port < 1024 || listen.port > 65535 ||
        ![listen.caFile, listen.certFile, listen.keyFile].every(value => typeof value === 'string' && posix.isAbsolute(value)) ||
        !pin) throw new TypeError('The VMM broker needs a private address and mutual TLS credentials.');
    return pin;
  }
  if (backend !== 'container' || typeof listen.socketPath !== 'string' || !posix.isAbsolute(listen.socketPath) ||
      (listen.gid !== undefined && (!Number.isSafeInteger(listen.gid) || listen.gid < 0 || listen.gid > 0xfffffffe))) {
    throw new TypeError('The container broker needs a private Unix socket.');
  }
}

async function dispatch(req, res, { scheduler, backend, checkReady, publicNetwork, documents, poolMemberIdleMs }) {
  const { method, url } = req;
  if (backend === 'vmm' && method === 'GET' && url === '/v1/documents/readyz') {
    const ready = Boolean(documents && await documentReady(documents));
    return sendJson(res, ready ? 200 : 503, { ready, protocol: 1 });
  }
  if (backend === 'vmm' && method === 'POST' && url === '/v1/document') {
    if (!documents) throw protocolError(503, 'documents_unavailable');
    return relayDocument(documents, req, res);
  }
  if (method === 'GET' && url === '/readyz') {
    const ready = await Promise.resolve().then(checkReady).then(value => value !== false, () => false);
    return sendJson(res, ready ? 200 : 503, { ready, protocol: 1, backend,
      ...(publicNetwork && { network: 'public-ipv4' }), ...(poolMemberIdleMs && { poolMemberIdleMs }),
      ...(scheduler.finish && { workspaceLifetime: 'turn' }),
      ...(scheduler.readiness && { pool: scheduler.readiness() }) });
  }
  if (method === 'POST' && url === '/v1/prepare') {
    const request = await requestJson(req, prepareFields);
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    try {
      return sendJson(res, 200, await scheduler.prepare(request, controller.signal));
    } finally {
      res.off('close', disconnect);
    }
  }
  const where = scopePath.exec(url);
  if (where) {
    const [, identity, action, filesGeneration] = where;
    if (method === 'GET' && filesGeneration && !scheduler.finish) {
      return sendJson(res, 200, await scheduler.scope(identity, filesGeneration));
    }
    if (method === 'GET' && !action) return sendJson(res, 200, await scheduler.scope(identity));
    if (method === 'POST' && action === '/finish' && scheduler.finish) {
      const { operationId, generation } = await requestJson(req, ['operationId', 'generation']);
      if (typeof operationId !== 'string' || !new RegExp('^(?:' + operation + ')$').test(operationId)) {
        throw protocolError(400, 'invalid_operation');
      }
      return sendJson(res, 200, await scheduler.finish(identity, operationId, generation));
    }
    if (method === 'POST' && action === '/revoke') {
      const { generation, reason } = await requestJson(req, ['generation', 'reason']);
      const result = await scheduler.revoke(identity, generation, reason);
      return sendJson(res, 200, result ?? { ok: true });
    }
  }
  const which = operationPath.exec(url);
  if (which) {
    const [, id, action, alias, name] = which;
    if (method === 'DELETE' && !action && !alias && !name) {
      const result = await scheduler.cancel(id);
      return sendJson(res, 200, result ?? { ok: true });
    }
    if (method === 'POST' && action === '/renew') {
      await requestJson(req, []);
      return sendJson(res, 200, await scheduler.renew(id));
    }
    if (method === 'POST' && action === '/run') return sendJson(res, 200, await scheduler.run(id));
    if (method === 'PUT' && alias) {
      const bytes = inputLength(req);
      const controller = new AbortController();
      const abort = () => controller.abort();
      req.once('aborted', abort);
      req.setTimeout(30_000, abort);
      try {
        const result = await scheduler.putInput(id, alias, bytes, req, controller.signal);
        return sendJson(res, 200, result);
      } finally {
        req.off('aborted', abort);
        req.setTimeout(0);
      }
    }
    if (method === 'GET' && name) {
      const { bytes, stream } = await scheduler.openOutput(id, name);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.setTimeout(30_000, () => res.destroy());
      await pipeline(stream, res);
      return;
    }
  }
  throw protocolError(404, 'not_found');
}

async function removeStaleSocket(socketPath) {
  const before = await lstat(socketPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!before) return;
  if (!before.isSocket() || before.uid !== 0) throw new Error('Unexpected file at the broker socket path.');
  const stale = await new Promise(resolve => {
    const peer = connect(socketPath);
    peer.setTimeout(1000);
    peer.once('connect', () => { peer.destroy(); resolve(false); });
    peer.once('timeout', () => { peer.destroy(); resolve(false); });
    peer.once('error', error => resolve(error.code === 'ECONNREFUSED'));
  });
  const after = await lstat(socketPath);
  if (!stale || !after.isSocket() || after.dev !== before.dev || after.ino !== before.ino) {
    throw new Error('The broker socket is already in use.');
  }
  await unlink(socketPath);
}

export async function startExecutorServer({ backend = 'vmm', listen, scheduler, checkReady, publicNetwork = false, documents, poolMemberIdleMs }) {
  const fingerprint = validateListener(backend, listen);
  const handler = (req, res) => {
    res.setHeader('Connection', 'close');
    if (fingerprint) {
      const peer = fingerprintBytes(req.socket.getPeerCertificate().fingerprint256);
      if (!req.socket.authorized || !peer || !timingSafeEqual(peer, fingerprint)) {
        sendJson(res, 403, { error: 'client_not_authorized' });
        return;
      }
    }
    void dispatch(req, res, { scheduler, backend, checkReady, publicNetwork, documents, poolMemberIdleMs }).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      const recognized = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 &&
        typeof error.code === 'string' && /^[a-z0-9_]{1,64}$/.test(error.code);
      sendJson(res, recognized ? error.status : 500, { error: recognized ? error.code : 'broker_error' });
    });
  };
  const options = { requestTimeout: 45 * 60_000, headersTimeout: 15_000, maxHeaderSize: 8192 };
  let server;
  if (backend === 'vmm') {
    const [ca, cert, key] = await Promise.all([listen.caFile, listen.certFile, listen.keyFile].map(file => readFile(file)));
    server = createHttpsServer({ ...options, ca, cert, key, requestCert: true, rejectUnauthorized: true,
      minVersion: 'TLSv1.2', handshakeTimeout: 10_000 }, handler);
  } else {
    await assertTrustedTree(posix.dirname(listen.socketPath));
    await removeStaleSocket(listen.socketPath);
    server = createHttpServer(options, handler);
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    const done = () => { server.off('error', reject); resolve(); };
    if (backend === 'vmm') server.listen(listen.port, listen.host, done);
    else server.listen(listen.socketPath, done);
  });
  if (backend === 'container') {
    try {
      if (listen.gid !== undefined) await chown(listen.socketPath, 0, listen.gid);
      await chmod(listen.socketPath, listen.gid === undefined ? 0o600 : 0o660);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  return server;
}

function dockerRecovery(settings) {
  const docker = settings.dockerPath ?? '/usr/local/bin/docker';
  const socket = settings.socketPath ?? '/var/run/docker.sock';
  const instance = settings.instanceId;
  const control = (...args) => runFile(docker, ['--host', `unix://${socket}`, ...args], {
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    env: { HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' },
  }).then(result => result.stdout.trim());
  return async (_generation, _slot, id) => {
    const name = `chat-exec-${instance}-${id}`;
    const list = () => control('container', 'ls', '-aq', '--no-trunc', '--filter', `name=^/${name}$`);
    try {
      const found = await list();
      if (!found) return true;
      if (!/^[a-f0-9]{64}$/.test(found)) return false;
      const inspected = JSON.parse(await control('container', 'inspect', '--format', '{{json .}}', found));
      const labels = inspected.Config?.Labels;
      if (inspected.Id !== found || inspected.Name !== `/${name}` ||
          labels?.['app.chat.executor.instance'] !== instance || labels?.['app.chat.executor.operation'] !== id) return false;
      await control('container', 'rm', '--force', found);
      return !await list();
    } catch {
      return false;
    }
  };
}

export async function configFromFile(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || info.size > maxMetadataBytes) {
      throw new TypeError('The broker needs a trusted root-owned configuration file.');
    }
    return JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
}

export async function assertLedger(dbPath) {
  if (typeof dbPath !== 'string' || !posix.isAbsolute(dbPath) || posix.normalize(dbPath) !== dbPath ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(posix.basename(dbPath))) throw new TypeError('Invalid ledger path.');
  await assertTrustedTree(posix.dirname(dbPath));
  for (const suffix of ['', '-wal', '-shm', '-journal', '.writer', '.writer-journal']) {
    const info = await lstat(dbPath + suffix).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info && (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022))) {
      throw new Error('Unsafe executor ledger.');
    }
  }
}

async function main(path) {
  if (process.platform !== 'linux' || process.geteuid() !== 0 || !path) throw new Error('The broker requires a Linux executor and config path.');
  const config = await configFromFile(path);
  const backend = config.backend ?? 'vmm';
  validateListener(backend, config.listen);
  const publicNetwork = Object.hasOwn(config, 'publicNetwork');
  if (publicNetwork && backend !== 'vmm') throw new Error('Public task networking requires the VMM backend.');
  const verifyPublicNetwork = publicNetwork ? async () => {
    const helper = fileURLToPath(new URL('./public-network.py', import.meta.url));
    const { stdout } = await runFile('/usr/bin/python3', ['-I', '-B', helper, 'check', path], {
      timeout: 4_000, maxBuffer: 16 * 1024, env: { LANG: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
    });
    return stdout.trim();
  } : undefined;
  process.umask(0o077);
  await assertLedger(config.dbPath);
  const limits = config.limits ?? {};
  const docker = config.docker;
  if (config.poolMember && (backend !== 'vmm' || docker.slots.length !== 1 || limits.maxEnvironments !== 1 ||
      limits.maxConcurrent !== 1 || config.documents || !Number.isSafeInteger(limits.idleMs))) {
    throw new TypeError('A dedicated execution guest must have one slot and only run executor tasks.');
  }
  const storage = createExecutorStorage({ inputRoot: docker.inputRoot, slots: docker.slots,
    workBytes: limits.workBytes, minFreeInputBytes: limits.minFreeInputBytes, recover: dockerRecovery(docker) });
  const engine = createDockerBackend({ ...docker, verifyPublicNetwork, verifyMounts: input => storage.verifyMounts(input) });
  const checkReady = async () => {
    await storage.assertReady();
    await engine.assertReady();
  };
  await checkReady();
  const { createScheduler } = await import('./scheduler.mjs');
  const scheduler = await createScheduler({ ...limits, dbPath: config.dbPath, backend: engine, storage, slots: docker.slots });
  const server = await startExecutorServer({ backend, listen: config.listen, scheduler, checkReady, publicNetwork,
    poolMemberIdleMs: config.poolMember ? limits.idleMs : undefined,
    documents: config.documents === true ? documentSocket : undefined });
  console.log(`[chat-executor] Listening with the ${backend} backend.`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.closeAllConnections();
    server.close(async () => {
      try {
        await scheduler.close();
      } catch {
        console.error('[chat-executor] Could not close the broker cleanly.');
        process.exitCode = 1;
      }
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function invokedAsMain() {
  if (!process.argv[1]) return false;
  try {
    // Node resolves the release's current symlink before setting import.meta.url.
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedAsMain()) {
  main(process.argv[2]).catch(error => {
    const reason = /^[a-z0-9_]{1,64}$/.test(error?.reason ?? '') ? ` (${error.reason})` : '';
    console.error(`[chat-executor] Could not start the broker${reason}.`);
    process.exit(1);
  });
}
