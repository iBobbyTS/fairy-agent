import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { posix } from 'node:path';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { checkServerIdentity } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { assertLedger, configFromFile, startExecutorServer } from './broker.mjs';
import { createSynologyCloner } from './vmm-clones.mjs';
import { createDocumentPower } from './document-power.mjs';
import { createVmPowerPool } from './vmm-pool-power.mjs';
import { createVmPoolScheduler, openPoolLedger } from './vmm-pool-scheduler.mjs';

const runFile = promisify(execFile);
const guestApi = 'SYNO.Virtualization.API.Guest';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exactInt = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const fail = (status, code) => Object.assign(new Error(code), { status, code });
const scope = cfg => cfg && typeof cfg === 'object' && !Array.isArray(cfg);
const privateIp = host => isIP(host) === 4 && /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)/.test(host);

function absolute(file) {
  return typeof file === 'string' && posix.isAbsolute(file) && posix.normalize(file) === file && !file.includes('\0');
}

export function validatePoolConfig(config, defaults) {
  if (!scope(config) || !scope(defaults)) throw new TypeError('Invalid VMM pool config.');
  const keys = ['workspaceIdleMs', 'maxEnvironments', 'vmIdleMs', 'maxPoweredVms', 'vmMemoryMiB'];
  if (!scope(config.policy ?? {}) || Object.keys(config.policy ?? {}).some(key => !keys.includes(key))) {
    throw new TypeError('Unknown VMM pool policy.');
  }
  const policy = { ...defaults, ...config.policy };
  if (!exactInt(policy.workspaceIdleMs, 1000, 365 * 86_400_000) ||
      !exactInt(policy.vmIdleMs, 1000, policy.workspaceIdleMs) ||
      !exactInt(policy.vmMemoryMiB, 2048, 32768) ||
      !exactInt(policy.maxEnvironments, 1, 64) ||
      !exactInt(policy.maxPoweredVms, 1, policy.maxEnvironments)) {
    throw new TypeError('Pool VM count or policy is out of range.');
  }
  if (!absolute(config.dbPath) || !scope(config.client) ||
      !['caFile', 'certFile', 'keyFile'].every(key => absolute(config.client[key])) ||
      typeof config.publicNetwork !== 'boolean') throw new TypeError('Invalid VMM pool connection settings.');
  if (config.documentGuest !== undefined) {
    const doc = config.documentGuest;
    if (!scope(doc) || !uuid.test(doc.id) || !uuid.test(doc.networkId) || doc.id === config.template?.id ||
        !privateIp(doc.host) || !exactInt(doc.port, 1024, 65_535) || doc.host === config.listen?.host ||
        !/^[a-f0-9]{64}$/.test(doc.serverFingerprint256) ||
        !['caFile', 'certFile', 'keyFile'].every(key => absolute(doc[key]))) {
      throw new TypeError('Invalid managed document guest.');
    }
  }
  if (config.template !== undefined) {
    const template = config.template;
    if (!scope(template) || !uuid.test(template.id) || !uuid.test(template.networkId) ||
        !/^agent-exec-template(?:-[a-z0-9-]{1,35})?$/.test(template.name ?? '') ||
        config.guests !== undefined || !absolute(config.client.signingKeyFile) ||
        !Array.isArray(config.addresses) || config.addresses.length < policy.maxEnvironments ||
        new Set(config.addresses).size !== config.addresses.length ||
        config.addresses.some(host => !/^10\.231\.86\.(?:[2-9]|1[0-4])$/.test(host ?? ''))) {
      throw new TypeError('Invalid execution VM template or isolated addresses.');
    }
    const guests = config.addresses.slice(0, policy.maxEnvironments).map(host => ({ id: host, host }));
    return { ...config, policy, guests };
  }
  if (!Array.isArray(config.guests) || config.guests.length !== policy.maxEnvironments) {
    throw new TypeError('Invalid fixed VMM pool guest count.');
  }
  const guests = config.guests.map(guest => {
    if (!scope(guest) || !uuid.test(guest.id) || !privateIp(guest.host) ||
        !exactInt(guest.port ?? 8443, 1024, 65_535) ||
        !/^[0-9a-f]{64}$/.test(guest.serverFingerprint256 ?? '')) throw new TypeError('Invalid dedicated VM endpoint.');
    return { id: guest.id, host: guest.host, port: guest.port ?? 8443, serverFingerprint256: guest.serverFingerprint256 };
  });
  if (new Set(guests.map(guest => guest.id)).size !== guests.length ||
      new Set(guests.map(guest => guest.host)).size !== guests.length ||
      new Set(guests.map(guest => guest.serverFingerprint256)).size !== guests.length) {
    throw new TypeError('Each execution VM needs a unique UUID, address, and pinned certificate.');
  }
  return { ...config, policy, guests };
}

