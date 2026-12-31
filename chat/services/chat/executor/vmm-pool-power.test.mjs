import assert from 'node:assert/strict';
import test from 'node:test';
import { createVmPowerPool } from './vmm-pool-power.mjs';

test('slow DSM power-on can cross two minutes but cannot exceed the prepare budget or start twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('deadline')), ms);
    return controller.signal;
  });
  for (const [elapsedMs, bootMs] of [[0, 135_000], [0, 361_000], [240_000, 135_000]]) {
    const budget = elapsedMs ? AbortSignal.timeout(360_000) : undefined;
    t.mock.timers.tick(elapsedMs);
    let starts = 0;
    const pool = createVmPowerPool({
      guests: [{ id: 'slot' }], maxPoweredVms: 1, vmIdleMs: 3_600_000,
      power: {
        async status() { return starts ? 'on' : 'off'; },
        async start(_id, signal) {
          starts++;
          t.mock.timers.tick(bootMs);
          signal.throwIfAborted();
        },
        async stop() { assert.fail('unexpected shutdown'); },
      },
    });
    t.after(() => pool.close());
    const lease = pool.acquire('slot', undefined, budget);
    if (elapsedMs + bootMs < 360_000) (await lease)();
    else await assert.rejects(lease, { code: 'vm_power_unavailable' });
    assert.equal(starts, 1);
  }
});

test('disconnect after power-on still reconciles the command without issuing another start', async t => {
  const caller = new AbortController();
  const events = [];
  let status = 'off';
  const pool = createVmPowerPool({
    guests: [{ id: 'slot' }], maxPoweredVms: 1, vmIdleMs: 3_600_000,
    power: {
      async status(_id, signal) { signal.throwIfAborted(); events.push(status); return status; },
      async start() { events.push('start'); caller.abort(); status = 'on'; },
      async stop() { assert.fail('unexpected shutdown'); },
    },
  });
  t.after(() => pool.close());
  await assert.rejects(pool.acquire('slot', caller.signal), { name: 'AbortError' });
  assert.deepEqual(events, ['off', 'start', 'on']);
  (await pool.acquire('slot'))();
  assert.equal(events.filter(event => event === 'start').length, 1);
});
