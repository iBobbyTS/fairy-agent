import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const busy = () => Object.assign(new Error('All execution VMs are busy.'), {
  status: 429, code: 'vm_capacity',
});
const unavailable = cause => Object.assign(new Error('The execution VM power state could not be confirmed.', { cause }), {
  status: 503, code: 'vm_power_unavailable',
});

/**
 * Serializes power changes for a dedicated set of VMs. A lease must cover the
 * entire use of a VM, including any attachment upload and result download.
 * Keep these VMs under the exclusive control of this pool while it is running.
 */
export function createVmPowerPool({
  guests, maxPoweredVms, vmIdleMs, power, state, now = Date.now, waitMs = 360_000,
  pollMs = 1_000, restartSafetyMs = 90_000, canStopGuest = () => true,
  quarantined = () => false, onError = () => {},
}) {
  if (!Array.isArray(guests) || !guests.length ||
      guests.some(guest => typeof guest?.id !== 'string' || !guest.id) ||
      new Set(guests.map(guest => guest.id)).size !== guests.length ||
      ![maxPoweredVms, vmIdleMs, waitMs, pollMs, restartSafetyMs].every(value =>
        Number.isSafeInteger(value) && value > 0) ||
      maxPoweredVms > guests.length ||
      !['status', 'start', 'stop'].every(name => typeof power?.[name] === 'function') ||
      typeof canStopGuest !== 'function' || typeof quarantined !== 'function' ||
      (state && !['get', 'set'].every(name => typeof state[name] === 'function'))) {
    throw new TypeError('Invalid execution VM power pool configuration.');
  }

  const lifecycle = new AbortController();
  const entries = new Map(guests.map(({ id }) => {
    const stored = state?.get(id);
    if (stored != null && (![stored.poweredAt, stored.lastUsed].every(Number.isSafeInteger) ||
        (stored.order !== undefined && !Number.isSafeInteger(stored.order)))) {
      throw new TypeError('Invalid stored execution VM power state.');
    }
    return [id, {
      id, status: 'unknown', stored: stored ?? null, leases: 0,
      recoveryUntil: stored?.held ? now() + restartSafetyMs : 0,
    }];
  }));
  let order = Math.max(0, ...Array.from(entries.values(), entry => entry.stored?.order ?? 0));
  let tail = Promise.resolve();
  let change = Promise.withResolvers();
  let sweepPromise;

  function changed() {
    change.resolve();
    change = Promise.withResolvers();
  }

  function exclusive(action) {
    const next = tail.then(action);
    tail = next.catch(() => {});
    return next;
  }

  function save(entry, value) {
    state?.set(entry.id, value);
    entry.stored = value;
  }

  function newCycle(entry) {
    const time = now();
    save(entry, { poweredAt: time, lastUsed: time, order: ++order, held: false });
  }

  async function refresh(entry, signal, starting = false) {
    const status = await Promise.resolve().then(() => power.status(entry.id, signal)).catch(() => 'unknown');
    signal.throwIfAborted();
    entry.status = ['on', 'off', 'transitioning'].includes(status) ? status : 'unknown';
    if (entry.status === 'on' && !entry.stored) newCycle(entry);
    if (entry.status === 'off' && !starting) {
      entry.recoveryUntil = 0;
      // Refuse to restart an externally shut down VM while it still has an old lease.
      if (entry.stored && !entry.leases) save(entry, null);
    }
    return entry.status;
  }

  async function waitFor(entry, desired, signal) {
    for (;;) {
      if (await refresh(entry, signal, desired === 'on') === desired) return;
      await delay(pollMs, undefined, { signal });
    }
  }

  function canStop(entry) {
    return entry.status === 'on' && !entry.leases && now() >= entry.recoveryUntil &&
      canStopGuest(entry.id) === true;
  }

  async function stop(entry, signal) {
    // A failed or interrupted power command can still have taken effect.
    entry.status = 'unknown';
    try {
      await power.stop(entry.id, signal);
      await waitFor(entry, 'off', signal);
    } catch (cause) {
      throw unavailable(cause);
    }
    changed();
  }

  async function tryAcquire(entry, signal, transition) {
    signal.throwIfAborted();
    const status = await refresh(entry, signal);
    if (status === 'unknown') throw unavailable();
    if (status === 'transitioning') return false;
    if (status === 'off') {
      if (entry.leases) return false;
      const others = [...entries.values()].filter(other => other !== entry);
      const observed = others.filter(other => !quarantined(other.id));
      const reserved = others.length - observed.length;
      await Promise.all(observed.map(other => refresh(other, signal)));
      if (observed.some(other => other.status === 'unknown')) throw unavailable();
      const powered = observed.filter(other => other.status !== 'off');
      if (powered.length + reserved >= maxPoweredVms) {
        const idle = powered.filter(canStop).sort((a, b) =>
          a.stored.poweredAt - b.stored.poweredAt || (a.stored.order ?? 0) - (b.stored.order ?? 0));
        const needed = powered.length + reserved - maxPoweredVms + 1;
        if (idle.length < needed) return false;
        for (const victim of idle.slice(0, needed)) {
          signal.throwIfAborted();
          if (!canStop(victim)) return false;
          await stop(victim, transition);
        }
      }
      signal.throwIfAborted();
      // Persist the order before issuing start in case the process is restarted.
      newCycle(entry);
      entry.status = 'unknown';
      // Once a power change starts, reconcile it even if the request is cancelled.
      try {
        await power.start(entry.id, transition);
        await waitFor(entry, 'on', transition);
      } catch (cause) {
        throw unavailable(cause);
      }
      changed();
    }
    signal.throwIfAborted();
    if (!entry.leases && !entry.stored.held) save(entry, { ...entry.stored, held: true });
    entry.leases++;
    return true;
  }

  function powerSignal() {
    return AbortSignal.any([lifecycle.signal, AbortSignal.timeout(waitMs)]);
  }

  async function acquire(id, signal, prepareDeadline) {
    const entry = entries.get(id);
    if (!entry) throw new TypeError('Unknown execution VM ID.');
    const deadline = AbortSignal.timeout(waitMs);
    // Reconciliation outlives a disconnect, but not the remaining cold-start budget.
    const transition = AbortSignal.any([lifecycle.signal, deadline, ...(prepareDeadline ? [prepareDeadline] : [])]);
    const waiting = signal ? AbortSignal.any([transition, signal]) : transition;
    try {
      waiting.throwIfAborted();
      if (entry.status === 'on' && (entry.leases || canStopGuest(id) === false)) {
        // Renewal must be able to reach a running guest while another guest boots.
        if (!entry.leases && !entry.stored.held) save(entry, { ...entry.stored, held: true });
        entry.leases++;
      } else {
        for (;;) {
          waiting.throwIfAborted();
          const nextChange = change.promise;
          if (await exclusive(() => tryAcquire(entry, waiting, transition))) break;
          const retry = new AbortController();
          using abort = addAbortListener(waiting, () => retry.abort(waiting.reason));
          try {
            await Promise.race([nextChange, delay(pollMs, undefined, { signal: retry.signal })]);
          } finally {
            retry.abort();
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (lifecycle.signal.aborted) throw lifecycle.signal.reason;
      if (deadline.aborted) throw entry.status === 'unknown' || entry.status === 'transitioning' ? unavailable() : busy();
      throw error;
    }
    let released = false;
    return ({ used = true } = {}) => {
      if (released) return;
      released = true;
      entry.leases--;
      try {
        const record = entry.stored;
        if (record && (used || !entry.leases)) {
          save(entry, { ...record, ...(used && { lastUsed: now() }), held: entry.leases > 0 });
        }
      } finally {
        changed();
      }
    };
  }

  function forgetDestroyedGuest(id) {
    return exclusive(() => {
      const entry = entries.get(id);
      if (!entry || entry.leases) throw new Error('Cannot reuse a VM power slot that still has leases.');
      entry.status = 'off';
      entry.recoveryUntil = 0;
      save(entry, null);
      changed();
    });
  }

  function sweep() {
    if (lifecycle.signal.aborted) return Promise.resolve();
    sweepPromise ??= exclusive(async () => {
      const signal = powerSignal();
      await Promise.all([...entries.values()].map(entry => refresh(entry, signal)));
      for (const entry of entries.values()) {
        if (canStop(entry) && now() - entry.stored.lastUsed >= vmIdleMs) await stop(entry, signal);
      }
    }).finally(() => { sweepPromise = undefined; });
    return sweepPromise;
  }

  const timer = setInterval(() => {
    sweep().catch(error => { if (!lifecycle.signal.aborted) onError(error); });
  }, Math.min(30_000, vmIdleMs)).unref();

  return Object.freeze({
    acquire, sweep, forgetDestroyedGuest,
    check() {
      return exclusive(async () => {
        const signal = powerSignal();
        const states = await Promise.all([...entries.values()].map(entry => refresh(entry, signal)));
        return states.every(status => status !== 'unknown') &&
          states.filter(status => status !== 'off').length <= maxPoweredVms;
      });
    },
    async close() {
      clearInterval(timer);
      lifecycle.abort(unavailable());
      await tail;
    },
  });
}
