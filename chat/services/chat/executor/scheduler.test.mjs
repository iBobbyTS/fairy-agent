import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createScheduler } from './scheduler.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const defaultInput = { id: 'revision-1', alias: 'input.TXT', bytes: 4 };
const success = { status: 'exited', exitCode: 0, stdout: 'task output', stderr: '', started: true, cleanupConfirmed: true };
const outputDigest = createHash('sha256').update('file').digest('hex');

function request(scope, operationId, expectedGeneration = null, more = {}) {
  return { scope, operationId, expectedGeneration, command: 'printf ok', ...more };
}

function latch() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}

async function fixture(t, overrides = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'chat-executor-ledger-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const calls = [];
  const disks = new Map();
  const data = text => Buffer.from(text);
  const storage = {
    async provision(id, slot) {
      assert.ok(!disks.has(slot.id));
      disks.set(slot.id, { id, inputs: new Map() });
    },
    async teardown(id, slot) {
      assert.equal(disks.get(slot.id).id, id);
      disks.delete(slot.id);
    },
    async input(id, slot, alias, bytes, stream, signal) {
      assert.equal(disks.get(slot.id).id, id);
      const chunks = [];
      for await (const chunk of stream) { signal.throwIfAborted(); chunks.push(chunk); }
      const contents = Buffer.concat(chunks);
      assert.equal(contents.length, bytes);
      disks.get(slot.id).inputs.set(alias, contents);
      return { bytes, sha256: createHash('sha256').update(contents).digest('hex') };
    },
    async prepareRun(id, slot, op) {
      assert.equal(disks.get(slot.id).id, id);
      return { id, slot: slot.id, op };
    },
    async recordOutputs(id, slot, op, names) {
      assert.equal(disks.get(slot.id).id, id);
      return names.map(name => ({ name, bytes: 4, sha256: outputDigest }));
    },
    async openOutput(id, slot, op, name, bytes) {
      assert.equal(disks.get(slot.id).id, id);
      return { bytes, stream: Readable.from([data('file')]) };
    },
  };
  const config = {
    dbPath: join(temp, 'scheduler.sqlite'), storage,
    slots: [{ id: 'slot-1' }, { id: 'slot-2' }],
    backend: { async run(value) { calls.push(value); return success; } },
    ...overrides,
  };
  const services = [];
  t.after(async () => { for (const service of services.reverse()) await service.close(); });
  async function open(settings = {}) {
    const service = await createScheduler({ ...config, ...settings });
    services.push(service);
    return service;
  }
  return { open, config, storage, calls, disks };
}

test('reserves and validates inputs, reuses generations and replays a completed call', async t => {
  const f = await fixture(t);
  let scheduler = await f.open();
  assert.deepEqual(await scheduler.scope(A), { generation: null, state: 'none', inputs: [] });
  const job = request(A, 'job-1', null, { inputs: [defaultInput], outputs: [{ name: 'report.txt' }] });
  const ticket = await scheduler.prepare(job);
  assert.deepEqual(ticket.missing, ['input.TXT']);
  await assert.rejects(scheduler.run('job-1'), { code: 'inputs_pending' });
  await assert.rejects(scheduler.putInput('job-1', 'input.TXT', 3, Readable.from([])), { code: 'invalid_request' });
  const uploaded = await scheduler.putInput('job-1', 'input.TXT', 4, Readable.from([Buffer.from('test')]));
  assert.equal(uploaded.bytes, 4);
  assert.match(uploaded.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await scheduler.prepare(job), { ...ticket, missing: [] });
  const result = await scheduler.run('job-1');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.outputs, [{ name: 'report.txt', bytes: 4, sha256: outputDigest }]);
  const opened = await scheduler.openOutput('job-1', 'report.txt');
  const content = await Array.fromAsync(opened.stream);
  assert.equal(Buffer.concat(content).toString(), 'file');
  assert.deepEqual(await scheduler.run('job-1'), result);
  assert.equal(f.calls.length, 1);
  await assert.rejects(scheduler.prepare({ ...job, command: 'another' }), { code: 'operation_conflict' });
  assert.deepEqual((await scheduler.scope(A)).inputs.map(row => ({ ...row })), [defaultInput]);

  await scheduler.close();
  scheduler = await f.open();
  await assert.rejects(scheduler.run('job-1'), { code: 'authorization_expired' });
  assert.deepEqual(await scheduler.prepare(job), { ...ticket, missing: [] });
  assert.deepEqual(await scheduler.run('job-1'), result);
  await assert.rejects(scheduler.prepare(request(A, 'bad-alias', ticket.generation, { inputs: [
    { ...defaultInput, alias: 'other.txt' },
  ] })), { code: 'input_conflict' });
  const next = await scheduler.prepare(request(A, 'job-2', ticket.generation, { inputs: [defaultInput] }));
  assert.equal(next.generation, ticket.generation);
  assert.deepEqual(next.missing, []);
  await scheduler.run('job-2');
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls.map(call => call.slotId), ['slot-1', 'slot-1']);
});

