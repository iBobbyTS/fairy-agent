import { execFile, spawn } from 'node:child_process';
import { X509Certificate, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const guestApi = 'SYNO.Virtualization.API.Guest';
const templateDescription = 'Agent Chat one-turn executor template v1';
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const macPattern = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const apiEnv = { LANG: 'C', PATH: '/usr/local/bin:/usr/syno/bin:/usr/bin:/bin' };

export function createSynologyCloner({ template, slots, memory, idleMs, db, client, invoke = run, configure = configureGuest }) {
  db.exec(`CREATE TABLE IF NOT EXISTS vm_clones (
    slot TEXT PRIMARY KEY, epoch TEXT NOT NULL, uuid TEXT UNIQUE, fingerprint TEXT
  )`);
  const addresses = new Map(slots.map(({ id, host }) => [id, host]));
  const get = slot => db.prepare('SELECT * FROM vm_clones WHERE slot=?').get(slot);
  const locks = new Map();
  function exclusive(slot, action) {
    const result = (locks.get(slot) ?? Promise.resolve()).then(action);
    const tail = result.catch(() => {});
    locks.set(slot, tail);
    void tail.then(() => { if (locks.get(slot) === tail) locks.delete(slot); });
    return result;
  }

  function cloneName(epoch) {
    if (!idPattern.test(epoch)) throw new Error('Invalid VM clone generation.');
    return 'agent-exec-turn-' + epoch.replaceAll('-', '');
  }

  async function api(endpoint, method, params = {}, signal) {
    const args = Object.entries(params).map(([key, value]) => key + '=' + JSON.stringify(value));
    const { stdout } = await invoke('/usr/syno/bin/synowebapi', [
      '--exec', 'api=' + endpoint, 'method=' + method, 'version=1', ...args,
    ], { signal, timeout: 30_000, maxBuffer: 2 * 1024 ** 2, env: apiEnv });
    const reply = JSON.parse(stdout);
    if (!reply.success) {
      const error = new Error('DSM rejected ' + method);
      error.dsmCode = reply.error?.code;
      throw error;
    }
    return reply.data;
  }

  async function read(endpoint, method, params, signal = AbortSignal.timeout(8000)) {
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    for (let backoff = 250; ; backoff = Math.min(1000, backoff + 250)) {
      waiting.throwIfAborted();
      try {
        return await api(endpoint, method, params, waiting);
      } catch (error) {
        // DSM occasionally rejects read-only queries while a clone or deletion
        // is committing. Wait for an observation instead of treating it as absence.
        if (error.dsmCode !== 402) throw error;
        await delay(backoff, undefined, { signal: waiting });
      }
    }
  }

  async function lookup(name, signal) {
    const { guests } = await read(guestApi, 'list', {}, signal);
    const matches = guests.filter(guest => guest.guest_name === name);
    if (matches.length > 1 || (matches.length && !idPattern.test(matches[0].guest_id))) {
      throw new Error('Ambiguous DSM executor identity.');
    }
    return matches.length ? read(guestApi, 'get', { guest_id: matches[0].guest_id }, signal) : undefined;
  }

  function verify(info, name, id, description) {
    const nic = info?.vnics?.[0];
    if (info?.guest_id !== id || info.guest_name !== name || info.autorun !== 0 ||
        info.vnics?.length !== 1 || nic?.network_id !== template.networkId || nic.model !== 1 ||
        !macPattern.test(nic.mac) || info.description !== description) {
      throw new Error('DSM executor identity or isolated NIC changed.');
    }
  }

  async function check(signal) {
    const info = await read(guestApi, 'get', { guest_id: template.id }, signal);
    verify(info, template.name, template.id, templateDescription);
    if (info.status !== 'shutdown' || info.vram_size !== memory) {
      throw new Error('The sealed execution template must be off and match vmMemoryMiB.');
    }
    const { networks } = await read('SYNO.Virtualization.Network', 'list', {}, signal);
    if (!networks.some(network => network.network_id === template.networkId && network.type === 'private')) {
      throw new Error('The execution template must be on the isolated VMM network.');
    }
  }

  async function inspect(row, signal) {
    const name = cloneName(row.epoch);
    const info = await lookup(name, signal);
    if (!info) return;
    if (!row.uuid && info.status !== 'shutdown') return;
    verify(info, name, row.uuid ?? info.guest_id, templateDescription);
    return info;
  }

  async function waitUntil(read, signal, message) {
    while (!signal.aborted) {
      const match = await read(signal);
      if (match) return match;
      await delay(1000, undefined, { signal });
    }
    throw new Error(message);
  }

  function provision(slot, epoch, signal) {
    return exclusive(slot, async () => {
      signal.throwIfAborted();
      if (!addresses.has(slot)) throw new Error('Unknown execution VM slot.');
      const row = get(slot);
      if (row?.epoch !== undefined && row.epoch !== epoch) throw new Error('Execution VM slot still has a clone.');
      if (row?.uuid) return;
      const name = cloneName(epoch);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(85_000)]);
      if (!row) {
        await check(deadline);
        if (await lookup(name, deadline)) throw new Error('An unowned DSM clone has the requested name.');
        deadline.throwIfAborted();
        db.prepare('INSERT INTO vm_clones (slot,epoch) VALUES (?,?)').run(slot, epoch);
        // Record intent first. A timeout cannot prove DSM did not accept the request.
        try {
          await api('SYNO.Virtualization.Guest.Action', 'clone', {
            guest_id: template.id, name, clone_num: 1,
          }, deadline);
        } catch (error) {
          const notStarted = error.syscall === 'spawn /usr/syno/bin/synowebapi' &&
            (error.code === 'ENOENT' || error.code === 'EACCES');
          if (error.dsmCode !== undefined || notStarted) {
            db.prepare('DELETE FROM vm_clones WHERE slot=? AND epoch=?').run(slot, epoch);
            throw error;
          }
        }
      }
      const info = await waitUntil(async active => {
        const found = await inspect({ epoch }, active);
        return found?.status === 'shutdown' ? found : undefined;
      }, deadline, 'DSM did not finish cloning the executor.');
      if (info.guest_id === template.id || info.vram_size !== memory) throw new Error('Unexpected clone resources.');
      db.prepare('UPDATE vm_clones SET uuid=? WHERE slot=? AND epoch=?').run(info.guest_id, slot, epoch);
      signal.throwIfAborted();
    });
  }

  async function powerInfo(slot, signal) {
    const row = get(slot);
    if (!row?.uuid) return;
    const info = await inspect(row, signal);
    if (!info || info.vram_size !== memory) throw new Error('The allocated execution VM is missing or was modified.');
    return info;
  }

  const power = {
    async status(slot, signal) {
      const info = await powerInfo(slot, signal);
      if (!info || info.status === 'shutdown') return 'off';
      if (info.status === 'running') return 'on';
      return 'transitioning';
    },
    start: (slot, signal) => exclusive(slot, async () => {
      const info = await powerInfo(slot, signal);
      if (info?.status !== 'shutdown') throw new Error('Execution VM is not stopped.');
      await api(guestApi + '.Action', 'poweron', { guest_id: info.guest_id }, signal).catch(error => {
        if ((!error.killed && !error.signal) || signal.aborted) throw error;
      });
    }),
    stop: (slot, signal) => exclusive(slot, async () => {
      const info = await powerInfo(slot, signal);
      if (!info || info.status === 'shutdown') return;
      await api(guestApi + '.Action', 'shutdown', { guest_id: info.guest_id }, signal).catch(error => {
        if ((!error.killed && !error.signal) || signal.aborted) throw error;
      });
    }),
  };

  function endpoint(slot, signal) {
    return exclusive(slot, async () => {
      const row = get(slot);
      const host = addresses.get(slot);
      if (!row?.uuid || !host) throw new Error('The execution VM is not allocated.');
      let fingerprint = row.fingerprint;
      if (!fingerprint) {
        const info = await powerInfo(slot, signal);
        if (info.status !== 'running') throw new Error('The execution VM is not running.');
        fingerprint = await configure({ id: row.uuid, host, mac: info.vnics[0].mac, client, idleMs, signal });
        db.prepare('UPDATE vm_clones SET fingerprint=? WHERE slot=? AND epoch=?').run(fingerprint, slot, row.epoch);
      }
      return { host, port: 8443, serverFingerprint256: fingerprint };
    });
  }

  function destroy(slot, epoch) {
    return exclusive(slot, async () => {
      const row = get(slot);
      if (!row) return;
      if (row.epoch !== epoch) throw new Error('Refusing to destroy a different execution VM generation.');
      const deadline = AbortSignal.timeout(110_000);
      let info = await inspect(row, deadline);
      if (!info && !row.uuid) {
        // An ambiguous clone request may still complete later. Keep the intent for the next sweep.
        throw new Error('Waiting to reconcile an unconfirmed DSM clone request.');
      }
      if (info) {
        if (info.guest_id === template.id) throw new Error('Refusing to destroy the execution template.');
        db.prepare('UPDATE vm_clones SET uuid=? WHERE slot=? AND epoch=?').run(info.guest_id, slot, epoch);
        if (info.status !== 'shutdown') {
          await api(guestApi + '.Action', 'poweroff', { guest_id: info.guest_id }, deadline)
            .catch(async error => {
              const observed = await inspect(row, deadline);
              if (observed && observed.status !== 'shutdown' && !error.killed) throw error;
            });
          await waitUntil(async signal => {
            info = await inspect(row, signal);
            return !info || info.status === 'shutdown';
          }, deadline, 'DSM did not stop the execution clone.');
        }
        if (info) await api('SYNO.Virtualization.Guest', 'delete', { guest_id: info.guest_id }, deadline);
        await waitUntil(async signal => !await inspect(row, signal), deadline, 'DSM did not delete the execution clone.');
      }
      db.prepare('DELETE FROM vm_clones WHERE slot=? AND epoch=?').run(slot, epoch);
    });
  }

  return { check, provision, power, endpoint, destroy };
}

