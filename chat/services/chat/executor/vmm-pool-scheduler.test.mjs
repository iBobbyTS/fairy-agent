import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createVmPoolScheduler, openPoolLedger } from './vmm-pool-scheduler.mjs';

function request(scope, operationId, expectedGeneration = null) {
  return { scope, operationId, expectedGeneration, recreate: false, inputs: [], outputs: [], command: 'pwd', timeoutSeconds: 5 };
}

async function pool(t, { standby = [], beforeDelete } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'vmm-demand-'));
  const ledger = openPoolLedger(join(path, 'ledger.sqlite'));
  const guests = ['one', 'two', 'three'].map(id => ({ id }));
  const machines = new Map();
  const events = [];
  const errors = [];
  for (const [slot, state] of standby) {
    const epoch = randomUUID();
    ledger.db.prepare('INSERT INTO vm_standby VALUES (?, ?, ?, ?)').run(slot, epoch, state, Date.now());
    machines.set(slot, { epoch });
  }
  const scheduler = createVmPoolScheduler({
    db: ledger.db, guests, maxEnvironments: 3, workspaceIdleMs: 86_400_000,
    standbyPolicy: { maxPoweredVms: 2, idleMs: 3_600_000, prewarm: false },
    onError: error => errors.push(error.message),
    disposable: {
      async provision(slot, epoch) {
        if (machines.get(slot)?.epoch === epoch) return;
        assert.ok(!machines.has(slot) && machines.size < 2);
        machines.set(slot, { epoch });
        events.push('clone:' + slot);
      },
      async destroy(slot, epoch) {
        assert.equal(machines.get(slot)?.epoch, epoch);
        await beforeDelete?.(slot);
        machines.delete(slot);
        events.push('delete:' + slot);
      },
    },
    power: {
      async acquire(slot, signal, deadline) {
        signal.throwIfAborted();
        assert.ok(deadline instanceof AbortSignal, 'power must share the prepare deadline');
        const vm = machines.get(slot);
        if (!vm.on) events.push('start:' + slot);
        vm.on = true;
        return () => {};
      },
      async forgetDestroyedGuest(slot) { events.push('release:' + slot); },
    },
    upstream: async slot => ({
      async json(method, _path, body) {
        const vm = machines.get(slot);
        if (method === 'GET') return vm.workspace ?? { state: 'none', generation: null, inputs: [] };
        vm.workspace ??= { state: 'active', generation: randomUUID(), inputs: [] };
        return { generation: vm.workspace.generation, operationId: body.operationId };
      },
    }),
  });
  t.after(async () => {
    await scheduler.close();
    ledger.close();
    await rm(path, { recursive: true, force: true });
  });
  return { scheduler, machines, events, errors };
}

test('on-demand turns share only their own VM and queue until a finished clone is actually gone', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { scheduler, events, machines, errors } = await pool(t, { beforeDelete: () => gate.promise });
  await scheduler.sweep();
  const [a, b, c] = ['a', 'b', 'c'].map(value => value.repeat(64));
  assert.deepEqual(scheduler.scope(a), { state: 'none', generation: null, inputs: [] });
  assert.deepEqual(scheduler.readiness(), { ready: true, admission: 'available', standby: 'none', quarantined: 0 });
  assert.deepEqual(events, []);
  const [first, other] = await Promise.all([scheduler.prepare(request(a, 'first')), scheduler.prepare(request(b, 'other'))]);
  assert.notEqual(first.generation, other.generation);
  assert.deepEqual(await scheduler.prepare(request(a, 'first')), first);
  const shared = await scheduler.prepare(request(a, 'shared', first.generation));
  assert.equal(shared.generation, first.generation);
  assert.deepEqual([...events].sort(), ['clone:one', 'clone:two', 'start:one', 'start:two']);
  assert.equal(scheduler.readiness().admission, 'queued');
  const cancelled = new AbortController();
  const abandoned = scheduler.prepare(request(c, 'abandoned'), cancelled.signal);
  cancelled.abort();
  await assert.rejects(abandoned, { name: 'AbortError' });
  const next = scheduler.prepare(request(c, 'next'), AbortSignal.timeout(5000));
  scheduler.finish(a, 'shared');
  await setImmediate();
  assert.equal(scheduler.readiness().admission, 'queued');
  assert.equal(machines.size, 2);
  gate.resolve();
  assert.notEqual((await next).generation, first.generation);
  assert.deepEqual(events.slice(4), ['delete:one', 'release:one', 'clone:one', 'start:one']);
  scheduler.finish(b, 'other');
  scheduler.finish(c, 'next');
  await scheduler.sweep();
  assert.equal(scheduler.scope(c).state, 'destroyed');
  assert.equal(scheduler.readiness().standby, 'none');
  assert.equal(machines.size, 0);
  assert.deepEqual(errors, []);
});

test('on-demand restart drains ready and warming standby slots without adopting or replacing them', async t => {
  let blocked = true;
  const { scheduler, events, machines, errors } = await pool(t, {
    standby: [['one', 'ready'], ['two', 'warming']],
    beforeDelete(slot) { if (slot === 'one' && blocked) throw new Error('unconfirmed clone'); },
  });
  assert.deepEqual(scheduler.readiness(), { ready: false, admission: 'blocked', standby: 'none', quarantined: 2 });
  await scheduler.sweep();
  await setImmediate();
  assert.deepEqual(errors, ['unconfirmed clone']);
  assert.deepEqual(events, ['delete:two', 'release:two']);
  assert.equal(scheduler.readiness().quarantined, 1);
  blocked = false;
  await scheduler.sweep();
  await setImmediate();
  assert.deepEqual(events.slice(2), ['delete:one', 'release:one']);
  assert.equal(machines.size, 0);
  assert.deepEqual(scheduler.readiness(), { ready: true, admission: 'available', standby: 'none', quarantined: 0 });
});