export function createSynologyPower({ guests, vmMemoryMiB, invoke = runFile }) {
  const allowed = new Set(guests.map(guest => guest.id));
  async function api(id, method, signal) {
    if (!allowed.has(id)) throw fail(403, 'vm_not_allowed');
    let stdout;
    try {
      ({ stdout } = await invoke('/usr/syno/bin/synowebapi', [
        '--exec', 'api=' + guestApi + (method === 'get' ? '' : '.Action'),
        'method=' + method, 'version=1', 'guest_id=' + JSON.stringify(id),
      ], { signal, timeout: 15_000, maxBuffer: 128 * 1024, env: { LANG: 'C', PATH: '/usr/syno/bin:/usr/bin:/bin' } }));
    } catch (error) {
      // DSM may accept an action and finish it after the local CLI times out.
      // The controller still has to observe the target state before proceeding.
      if (method !== 'get' && error?.killed && !signal?.aborted) return;
      throw error;
    }
    const reply = JSON.parse(stdout);
    if (reply.success !== true) throw fail(503, 'vm_power_unavailable');
    return reply.data;
  }
  return {
    async status(id, signal) {
      const info = await api(id, 'get', signal);
      if (info?.guest_id !== id || info.vram_size !== vmMemoryMiB || info.autorun !== 0) {
        throw fail(503, 'vm_configuration_changed');
      }
      if (info.status === 'running') return 'on';
      if (info.status === 'shutdown') return 'off';
      if (['booting', 'shutting_down', 'preparing'].includes(info.status)) return 'transitioning';
      throw fail(503, 'vm_power_unavailable');
    },
    start: (id, signal) => api(id, 'poweron', signal),
    stop: (id, signal) => api(id, 'shutdown', signal),
  };
}

function pinnedEndpoint(guest, credentials) {
  return { ...credentials, host: guest.host, port: guest.port, agent: false, minVersion: 'TLSv1.2',
    checkServerIdentity(host, peer) {
      if (peer.fingerprint256?.replaceAll(':', '').toLowerCase() !== guest.serverFingerprint256) {
        return fail(503, 'guest_identity_changed');
      }
      return checkServerIdentity(host, peer);
    },
  };
}

async function loadCredentials(client) {
  const [ca, cert, key] = await Promise.all([client.caFile, client.certFile, client.keyFile].map(file => readFile(file)));
  return { ca, cert, key, minVersion: 'TLSv1.2', rejectUnauthorized: true };
}

// Only the NAS controller knows how to wake this specific guest. Readiness never starts it.
export async function pooledDocuments(guest, powerFactory = createDocumentPower) {
  const credentials = await loadCredentials(guest);
  const power = powerFactory({ guest, async probe(signal) {
    try {
      const result = await transport(guest, credentials, signal).json('GET', '/v1/documents/readyz', undefined, undefined, 2500);
      return result.ready === true && result.protocol === 1;
    } catch { return false; }
  }});
  // The guest admits one parse at a time. Apply backpressure before reading the
  // body; a cold boot must not release a burst of competing requests into it.
  const waiting = new Set();
  let occupied = false;
  async function enter(signal) {
    signal.throwIfAborted();
    if (!occupied) { occupied = true; return; }
    if (waiting.size >= 8) throw fail(503, 'document_queue_full');
    const slot = Promise.withResolvers();
    waiting.add(slot);
    using listener = addAbortListener(signal, () => {
      if (waiting.delete(slot)) slot.reject(signal.reason);
    });
    await slot.promise;
  }
  function leave() {
    const next = waiting.values().next().value;
    if (!next) { occupied = false; return; }
    waiting.delete(next);
    next.resolve();
  }
  return {
    ready: () => power.ready(AbortSignal.timeout(2200)),
    close: () => power.close(),
    async withRequest(signal, use) {
      const admission = AbortSignal.any([signal, AbortSignal.timeout(240_000)]);
      await enter(admission);
      let release;
      try {
        release = await power.acquire(admission);
        signal.throwIfAborted();
        return await use((options, callback) => request({ ...pinnedEndpoint(guest, credentials), ...options, path: '/v1/document' }, callback));
      } finally {
        release?.();
        leave();
      }
    },
  };
}

