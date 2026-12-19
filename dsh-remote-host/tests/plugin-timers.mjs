import assert from 'node:assert/strict';

// Capture plugin wakes without advancing real I/O or the test runner clock.
export function timers(t) {
  const pending = new Set();
  t.mock.method(globalThis, 'setInterval', () => assert.fail('unexpected interval'));
  t.mock.method(globalThis, 'setTimeout', (run, delay) => {
    const timer = { run, delay, unref() {} };
    pending.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => pending.delete(timer));
  return {
    get delays() { return [...pending].map(timer => timer.delay); },
    fire(delay) {
      assert.deepEqual(this.delays, [delay]);
      const [timer] = pending;
      pending.delete(timer);
      timer.run();
    },
  };
}
