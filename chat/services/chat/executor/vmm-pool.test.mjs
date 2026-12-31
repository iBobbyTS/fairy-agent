import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { validatePoolConfig, createSynologyPower } from './vmm-pool.mjs';
import { createVmPowerPool } from './vmm-pool-power.mjs';
import { createVmPoolScheduler, openPoolLedger } from './vmm-pool-scheduler.mjs';

const scopeA = 'a'.repeat(64);
const scopeB = 'b'.repeat(64);
const scopeC = 'c'.repeat(64);
const request = (scope, operationId, expectedGeneration = null, recreate = false) => ({
  scope, operationId, expectedGeneration, recreate, inputs: [], outputs: [], command: 'pwd', timeoutSeconds: 5,
});

test('dedicates each workspace to its own VM, powers off oldest idle VM, and reclaims after 24 idle hours', async t => {
  const path = await mkdtemp(join(tmpdir(), 'vmm-pool-'));
  let time = 1;
  const guestIds = ['guest-a', 'guest-b', 'guest-c'];
  const guests = guestIds.map(id => ({ id }));
  const state = Object.fromEntries(guestIds.map(id => [id, 'off']));
  const actions = [];
  const mem = Object.fromEntries(guestIds.map(id => [id, new Map()]));
  const ledger = openPoolLedger(join(path, 'ledger.sqlite'));
  const power = createVmPowerPool({
    guests, maxPoweredVms: 2, vmIdleMs: 3_600_000, now: () => time, state: ledger.power,
    canStopGuest: guest => !ledger.db.prepare('SELECT 1 FROM environments WHERE guest=? AND lease_until>?').get(guest, time),
    power: {
      async status(id) { return state[id]; },
      async start(id) {
        state[id] = 'on';
        actions.push('on:' + id);
        assert.ok(Object.values(state).filter(value => value === 'on').length <= 2);
      },
      async stop(id) { state[id] = 'off'; actions.push('off:' + id); },
    },
  });
  const ops = new Map();
  const scheduler = createVmPoolScheduler({
    db: ledger.db, guests, power, maxEnvironments: 3, workspaceIdleMs: 86_400_000, now: () => time,
    onError(error) { throw error; },
    upstream: async guest => ({
      async json(method, url, body) {
        const store = mem[guest];
        if (url === '/v1/prepare') {
          const prev = store.get(body.scope);
          const existing = ops.get(body.operationId);
          if (existing) {
            assert.deepEqual(body, existing.request);
            return existing.prepared;
          }
          assert.equal(body.expectedGeneration, prev?.generation ?? null);
          const generation = prev?.state === 'active' ? prev.generation : randomUUID();
          store.set(body.scope, { generation, state: 'active', inputs: [] });
          const prepared = { operationId: body.operationId, generation, missing: [] };
          ops.set(body.operationId, { request: body, prepared, guest });
          return prepared;
        }
        const [, , group, id, action] = url.split('/');
        if (group === 'scopes') {
          if (method === 'GET') return store.get(id) ?? { generation: null, state: 'none', inputs: [] };
          assert.equal(body.generation, store.get(id).generation);
          store.set(id, { generation: body.generation, state: 'destroyed', inputs: [] });
          actions.push('wipe:' + guest);
          return { reclaimed: true };
        }
        assert.equal(ops.get(id).guest, guest);
        if (action === 'renew') return { ok: true };
        return { status: 'exited', started: true };
      },
    }),
  });
  t.after(async () => {
    await scheduler.close();
    await power.close();
    ledger.close();
    await rm(path, { recursive: true, force: true });
  });
  const first = await scheduler.prepare(request(scopeA, 'a-one'));
  assert.deepEqual(await scheduler.prepare(request(scopeA, 'a-one')), first);
  await scheduler.run('a-one');
  const second = await scheduler.prepare(request(scopeA, 'a-two', first.generation));
  assert.equal(second.generation, first.generation);
  await scheduler.run('a-two');
  time += 60_000;
  await scheduler.prepare(request(scopeB, 'b-one'));
  await scheduler.run('b-one');
  time += 60_000;
  await scheduler.prepare(request(scopeC, 'c-one'));
  await scheduler.run('c-one');
  assert.deepEqual(actions, ['on:guest-a', 'on:guest-b', 'off:guest-a', 'on:guest-c']);
  assert.equal(scheduler.scope(scopeA).generation, first.generation);
  time += 3_600_000;
  await power.sweep();
  assert.deepEqual(Object.values(state), ['off', 'off', 'off']);
  time += 86_400_000;
  await scheduler.sweep();
  assert.equal(scheduler.scope(scopeA).reason, 'idle_expired');
  assert.equal(actions.filter(action => action.startsWith('wipe:')).length, 3);
  await assert.rejects(scheduler.prepare(request(scopeA, 'a-three')), { code: 'environment_destroyed' });
  const recreated = await scheduler.prepare(request(scopeA, 'a-new', first.generation, true));
  assert.notEqual(recreated.generation, first.generation);
});

