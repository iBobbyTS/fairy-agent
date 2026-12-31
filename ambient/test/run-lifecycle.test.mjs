import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAmbient } from '../src/service.mjs';
import { createStore } from '../src/store.mjs';

const now = Date.parse('2026-12-02T09:00Z');
function setup(t, options) {
  const store = createStore(':memory:');
  const create = () => createAmbient({ store, now: () => now, connector: async () => ({ sources: [] }), ...options });
  let service = create();
  t.after(async () => { await service.stop(); store.close(); });
  const owner = service.createAssistant({ name: 'Work' }).id;
  async function restart() {
    await service.stop();
    service = create();
    service.start();
    await setImmediate();
    return service;
  }
  return { service, store, owner, restart };
}

test('an unacknowledged Chat submission retries the same request, then only polls the receipt', async t => {
  const first = Promise.withResolvers();
  const requests = [];
  const local = [];
  const chat = async (path, body) => {
    requests.push({ path, body });
    if (requests.length === 1) return first.promise;
    return body ? { requestId: body.requestId, state: 'accepted' }
      : { requestId: path.split('/').at(-1), state: 'completed' };
  };
  const { service, store, owner, restart } = setup(t, { peers: { chat }, driver: { async run({ run }) { local.push(run); } } });
  const rule = service.createSchedule(owner, { name: 'Summary', task: 'Review', target: { module: 'chat', thread_id: 'report' },
    schedule: { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  const run = service.manualRun(owner, rule.id);
  service.processDue();
  assert.equal(requests.length, 1);
  assert.equal(store.get('outbox', run.requestId).status, 'queued');
  await restart();
  first.resolve({ requestId: run.requestId, state: 'failed' }); // A late reply to the stopped service is stale.
  await setImmediate();
  assert.equal(requests[0].body.requestId, run.requestId);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(store.get('run', run.id).status, 'running');
  const tracking = store.get('outbox', run.requestId);
  assert.equal(tracking.status, 'tracking');
  store.put('outbox', { ...tracking, next: now }, run.id);
  const resumed = await restart();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], { path: '/internal/v1/delegations/' + run.requestId, body: undefined });
  assert.deepEqual(resumed.runs(owner, rule.id).map(item => [item.id, item.status]), [[run.id, 'completed']]);
  assert.deepEqual(local, []);
});

test('a final visible reply survives interruption without replay or an extra error', async t => {
  const turns = [];
  const { service, store, owner, restart } = setup(t, { driver: { async run({ run, notify, signal }) {
    turns.push(run.id);
    notify('Sent', true);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } } });
  service.enqueueUser(owner, { text: 'Send' });
  await setImmediate();
  const before = service.messages(owner);
  assert.deepEqual(before.map(item => item.text), ['Send', 'Sent']);
  const resumed = await restart();
  assert.deepEqual(resumed.messages(owner), before);
  assert.deepEqual(turns, [before[1].runId]);
  assert.equal(store.get('run', turns[0]).status, 'failed');
});

test('an interrupted child returns once to its original main turn, never replaying either task', async t => {
  const turns = [];
  const { service, store, owner, restart } = setup(t, { driver: { async run({ run, spawnSubagent, signal, notify }) {
    turns.push(run);
    if (run.kind === 'message') spawnSubagent('Investigate');
    else if (run.kind === 'subagent') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    else notify('Research interrupted');
    return 'Done';
  } } });
  service.enqueueUser(owner, { text: 'Check' });
  await setImmediate();
  assert.deepEqual(turns.map(run => run.kind), ['message', 'subagent']);
  const id = turns[0].id;
  await restart();
  const resumed = await restart();
  assert.deepEqual(turns.map(run => [run.id, run.kind]), [[id, 'message'], [id, 'subagent'], [id, 'subagent_result']]);
  assert.equal(turns[2].childResult.task, 'Investigate');
  assert.match(turns[2].childResult.error, /interrupted/);
  assert.deepEqual(resumed.messages(owner).map(item => item.text), ['Check', 'Research interrupted']);
  assert.equal(store.get('run', id).status, 'completed');
});

test('restart retries a read-only classification but not a connector turn already acting on it', async t => {
  const source = { id: 'work:calendar', kind: 'calendar', provider: 'outlook', readEnabled: true };
  const event = { id: 'meeting', sourceId: source.id, cursor: 1, occurredAt: new Date(now + 1).toISOString() };
  const classified = [], actions = [];
  const connector = async path => path.endsWith('/sources') ? { sources: [source] } : { events: [event], cursor: 1 };
  const { service, store, owner, restart } = setup(t, { connector, driver: {
    async classify({ run, signal }) {
      classified.push(run.id);
      if (classified.length === 1) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { decision: 'must' };
    },
    async run({ run, signal }) {
      actions.push(run.id);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  } });
  await service.createRule(owner, { type: 'connector', sourceId: source.id, mustWhen: 'always', mustTask: 'Review' });
  await service.syncEvents();
  await setImmediate();
  const [run] = store.byStatus('run', 'running');
  assert.equal(run.classifying, true);
  await restart();
  assert.equal(store.get('run', run.id).classifying, undefined);
  await restart();
  assert.deepEqual(classified, [run.id, run.id]);
  assert.deepEqual(actions, [run.id]);
  assert.equal(store.get('run', run.id).status, 'failed');
});