function transport(guest, credentials, signal) {
  const exchange = async (method, path, body, bytes, timeout) => {
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(timeout ?? 5000)].filter(Boolean));
    const stream = body !== undefined && bytes !== undefined;
    const encoded = body === undefined || stream ? body : JSON.stringify(body);
    const headers = body === undefined ? {} : {
      'Content-Type': stream ? 'application/octet-stream' : 'application/json',
      'Content-Length': stream ? bytes : Buffer.byteLength(encoded),
    };
    let upload;
    const output = new Promise((resolve, reject) => {
      const req = request({ ...pinnedEndpoint(guest, credentials), method, path, headers, signal: lifetime }, response => {
        if (response.statusCode !== 200) {
          response.destroy();
          reject(fail(response.statusCode, 'guest_request_rejected'));
        } else resolve(response);
      });
      req.once('error', reject);
      if (stream) upload = pipeline(body, req, { signal: lifetime });
      else req.end(encoded);
    });
    const [response] = await Promise.all([output, upload]);
    return response;
  };
  return {
    async json(method, path, body, bytes, timeout) {
      const response = await exchange(method, path, body, bytes, timeout ?? (bytes === undefined ? 5000 : 30 * 60_000));
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 4 * 1024 ** 2) throw fail(502, 'guest_response_too_large');
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks));
    },
    async open(path) {
      const stream = await exchange('GET', path, undefined, undefined, 30 * 60_000);
      const header = stream.headers['content-length'];
      if (typeof header !== 'string' || !/^\d{1,11}$/.test(header) || Number(header) > 10 * 1024 ** 3) {
        stream.destroy();
        throw fail(502, 'invalid_guest_output');
      }
      return { bytes: Number(header), stream };
    },
  };
}

async function connectGuest(guest, credentials, policy, publicNetwork, signal) {
  const deadline = AbortSignal.timeout(90_000);
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const checkClient = transport(guest, credentials, waiting);
  while (!waiting.aborted) {
    try {
      const ready = await checkClient.json('GET', '/readyz');
      if (ready?.ready !== true || ready.protocol !== 1 || ready.backend !== 'vmm' ||
          ready.poolMemberIdleMs !== policy.workspaceIdleMs ||
          (ready.network === 'public-ipv4') !== publicNetwork) throw fail(503, 'guest_profile_mismatch');
      return transport(guest, credentials, signal);
    } catch (error) {
      if (error.code === 'guest_profile_mismatch' || error.code === 'guest_identity_changed' ||
          error.code && (error.code.startsWith('ERR_TLS') || error.code.startsWith('CERT_'))) throw error;
      await delay(750, undefined, { signal: waiting });
    }
  }
  throw fail(503, 'guest_not_ready');
}