test('requires per-VM endpoint identity and restricts DSM power calls to configured UUIDs', async () => {
  const id = randomUUID();
  const defaults = { workspaceIdleMs: 86_400_000, maxEnvironments: 8, vmIdleMs: 3_600_000, maxPoweredVms: 2, vmMemoryMiB: 4096 };
  const config = {
    dbPath: '/tmp/real.sqlite', client: { caFile: '/ca', keyFile: '/key', certFile: '/cert' }, publicNetwork: false,
    policy: { maxEnvironments: 1, maxPoweredVms: 1 },
    guests: [{ id, host: '192.168.1.22', serverFingerprint256: 'a'.repeat(64) }],
  };
  assert.equal(validatePoolConfig(config, defaults).policy.vmMemoryMiB, 4096);
  assert.throws(() => validatePoolConfig({ ...config, policy: {} }, defaults), /pool guest count/);
  const calls = [];
  const power = createSynologyPower({ guests: config.guests, vmMemoryMiB: 4096,
    invoke: async (file, args) => {
      calls.push({ file, args });
      return { stdout: JSON.stringify({ success: true, data: { guest_id: id, vram_size: 4096, autorun: 0, status: 'shutdown' } }) };
    },
  });
  assert.equal(await power.status(id), 'off');
  await power.start(id);
  await power.stop(id);
  await assert.rejects(power.start(randomUUID()), { code: 'vm_not_allowed' });
  assert.deepEqual(calls.map(call => call.args.find(arg => arg.startsWith('method='))),
    ['method=get', 'method=poweron', 'method=shutdown']);
});

test('polls DSM state after a power request times out at the CLI', async t => {
  const id = randomUUID();
  const guests = [{ id }];
  let status = 'shutdown';
  const power = createSynologyPower({ guests, vmMemoryMiB: 4096, invoke: async (_file, args) => {
    if (args.includes('method=poweron')) {
      status = 'running';
      throw Object.assign(new Error('CLI timed out'), { killed: true });
    }
    return { stdout: JSON.stringify({ success: true, data: { guest_id: id, vram_size: 4096, autorun: 0, status } }) };
  } });
  const pool = createVmPowerPool({ guests, power, maxPoweredVms: 1, vmIdleMs: 3_600_000 });
  t.after(() => pool.close());
  const release = await pool.acquire(id);
  assert.equal(await power.status(id), 'on');
  release();
});

test('disposable VM is created on admission and deleted after finish, using a generation fence', async t => {
  const path = await mkdtemp(join(tmpdir(), 'vmm-turn-'));
  const ledger = openPoolLedger(join(path, 'ledger.sqlite'));
  const guests = [{ id: 'address-slot' }];
  let current;
  let remote;
  const actions = [];
  const scheduler = createVmPoolScheduler({
    db: ledger.db, guests, maxEnvironments: 1, workspaceIdleMs: 86_400_000,
    power: { async acquire() { return () => {}; } },
    disposable: {
      async provision(_slot, epoch) {
        if (current === epoch) return;
        assert.equal(current, undefined);
        current = epoch;
        actions.push('clone');
      },
      async destroy(_slot, epoch) {
        assert.equal(current, epoch);
        current = undefined;
        remote = undefined;
        actions.push('delete');
      },
    },
    upstream: async () => ({
      async json(method, path, body) {
        if (method === 'GET') return remote ?? { state: 'none', generation: null, inputs: [] };
        assert.equal(path, '/v1/prepare');
        remote ??= { state: 'active', generation: randomUUID(), inputs: [] };
        return { generation: remote.generation, operationId: body.operationId };
      },
    }),
  });
  t.after(async () => {
    await scheduler.close();
    ledger.close();
    await rm(path, { recursive: true, force: true });
  });
  assert.deepEqual(actions, []);
  const first = await scheduler.prepare(request(scopeA, 'first'));
  const second = await scheduler.prepare(request(scopeA, 'second', first.generation));
  assert.equal(second.generation, first.generation);
  assert.deepEqual(actions, ['clone']);
  await assert.rejects(scheduler.prepare(request(scopeB, 'busy')), { code: 'capacity' });
  scheduler.finish(scopeA, 'second');
  assert.equal(scheduler.scope(scopeA).reason, 'turn_finished');
  const third = await scheduler.prepare(request(scopeA, 'third', first.generation, true));
  assert.notEqual(third.generation, first.generation);
  scheduler.finish(scopeA, 'second', first.generation);
  assert.equal(scheduler.scope(scopeA).state, 'active');
  scheduler.finish(scopeA, 'lost-before-admission', third.generation);
  await scheduler.sweep();
  assert.deepEqual(actions, ['clone', 'delete', 'clone', 'delete']);
});

