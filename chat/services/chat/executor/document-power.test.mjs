import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDocumentPower } from './document-power.mjs';

const guest = {
  id: '167be03c-69be-4992-a9bd-b09796f41fc2', name: 'documents', description: 'Sealed document service',
  networkId: '71a89ec5-6ec3-4535-a421-d4ef7b415560', mac: '02:ab:cd:00:00:01',
};
const nic = { model: 1, network_id: guest.networkId, mac: guest.mac.toUpperCase() };
const unavailable = { status: 503, code: 'documents_unavailable' };

function fixture(t, status = 'shutdown') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const vm = {
    info: { guest_id: guest.id, guest_name: guest.name, description: guest.description, autorun: 0, vnics: [nic], status },
    actions: [], calls: [], probes: 0, healthy: true,
    async tick(ms = 0) { t.mock.timers.tick(ms); await setImmediate(); },
  };
  const power = createDocumentPower({ guest,
    async invoke(path, args, { signal }) {
      const method = args[2].slice('method='.length);
      vm.calls.push({ path, args });
      if (method !== 'get') vm.actions.push(method);
      const reply = await vm.respond?.(method, signal);
      return { stdout: JSON.stringify(reply ?? { success: true, data: vm.info }) };
    },
    async probe(signal) { vm.probes++; return vm.probe ? vm.probe(signal) : vm.healthy; },
  });
  t.after(() => {
    power.close();
    for (const { path, args } of vm.calls) {
      assert.equal(path, '/usr/syno/bin/synowebapi');
      assert.match(args[2], /^method=(get|poweron|shutdown)$/);
      const api = 'SYNO.Virtualization.API.Guest' + (args[2] === 'method=get' ? '' : '.Action');
      assert.deepEqual(args, ['--exec', 'api=' + api, args[2], 'version=1', 'guest_id=' + JSON.stringify(guest.id)]);
    }
  });
  return Object.assign(vm, power);
}

test('reject invalid pinned identity before calling DSM', () => {
  for (const change of [{ id: 'bogus' }, { networkId: '' }, { mac: '1234' }, { description: ' ' }, { name: null }]) {
    assert.throws(() => createDocumentPower({ guest: { ...guest, ...change }, probe: () => true }), TypeError);
  }
});

test('fail closed for any identity drift or unexpected DSM power state', async t => {
  const vm = fixture(t);
  const base = vm.info;
  for (const change of [
    { guest_id: guest.networkId }, { guest_name: 'other' }, { description: guest.description + ' changed' },
    { autorun: 1 }, { autorun: '0' }, { vnics: [] }, { vnics: [nic, nic] }, { vnics: [{ ...nic, model: 0 }] },
    { vnics: [{ ...nic, network_id: guest.id }] }, { vnics: [{ ...nic, mac: '02:ab:cd:00:00:02' }] },
    { status: 'suspended' }, { status: undefined },
  ]) {
    vm.info = { ...base, ...change };
    await assert.rejects(vm.ready(), unavailable);
    await assert.rejects(vm.acquire(), unavailable);
  }
  assert.deepEqual(vm.actions, []);
  assert.equal(vm.probes, 0);
});

test('readiness never boots or probes and repeated checks do not postpone orphan cleanup', async t => {
  const vm = fixture(t);
  assert.equal(await vm.ready(), true);
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, []);
  for (const state of ['shutting_down', 'preparing', 'booting', 'running']) {
    vm.info.status = state;
    assert.equal(await vm.ready(), true);
    await vm.tick(20_000);
  }
  assert.equal(vm.probes, 0);
  assert.deepEqual(vm.actions, []);
  await vm.tick(10_000);
  assert.deepEqual(vm.actions, ['shutdown']);
  vm.info.status = 'shutdown';
  await vm.tick(180_000);
  assert.deepEqual(vm.actions, ['shutdown']);
});