async function configureGuest({ id, host, mac, client, idleMs, signal }) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-exec-tls-'));
  const file = name => join(directory, name);
  const options = { signal, timeout: 10_000, env: apiEnv };
  try {
    await writeFile(file('extensions'), [
      'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature',
      'extendedKeyUsage=serverAuth', 'subjectAltName=IP:' + host, '',
    ].join('\n'));
    await run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-keyout', file('key'), '-out', file('csr'), '-subj', '/CN=agent-execution-clone'], options);
    await run('openssl', ['x509', '-req', '-sha256', '-days', '7', '-in', file('csr'),
      '-CA', client.caFile, '-CAkey', client.signingKeyFile, '-set_serial', '0x' + randomBytes(16).toString('hex'),
      '-extfile', file('extensions'), '-out', file('cert')], options);
    const [cert, key, ca] = await Promise.all([readFile(file('cert'), 'utf8'), readFile(file('key'), 'utf8'),
      readFile(client.caFile, 'utf8')]);
    const child = spawn('python3', ['-I', '-B', new URL('./vmm-clone-qga.py', import.meta.url).pathname, id],
      { signal, timeout: 65_000,
        env: { ...apiEnv, LD_LIBRARY_PATH: '/var/packages/Virtualization/target/lib' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let diagnostic = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => { if (diagnostic.length < 256) diagnostic += text.slice(0, 256); });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(
        'The clone did not accept its identity (' + diagnostic.trim().split('\n').at(-1)?.replace(/[^a-z_]/g, '') + ').',
      )));
      child.stdin.once('error', reject);
    });
    child.stdin.end(JSON.stringify({ host, mac, cert, key, ca, idleMs }));
    await result;
    return new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
