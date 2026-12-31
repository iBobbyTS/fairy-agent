import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { validatePrepare } from './scheduler.mjs';

const none = { state: 'none', generation: null, inputs: [] };
const leaseWindowMs = 50_000;
const prepareTimeoutMs = 360_000;
const scopePath = scope => '/v1/scopes/' + scope;
const opPath = operation => '/v1/operations/' + operation;
const reject = (status, code) => Object.assign(new Error(code), { status, code });

export function openPoolLedger(path) {
  const lock = new DatabaseSync(path + '.writer');
  let db;
  try {
    lock.exec('BEGIN EXCLUSIVE');
    db = new DatabaseSync(path);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS environments (
        scope TEXT PRIMARY KEY, epoch TEXT, guest TEXT UNIQUE, generation TEXT,
        state TEXT NOT NULL, reason TEXT, inputs TEXT NOT NULL, last_used INTEGER NOT NULL,
        lease_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch TEXT NOT NULL, digest TEXT NOT NULL,
        expected_generation TEXT, recreate INTEGER, completed INTEGER NOT NULL DEFAULT 0,
        has_outputs INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS power (guest TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vm_standby (
        slot TEXT PRIMARY KEY, epoch TEXT NOT NULL, state TEXT NOT NULL, ready_at INTEGER
      );`);
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
  return {
    db,
    power: {
      get(id) {
        const row = db.prepare('SELECT state FROM power WHERE guest=?').get(id);
        return row ? JSON.parse(row.state) : undefined;
      },
      set(id, state) {
        if (state === null) db.prepare('DELETE FROM power WHERE guest=?').run(id);
        else db.prepare('INSERT OR REPLACE INTO power VALUES (?, ?)').run(id, JSON.stringify(state));
      },
    },
    close() { db.close(); lock.close(); },
  };
}

export function createVmPoolScheduler({
  db, guests, maxEnvironments, workspaceIdleMs, power, upstream, disposable, standbyPolicy, now = Date.now, onError = console.error,
}) {
  const guestIds = guests.map(guest => guest.id);
  const busy = new Map();
  const requests = new Map();
  const cleanupInFlight = new Map();
  const standbyCleanup = new Map();
  let closing = false;
  let sweeping;
  let timer;
  let standbyWork;
  const standbyLifetime = new AbortController();
  const standby = () => db.prepare("SELECT * FROM vm_standby WHERE state IN ('warming', 'ready')").get();
  const allocated = () => new Set(db.prepare(`SELECT guest FROM environments WHERE guest IS NOT NULL
    UNION SELECT slot FROM vm_standby`).all().map(row => row.guest));
  const limit = Math.min(maxEnvironments, standbyPolicy?.maxPoweredVms ?? maxEnvironments);
  const onDemand = standbyPolicy?.prewarm === false;
  // Keep old slots reserved until sweep confirms their removal, never adopt them.
  if (onDemand) db.exec("UPDATE vm_standby SET state='draining' WHERE state!='draining'");

  const lookup = scope => db.prepare('SELECT * FROM environments WHERE scope=?').get(scope);
  const operation = id => db.prepare('SELECT * FROM operations WHERE id=?').get(id);
  const saveScope = (row, value) => db.prepare(
    'UPDATE environments SET generation=?, state=?, reason=?, inputs=? WHERE scope=? AND epoch=?',
  ).run(value.generation, value.state, value.reason ?? null, JSON.stringify(value.inputs), row.scope, row.epoch);
  const leased = row => row.lease_until > now();
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function retire(row, reason) {
    if (!row.guest || row.state === 'destroyed') return;
    db.prepare(`UPDATE environments SET generation=COALESCE(generation,epoch), state='destroyed', reason=?,
      inputs='[]' WHERE scope=? AND epoch=?`).run(reason, row.scope, row.epoch);
    for (const controller of requests.get(row.scope) ?? []) controller.abort(reject(409, 'environment_destroyed'));
  }
  function expire(row) {
    if (row?.guest && row.state !== 'destroyed' && !busy.has(row.scope) && !leased(row) &&
        now() - row.last_used >= workspaceIdleMs) {
      retire(row, 'idle_expired');
      return lookup(row.scope);
    }
    return row;
  }
  function workspace(row) {
    return !row?.generation ? none : {
      generation: row.generation, state: row.state === 'pending' ? 'destroyed' : row.state, inputs: JSON.parse(row.inputs),
      ...(row.reason && { reason: row.reason }),
    };
  }
  const scope = id => workspace(expire(lookup(id)));

  function hold(row, signal) {
    if (closing) throw reject(503, 'pool_closing');
    const controller = new AbortController();
    const active = requests.get(row.scope) ?? new Set();
    active.add(controller);
    requests.set(row.scope, active);
    busy.set(row.scope, (busy.get(row.scope) ?? 0) + 1);
    return {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      done() {
        active.delete(controller);
        if (!active.size) requests.delete(row.scope);
        const left = busy.get(row.scope) - 1;
        if (left) busy.set(row.scope, left);
        else busy.delete(row.scope);
      },
    };
  }

  async function withGuest(row, signal, action, used = () => false, { warming, deadline } = {}) {
    const active = hold(row, signal);
    let release;
    let result;
    try {
      if (warming && !await warming) throw reject(503, 'standby_unavailable');
      active.signal.throwIfAborted();
      await disposable?.provision(row.guest, row.epoch, active.signal);
      release = await power.acquire(row.guest, active.signal, deadline);
      result = await action(await upstream(row.guest, active.signal));
      return result;
    } finally {
      try {
        release?.({ used: used(result) });
      } finally {
        active.done();
      }
    }
  }

  function reclaim(row) {
    if (cleanupInFlight.has(row.scope)) return cleanupInFlight.get(row.scope);
    const current = lookup(row.scope);
    if (current?.epoch !== row.epoch || current.guest !== row.guest || current.state !== 'destroyed') {
      return Promise.resolve(true);
    }
    if (busy.has(row.scope)) return Promise.resolve(false);
    const task = (async () => {
      if (disposable) {
        await disposable.destroy(row.guest, row.epoch);
        await power.forgetDestroyedGuest?.(row.guest);
      } else if (!await withGuest(row, AbortSignal.timeout(120_000), async client => {
        const remote = await client.json('GET', scopePath(row.scope));
        if (remote.state === 'none') return true;
        const result = await client.json('POST', scopePath(row.scope) + '/revoke', {
          generation: remote.generation, reason: row.reason ?? 'access_revoked',
        });
        return result.reclaimed === true;
      })) return false;
      transaction(() => {
        db.prepare('DELETE FROM operations WHERE scope=? AND epoch=?').run(row.scope, row.epoch);
        db.prepare(`UPDATE environments SET guest=NULL, epoch=NULL WHERE scope=? AND epoch=?
          AND state='destroyed'`).run(row.scope, row.epoch);
      });
      maintainStandby();
      return true;
    })().catch(error => {
      onError(error);
      return false;
    }).finally(() => cleanupInFlight.delete(row.scope));
    cleanupInFlight.set(row.scope, task);
    return task;
  }

  function drainStandby(row) {
    if (standbyCleanup.has(row.slot)) return standbyCleanup.get(row.slot);
    db.prepare("UPDATE vm_standby SET state='draining' WHERE epoch=?").run(row.epoch);
    const task = (async () => {
      await disposable.destroy(row.slot, row.epoch);
      await power.forgetDestroyedGuest?.(row.slot);
      db.prepare('DELETE FROM vm_standby WHERE epoch=?').run(row.epoch);
      maintainStandby();
    })().catch(onError).finally(() => standbyCleanup.delete(row.slot));
    standbyCleanup.set(row.slot, task);
    return task;
  }

  function maintainStandby() {
    if (!standbyPolicy || onDemand || closing || standbyWork) return;
    let row = standby();
    if (row?.state === 'ready') {
      if (now() - row.ready_at < standbyPolicy.idleMs) return;
      void drainStandby(row);
      return;
    }
    if (!row) {
      const used = allocated();
      if (used.size >= limit) return;
      const slot = guestIds.find(id => !used.has(id));
      if (!slot) return;
      row = { slot, epoch: randomUUID(), state: 'warming' };
      db.prepare("INSERT INTO vm_standby (slot,epoch,state) VALUES (?,?,'warming')").run(row.slot, row.epoch);
    }
    const selected = row;
    let complete = false;
    standbyWork = (async () => {
      const signal = AbortSignal.any([standbyLifetime.signal, AbortSignal.timeout(prepareTimeoutMs)]);
      await disposable.provision(selected.slot, selected.epoch, signal);
      const release = await power.acquire(selected.slot, signal);
      try {
        await upstream(selected.slot, signal);
        db.prepare("UPDATE vm_standby SET state='ready', ready_at=? WHERE epoch=?").run(now(), selected.epoch);
        complete = true;
      } finally {
        release();
      }
      return true;
    })().catch(error => {
      db.prepare("UPDATE vm_standby SET state='draining' WHERE epoch=?").run(selected.epoch);
      if (!standbyLifetime.signal.aborted) onError(error);
      return false;
    }).finally(() => {
      standbyWork = undefined;
      if (complete) maintainStandby();
    });
  }

  async function sweep() {
    if (sweeping || closing) return;
    sweeping = (async () => {
      if (standbyPolicy) {
        for (const row of db.prepare("SELECT * FROM vm_standby WHERE state='draining'").all()) void drainStandby(row);
      }
      maintainStandby();
      for (const row of db.prepare('SELECT * FROM environments WHERE guest IS NOT NULL').all()) expire(row);
      const retired = db.prepare(`SELECT * FROM environments WHERE guest IS NOT NULL AND state='destroyed'
        ORDER BY last_used`).all();
      for (const row of retired) {
        if (closing) break;
        await reclaim(row);
      }
    })();
    try { await sweeping; } finally { sweeping = undefined; }
    maintainStandby();
  }

  function readiness() {
    const quarantined = db.prepare(`SELECT count(*) AS total FROM (
      SELECT guest FROM environments WHERE guest IS NOT NULL AND state='destroyed'
      UNION SELECT slot FROM vm_standby WHERE state='draining')`).get().total;
    const capacity = Math.min(limit, guestIds.length);
    const warm = standby();
    const ready = !closing && quarantined < capacity;
    return {
      ready,
      admission: !ready ? 'blocked' : warm || allocated().size < capacity ? 'available' : 'queued',
      standby: warm?.state ?? 'none',
      quarantined,
    };
  }

  function reserve(request, digest) {
    return transaction(() => {
      const existing = operation(request.operationId);
      let row = expire(lookup(request.scope));
      if (existing) {
        if (existing.scope !== request.scope || existing.digest !== digest ||
            existing.epoch !== row?.epoch || row.state === 'destroyed') throw reject(409, 'operation_conflict');
        return { row, existing };
      }
      const visible = workspace(row);
      if (visible.generation !== request.expectedGeneration ||
          (visible.state === 'destroyed') !== request.recreate) throw reject(409, 'environment_destroyed');
      if (row?.guest && row.state === 'destroyed') return { retired: row };
      if (row?.guest && busy.has(row.scope)) throw reject(409, 'scope_busy');
      let warming;
      if (!row?.guest) {
        const used = allocated();
        const warm = standbyPolicy ? standby() : undefined;
        if (standbyPolicy && !warm && used.size >= limit) return { full: true };
        const guest = warm?.slot ?? guestIds.find(id => !used.has(id));
        if (!guest || (!warm && used.size >= maxEnvironments)) {
          const candidate = db.prepare(`SELECT * FROM environments WHERE guest IS NOT NULL
            ORDER BY state='destroyed' DESC, last_used`).all().find(item =>
            !busy.has(item.scope) && !leased(item) && (!disposable || item.state === 'destroyed'));
          if (!candidate) throw reject(429, 'capacity');
          retire(candidate, 'capacity_eviction');
          return { retired: lookup(candidate.scope) };
        }
        db.prepare(`INSERT OR REPLACE INTO environments
          (scope,epoch,guest,generation,state,reason,inputs,last_used) VALUES (?,?,?,?,'pending',?,'[]',?)`)
          .run(request.scope, warm?.epoch ?? randomUUID(), guest, visible.generation, row?.reason ?? null, now());
        if (warm) {
          db.prepare('DELETE FROM vm_standby WHERE epoch=?').run(warm.epoch);
          if (warm.state === 'warming') warming = standbyWork;
        }
        row = lookup(request.scope);
      }
      db.prepare('INSERT INTO operations (id,scope,epoch,digest) VALUES (?,?,?,?)')
        .run(request.operationId, row.scope, row.epoch, digest);
      return { row, warming };
    });
  }

  async function prepare(value, signal) {
    const request = validatePrepare(value);
    const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const deadline = onDemand ? AbortSignal.timeout(prepareTimeoutMs) : undefined;
    const wait = AbortSignal.any([...(signal ? [signal] : []), standbyLifetime.signal,
      deadline ?? AbortSignal.timeout(120_000)]);
    if (onDemand) wait.throwIfAborted();
    maintainStandby();
    let claim = reserve(request, digest);
    while (claim.full || claim.retired) {
      if (claim.retired && !await reclaim(claim.retired) && !standbyPolicy) throw reject(429, 'capacity');
      if (claim.full || standbyPolicy) {
        try { await delay(500, undefined, { signal: wait }); }
        catch { throw signal?.aborted ? signal.reason : reject(429, 'vm_capacity'); }
      }
      claim = reserve(request, digest);
    }
    const { row } = claim;
    if (!row || busy.has(row.scope)) throw reject(409, 'scope_busy');
    maintainStandby();
    return withGuest(row, onDemand ? wait : signal, async client => {
      if (lookup(row.scope)?.state === 'destroyed') throw reject(409, 'environment_destroyed');
      const remote = await client.json('GET', scopePath(row.scope));
      if (!claim.existing && row.state === 'active' &&
          (remote.state !== 'active' || remote.generation !== row.generation)) {
        retire(row, 'guest_workspace_changed');
        throw reject(409, 'environment_destroyed');
      }
      if (row.state === 'pending' && claim.existing?.expected_generation == null && remote.state === 'active') {
        retire(row, 'guest_workspace_changed');
        throw reject(409, 'environment_destroyed');
      }
      // A successful prepare may have reached the guest before its reply was lost.
      // Persist the exact request fence before sending it, including a null fence.
      const sent = claim.existing?.expected_generation != null;
      const fence = sent ? claim.existing.expected_generation || null : remote.generation;
      const recreate = sent ? claim.existing.recreate === 1 : remote.state === 'destroyed';
      db.prepare('UPDATE operations SET expected_generation=?, recreate=? WHERE id=?')
        .run(fence ?? '', Number(recreate), request.operationId);
      db.prepare('UPDATE environments SET lease_until=? WHERE scope=? AND epoch=?')
        .run(now() + leaseWindowMs, row.scope, row.epoch);
      const reply = await client.json('POST', '/v1/prepare', {
        ...request, expectedGeneration: fence, recreate,
      });
      if (lookup(row.scope)?.state === 'destroyed') throw reject(409, 'environment_destroyed');
      saveScope(row, { state: 'active', generation: reply.generation, inputs: remote.inputs });
      return reply;
    }, undefined, { warming: claim.warming, deadline }).catch(error => {
      // A failed first admission may have left a clone or a submitted DSM job.
      const current = lookup(row.scope);
      if (disposable && current?.state === 'pending' && current.epoch === row.epoch) {
        if (!signal?.aborted) onError(new Error('Execution clone admission failed: ' + error.message));
        retire(current, 'admission_failed');
        void reclaim(lookup(row.scope));
      }
      throw error;
    });
  }

  async function use(id, signal, action, touch = () => false) {
    const op = operation(id);
    const row = op && expire(lookup(op.scope));
    if (!row || row.epoch !== op.epoch || row.state === 'destroyed') throw reject(404, 'operation_not_found');
    return withGuest(row, signal, async client => {
      if (lookup(row.scope)?.state === 'destroyed') throw reject(409, 'environment_destroyed');
      return action(client, row);
    }, touch);
  }

  async function revoke(id, generation, reason = 'access_revoked') {
    const row = lookup(id);
    if (!row || row.generation !== generation || typeof reason !== 'string' || !/^[a-zA-Z0-9 _-]{1,72}$/.test(reason)) {
      throw reject(409, 'environment_destroyed');
    }
    retire(row, reason);
    if (disposable) void reclaim(lookup(id));
    return { generation, state: 'destroyed', reclaimed: !lookup(id).guest };
  }

  function finish(id, operationId, generation) {
    const row = lookup(id);
    if (!row?.guest) return { ok: true };
    const op = operation(operationId);
    const matchesOperation = op?.scope === id && op.epoch === row.epoch;
    const matchesGeneration = row.state === 'active' && row.generation === generation;
    if (!matchesOperation && !matchesGeneration) return { ok: true };
    retire(row, 'turn_finished');
    void reclaim(lookup(id));
    return { ok: true };
  }

  timer = setInterval(() => { void sweep().catch(onError); }, Math.min(disposable ? 5_000 : 30_000, workspaceIdleMs));
  timer.unref();
  return {
    scope, prepare, revoke, ...(disposable && { finish, readiness }),
    renew: id => use(id, undefined, async (client, row) => {
      const reply = await client.json('POST', opPath(id) + '/renew', {});
      db.prepare(`UPDATE environments SET lease_until=? WHERE scope=? AND epoch=?
        AND EXISTS (SELECT 1 FROM operations WHERE id=? AND (completed=0 OR has_outputs=1))`)
        .run(now() + leaseWindowMs, row.scope, row.epoch, id);
      return reply;
    }),
    cancel: id => operation(id)?.expected_generation != null
      ? use(id, undefined, client => client.json('DELETE', opPath(id)))
      : { cancelled: false },
    putInput: (id, alias, bytes, stream, signal) => use(id, signal, async (client, row) => {
      const result = await client.json('PUT', opPath(id) + '/inputs/' + alias, stream, bytes);
      const remote = await client.json('GET', scopePath(row.scope));
      if (lookup(row.scope)?.state === 'active' && remote.generation === row.generation) saveScope(row, remote);
      return result;
    }),
    run: id => {
      let executed = false;
      return use(id, undefined, async (client, row) => {
        const result = await client.json('POST', opPath(id) + '/run', undefined, undefined, 14 * 60_000);
        executed = transaction(() => {
          const hasOutputs = Boolean(result.outputs?.length);
          const first = db.prepare('UPDATE operations SET completed=1, has_outputs=? WHERE id=? AND completed=0')
            .run(Number(hasOutputs), id).changes;
          if (first && !hasOutputs) db.prepare('UPDATE environments SET lease_until=0 WHERE scope=? AND epoch=?')
            .run(row.scope, row.epoch);
          if (first && result.started !== false) {
            db.prepare('UPDATE environments SET last_used=? WHERE scope=? AND epoch=?').run(now(), row.scope, row.epoch);
            return true;
          }
          return false;
        });
        return result;
      }, () => executed);
    },
    openOutput: async (id, name) => {
      const op = operation(id);
      const row = op && expire(lookup(op.scope));
      if (!row || row.epoch !== op.epoch || row.state === 'destroyed') throw reject(404, 'operation_not_found');
      const active = hold(row);
      let release;
      let released = false;
      function unlock() {
        if (released) return;
        released = true;
        try {
          release?.({ used: false });
        } catch (error) {
          onError(error);
        } finally {
          active.done();
        }
      }
      try {
        release = await power.acquire(row.guest, active.signal);
        if (lookup(row.scope)?.state === 'destroyed') throw reject(409, 'environment_destroyed');
        const client = await upstream(row.guest, active.signal);
        const response = await client.open(opPath(id) + '/outputs/' + name);
        response.stream.once('close', unlock);
        response.stream.once('end', unlock);
        return response;
      } catch (error) {
        unlock();
        throw error;
      }
    },
    sweep,
    async close() {
      closing = true;
      standbyLifetime.abort();
      clearInterval(timer);
      for (const active of requests.values()) for (const controller of active) controller.abort(reject(503, 'pool_closing'));
      await sweeping;
      await standbyWork;
      await Promise.allSettled(cleanupInFlight.values());
      if (standbyPolicy) {
        const rows = db.prepare('SELECT * FROM vm_standby').all();
        await Promise.all(rows.map(drainStandby));
      }
    },
  };
}
