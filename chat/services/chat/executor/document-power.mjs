import { execFile } from 'node:child_process';
import { addAbortListener } from 'node:events';
import timers from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const guestApi = 'SYNO.Virtualization.API.Guest';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const mac = /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i;
const text = value => typeof value === 'string' && value.trim().length > 0;
const unavailable = () => Object.assign(new Error('Document VM unavailable.'), { status: 503, code: 'documents_unavailable' });

export function createDocumentPower({ guest, probe, invoke = run, idleMs = 90_000, timeoutMs = 240_000, pollMs = 2_000 }) {
  const { id, name, networkId, mac: address, description } = guest ?? {};
  if (!text(id) || !uuid.test(id) || !text(networkId) || !uuid.test(networkId) || !text(address) || !mac.test(address) ||
      !text(name) || !text(description) || typeof probe !== 'function' ||
      ![idleMs, timeoutMs, pollMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647)) {
    throw new TypeError('Invalid document VM configuration.');
  }

  const lifetime = new AbortController();
  const bounded = (signal, ms) => AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  let users = 0, idle, stopping, starting;
  let powerOnUntil = 0, awaitingOff = false;

  async function api(method, signal) {
    const endpoint = method === 'get' ? guestApi : guestApi + '.Action';
    const args = ['--exec', 'api=' + endpoint, 'method=' + method, 'version=1', 'guest_id=' + JSON.stringify(id)];
    for (;;) {
      signal.throwIfAborted();
      const { stdout } = await invoke('/usr/syno/bin/synowebapi', args, {
        signal, timeout: 15_000, maxBuffer: 2 * 1024 ** 2, env: { LANG: 'C', PATH: '/usr/syno/bin:/usr/bin:/bin' },
      });
      const reply = JSON.parse(stdout);
      if (reply.success === true) return reply.data;
      // DSM may be busy committing an unrelated clone. Retry reads only.
      if (reply.error?.code !== 402 || method !== 'get') throw unavailable();
      await timers.setTimeout(pollMs, undefined, { signal });
    }
  }

  async function status(signal) {
    const info = await api('get', signal);
    const nic = info?.vnics?.[0];
    if (info?.guest_id !== id || info.guest_name !== name || info.description !== description || info.autorun !== 0 ||
        !Array.isArray(info.vnics) || info.vnics.length !== 1 || nic?.model !== 1 || nic.network_id !== networkId ||
        typeof nic.mac !== 'string' || nic.mac.toLowerCase() !== address.toLowerCase() ||
        !['shutdown', 'running', 'preparing', 'booting', 'shutting_down'].includes(info.status)) throw unavailable();
    signal.throwIfAborted();
    return info.status;
  }

  async function ready(signal) {
    try {
      if (await status(bounded(signal, 8_000)) !== 'shutdown') armIdle();
      return true;
    } catch {
      signal?.throwIfAborted();
      throw unavailable();
    }
  }

  // A CLI timeout or negative acknowledgment doesn't prove an action wasn't queued.
  // Keep the intent across cancellations and failed observations; trust only a fresh get.
  async function action(method, signal) {
    try {
      await api(method, signal);
    } catch {
      signal.throwIfAborted();
      console.warn('[chat-executor-pool] Unconfirmed document VM ' + method + '.');
    }
  }

  async function wake() {
    const signal = bounded(null, timeoutMs);
    await stopping;
    for (;;) {
      if (!users) throw unavailable();
      const state = await status(signal);
      if (!users) throw unavailable();
      if (state === 'shutdown') {
        awaitingOff = false;
        if (performance.now() >= powerOnUntil) {
          powerOnUntil = performance.now() + timeoutMs;
          await action('poweron', signal);
        }
      } else if (state === 'shutting_down') {
        awaitingOff = true;
      } else if (state === 'preparing' || state === 'booting') {
        if (!powerOnUntil) powerOnUntil = performance.now() + timeoutMs;
      } else if (state === 'running' && !awaitingOff && await probe(signal) === true) {
        signal.throwIfAborted();
        powerOnUntil = 0;
        return;
      }
      await timers.setTimeout(pollMs, undefined, { signal });
    }
  }

  async function stopIfIdle() {
    const signal = bounded(null, 30_000);
    try {
      const state = await status(signal);
      if (users || signal.aborted) return false;
      if (state === 'shutdown') {
        awaitingOff = false;
        return performance.now() < powerOnUntil;
      }
      if (state === 'shutting_down') awaitingOff = true;
      if (state === 'running') {
        awaitingOff = true;
        powerOnUntil = 0;
        await action('shutdown', signal);
      }
    } catch {
      if (!lifetime.signal.aborted) console.warn('[chat-executor-pool] Document VM idle check failed.');
    }
    return true; // Reconcile a transition or retry a failed idle check.
  }

  function armIdle() {
    if (users || idle || starting || stopping || lifetime.signal.aborted) return;
    idle = setTimeout(() => {
      idle = undefined;
      stopping = stopIfIdle().then(recheck => {
        stopping = undefined;
        if (recheck) armIdle();
      });
    }, idleMs).unref();
  }

  async function acquire(signal) {
    const waiting = bounded(signal, timeoutMs);
    waiting.throwIfAborted();
    clearTimeout(idle);
    idle = undefined;
    users++; // Reserve before any await, including the idle task's final identity check.
    let released = false;
    function release() {
      if (released) return;
      released = true;
      users--;
      armIdle();
    }
    try {
      starting ??= wake().finally(() => { starting = undefined; armIdle(); });
      const cancelled = Promise.withResolvers();
      using listener = addAbortListener(waiting, () => cancelled.reject(waiting.reason));
      await Promise.race([starting, cancelled.promise]);
      waiting.throwIfAborted();
      return release;
    } catch {
      release();
      signal?.throwIfAborted();
      throw unavailable();
    }
  }

  function close() {
    lifetime.abort(unavailable());
    clearTimeout(idle);
  }

  return { ready, acquire, close };
}