test('DSM cloning waits for stable identity and removes only its owned clone', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSynologyCloner } = await import('./vmm-clones.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const template = { id: randomUUID(), name: 'agent-exec-template-v1', networkId: randomUUID() };
  const base = { guest_id: template.id, guest_name: template.name, status: 'shutdown', autorun: 0,
    vram_size: 4096, description: 'Agent Chat one-turn executor template v1',
    vnics: [{ network_id: template.networkId, model: 1, mac: '02:11:32:20:a7:f8' }] };
  const slot = '10.231.86.10';
  const epoch = randomUUID();
  const owned = randomUUID();
  let clone;
  let transient = true;
  let listBusy = 5;
  let denied = false;
  let submitted = 0;
  let spawnUnavailable = true;
  const deleted = [];
  const broker = createSynologyCloner({ template, slots: [{ id: slot, host: slot }], memory: 4096, db,
    async configure(details) {
      assert.equal(details.id, owned);
      assert.equal(details.host, slot);
      return 'a'.repeat(64);
    },
    async invoke(_executable, args) {
      const read = key => JSON.parse(args.find(arg => arg.startsWith(key + '='))?.slice(key.length + 1) ?? 'null');
      const method = args.find(arg => arg.startsWith('method='))?.slice(7);
      let data;
      if (args.includes('api=SYNO.Virtualization.Network')) {
        data = { networks: [{ network_id: template.networkId, type: 'private' }] };
      } else if (method === 'list') {
        if (denied) {
          denied = false;
          return { stdout: JSON.stringify({ success: false, error: { code: 403 } }) };
        }
        if (clone && listBusy > 0) {
          listBusy--;
          return { stdout: JSON.stringify({ success: false, error: { code: 402 } }) };
        }
        data = { guests: clone ? [base, clone] : [base] };
      } else if (method === 'get') {
        const id = read('guest_id');
        assert.ok(id === template.id || id === owned);
        data = id === template.id ? base : clone;
        if (id === owned && transient) {
          transient = false;
          data = { guest_id: owned, guest_name: clone.guest_name, status: 'preparing' };
        }
      } else if (method === 'clone') {
        assert.equal(read('guest_id'), template.id);
        if (spawnUnavailable) throw Object.assign(new Error('cannot spawn DSM client'), {
          code: 'ENOENT', syscall: 'spawn /usr/syno/bin/synowebapi',
        });
        submitted++;
        clone = { ...base, guest_id: owned, guest_name: read('name') };
        denied = true;
        throw new Error('lost clone response');
      } else if (method === 'poweron' || method === 'poweroff') {
        assert.equal(read('guest_id'), owned);
        clone.status = method === 'poweron' ? 'running' : 'shutdown';
      } else if (method === 'delete') {
        assert.equal(read('guest_id'), owned);
        deleted.push(owned);
        clone = undefined;
      } else assert.fail(method);
      return { stdout: JSON.stringify({ success: true, data }) };
    },
  });
  const signal = AbortSignal.timeout(15_000);
  await broker.check();
  assert.equal(await broker.power.status(slot, signal), 'off');
  await assert.rejects(broker.provision(slot, randomUUID(), signal), { code: 'ENOENT' });
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM vm_clones').get().total, 0);
  spawnUnavailable = false;
  await assert.rejects(broker.provision(slot, epoch, signal), { dsmCode: 403 });
  await assert.rejects(broker.provision(slot, randomUUID(), signal), /still has a clone/);
  await broker.provision(slot, epoch, signal);
  assert.equal(submitted, 1);
  assert.equal(listBusy, 0);
  const observer = new AbortController();
  listBusy = 1;
  const reading = broker.power.status(slot, observer.signal);
  observer.abort();
  await assert.rejects(reading, { name: 'AbortError' });
  assert.equal(await broker.power.status(slot, signal), 'off');
  await broker.power.start(slot, signal);
  assert.deepEqual(await broker.endpoint(slot, signal), { host: slot, port: 8443, serverFingerprint256: 'a'.repeat(64) });
  await assert.rejects(broker.destroy(slot, randomUUID()), /different execution VM generation/);
  await broker.destroy(slot, epoch);
  assert.deepEqual(deleted, [owned]);
  assert.equal(await broker.power.status(slot, signal), 'off');
});