test('limits concurrent commands, cancels a queued turn and aborts a running turn', async t => {
  const firstStarted = latch();
  const f = await fixture(t, { maxConcurrent: 1, backend: { async run(value) {
    firstStarted.release();
    await new Promise(resolve => {
      if (value.signal.aborted) resolve();
      else value.signal.addEventListener('abort', resolve, { once: true });
    });
    return { ...success, status: 'cancelled' };
  } } });
  const scheduler = await f.open();
  await scheduler.prepare(request(A, 'first'));
  await scheduler.prepare(request(B, 'second'));
  const first = scheduler.run('first');
  await firstStarted.wait;
  const second = scheduler.run('second');
  assert.deepEqual(await scheduler.cancel('second'), { cancelled: true });
  assert.equal((await second).started, false);
  await scheduler.cancel('first');
  assert.equal((await first).status, 'cancelled');
  assert.equal((await scheduler.scope(A)).state, 'active');
});

test('enforces reservations and frees them when preparation is cancelled', async t => {
  const f = await fixture(t, { totalInputBytes: 4 });
  const scheduler = await f.open();
  await scheduler.prepare(request(A, 'a', null, { inputs: [defaultInput] }));
  await assert.rejects(scheduler.prepare(request(B, 'b', null, { inputs: [defaultInput] })), { code: 'input_budget' });
  await scheduler.cancel('a');
  assert.deepEqual((await scheduler.prepare(request(B, 'b', null, { inputs: [defaultInput] }))).missing, ['input.TXT']);
  await assert.rejects(scheduler.prepare(request(C, 'unsafe', null, { inputs: [{ ...defaultInput, alias: '../bad' }] })), { status: 400 });
});

test('bounds retained inputs within the Chat scope response contract', async t => {
  const f = await fixture(t);
  let scheduler = await f.open();
  const { generation } = await scheduler.prepare(request(A, 'initial'));
  await scheduler.run('initial');
  await scheduler.close();
  const db = new DatabaseSync(f.config.dbPath);
  db.exec('BEGIN IMMEDIATE');
  const insert = db.prepare('INSERT INTO inputs VALUES (?,?,?,?,?)');
  for (let n = 0; n < 256; n++) insert.run(generation, `id-${n}`, `file-${n}`, 0, A);
  db.exec('COMMIT');
  db.close();
  scheduler = await f.open();
  assert.equal((await scheduler.scope(A)).inputs.length, 256);
  await assert.rejects(scheduler.prepare(request(A, 'over-limit', generation, { inputs: [defaultInput] })), { code: 'input_count' });
  assert.deepEqual((await scheduler.prepare(request(A, 'reuse', generation, { inputs: [
    { id: 'id-0', alias: 'file-0', bytes: 0 },
  ] }))).missing, []);
  await scheduler.run('reuse');
});

test('quarantines a workspace if upload publication races with cancellation', async t => {
  const committed = latch();
  const returnResult = latch();
  const f = await fixture(t, { maxEnvironments: 1 });
  const original = f.storage.input;
  f.storage.input = async (...args) => {
    const result = await original(...args);
    committed.release();
    await returnResult.wait;
    return result;
  };
  const scheduler = await f.open();
  await scheduler.prepare(request(A, 'late', null, { inputs: [defaultInput] }));
  const transfer = scheduler.putInput('late', 'input.TXT', 4, Readable.from([Buffer.from('test')]));
  await committed.wait;
  await scheduler.cancel('late');
  await assert.rejects(scheduler.prepare(request(B, 'wait')), { code: 'capacity' });
  returnResult.release();
  await assert.rejects(transfer, { code: 'environment_destroyed' });
  assert.equal((await scheduler.scope(A)).reason, 'input_commit_interrupted');
  assert.equal(f.disks.size, 0);
  await scheduler.prepare(request(B, 'wait'));
  assert.equal((await scheduler.scope(B)).state, 'active');
});

