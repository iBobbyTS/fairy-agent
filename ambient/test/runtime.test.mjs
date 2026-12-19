import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createStore } from '../src/store.mjs';
import { createAmbient } from '../src/service.mjs';

const at = Date.parse('2026-12-02T09:00Z');
const schedule = { unit: 'minute', interval: 5, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' };
function setup(t, driver, options) {
  const store = createStore(':memory:');
  const service = createAmbient({ store, driver, connector: async () => ({ sources: [] }), ...options });
  t.after(async () => { await service.stop(); store.close(); });
  const owner = service.createAssistant({ name: 'Work' });
  return { service, store, owner };
}

test('the first deadline moves on edit; disabled and removed schedules never fire', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at });
  t.mock.method(globalThis, 'setInterval', () => assert.fail('no periodic scan'));
  const tasks = [];
  const { service, owner, store } = setup(t, { async run({ instruction }) { tasks.push(instruction); } }, { now: () => Date.now() });
  service.start();
  const all = t.mock.method(store, 'all');
  t.mock.timers.tick(60_000);
  assert.equal(all.mock.callCount(), 0);
  const rule = await service.createRule(owner.id, { type: 'schedule', schedule, task: 'report' });
  await service.editRule(owner.id, rule.id, { schedule: { ...schedule, interval: 2 } });
  t.mock.timers.tick(59_999);
  await turn();
  assert.deepEqual(tasks, []);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(tasks, ['report']);
  await service.editRule(owner.id, rule.id, { enabled: false });
  const scans = all.mock.callCount();
  t.mock.timers.tick(600_000);
  assert.equal(all.mock.callCount(), scans);
  await service.editRule(owner.id, rule.id, { enabled: true });
  service.removeRule(owner.id, rule.id);
  t.mock.timers.tick(600_000);
  await turn();
  assert.deepEqual(tasks, ['report']);
});

test('cursor subscription wakes on commit, resumes from persisted cursor and aborts on pause', async t => {
  const source = { id: 'work:calendar', kind: 'calendar' };
  const requests = [], seen = [];
  const { service, owner, store } = setup(t, {
    async classify({ context }) { seen.push(context.history); return { decision: 'ask', summary: 'Check' }; },
    async run({ classification }) { seen.push(classification); }
  }, { now: () => at, connector: async (path, _, signal) => {
    if (path.endsWith('/sources')) return { sources: [source] };
    const pending = Promise.withResolvers();
    signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
    requests.push({ ...pending, path, signal });
    return pending.promise;
  } });
  service.start();
  assert.equal(requests.length, 0);
  store.put('message', { id: 'a', text: 'keep it quiet', role: 'user' }, owner.id);
  store.put('message', { id: 'b', text: 'private', role: 'user' }, 'other');
  const rule = await service.createRule(owner.id, { type: 'connector', sourceId: source.id, askWhen: 'Not sure' });
  assert.equal(requests[0].path, '/internal/v1/events?after=0&wait=25');
  const event = { id: 'meeting', sourceId: source.id, cursor: 1, occurredAt: new Date(at + 1).toISOString() };
  requests[0].resolve({ events: [event], cursor: 1 });
  await turn();
  assert.equal(requests[1].path, '/internal/v1/events?after=1&wait=25');
  requests[1].resolve({ events: [event], cursor: 1 });
  await turn();
  assert.deepEqual(seen[0].map(m => m.text), ['keep it quiet']);
  assert.deepEqual(seen[1], { decision: 'ask', summary: 'Check' });
  assert.equal(seen.length, 2);
  await service.editRule(owner.id, rule.id, { enabled: false });
  assert.equal(requests.length, 2); // A duplicate cursor does not cause a hot reconnect loop.
  assert.equal(requests[1].signal.aborted, true);
  await service.editRule(owner.id, rule.id, { enabled: true });
  assert.equal(requests[2].path, '/internal/v1/events?after=1&wait=25');
  await service.stop();
  assert.equal(requests[2].signal.aborted, true);
});

