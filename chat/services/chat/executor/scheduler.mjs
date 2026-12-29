import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DockerBackendUnavailable } from './docker-backend.mjs';

const scopePattern = /^[a-f0-9]{64}$/;
const operationPattern = /^[a-z0-9][a-z0-9-]{0,47}$/;
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const reasonPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const generationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const maxFileBytes = 10 * 1024 ** 3;
const maxGenerationInputs = 256;
const hour = 60 * 60_000;
const resultStatuses = new Set(['exited', 'timed_out', 'cancelled', 'unknown', 'output_limit']);

export class SchedulerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SchedulerError';
    this.status = status;
    this.code = code;
  }
}

function matches(value, pattern) {
  // JS $ also accepts before a trailing newline, so compare the entire match.
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function invalid(message = 'Invalid execution request.') {
  return new SchedulerError(400, 'invalid_request', message);
}

function destroyed() {
  return new SchedulerError(409, 'environment_destroyed', 'The execution environment has been destroyed.');
}

function leaseExpired() {
  return new SchedulerError(409, 'authorization_expired', 'The execution authorization lease has expired.');
}

export function validatePrepare(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { scope, operationId, expectedGeneration = null, recreate = false,
    inputs = [], outputs = [], command, timeoutSeconds = 120 } = value;
  const allowed = new Set(['scope', 'operationId', 'expectedGeneration', 'recreate', 'inputs', 'outputs', 'command', 'timeoutSeconds']);
  if (Object.keys(value).some(key => !allowed.has(key)) || !matches(scope, scopePattern) ||
      !matches(operationId, operationPattern) || (expectedGeneration !== null && !matches(expectedGeneration, generationPattern)) ||
      typeof recreate !== 'boolean' || typeof command !== 'string' || !command.isWellFormed() || !command.trim() ||
      command.includes('\0') || Buffer.byteLength(command) > 64 * 1024 || !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 || timeoutSeconds > 600 || !Array.isArray(inputs) || inputs.length > 12 ||
      !Array.isArray(outputs) || outputs.length > 8) throw invalid();
  const selected = inputs.map(input => {
    if (!input || !matches(input.id, revisionPattern) || !matches(input.alias, filenamePattern) ||
        !Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > maxFileBytes ||
        Object.keys(input).some(key => !['id', 'alias', 'bytes'].includes(key))) throw invalid('Invalid input file.');
    return { id: input.id, alias: input.alias, bytes: input.bytes };
  });
  const requested = outputs.map(output => {
    if (!output || !matches(output.name, filenamePattern) || Object.keys(output).some(key => key !== 'name')) {
      throw invalid('Invalid output name.');
    }
    return { name: output.name };
  });
  if (new Set(selected.map(value => value.alias)).size !== selected.length ||
      new Set(selected.map(value => value.id)).size !== selected.length ||
      new Set(requested.map(value => value.name)).size !== requested.length) throw invalid('File names or revisions are duplicated.');
  return { scope, operationId, expectedGeneration, recreate, inputs: selected, outputs: requested, command, timeoutSeconds };
}

function resultFor(generation, status, result, outputs = []) {
  return {
    generation, status, exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : null,
    stdout: typeof result?.stdout === 'string' ? result.stdout : '',
    stderr: typeof result?.stderr === 'string' ? result.stderr : '',
    stdoutTruncated: result?.stdoutTruncated === true, stderrTruncated: result?.stderrTruncated === true,
    started: result?.started ?? null, outputs,
  };
}

function deferred() {
  const result = {};
  result.promise = new Promise(resolve => { result.resolve = resolve; });
  return result;
}

/** A broker owns exactly one executor ledger and exclusively manages its configured work slots. */
export async function createScheduler({ dbPath, backend, storage, slots, maxEnvironments = Math.min(8, slots?.length ?? 0),
  maxConcurrent = Math.min(2, maxEnvironments), totalInputBytes = 32 * 1024 ** 3,
  idleMs = 24 * hour, queueMs = 120_000,
  prepareMs = 30 * 60_000, maxRetainedResults = 100_000, now = Date.now,
  leaseMs = 45_000, leaseNow = () => performance.now(),
}) {
  if (typeof dbPath !== 'string' || dbPath === ':memory:' || !Array.isArray(slots) || slots.length === 0 ||
      slots.some(slot => !matches(slot?.id, operationPattern)) || new Set(slots.map(slot => slot.id)).size !== slots.length ||
      [maxConcurrent, maxEnvironments, totalInputBytes, idleMs, queueMs, prepareMs, maxRetainedResults, leaseMs]
        .some(value => !Number.isSafeInteger(value) || value < 1) || maxConcurrent > maxEnvironments ||
      maxEnvironments > slots.length || leaseMs > 60_000 || typeof leaseNow !== 'function') {
    throw new TypeError('Invalid executor scheduler configuration.');
  }
  // Hold a separate SQLite write lock for the lifetime of the broker. The OS releases it on process death.
  const lock = new DatabaseSync(dbPath + '.writer');
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch (cause) {
    lock.close();
    throw new Error('Another executor broker owns this ledger.', { cause });
  }
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS generations (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER NOT NULL,
        slot TEXT UNIQUE, state TEXT NOT NULL, reason TEXT, orphan TEXT
      );
      CREATE TABLE IF NOT EXISTS scopes (scope TEXT PRIMARY KEY, generation TEXT NOT NULL REFERENCES generations(id));
      CREATE TABLE IF NOT EXISTS inputs (
        generation TEXT NOT NULL REFERENCES generations(id), id TEXT NOT NULL, alias TEXT NOT NULL,
        bytes INTEGER NOT NULL, digest TEXT, PRIMARY KEY (generation, alias), UNIQUE (generation, id)
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, generation TEXT NOT NULL REFERENCES generations(id), digest TEXT NOT NULL,
        stage TEXT NOT NULL, deadline INTEGER NOT NULL, result TEXT
      );
      CREATE INDEX IF NOT EXISTS operations_generation_stage ON operations(generation, stage);
      CREATE INDEX IF NOT EXISTS operations_stage_deadline ON operations(stage, deadline);`);
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }

  const slotMap = new Map(slots.map(slot => [slot.id, slot]));
  const prepared = new Map(); // Shell source never needs to be persisted because interrupted calls are not rerun.
  const pending = new Map();
  const executions = new Map();
  const uploads = new Map();
  const readers = new Map();
  const leases = new Map();
  let tail = Promise.resolve();
  let closing = false;
  let ledgerFailed = false;
  let closingPromise;

  function exclusive(action) {
    const next = tail.then(action);
    tail = next.catch(() => {});
    return next;
  }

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

  function generation(id) { return db.prepare('SELECT * FROM generations WHERE id = ?').get(id); }
  function current(scope) {
    return db.prepare('SELECT g.* FROM scopes s JOIN generations g ON s.generation = g.id WHERE s.scope = ?').get(scope);
  }
  function lookupOperation(id) {
    if (!matches(id, operationPattern)) throw invalid();
    const op = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
    if (!op) throw new SchedulerError(404, 'operation_not_found', 'Execution operation not found.');
    return op;
  }
  function activeOperation(id) {
    return db.prepare("SELECT id FROM operations WHERE generation = ? AND stage <> 'finished'").get(id);
  }
  function requireActive(id) {
    const entry = generation(id);
    if (entry?.state !== 'active') throw destroyed();
    return entry;
  }
  function requireService() {
    if (closing) throw new SchedulerError(503, 'shutting_down', 'The executor is shutting down.');
    if (ledgerFailed) throw new SchedulerError(503, 'ledger_unavailable', 'The executor could not checkpoint an operation.');
  }

  function dropLease(lease) {
    clearTimeout(lease.timer);
    leases.delete(lease.id);
    lease.controller.abort();
    for (const stream of lease.streams) stream.destroy();
  }

  function leaseRemaining(lease) {
    // A wall-clock rewind cannot extend a lease, and guest suspension still counts.
    return Math.min(lease.deadline - leaseNow(), lease.wallDeadline - now());
  }

  function signalExpired(lease) {
    if (lease.expired || leases.get(lease.id) !== lease) return;
    lease.expired = true;
    lease.retire = !lease.finished || lease.opening > 0 || lease.streams.size > 0;
    lease.controller.abort(leaseExpired());
    for (const stream of lease.streams) stream.destroy();
    // Signal active I/O immediately, even while the ledger is waiting on disk.
    void exclusive(async () => {
      if (closing || ledgerFailed) return;
      expireLeases();
      if (lease.retire) await cleanup(lease.generation);
      pump();
    }).catch(() => {});
  }

  function expireLeases() {
    for (const lease of leases.values()) {
      if (leaseRemaining(lease) <= 0) signalExpired(lease);
      if (!lease.expired) continue;
      const entry = lease.retire && generation(lease.generation);
      if (entry?.state === 'active') retire(entry, 'authorization_expired');
      else dropLease(lease);
    }
  }

  function extendLease(lease) {
    clearTimeout(lease.timer);
    lease.deadline = leaseNow() + leaseMs;
    lease.wallDeadline = now() + leaseMs;
    const expire = () => {
      const remaining = leaseRemaining(lease);
      if (remaining > 0) {
        lease.timer = setTimeout(expire, Math.ceil(remaining));
        lease.timer.unref();
      } else signalExpired(lease);
    };
    lease.timer = setTimeout(expire, leaseMs);
    lease.timer.unref();
  }

  function requireLease(op) {
    const lease = leases.get(op.id);
    if (lease && leaseRemaining(lease) <= 0) signalExpired(lease);
    if (!lease || lease.expired) throw leaseExpired();
    return lease;
  }

  function grantLease(id, generation, finished = false) {
    const lease = { id, generation, finished, opening: 0, controller: new AbortController(), streams: new Set() };
    leases.set(id, lease);
    extendLease(lease);
  }

  function persistResult(op, result) {
    db.prepare("UPDATE operations SET stage = 'finished', result = ? WHERE id = ?").run(JSON.stringify(result), op.id);
  }
  function settleResult(op, result) {
    const lease = leases.get(op.id);
    if (lease) lease.finished = true;
    prepared.delete(op.id);
    pending.get(op.id)?.resolve(result);
    pending.delete(op.id);
  }
  function finish(op, result) {
    persistResult(op, result);
    settleResult(op, result);
  }

  function retire(entry, reason, orphan = null) {
    const cancelled = resultFor(entry.id, 'cancelled', { started: false });
    const stopped = db.prepare("SELECT * FROM operations WHERE generation = ? AND stage IN ('prepared','queued')").all(entry.id);
    transaction(() => {
      db.prepare("UPDATE generations SET reason = CASE WHEN state = 'destroyed' THEN reason ELSE ? END, state = 'destroyed', orphan = COALESCE(?, orphan) WHERE id = ?")
        .run(reason, orphan, entry.id);
      for (const op of stopped) persistResult(op, cancelled);
      db.prepare(`UPDATE operations SET result = json_set(result, '$.stdout', '', '$.stderr', '', '$.outputs', json('[]'))
        WHERE generation = ? AND stage = 'finished'`).run(entry.id);
    });
    for (const op of stopped) settleResult(op, cancelled);
    for (const lease of leases.values()) if (lease.generation === entry.id) dropLease(lease);
    for (const upload of uploads.values()) if (upload.generation === entry.id) upload.controller.abort();
    for (const task of pending.values()) if (task.generation === entry.id) task.controller.abort();
    for (const stream of readers.get(entry.id) ?? []) stream.destroy();
  }

  async function cleanup(id) {
    const entry = generation(id);
    if (!entry?.slot || entry.state !== 'destroyed' || activeOperation(id) || readers.get(id)?.size ||
        [...uploads.values()].some(upload => upload.generation === id)) return;
    const slot = slotMap.get(entry.slot);
    if (!slot) return;
    try {
      if (entry.orphan && !(await storage.recover?.(id, slot, entry.orphan))) return;
      await storage.teardown(id, slot);
    } catch {
      // Storage remains reserved until the broker can prove it is safe to recycle.
      return;
    }
    transaction(() => {
      db.prepare('DELETE FROM inputs WHERE generation = ?').run(id);
      db.prepare('UPDATE generations SET slot = NULL, orphan = NULL WHERE id = ?').run(id);
    });
  }

  function stopBeforeRun(op) {
    const upload = uploads.get(op.id);
    upload?.controller.abort();
    const cancelled = resultFor(op.generation, 'cancelled', { started: false });
    transaction(() => {
      if (!upload) db.prepare('DELETE FROM inputs WHERE generation = ? AND digest IS NULL').run(op.generation);
      persistResult(op, cancelled);
    });
    settleResult(op, cancelled);
  }

  async function sweep() {
    expireLeases();
    const time = now();
    for (const op of db.prepare("SELECT * FROM operations WHERE stage IN ('prepared','queued') AND deadline <= ?").all(time)) {
      stopBeforeRun(op);
    }
    for (const entry of db.prepare("SELECT * FROM generations WHERE state = 'active'").all()) {
      if (activeOperation(entry.id) || [...uploads.values()].some(upload => upload.generation === entry.id)) continue;
      if (time >= entry.last_used + idleMs && !readers.get(entry.id)?.size) retire(entry, 'idle_expired');
    }
    for (const entry of db.prepare("SELECT id FROM generations WHERE state = 'destroyed' AND slot IS NOT NULL").all()) {
      await cleanup(entry.id);
    }
  }

  async function allocateSlot() {
    let assigned = db.prepare('SELECT slot FROM generations WHERE slot IS NOT NULL').all().map(row => row.slot);
    if (assigned.length >= maxEnvironments) {
      const candidate = db.prepare(`SELECT g.* FROM generations g WHERE state = 'active'
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.generation = g.id AND o.stage <> 'finished')
        ORDER BY last_used, created`).all().find(entry => !readers.get(entry.id)?.size &&
          ![...uploads.values()].some(upload => upload.generation === entry.id));
      if (candidate) {
        retire(candidate, 'capacity_eviction');
        await cleanup(candidate.id);
        assigned = db.prepare('SELECT slot FROM generations WHERE slot IS NOT NULL').all().map(row => row.slot);
      }
    }
    const available = slots.find(slot => !assigned.includes(slot.id));
    if (!available || assigned.length >= maxEnvironments) {
      throw new SchedulerError(429, 'capacity', 'No execution work slot is available.');
    }
    return available;
  }

  function selectedInputs(id, inputs) {
    return inputs.map(input => {
      const row = db.prepare('SELECT * FROM inputs WHERE generation = ? AND (id = ? OR alias = ?)').all(id, input.id, input.alias);
      if (row.length && (row.length !== 1 || row[0].id !== input.id || row[0].alias !== input.alias || row[0].bytes !== input.bytes)) {
        throw new SchedulerError(409, 'input_conflict', 'This input name or version is already bound.');
      }
      return row[0];
    });
  }

  async function scope(id, filesGeneration) {
    if (!matches(id, scopePattern)) throw invalid();
    return exclusive(async () => {
      requireService();
      // A file hint is a read-only snapshot, not a use of the slot. Do not sweep (which can trigger cleanup),
      // renew a lease, or race a command or slot reassignment during enumeration.
      if (filesGeneration === undefined) await sweep();
      const entry = current(id);
      if (!entry) return { generation: null, state: 'none', inputs: [] };
      if (entry.state === 'destroyed') return { generation: entry.id, state: 'destroyed', reason: entry.reason, inputs: [] };
      const inputs = db.prepare('SELECT id, alias, bytes FROM inputs WHERE generation = ? AND digest IS NOT NULL ORDER BY alias').all(entry.id);
      const result = { generation: entry.id, state: 'active', inputs };
      if (filesGeneration === undefined) return result;
      if (entry.id !== filesGeneration || now() >= entry.last_used + idleMs || activeOperation(entry.id) ||
          readers.get(entry.id)?.size || [...uploads.values()].some(upload => upload.generation === entry.id)) return result;
      const files = await storage.workspaceFiles(entry.id, slotMap.get(entry.slot));
      return now() < entry.last_used + idleMs ? { ...result, files } : result;
    });
  }

  async function prepare(value) {
    const request = validatePrepare(value);
    const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    return exclusive(async () => {
      requireService();
      await sweep();
      const prior = db.prepare('SELECT * FROM operations WHERE id = ?').get(request.operationId);
      if (prior) {
        if (prior.digest !== digest) throw new SchedulerError(409, 'operation_conflict', 'Execution operation was already bound.');
        requireActive(prior.generation);
        if (prior.stage === 'finished' && !leases.has(prior.id)) grantLease(prior.id, prior.generation, true);
        else extendLease(requireLease(prior));
        const bound = prior.stage === 'prepared' ? selectedInputs(prior.generation, request.inputs) : [];
        const missing = prior.stage === 'prepared' ? request.inputs.filter((_, at) => !bound[at]?.digest).map(input => input.alias) : [];
        return { operationId: prior.id, generation: prior.generation, missing };
      }
      const entry = current(request.scope);
      if ((entry?.id ?? null) !== request.expectedGeneration ||
          (entry?.state === 'destroyed' && !request.recreate)) throw destroyed();
      if (request.recreate && entry?.state !== 'destroyed') throw invalid('Only a destroyed environment can be recreated.');
      const newGeneration = !entry || entry.state === 'destroyed';
      if (!newGeneration && (activeOperation(entry.id) ||
          [...uploads.values()].some(upload => upload.generation === entry.id))) {
        throw new SchedulerError(409, 'scope_busy', 'This environment already has an active operation.');
      }
      const id = newGeneration ? randomUUID() : entry.id;
      const bound = selectedInputs(id, request.inputs);
      const additions = request.inputs.filter((_, at) => !bound[at]);
      const missing = request.inputs.filter((_, at) => !bound[at]?.digest).map(input => input.alias);
      const count = db.prepare('SELECT COUNT(*) AS size FROM inputs WHERE generation = ?').get(id).size;
      if (count + additions.length > maxGenerationInputs) {
        throw new SchedulerError(409, 'input_count', 'This workspace already contains the maximum number of inputs.');
      }
      const reserved = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM inputs').get().bytes;
      if (reserved + additions.reduce((sum, item) => sum + item.bytes, 0) > totalInputBytes) {
        throw new SchedulerError(507, 'input_budget', 'The executor input disk budget is exhausted.');
      }
      if (db.prepare('SELECT COUNT(*) AS size FROM operations').get().size >= maxRetainedResults) {
        throw new SchedulerError(503, 'ledger_capacity', 'The execution ledger needs maintenance.');
      }
      const slot = newGeneration ? await allocateSlot() : slotMap.get(entry.slot);
      transaction(() => {
        if (newGeneration) {
          db.prepare("INSERT INTO generations (id,scope,created,last_used,slot,state) VALUES (?,?,?,?,?,'active')")
            .run(id, request.scope, now(), now(), slot.id);
          db.prepare('INSERT INTO scopes VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET generation = excluded.generation').run(request.scope, id);
        }
        db.prepare("INSERT INTO operations (id,generation,digest,stage,deadline) VALUES (?,?,?,'prepared',?)")
          .run(request.operationId, id, digest, now() + prepareMs);
        for (const input of additions) db.prepare('INSERT INTO inputs VALUES (?,?,?,?,NULL)').run(id, input.id, input.alias, input.bytes);
      });
      if (newGeneration) {
        try { await storage.provision(id, slot); }
        catch {
          retire(generation(id), 'storage_unavailable');
          await cleanup(id);
          throw new SchedulerError(503, 'storage_unavailable', 'Could not provision a verified execution work slot.');
        }
      }
      prepared.set(request.operationId, request);
      grantLease(request.operationId, id);
      return { operationId: request.operationId, generation: id, missing };
    });
  }

  async function renew(id) {
    return exclusive(() => {
      requireService();
      const op = lookupOperation(id);
      requireActive(op.generation);
      extendLease(requireLease(op));
      return { ok: true };
    });
  }

  async function putInput(id, alias, bytes, source, signal) {
    if (!matches(alias, filenamePattern) || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxFileBytes) throw invalid();
    const token = await exclusive(() => {
      requireService();
      const op = lookupOperation(id);
      const entry = requireActive(op.generation);
      const lease = requireLease(op);
      if (op.stage !== 'prepared' || op.deadline <= now()) {
        throw new SchedulerError(409, 'operation_state', 'This operation cannot accept input.');
      }
      const expected = prepared.get(id)?.inputs.find(input => input.alias === alias);
      if (expected?.bytes !== bytes) throw invalid('This operation did not request this input length.');
      const row = db.prepare('SELECT digest FROM inputs WHERE generation = ? AND alias = ?').get(entry.id, alias);
      if (row?.digest) return { prior: { bytes, sha256: row.digest } };
      if (uploads.has(id)) throw new SchedulerError(409, 'upload_busy', 'An upload is already in progress.');
      const controller = new AbortController();
      const value = { generation: entry.id, slot: slotMap.get(entry.slot), controller, lease, done: deferred() };
      uploads.set(id, value);
      return value;
    });
    if (token.prior) return token.prior;
    try {
      const uploadSignal = AbortSignal.any([
        token.lease.controller.signal, token.controller.signal, ...(signal ? [signal] : []),
      ]);
      const received = await storage.input(token.generation, token.slot, alias, bytes, source, uploadSignal);
      return await exclusive(async () => {
        const entry = requireActive(token.generation);
        const op = lookupOperation(id);
        requireLease(op);
        if (op.stage !== 'prepared' || token.controller.signal.aborted || received?.bytes !== bytes ||
            !matches(received?.sha256, scopePattern)) {
          retire(entry, 'input_commit_interrupted');
          throw destroyed();
        }
        db.prepare('UPDATE inputs SET digest = ? WHERE generation = ? AND alias = ?').run(received.sha256, entry.id, alias);
        return received;
      });
    } catch (error) {
      if (error?.code === 'input_publish_unknown') await exclusive(() => {
        const entry = generation(token.generation);
        if (entry?.state === 'active') retire(entry, 'input_commit_interrupted');
      });
      throw error;
    } finally {
      try {
        await exclusive(async () => {
          uploads.delete(id);
          // A dead or cancelled operation no longer needs unresolved input reservations.
          if (lookupOperation(id).stage === 'finished') db.prepare('DELETE FROM inputs WHERE generation = ? AND digest IS NULL').run(token.generation);
          await cleanup(token.generation);
        });
      } finally { token.done.resolve(); }
    }
  }

  async function execute(op, entry, request, signal) {
    const slot = slotMap.get(entry.slot);
    let result;
    let outputs = [];
    let invoked = false;
    let mounts;
    try {
      signal.throwIfAborted();
      mounts = await storage.prepareRun(entry.id, slot, op.id);
      signal.throwIfAborted();
      invoked = true;
      result = await backend.run({ operationId: op.id, generationId: entry.id, slotId: slot.id,
        mounts, command: request.command, timeoutMs: request.timeoutSeconds * 1000, signal });
      if (result.status === 'exited' && result.exitCode === 0 && result.cleanupConfirmed && !signal.aborted) {
        try { outputs = await storage.recordOutputs(entry.id, slot, op.id, request.outputs.map(output => output.name), signal); }
        catch { result = { ...result, status: 'unknown', stderr: 'Requested output files could not be verified.' }; }
      }
    } catch (error) {
      const cancelled = signal.aborted;
      result = { status: cancelled ? 'cancelled' : 'unknown', started: invoked ? null : false,
        cleanupConfirmed: !invoked || error instanceof DockerBackendUnavailable };
    }
    await exclusive(async () => {
      expireLeases();
      const latest = generation(entry.id);
      const clean = result?.cleanupConfirmed === true;
      const status = latest.state !== 'active' || signal.aborted ? 'cancelled' :
        resultStatuses.has(result?.status) && clean ? result.status : 'unknown';
      if (!clean) retire(latest, 'execution_cleanup_unknown', op.id);
      if (status !== 'exited' || !clean) outputs = [];
      if (latest.state === 'active' && clean && result?.started !== false) {
        // The workspace is as recent as its newest file, not as the command that ran: one whose files have all
        // outlived their TTL is idle although a command just looked at it, and so it is retired with its slot.
        const used = Math.max(now(), Number(mounts?.lastUsed) || 0);
        db.prepare('UPDATE generations SET last_used = ? WHERE id = ?').run(used, entry.id);
      }
      const visible = latest.state === 'active' && clean;
      finish(op, resultFor(entry.id, status, visible ? result : { started: result?.started }, outputs));
      if (!clean || latest.state !== 'active') await cleanup(entry.id);
      pump();
    });
  }

  function pump() {
    if (closing || ledgerFailed) return;
    expireLeases();
    let running = db.prepare("SELECT COUNT(*) AS size FROM operations WHERE stage = 'running'").get().size;
    for (const [id, task] of pending) {
      if (running >= maxConcurrent) return;
      const op = lookupOperation(id);
      if (op.stage !== 'queued') continue;
      const entry = generation(op.generation);
      if (op.deadline <= now() || entry.state !== 'active') {
        stopBeforeRun(op);
        continue;
      }
      const lease = leases.get(id);
      if (!lease || leaseRemaining(lease) <= 0) {
        if (lease) expireLeases();
        else retire(entry, 'authorization_expired');
        continue;
      }
      db.prepare("UPDATE operations SET stage = 'running' WHERE id = ?").run(id);
      running++;
      const signal = AbortSignal.any([task.controller.signal, lease.controller.signal]);
      const execution = execute(op, entry, prepared.get(id), signal).catch(() => {
        // Stop admitting commands until the ledger can be checked during recovery.
        ledgerFailed = true;
        for (const active of pending.values()) {
          active.controller.abort();
          active.resolve(resultFor(active.generation, 'unknown'));
        }
        for (const upload of uploads.values()) upload.controller.abort();
        for (const streams of readers.values()) for (const stream of streams) stream.destroy();
      }).finally(() => executions.delete(id));
      executions.set(id, execution);
    }
  }

  async function run(id) {
    const state = await exclusive(async () => {
      requireService();
      await sweep();
      const op = lookupOperation(id);
      if (op.stage === 'finished') {
        if (generation(op.generation)?.state === 'active') requireLease(op);
        return { result: JSON.parse(op.result) };
      }
      requireLease(op);
      const existing = pending.get(id);
      if (existing) return { promise: existing.promise };
      const entry = requireActive(op.generation);
      const request = prepared.get(id);
      if (op.stage !== 'prepared' || !request || uploads.has(id) ||
          selectedInputs(entry.id, request.inputs).some(input => !input?.digest)) {
        throw new SchedulerError(409, 'inputs_pending', 'The required inputs are not ready.');
      }
      const pendingTask = { ...deferred(), generation: entry.id, controller: new AbortController() };
      pending.set(id, pendingTask);
      db.prepare("UPDATE operations SET stage = 'queued', deadline = ? WHERE id = ?").run(now() + queueMs, id);
      pump();
      return { promise: pendingTask.promise };
    });
    return state.promise ?? state.result;
  }

  async function cancel(id) {
    return exclusive(() => {
      requireService();
      const op = lookupOperation(id);
      if (op.stage === 'running') pending.get(id)?.controller.abort();
      else if (op.stage !== 'finished') stopBeforeRun(op);
      return { cancelled: op.stage !== 'finished' };
    });
  }

  async function revoke(id, expectedGeneration, reason = 'access_revoked') {
    if (!matches(id, scopePattern) || !matches(expectedGeneration, generationPattern) ||
        !matches(reason, reasonPattern)) throw invalid();
    return exclusive(async () => {
      requireService();
      const entry = current(id);
      if (entry?.id !== expectedGeneration) throw destroyed();
      if (entry.state === 'active') retire(entry, reason);
      await cleanup(entry.id);
      return { generation: entry.id, state: 'destroyed', reclaimed: generation(entry.id)?.slot == null };
    });
  }

  async function openOutput(id, name) {
    if (!matches(name, filenamePattern)) throw invalid();
    return exclusive(async () => {
      requireService();
      await sweep();
      const op = lookupOperation(id);
      const entry = requireActive(op.generation);
      const lease = requireLease(op);
      const output = op.stage === 'finished' && JSON.parse(op.result).outputs.find(file => file.name === name);
      if (!output) throw new SchedulerError(404, 'output_not_found', 'Execution output not found.');
      lease.opening++;
      try {
        const opened = await storage.openOutput(entry.id, slotMap.get(entry.slot), id, name, output.bytes, lease.controller.signal);
        const active = readers.get(entry.id) ?? new Set();
        active.add(opened.stream);
        lease.streams.add(opened.stream);
        readers.set(entry.id, active);
        const closed = () => {
          active.delete(opened.stream);
          lease.streams.delete(opened.stream);
          if (!active.size) readers.delete(entry.id);
        };
        if (opened.stream.closed) closed();
        else opened.stream.once('close', closed);
        try { requireLease(op); }
        catch (error) { opened.stream.destroy(); throw error; }
        return opened;
      } finally {
        lease.opening--;
      }
    });
  }

  try {
    for (const entry of db.prepare('SELECT * FROM generations WHERE slot IS NOT NULL').all()) {
      if (!slotMap.has(entry.slot)) throw new Error('Executor slot configuration conflicts with the ledger.');
    }
    for (const op of db.prepare("SELECT * FROM operations WHERE stage <> 'finished'").all()) {
      const entry = generation(op.generation);
      const running = op.stage === 'running';
      // The prepared input tree may contain an uncheckpointed rename. Never reuse it on restart.
      retire(entry, 'broker_restarted', running ? op.id : null);
      finish(op, resultFor(entry.id, running ? 'unknown' : 'cancelled', { started: running ? null : false }));
    }
    await sweep();
  } catch (error) {
    db.close(); lock.close();
    throw error;
  }
  let sweepPending = false;
  const timer = setInterval(() => {
    if (closing || ledgerFailed) return;
    // Notice elapsed wall time after guest resume even if the ledger is busy.
    for (const lease of leases.values()) if (leaseRemaining(lease) <= 0) signalExpired(lease);
    if (sweepPending) return;
    sweepPending = true;
    void exclusive(async () => {
      if (!closing && !ledgerFailed) { await sweep(); pump(); }
    }).catch(() => {}).finally(() => { sweepPending = false; });
  }, Math.min(1_000, queueMs, idleMs, prepareMs));
  timer.unref();

  function close() {
    if (closingPromise) return closingPromise;
    closing = true;
    clearInterval(timer);
    closingPromise = (async () => {
      const waits = await exclusive(() => {
        for (const lease of leases.values()) dropLease(lease);
        for (const upload of uploads.values()) upload.controller.abort();
        for (const task of pending.values()) task.controller.abort();
        for (const active of readers.values()) for (const stream of active) stream.destroy();
        if (!ledgerFailed) {
          for (const op of db.prepare("SELECT * FROM operations WHERE stage IN ('prepared','queued')").all()) stopBeforeRun(op);
        }
        return [...executions.values(), ...[...uploads.values()].map(upload => upload.done.promise)];
      });
      await Promise.allSettled(waits);
      await exclusive(() => { db.close(); lock.close(); });
    })();
    return closingPromise;
  }
  return Object.freeze({ scope, prepare, renew, putInput, run, cancel, revoke, openOutput, close });
}