test('keeps one standby ready, waits at the two-VM limit and deletes an expired standby before replacing it', async t => {
  const path = await mkdtemp(join(tmpdir(), 'vmm-standby-'));
  const ledger = openPoolLedger(join(path, 'ledger.sqlite'));
  const guests = [{ id: 'slot-a' }, { id: 'slot-b' }, { id: 'slot-c' }];
  const vms = new Map();
  const events = [];
  let time = 1;
  const scheduler = createVmPoolScheduler({
    db: ledger.db, guests, maxEnvironments: 3, workspaceIdleMs: 86_400_000, now: () => time,
    standbyPolicy: { maxPoweredVms: 2, idleMs: 1000 },
    power: { async acquire() { return () => {}; } },
    disposable: {
      async provision(slot, epoch) {
        if (vms.get(slot)?.epoch === epoch) return;
        assert.ok(!vms.has(slot));
        assert.ok(vms.size < 2);
        vms.set(slot, { epoch });
        events.push(['clone', epoch]);
      },
      async destroy(slot, epoch) {
        assert.equal(vms.get(slot)?.epoch, epoch);
        events.push(['delete', epoch]);
        vms.delete(slot);
      },
    },
    upstream: async slot => ({
      async json(method, _path, body) {
        const vm = vms.get(slot);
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
  const warm = () => ledger.db.prepare("SELECT epoch FROM vm_standby WHERE state='ready'").get()?.epoch;
  const waitForWarm = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      await scheduler.sweep();
      await new Promise(resolve => setImmediate(resolve));
      if (warm()) return warm();
    }
    assert.fail('no standby became ready');
  };
  const first = await waitForWarm();
  assert.equal(vms.size, 1);
  const a = await scheduler.prepare(request(scopeA, 'a-warm'));
  assert.equal(ledger.db.prepare('SELECT epoch FROM environments WHERE scope=?').get(scopeA).epoch, first);
  const second = await waitForWarm();
  assert.notEqual(first, second);
  await scheduler.prepare(request(scopeB, 'b-warm'));
  const third = scheduler.prepare(request(scopeC, 'c-wait'), AbortSignal.timeout(5000));
  await scheduler.sweep();
  assert.equal(vms.size, 2);
  assert.equal(warm(), undefined);
  assert.equal(events.length, 2);
  scheduler.finish(scopeA, 'a-warm', a.generation);
  await third;
  scheduler.finish(scopeB, 'b-warm');
  scheduler.finish(scopeC, 'c-wait');
  const old = await waitForWarm();
  const at = events.length;
  time += 1000;
  const replacement = await waitForWarm();
  assert.notEqual(old, replacement);
  assert.deepEqual(events.slice(at), [['delete', old], ['clone', replacement]]);
});

test('a standby clone with an uncertain outcome stays fenced across restarts without blocking the other VM', async t => {
  const path = await mkdtemp(join(tmpdir(), 'vmm-quarantine-'));
  const database = join(path, 'ledger.sqlite');
  const guests = ['slot-a', 'slot-b', 'slot-c'].map(id => ({ id }));
  let firstEpoch;
  let recovered = false;
  let ledger;
  let scheduler;
  let power;
  const allocations = new Map();
  const running = new Set();
  const errors = [];
  function open() {
    ledger = openPoolLedger(database);
    power = createVmPowerPool({
      guests, state: ledger.power, maxPoweredVms: 2, vmIdleMs: 3600_000,
      quarantined: id => id === 'slot-a' && !recovered,
      power: {
        async status(id) {
          if (id === 'slot-a' && !recovered) throw new Error('DSM has not reconciled the slot');
          return running.has(id) ? 'on' : 'off';
        },
        async start(id) { running.add(id); },
        async stop(id) { running.delete(id); },
      },
    });
    scheduler = createVmPoolScheduler({
      db: ledger.db, guests, power, maxEnvironments: 3, workspaceIdleMs: 86_400_000,
      standbyPolicy: { maxPoweredVms: 2, idleMs: 3600_000 }, onError: error => errors.push(error.message),
      disposable: {
        async provision(slot, epoch) {
          if (slot === 'slot-a' && !recovered) {
            assert.equal(firstEpoch, undefined, 'uncertain slot was submitted again');
            firstEpoch = epoch;
            throw new Error('clone request may have been accepted');
          }
          if (allocations.has(slot)) assert.equal(allocations.get(slot).epoch, epoch);
          else allocations.set(slot, { epoch });
        },
        async destroy(slot, epoch) {
          if (slot === 'slot-a' && epoch === firstEpoch && !recovered) throw new Error('waiting for DSM');
          running.delete(slot);
          allocations.delete(slot);
        },
      },
      upstream: async slot => ({
        async json(method, _path, body) {
          const vm = allocations.get(slot);
          if (method === 'GET') return vm.workspace ?? { state: 'none', generation: null, inputs: [] };
          vm.workspace ??= { state: 'active', generation: randomUUID(), inputs: [] };
          return { generation: vm.workspace.generation, operationId: body.operationId };
        },
      }),
    });
  }
  async function close() {
    await scheduler.close();
    await power.close();
    ledger.close();
  }
  async function until(testState) {
    for (let tries = 0; tries < 25; tries++) {
      await scheduler.sweep();
      await new Promise(resolve => setImmediate(resolve));
      if (testState()) return;
    }
    assert.fail('expected pool state was not reached');
  }
  open();
  t.after(async () => {
    await close();
    await rm(path, { recursive: true, force: true });
  });
  await until(() => scheduler.readiness().quarantined === 1 && scheduler.readiness().standby === 'ready');
  await close();
  open();

  const result = await scheduler.prepare(request(scopeA, 'healthy-slot'), AbortSignal.timeout(1000));
  assert.equal(ledger.db.prepare('SELECT guest FROM environments WHERE scope=?').get(scopeA).guest, 'slot-b');
  assert.deepEqual(scheduler.readiness(), { ready: true, admission: 'queued', standby: 'none', quarantined: 1 });
  assert.equal(ledger.db.prepare("SELECT epoch FROM vm_standby WHERE slot='slot-a'").get().epoch, firstEpoch);
  await assert.rejects(scheduler.prepare(request(scopeB, 'waits-for-budget'), AbortSignal.timeout(50)), { name: 'TimeoutError' });
  assert.ok(errors.includes('waiting for DSM'));

  recovered = true;
  await until(() => scheduler.readiness().quarantined === 0 && scheduler.readiness().standby === 'ready');
  await scheduler.prepare(request(scopeB, 'reconciled-slot'), AbortSignal.timeout(1000));
  assert.notEqual(ledger.db.prepare('SELECT epoch FROM environments WHERE scope=?').get(scopeB).epoch, firstEpoch);
  scheduler.finish(scopeA, 'healthy-slot', result.generation);
  scheduler.finish(scopeB, 'reconciled-slot');
});

test('reusing a deleted guest address starts the new VM even when active guests bypass the power queue', async t => {
  const guests = [{ id: 'slot' }];
  let powered = false;
  let starts = 0;
  const pool = createVmPowerPool({
    guests, maxPoweredVms: 1, vmIdleMs: 3600_000, canStopGuest: () => false,
    power: {
      async status() { return powered ? 'on' : 'off'; },
      async start() { powered = true; starts++; },
      async stop() { powered = false; },
    },
  });
  t.after(() => pool.close());
  (await pool.acquire('slot'))();
  powered = false;
  await pool.forgetDestroyedGuest('slot');
  (await pool.acquire('slot'))();
  assert.equal(starts, 2);
});