test('a child leaves the main conversation available, cannot post or write, and returns to the same run', async t => {
  const release = Promise.withResolvers();
  const calls = [];
  const { service, owner, store } = setup(t, { async run(input) {
    const { run, instruction, notify, spawnSubagent } = input;
    calls.push([run.kind, instruction, run.id]);
    if (run.kind === 'schedule') {
      assert.deepEqual(spawnSubagent('research'), { id: run.id, status: 'queued' });
      assert.throws(() => spawnSubagent('another'), { status: 409 });
    } else if (run.kind === 'subagent') {
      assert.equal(notify('raw').delivered, false);
      assert.equal(input.ask({ question: 'leak' }).accepted, false);
      assert.throws(() => input.sourceAction('send_mail', {}), { status: 403 });
      await assert.rejects(input.artifactAction('edit', {}), { status: 403 });
      assert.throws(() => spawnSubagent('nested'), { status: 409 });
      await release.promise;
      return 'raw result';
    } else if (run.kind === 'message') notify('available', true);
    else {
      assert.deepEqual(run.childResult, { task: 'research', result: 'raw result' });
      notify('summary');
    }
    return 'Done';
  } });
  const rule = await service.createRule(owner.id, { type: 'schedule', schedule, task: 'Prepare report' });
  const run = service.manualRun(owner.id, rule.id);
  try {
    await turn();
    service.enqueueUser(owner.id, { text: 'status?' });
    await turn();
    assert.deepEqual(service.messages(owner.id).map(m => m.text), ['status?', 'available']);
    assert.throws(() => service.manualRun(owner.id, rule.id), { status: 409 });
    assert.equal(service.runs(owner.id, rule.id)[0].assignment, undefined);
  } finally { release.resolve(); }
  await turn();
  assert.deepEqual(calls.map(c => c[0]), ['schedule', 'subagent', 'message', 'subagent_result']);
  assert.deepEqual(calls[3], ['subagent_result', 'Prepare report', run.id]);
  assert.equal(store.get('run', run.id).status, 'completed');
  assert.deepEqual(service.messages(owner.id).map(m => m.text), ['status?', 'available', 'summary']);
  assert.doesNotMatch(JSON.stringify(service.runs(owner.id, rule.id)), /raw result|research/);
});

test('waiting on the classifier never occupies the main session and stale decisions cannot execute', async t => {
  const source = { id: 'work:calendar', kind: 'calendar' };
  const gate = Promise.withResolvers();
  const calls = [];
  const { service, owner } = setup(t, {
    classify: () => gate.promise,
    async run({ run }) { calls.push(run.kind); return 'Ready'; }
  }, { now: () => at, connector: async path => path.endsWith('/sources') ? { sources: [source] } : {
    events: [{ id: 'meeting', sourceId: source.id, cursor: 1, occurredAt: new Date(at + 1).toISOString() }], cursor: 1,
  } });
  const rule = await service.createRule(owner.id, { type: 'connector', sourceId: source.id, mustWhen: 'all', mustTask: 'report' });
  await service.syncEvents();
  await turn();
  try {
    service.enqueueUser(owner.id, { text: 'Help' });
    await turn();
    assert.deepEqual(calls, ['message']);
    await service.editRule(owner.id, rule.id, { enabled: false });
  } finally { gate.resolve({ decision: 'must' }); }
  await turn();
  assert.deepEqual(calls, ['message']);
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'skipped');
});

test('an interrupted child reports failure to the main session without replaying the original task', async t => {
  const calls = [];
  const { service, store, owner } = setup(t, { async run({ run }) { calls.push(run); return 'Handled'; } });
  store.put('run', { id: 'parent', assistantId: owner.id, kind: 'message', phase: 'subagent', status: 'running',
    instruction: 'Check', assignment: 'Investigate' }, owner.id);
  service.start();
  await turn();
  assert.deepEqual(calls.map(run => run.kind), ['subagent_result']);
  assert.match(calls[0].childResult.error, /interrupted/);
  assert.equal(store.get('run', 'parent').status, 'completed');
});

test('user assignments report a missing main reply without exposing private child or model output', async t => {
  const { service, owner } = setup(t, { async run({ run, spawnSubagent }) {
    if (run.kind === 'message') { spawnSubagent('check'); return 'Done'; }
    return 'private output';
  } });
  service.enqueueUser(owner.id, { text: 'Investigate' });
  await turn();
  const messages = service.messages(owner.id);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].error, true);
  assert.doesNotMatch(JSON.stringify(messages), /private output/);
});

test('interrupted user result reports once or settles an existing notification, without replay', async t => {
  const { service, store, owner } = setup(t, { run: assert.fail });
  for (const id of ['unreported', 'reported']) {
    store.put('run', { id, assistantId: owner.id, kind: 'message', phase: 'subagent_result',
      status: 'running', childResult: { result: 'private' } }, owner.id);
  }
  const notification = createHash('sha256').update(JSON.stringify(['notification', 'reported', 'subagent_result'])).digest('hex');
  store.put('message', { id: notification, role: 'assistant', text: 'Already sent', pending: true, runId: 'reported' }, owner.id);
  service.start();
  await turn();
  const messages = service.messages(owner.id);
  assert.deepEqual(messages.map(m => m.runId), ['reported', 'unreported']);
  assert.equal(messages[0].text, 'Already sent');
  assert.equal(messages[0].pending, undefined);
  assert.equal(messages[1].error, true);
  assert.match(messages[1].text, /restart/);
  for (const message of messages) assert.equal(store.get('run', message.runId).status, 'failed');
  assert.doesNotMatch(JSON.stringify(messages), /private/);
});
