import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createDelegations } from '../dist/host/delegations.mjs';
import { dreamJournal } from '../dist/host/dream-journal.mjs';
import { modelQueueRetries } from '../dist/host/model-settings.mjs';
import { createResourceUploads } from '../dist/host/resource-upload-http.mjs';
import { createScheduledTasks } from '../dist/host/scheduled-tasks.mjs';
import { searchProviders } from '../dist/host/search-providers.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

// Observe the actual alarms, not just whether the worker happened to publish a result.
function clock(t) {
  const home = mkdtempSync(join(tmpdir(), 'chat-deadlines-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let now = Date.parse('2026-01-01T00:00:00Z');
  const timers = new Map();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => assert.fail('idle periodic work'));
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const timer = { unref() { return this; } };
    timers.set(timer, { fn, at: now + delay });
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  return { home,
    idle() { assert.equal(timers.size, 0); },
    async fire(delay) {
      assert.equal(timers.size, 1);
      const [[timer, { fn, at }]] = timers;
      assert.equal(at - now, delay);
      timers.delete(timer);
      now = at;
      fn();
      await settle();
    },
  };
}

test('an immediate completion notice does not jump ahead of an already queued send', async t => {
  const time = clock(t);
  const trace = [];
  const adapter = createDelegations(time.home, {
    async notice() { trace.push('notice'); },
  }, { FAIRY_HANDOFF_REPLIES: '{"chat:ambient":"status"}', FAIRY_INTEROP_TOKEN: 'test', FAIRY_AMBIENT_URL: 'https://ambient.invalid' }, async (_, { body }) => {
    const { requestId, instruction } = JSON.parse(body);
    trace.push(instruction);
    return Response.json({ requestId, state: 'completed' });
  });
  t.after(adapter.start());
  time.idle();
  for (const name of ['first', 'second']) {
    adapter.enqueue({ threadId: 't', branchId: 'b' }, { module: 'ambient', assistantId: 'a' }, name);
  }
  await time.fire(0);
  await time.fire(0);
  assert.deepEqual(trace, ['first', 'second']);
  await time.fire(0);
  await time.fire(0);
  assert.deepEqual(trace, ['first', 'second', 'notice', 'notice']);
  time.idle();
});

test('local work preempts a remote retry; active deliveries stay asleep, and stop cancels future sends', async t => {
  const time = clock(t);
  const local = Promise.withResolvers();
  const incoming = [];
  const sends = [];
  const adapter = createDelegations(time.home, {
    async deliver(task) { incoming.push(task.requestId); return local.promise; },
  }, { FAIRY_INTEROP_TOKEN: 'test', FAIRY_AMBIENT_URL: 'https://ambient.invalid' }, async (_, { body }) => {
    sends.push(JSON.parse(body).requestId);
    throw new Error('offline');
  });
  const stop = adapter.start();
  const outgoing = adapter.enqueue({ threadId: 't', branchId: 'b' }, { module: 'ambient', assistantId: 'a' }, 'send');
  await time.fire(0);
  adapter.accept({ requestId: 'inbound', source: { module: 'ambient', assistantId: 'a' },
    target: { module: 'chat' }, instruction: 'read' });
  await time.fire(0);
  await time.fire(2000);
  assert.deepEqual(incoming, ['inbound']);
  assert.deepEqual(sends, [outgoing.requestId, outgoing.requestId]);
  local.resolve('completed');
  await settle();
  assert.equal(adapter.get('inbound').state, 'completed');
  await time.fire(4000);
  assert.equal(sends.length, 3);
  stop();
  time.idle();
});

test('a stopped worker releases an unclaimed branch waiter and resumes it on restart', async t => {
  const time = clock(t);
  let attempts = 0;
  const adapter = createDelegations(time.home, {
    async deliver(_task, _create, _report, _options, signal) {
      if (++attempts > 1) return 'completed';
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  }, { FAIRY_INTEROP_TOKEN: 'test' });
  const stop = adapter.start();
  adapter.accept({ requestId: 'waiting', source: { module: 'ambient', assistantId: 'a' },
    target: { module: 'chat', mode: 'request' }, instruction: 'read' });
  await time.fire(0);
  time.idle();
  stop();
  await settle();
  assert.equal(adapter.get('waiting').state, 'queued');
  t.after(adapter.start());
  await time.fire(0);
  assert.equal(adapter.get('waiting').state, 'completed');
  time.idle();
});

test('Dream wakes for eligible heads, including a head exposed by retraction and one enqueued as drain settles', async t => {
  const time = clock(t);
  const store = new ThreadStore(join(time.home, 'threads.json'));
  for (const id of ['a', 'b']) store.save({ id, title: id, branches: [{ id }], membership: { source: 'manual', collectionId: null } });
  const sent = [];
  const journal = dreamJournal(':memory:', store, {
    async deliver({ data }) {
      sent.push(data.user);
      if (data.user === 'failed') throw new Error('offline');
    },
  });
  t.after(() => journal.close());
  const message = (threadId, messageId, user) => ({ threadId, branchId: threadId, messageId, user, at: Date.now() });
  journal.start();
  queueMicrotask(() => journal.ingest(message('a', 1, 'failed')));
  await settle();
  await time.fire(0);
  journal.ingest(message('a', 2, 'blocked'));
  journal.ingest(message('b', 3, 'independent'));
  await settle();
  assert.deepEqual(sent, ['failed', 'independent']);
  await time.fire(1000);
  assert.deepEqual(sent, ['failed', 'independent', 'failed']);
  journal.retract([message('a', 1, 'failed')]);
  await settle();
  assert.deepEqual(sent, ['failed', 'independent', 'failed', 'blocked']);
  time.idle();
});

test('only unacknowledged search marks retry; startup recovers a mark, and changed deadlines supersede an in-flight report', async t => {
  const time = clock(t);
  const calls = [];
  const blocked = Promise.withResolvers();
  const options = { url: 'https://model.invalid', token: 'test', async request(_, { body }) {
    calls.push(JSON.parse(body).until);
    if (calls.length === 1) throw new Error('offline');
    if (calls.length === 2) return blocked.promise;
    return new Response(null, { status: 204 });
  } };
  const policy = { order: [], cooldownMs: 3600_000 };
  const service = searchProviders(time.home, options);
  const stop = service.start();
  time.idle();
  service.failed('codex', policy);
  await settle();
  await time.fire(5000);
  time.idle();
  service.failed('codex', policy);
  assert.equal(calls.length, 2);
  blocked.resolve(new Response(null, { status: 204 }));
  await settle();
  assert.deepEqual(calls, [calls[0], calls[0], calls[0] + 5000]);
  time.idle();
  stop();
  const recovered = searchProviders(time.home, options);
  t.after(recovered.start());
  await settle();
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), calls[2]);
  time.idle();
});