test('keeps tombstones, protects new generations and publishes no revoked output', async t => {
  let timestamp = 1000;
  const f = await fixture(t, { now: () => timestamp, idleMs: 100, maxEnvironments: 1 });
  const scheduler = await f.open();
  const previous = await scheduler.prepare(request(A, 'a', null, { outputs: [{ name: 'report.txt' }] }));
  await scheduler.run('a');
  const moving = await scheduler.openOutput('a', 'report.txt');
  const closed = once(moving.stream, 'close');
  await scheduler.revoke(A, previous.generation);
  assert.equal(moving.stream.destroyed, true);
  await closed;
  assert.equal((await scheduler.scope(A)).reason, 'access_revoked');
  assert.equal((await scheduler.run('a')).stdout, '');
  await assert.rejects(scheduler.openOutput('a', 'report.txt'), { code: 'environment_destroyed' });
  await assert.rejects(scheduler.prepare(request(A, 'b')), { code: 'environment_destroyed' });
  const next = await scheduler.prepare(request(A, 'b', previous.generation, { recreate: true }));
  assert.notEqual(next.generation, previous.generation);
  await assert.rejects(scheduler.revoke(A, previous.generation), { code: 'environment_destroyed' });
  await scheduler.run('b');
  timestamp += 100;
  const expired = await scheduler.scope(A);
  assert.equal(expired.state, 'destroyed');
  assert.equal(expired.generation, next.generation);
  assert.equal(expired.reason, 'idle_expired');
});

test('only an explicit idle generation can be listed and a listing never postpones expiry', async t => {
  let time = 1000;
  const f = await fixture(t, { now: () => time, idleMs: 1000 });
  let scans = 0;
  f.storage.workspaceFiles = async (id, slot) => {
    scans++;
    assert.equal(f.disks.get(slot.id).id, id);
    return ['draft.txt'];
  };
  const scheduler = await f.open();
  const { generation } = await scheduler.prepare(request(A, 'draft'));
  assert.equal((await scheduler.scope(A, generation)).files, undefined);
  await scheduler.run('draft');
  assert.equal((await scheduler.scope(A)).files, undefined);
  assert.equal((await scheduler.scope(B, generation)).files, undefined);
  assert.equal((await scheduler.scope(A, 'different')).files, undefined);
  assert.equal(scans, 0);
  time += 999;
  assert.deepEqual((await scheduler.scope(A, generation)).files, ['draft.txt']);
  time++;
  assert.equal((await scheduler.scope(A, generation)).files, undefined);
  assert.equal((await scheduler.scope(A)).reason, 'idle_expired');
  assert.equal(scans, 1);
  assert.equal(f.calls.length, 1);
});

test('keeps a regularly used workspace past seven days and expires it after its idle interval', async t => {
  const halfDay = 12 * 60 * 60 * 1000;
  let timestamp = halfDay;
  const f = await fixture(t, { now: () => timestamp });
  const scheduler = await f.open();
  const { generation } = await scheduler.prepare(request(A, 'initial'));
  assert.equal((await scheduler.run('initial')).status, 'exited');

  for (let step = 1; step <= 16; step++) {
    timestamp += halfDay;
    const operation = `reuse-${step}`;
    assert.equal((await scheduler.prepare(request(A, operation, generation))).generation, generation);
    assert.equal((await scheduler.run(operation)).status, 'exited');
  }

  timestamp += 2 * halfDay - 1;
  assert.equal((await scheduler.scope(A)).state, 'active');
  timestamp += 1;
  const expired = await scheduler.scope(A);
  assert.equal(expired.state, 'destroyed');
  assert.equal(expired.reason, 'idle_expired');
});

test('reports interrupted commands as unknown and holds the slot until reaping succeeds', async t => {
  const f = await fixture(t, { maxEnvironments: 1 });
  let scheduler = await f.open();
  const previous = await scheduler.prepare(request(A, 'interrupted'));
  await scheduler.run('interrupted');
  await scheduler.close();
  const db = new DatabaseSync(f.config.dbPath);
  db.prepare("UPDATE operations SET stage='running', result=NULL WHERE id='interrupted'").run();
  db.close();

  let reaped = false;
  f.storage.recover = async (id, slot, operation) => {
    assert.equal(operation, 'interrupted');
    assert.equal(id, previous.generation);
    assert.equal(slot.id, 'slot-1');
    return reaped;
  };
  scheduler = await f.open();
  assert.equal((await scheduler.run('interrupted')).status, 'unknown');
  assert.equal((await scheduler.scope(A)).reason, 'broker_restarted');
  await assert.rejects(scheduler.prepare(request(B, 'next')), { code: 'capacity' });
  assert.equal(f.calls.length, 1);
  reaped = true;
  await scheduler.prepare(request(B, 'next'));
  await scheduler.run('next');
  assert.equal(f.calls.length, 2);
});

test('prevents a second scheduler from starting with the same ledger', async t => {
  const f = await fixture(t);
  await f.open();
  await assert.rejects(f.open(), /Another executor broker/);
});