async function main(path, defaultsPath) {
  if (process.platform !== 'linux' || process.geteuid() !== 0 || !path || !defaultsPath) {
    throw new Error('The VMM pool requires a Linux host and explicit config and defaults paths.');
  }
  process.umask(0o077);
  const { dbPath, client, listen, guests, documentGuest, template, publicNetwork, policy } = validatePoolConfig(
    await configFromFile(path), await configFromFile(defaultsPath),
  );
  await assertLedger(dbPath);
  const credentials = await loadCredentials(client);
  const documents = documentGuest && await pooledDocuments(documentGuest);
  if (documents) await documents.ready();
  const indexed = new Map(guests.map(guest => [guest.id, guest]));
  const ledger = openPoolLedger(dbPath);
  const owned = ledger.db.prepare(`SELECT guest FROM environments WHERE guest IS NOT NULL
    UNION SELECT slot FROM vm_standby
    UNION SELECT guest FROM power`).all();
  if (owned.some(row => !indexed.has(row.guest))) {
    throw new Error('Drain the recorded execution VMs before removing them from the pool.');
  }
  const disposable = template && createSynologyCloner({
    template, slots: guests, memory: policy.vmMemoryMiB, idleMs: policy.workspaceIdleMs, db: ledger.db, client,
  });
  if (disposable) {
    await disposable.check();
    const orphan = ledger.db.prepare(`SELECT 1 FROM vm_clones AS clone
      WHERE NOT EXISTS (SELECT 1 FROM environments WHERE guest=clone.slot AND epoch=clone.epoch)
        AND NOT EXISTS (SELECT 1 FROM vm_standby WHERE slot=clone.slot AND epoch=clone.epoch)`).get();
    if (orphan) throw new Error('Reconcile the recorded execution clone before starting the broker.');
    // In-flight tool requests cannot survive a controller restart. Reclaim their
    // VMs from the durable inventory without assigning them to a new turn.
    ledger.db.exec(`UPDATE environments SET state='destroyed', reason='executor_restarted',
      generation=COALESCE(generation,epoch), inputs='[]' WHERE guest IS NOT NULL AND state!='destroyed';
      UPDATE vm_standby SET state='draining';`);
  }
  const power = createVmPowerPool({
    guests, state: ledger.power, maxPoweredVms: policy.maxPoweredVms, vmIdleMs: policy.vmIdleMs,
    power: disposable?.power ?? createSynologyPower({ guests, vmMemoryMiB: policy.vmMemoryMiB }),
    canStopGuest: disposable
      ? id => !ledger.db.prepare('SELECT 1 FROM vm_standby WHERE slot=?').get(id) &&
        !ledger.db.prepare("SELECT 1 FROM environments WHERE guest=? AND state!='destroyed'").get(id)
      : id => !ledger.db.prepare('SELECT 1 FROM environments WHERE guest=? AND lease_until>?').get(id, Date.now()),
    ...(disposable && { quarantined: id => Boolean(ledger.db.prepare(`SELECT 1 FROM vm_standby WHERE slot=? AND state='draining'
      UNION SELECT 1 FROM environments WHERE guest=? AND state='destroyed'`).get(id, id)) }),
    onError: error => console.error('[chat-executor-pool] power check:', error.message),
  });
  if (!disposable && !await power.check()) throw new Error('Verify dedicated VM settings and the number of powered-on execution VMs.');
  const scheduler = createVmPoolScheduler({
    ...policy, db: ledger.db, guests, power, disposable,
    standbyPolicy: disposable && { maxPoweredVms: policy.maxPoweredVms, idleMs: policy.vmIdleMs, prewarm: false },
    upstream: async (id, signal) => connectGuest(
      disposable ? await disposable.endpoint(id, signal) : indexed.get(id), credentials, policy, publicNetwork, signal,
    ),
  });
  const server = await startExecutorServer({
    backend: 'vmm', listen, scheduler, publicNetwork, documents, checkReady: () => scheduler.readiness?.().ready ?? true,
  });
  if (disposable) void scheduler.sweep().catch(error => console.error('[chat-executor-pool]', error.message));
  for (const name of ['SIGINT', 'SIGTERM']) {
    process.once(name, () => {
      // The process supervisor bounds shutdown. Guest brokers expire abandoned task leases independently.
      server.close();
      server.closeAllConnections();
      documents?.close();
      void scheduler.close().then(() => power.close()).then(() => { ledger.close(); process.exit(0); });
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv[2], process.argv[3]).catch(error => {
    console.error('[chat-executor-pool]', error.message);
    process.exitCode = 1;
  });
}