test('a queued message waits only for a model event or a projected-model retry, never both', async t => {
  const time = clock(t);
  const calls = [];
  const queue = modelQueueRetries(true, branch => calls.push(branch));
  const attempt = queue.revision;
  queue.changed();
  queue.hold('late', attempt);
  assert.deepEqual(calls, ['late']);
  time.idle();
  queue.hold('deleted', queue.revision);
  queue.hold('offline', queue.revision);
  queue.forget('deleted');
  await time.fire(5000);
  queue.hold('unblocked', queue.revision);
  queue.changed();
  time.idle();
  assert.deepEqual(calls, ['late', 'offline', 'unblocked']);
  queue.hold('closing', queue.revision);
  queue.close();
  time.idle();
});

test('scheduled tasks rearm on edits, avoid timer overflow and interrupt the active occurrence on stop', async t => {
  const time = clock(t);
  const runs = [];
  const tasks = createScheduledTasks(join(time.home, 'tasks.json'), async (task, _, signal) => {
    runs.push(task.id);
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const stop = tasks.start();
  time.idle();
  const schedule = { unit: 'once', timeZone: 'UTC', time: '00:01', startDate: '2026-03-01' };
  const target = { kind: 'new_chat', title: 'Reminder', organization: 'none' };
  const late = tasks.create({ name: 'later', prompt: 'later', schedule, target });
  await time.fire(2_147_483_647);
  assert.deepEqual(runs, []);
  const early = tasks.create({ name: 'early', prompt: 'early', target, schedule: { ...schedule, startDate: '2026-01-26' } });
  tasks.remove(late.id);
  await time.fire(early.nextRunAt - Date.now());
  assert.deepEqual(runs, [early.id]);
  time.idle();
  stop();
  await settle();
  assert.equal(tasks.get(early.id).runs[0].status, 'interrupted');
  time.idle();
});

test('upload cleanup wakes at the actual expiry, skips cancelled bytes and recovers the retention deadline on restart', async t => {
  const time = clock(t);
  const day = 86_400_000;
  let uploads = createResourceUploads(time.home, {}, {});
  await settle();
  time.idle();
  const upload = uploads.create('owner', { name: 'empty', bytes: 0, manifest: '0'.repeat(64) });
  assert.equal(upload.expiresAt - Date.now(), day);
  await uploads.cancel('owner', upload.id, {});
  await uploads.close();
  time.idle();
  uploads = createResourceUploads(time.home, {}, {});
  await settle();
  await time.fire(2 * day);
  await uploads.close();
  time.idle();
});