test('share one ambiguous slow boot, tolerate busy reads and require the document service probe', async t => {
  const vm = fixture(t);
  const warnings = t.mock.method(console, 'warn', () => {});
  let busy = true;
  vm.respond = method => {
    if (method === 'poweron') throw Object.assign(new Error('private DSM output'), { killed: true });
    if (method === 'get' && vm.actions.length && busy) {
      busy = false;
      return { success: false, error: { code: 402 } };
    }
  };
  const abort = new AbortController();
  const cancelled = vm.acquire(abort.signal);
  const first = vm.acquire();
  await vm.tick();
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await vm.tick(2_000); // busy read
  await vm.tick(2_000); // still reports shutdown despite accepted poweron
  vm.info.status = 'preparing';
  await vm.tick(2_000);
  await vm.tick(120_000);
  const second = vm.acquire();
  vm.info.status = 'booting';
  await vm.tick(2_000);
  assert.equal(vm.probes, 0);
  assert.deepEqual(vm.actions, ['poweron']);
  vm.info.status = 'running';
  vm.healthy = false;
  await vm.tick(2_000);
  assert.equal(vm.probes, 1);
  vm.healthy = true;
  await vm.tick(2_000);
  const [release, done] = await Promise.all([first, second]);
  assert.equal(vm.probes, 2);
  release();
  release();
  await vm.tick(100_000);
  assert.deepEqual(vm.actions, ['poweron']);
  done();
  await vm.tick(89_999);
  assert.deepEqual(vm.actions, ['poweron']);
  await vm.tick(1);
  assert.deepEqual(vm.actions, ['poweron', 'shutdown']);
  assert.equal(warnings.mock.callCount(), 1);
  assert.doesNotMatch(String(warnings.mock.calls[0].arguments), /private DSM output/);
});

test('cancelled boot cannot cause a duplicate poweron in a later request', async t => {
  const vm = fixture(t);
  const controller = new AbortController();
  const first = vm.acquire(controller.signal);
  await vm.tick();
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  await vm.tick(2_000);
  const next = vm.acquire();
  await vm.tick();
  vm.info.status = 'running';
  await vm.tick(2_000);
  (await next)();
  assert.deepEqual(vm.actions, ['poweron']);
});

test('an abandoned boot is rechecked while preparing and shut down once running', async t => {
  const vm = fixture(t);
  const controller = new AbortController();
  const request = vm.acquire(controller.signal);
  await vm.tick();
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await assert.rejects(vm.acquire(controller.signal), { name: 'AbortError' });
  vm.info.status = 'preparing';
  await vm.tick(2_000);
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['poweron']);
  vm.info.status = 'running';
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['poweron', 'shutdown']);
  assert.equal(vm.probes, 0);
});

test('a probe that never becomes healthy times out without granting a lease', async t => {
  const vm = fixture(t, 'running');
  // Node mock timers do not control native AbortSignal.timeout.
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  vm.healthy = false;
  const request = vm.acquire();
  await vm.tick();
  await vm.tick(239_999);
  assert.equal(vm.probes, 2);
  const failure = assert.rejects(request, unavailable);
  await vm.tick(1);
  await failure;
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['shutdown']);
});

test('a request arriving during idle inspection vetoes shutdown and resets the grace period', async t => {
  const vm = fixture(t, 'running');
  await vm.ready();
  const read = Promise.withResolvers();
  vm.respond = () => read.promise;
  await vm.tick(90_000);
  assert.equal(vm.calls.length, 2);
  const request = vm.acquire();
  read.resolve();
  const release = await request;
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, []);
  release();
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['shutdown']);
});

test('a committed shutdown must reach off before a new request can use the VM', async t => {
  const vm = fixture(t, 'running');
  const stop = Promise.withResolvers();
  vm.respond = method => method === 'shutdown' ? stop.promise : undefined;
  await vm.ready();
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['shutdown']);
  const request = vm.acquire();
  await vm.tick();
  stop.resolve();
  await vm.tick(); // stale running
  vm.info.status = 'shutting_down';
  await vm.tick(2_000);
  assert.equal(vm.probes, 0);
  vm.info.status = 'shutdown';
  await vm.tick(2_000);
  assert.deepEqual(vm.actions, ['shutdown', 'poweron']);
  vm.info.status = 'running';
  await vm.tick(2_000);
  (await request)();
  assert.equal(vm.probes, 1);
});

test('revalidate the target before idle shutdown and retry safely after a failed inspection', async t => {
  const vm = fixture(t, 'running');
  t.mock.method(console, 'warn', () => {});
  (await vm.acquire())();
  vm.info.autorun = 1;
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, []);
  vm.info.autorun = 0;
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, ['shutdown']);
});

test('close rejects waiting and future requests without interrupting an active lease', async t => {
  const vm = fixture(t, 'running');
  const release = await vm.acquire();
  vm.healthy = false;
  const request = vm.acquire();
  await vm.tick();
  vm.close();
  await assert.rejects(request, unavailable);
  await assert.rejects(vm.acquire(), unavailable);
  await assert.rejects(vm.ready(), unavailable);
  await vm.tick(90_000);
  release();
  await vm.tick(90_000);
  assert.deepEqual(vm.actions, []);
});