test('renewals extend an active lease but an expired preparation cannot be revived', async t => {
  let clock = 0;
  const f = await fixture(t, { leaseMs: 100, leaseNow: () => clock });
  const scheduler = await f.open();
  const job = request(A, 'leased', null, { inputs: [defaultInput] });
  await scheduler.prepare(job);
  clock = 90;
  assert.deepEqual(await scheduler.renew('leased'), { ok: true });
  clock = 110;
  assert.equal((await scheduler.scope(A)).state, 'active');
  clock = 190;
  await assert.rejects(scheduler.renew('leased'), { code: 'authorization_expired' });
  await assert.rejects(scheduler.prepare(job), { code: 'environment_destroyed' });
  await assert.rejects(scheduler.putInput('leased', defaultInput.alias, 4, Readable.from([Buffer.from('test')])),
    { code: 'environment_destroyed' });
  const state = await scheduler.scope(A);
  assert.equal(state.reason, 'authorization_expired');
  assert.equal(f.disks.size, 0);
});

test('idle results require a fresh matching prepare, but expiry during a download retires the workspace', async t => {
  let clock = 0;
  const f = await fixture(t, { leaseMs: 100, leaseNow: () => clock });
  const scheduler = await f.open();
  const job = request(A, 'retained', null, { outputs: [{ name: 'report.txt' }] });
  const ticket = await scheduler.prepare(job);
  const result = await scheduler.run('retained');
  clock = 100;
  assert.equal((await scheduler.scope(A)).state, 'active');
  assert.equal(f.disks.size, 1);
  await assert.rejects(scheduler.openOutput('retained', 'report.txt'), { code: 'authorization_expired' });
  await assert.rejects(scheduler.renew('retained'), { code: 'authorization_expired' });
  assert.deepEqual(await scheduler.prepare(job), ticket);
  assert.deepEqual(await scheduler.run('retained'), result);
  assert.equal(f.calls.length, 1);
  const moving = await scheduler.openOutput('retained', 'report.txt');
  const closed = once(moving.stream, 'close');
  clock = 200;
  assert.equal((await scheduler.scope(A)).reason, 'authorization_expired');
  await closed;
  assert.equal(moving.stream.destroyed, true);
  assert.equal((await scheduler.run('retained')).stdout, '');
  await assert.rejects(scheduler.openOutput('retained', 'report.txt'), { code: 'environment_destroyed' });
  await assert.rejects(scheduler.prepare(job), { code: 'environment_destroyed' });
});

test('a wall-clock rewind or paused monotonic clock cannot extend a lease', async t => {
  let wall = 1000;
  let monotonic = 1000;
  const f = await fixture(t, { leaseMs: 100, now: () => wall, leaseNow: () => monotonic });
  const scheduler = await f.open();
  await scheduler.prepare(request(A, 'wall-rewind'));
  wall -= 500;
  monotonic += 100;
  await assert.rejects(scheduler.renew('wall-rewind'), { code: 'authorization_expired' });
  await scheduler.prepare(request(B, 'monotonic-frozen'));
  wall += 100;
  await assert.rejects(scheduler.renew('monotonic-frozen'), { code: 'authorization_expired' });
});

test('expiry interrupts an output open waiting on disk before releasing the ledger', async t => {
  const f = await fixture(t, { leaseMs: 100 });
  const timeout = AbortSignal.timeout(1000);
  const timeoutRef = setTimeout(() => {}, 1001);
  t.after(() => clearTimeout(timeoutRef));
  f.storage.openOutput = async (_id, _slot, _op, _name, _bytes, signal) => {
    await once(signal, 'abort', { signal: timeout });
    signal.throwIfAborted();
  };
  const scheduler = await f.open();
  await scheduler.prepare(request(A, 'opening', null, { outputs: [{ name: 'report.txt' }] }));
  await scheduler.run('opening');
  await assert.rejects(scheduler.openOutput('opening', 'report.txt'), { code: 'authorization_expired' });
  assert.equal((await scheduler.scope(A)).reason, 'authorization_expired');
});

test('the lease cancels an in-flight upload independently of a blocked storage operation', async t => {
  const uploading = latch();
  const cancelled = latch();
  const release = latch();
  const f = await fixture(t, { leaseMs: 100 });
  f.storage.input = async (_id, _slot, _alias, _bytes, _source, signal) => {
    signal.addEventListener('abort', () => cancelled.release(), { once: true });
    uploading.release();
    await release.wait;
    signal.throwIfAborted();
  };
  const scheduler = await f.open();
  try {
    await scheduler.prepare(request(A, 'uploading', null, { inputs: [defaultInput] }));
    const upload = assert.rejects(scheduler.putInput('uploading', defaultInput.alias, 4, Readable.from([Buffer.from('test')])),
      { code: 'authorization_expired' });
    await uploading.wait;
    await cancelled.wait;
    await assert.rejects(scheduler.renew('uploading'), { code: 'environment_destroyed' });
    release.release();
    await upload;
    assert.equal((await scheduler.scope(A)).reason, 'authorization_expired');
    assert.equal(f.disks.size, 0);
  } finally {
    release.release();
  }
});
