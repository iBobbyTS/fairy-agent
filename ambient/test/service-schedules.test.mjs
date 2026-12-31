import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAmbient } from '../src/service.mjs';
import { createStore } from '../src/store.mjs';
import { timeStart, fixture, httpCall, testModel, artifactDriver } from './service-fixture.mjs';

test('a manual run retains cadence and overlapping scheduled runs are skipped', async t => {
  let finish;
  const fixtureRun = fixture({run: () => new Promise(resolve => { finish = resolve; })});
  t.after(() => fixtureRun.close());
  const { service } = fixtureRun;
  const owner = service.createAssistant({name: 'Work'});
  const rule = await service.createRule(owner.id, {type: 'schedule', task: 'Daily work',
    schedule: {unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'}});
  service.manualRun(owner.id, rule.id);
  await setImmediate();
  fixtureRun.advance(60_000);
  await service.processDue();
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'skipped');
  assert.equal(service.rules(owner.id)[0].nextRunAt, '2026-12-02T09:02:00.000Z');
  finish('done');
  await setImmediate();
  assert.equal(service.runs(owner.id, rule.id)[1].status, 'completed');
});

test('the rule stays with its creator but runs under the selected Assistant, manually and on schedule', async t => {
  const observed = [];
  const f = fixture({async run({assistant, notify}) { observed.push(assistant.instruction); notify('Ready'); return 'Done'; }});
  t.after(() => f.close());
  const {service} = f;
  const a = service.createAssistant({name: 'A', instruction: 'first'});
  const b = service.createAssistant({name: 'B', instruction: 'second'});
  const input = {type: 'schedule', task: 'Check messages', target: {module: 'ambient', assistant_id: b.id},
    schedule: {unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'}};
  await assert.rejects(service.createRule(a.id, {...input, target: {module: 'ambient', assistant_id: 'missing'}}), {status: 404});
  const rule = await service.createRule(a.id, input);
  assert.equal((await service.editRule(a.id, rule.id, {enabled: false})).target.assistantId, b.id);
  await service.editRule(a.id, rule.id, {enabled: true});
  service.manualRun(a.id, rule.id);
  await setImmediate();
  f.advance(60_000);
  await service.processDue();
  await setImmediate();
  assert.deepEqual(observed, ['second', 'second']);
  assert.equal(service.messages(a.id).length, 0);
  assert.equal(service.messages(b.id).length, 2);
  assert.deepEqual(service.runs(a.id, rule.id).map(r => r.status), ['completed', 'completed']);
  await service.removeAssistant(b.id);
  assert.throws(() => service.manualRun(a.id, rule.id), {status: 404});
  f.advance(60_000);
  await service.processDue();
  assert.equal(service.runs(a.id, rule.id)[0].status, 'failed');
  assert.equal(observed.length, 2);
});

test('pausing and resuming preserves both kinds of persisted Chat destination', async t => {
  const f = fixture({});
  t.after(() => f.close());
  const {service} = f;
  const {id} = service.createAssistant({name: 'A'});
  for (const target of [{module: 'chat', thread_id: 'existing'},
    {module: 'chat', title: 'Report', organization: 'project', collection_id: 'reports'}]) {
    const rule = await service.createRule(id, {type: 'schedule', target, task: 'Prepare report',
      schedule: {unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'}});
    const paused = await service.editRule(id, rule.id, {enabled: false});
    assert.equal(paused.nextRunAt, null);
    assert.deepEqual(paused.target, rule.target);
    f.advance(60_000);
    await service.processDue();
    assert.deepEqual(service.runs(id, rule.id), []);
    assert.deepEqual((await service.editRule(id, rule.id, {enabled: true})).target, rule.target);
    service.removeRule(id, rule.id);
  }
});

test('only new schedules default the target; invalid stored targets are never run or rewritten', async t => {
  const f = fixture({});
  t.after(() => f.close());
  const { service, store } = f;
  const { id } = service.createAssistant({ name: 'A' });
  const input = { type: 'schedule', task: 'Plan',
    schedule: { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } };
  const saved = await service.createRule(id, input);
  assert.deepEqual(saved.target, { module: 'ambient' });
  assert.deepEqual((await service.editRule(id, saved.id, { name: 'B' })).target, saved.target);
  for (const target of [null, { assistant_id: id }, { module: 'ambient', assistantId: id }]) {
    await assert.rejects(service.editRule(id, saved.id, { target }), { status: 400 });
  }
  const { target, ...invalid } = store.get('rule', saved.id);
  store.put('rule', invalid, id);
  assert.throws(() => service.start(), { status: 409 });
  assert.throws(() => service.rules(id), { status: 409 });
  assert.throws(() => service.schedule(saved.id), { status: 409 });
  assert.throws(() => service.manualRun(id, saved.id), { status: 409 });
  assert.throws(() => service.editRule(id, saved.id, { enabled: false }), { status: 409 });
  assert.deepEqual(store.get('rule', saved.id), invalid);
  assert.deepEqual(store.all('run'), []);
});

test('startup never synthesizes a run outcome from a separate terminal receipt', async t => {
  const f = fixture({});
  t.after(() => f.close());
  const {service, store} = f;
  const {id} = service.createAssistant({name: 'A'});
  const rule = await service.createRule(id, {type: 'schedule', task: 'Plan', target: {module: 'chat', thread_id: 'plan'},
    schedule: {unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'}});
  const run = service.manualRun(id, rule.id);
  const entry = store.get('outbox', run.requestId);
  store.put('outbox', {...entry, status: 'completed', receipt: {state: 'completed'}}, run.id);
  service.start();
  assert.deepEqual(store.get('run', run.id), run);
  assert.equal(store.all('outbox').length, 1);
  assert.equal(store.get('outbox', run.requestId).status, 'completed');
  assert.throws(() => service.manualRun(id, rule.id), { status: 409 });
});

test('a scheduled task can run in Chat, and its run follows the receipt of each occurrence', async t => {
  const submissions = [];
  const reads = [];
  const received = new Set();
  const chat = async (path, body) => {
    // Chat answers a repeated submission with the same receipt instead of running the task twice.
    const requestId = body ? body.requestId : path.split('/').at(-1);
    const state = received.has(requestId) ? 'completed' : 'queued';
    if (!body) reads.push(path);
    else submissions.push({body});
    received.add(requestId);
    return {requestId, state};
  };
  const fixtureRun = fixture({ async run() { assert.fail('A task that runs in Chat starts no local run'); } }, [], {chat, code() {}});
  t.after(() => fixtureRun.close());
  const {service} = fixtureRun;
  const work = service.createAssistant({name: 'Work'});
  const school = service.createAssistant({name: 'School'});
  const cadence = {unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'};
  const created = service.createSchedule(work.id, {name: 'Briefing', task: 'Summarize the release', schedule: cadence,
    target: {module: 'chat', title: 'Morning brief', organization: 'none'}});
  // The clock starts at the first possible occurrence, so the task is due a day later.
  assert.equal(created.nextRunAt, '2026-12-03T09:00:00.000Z');
  assert.deepEqual(created.target, {module: 'chat', newChat: {title: 'Morning brief', organization: 'none'}});
  assert.throws(() => service.createSchedule(work.id, {name: 'Bad', task: 'x', schedule: cadence,
    target: {module: 'chat', title: 'Brief', organization: 'team'}}), {status: 400});
  assert.throws(() => service.createSchedule(work.id, {name: 'Bad', task: 'x', schedule: cadence,
    target: {module: 'chat', title: 'Brief', organization: 'project'}}), {status: 400, message: 'Invalid project'});
  assert.throws(() => service.createSchedule(work.id, {name: 'Bad', task: 'x', schedule: cadence,
    target: {module: 'chat', organization: 'none'}}), /chat title/);
  assert.throws(() => service.createSchedule(work.id, {task: 'x', schedule: cadence}), /name/);
  assert.throws(() => service.createSchedule(work.id, {name: 'Bad', task: 'x', schedule: cadence, target: {module: 'code'}}), /Ambient assistant or Chat/);
  const existing = service.createSchedule(work.id, {name: 'Review', task: 'Review the thread', schedule: cadence,
    target: {module: 'chat', thread_id: 'thread-3'}});
  // The task runs in another Assistant when it names one, and in this Assistant when it names none.
  const elsewhere = service.createSchedule(work.id, {name: 'School plan', task: 'Plan the week', schedule: cadence,
    target: {module: 'ambient', assistant_id: school.id}});
  assert.deepEqual(elsewhere.target, {module: 'ambient', assistantId: school.id});
  assert.deepEqual(service.rules(school.id), [], 'the execution target does not acquire ownership');
  assert.ok(service.rules(work.id).some(rule => rule.id === elsewhere.id));
  const local = service.createSchedule(work.id, {name: 'Local', task: 'Tidy up', schedule: cadence});
  assert.deepEqual(local.target, {module: 'ambient', assistantId: work.id});
  // An edit moves a task to Chat at once, and a pause stops its occurrences.
  const moved = service.editSchedule(local.id, {target: {module: 'chat', title: 'Tidy', organization: 'group', collection_id: 'group-1'}});
  assert.deepEqual(moved.target, {module: 'chat', newChat: {title: 'Tidy', organization: 'group', collectionId: 'group-1'}});
  assert.equal(service.editSchedule(elsewhere.id, {enabled: false}).nextRunAt, null);
  assert.deepEqual(service.schedules().map(task => task.id).sort(), [created.id, existing.id, elsewhere.id, moved.id].sort());
  assert.equal(service.schedule(moved.id).task, 'Tidy up');

  fixtureRun.advance(Date.parse('2026-12-03T09:00:00Z') - timeStart);
  await service.processDue();
  await setImmediate();
  await service.processDue();
  await setImmediate();
  assert.deepEqual(submissions.map(item => item.body.instruction).sort(), ['Review the thread', 'Summarize the release', 'Tidy up']);
  const submission = name => submissions.find(item => item.body.instruction === name).body;
  assert.deepEqual(submission('Summarize the release').target,
    {module: 'chat', mode: 'request', scheduled: true, newChat: {title: 'Morning brief', organization: 'none'}, name: 'Briefing'});
  assert.deepEqual(submission('Review the thread').target, {module: 'chat', mode: 'request', scheduled: true, threadId: 'thread-3', name: 'Review'});
  assert.equal(submission('Review the thread').replyMode, 'status');
  // What Chat does with the task is not known yet, so the run is not finished.
  assert.equal(service.runs(work.id, created.id)[0].status, 'running');
  assert.equal(service.rules(work.id).find(rule => rule.id === created.id).nextRunAt, '2026-12-04T09:00:00.000Z');
  // A new occurrence waits while the earlier one is still pending in Chat.
  fixtureRun.advance(86_400_000);
  await service.processDue();
  assert.equal(submissions.filter(item => item.body.instruction === 'Summarize the release').length, 1);
  assert.equal(service.runs(work.id, created.id)[0].status, 'skipped');
  // The receipt of Chat ends the run.
  fixtureRun.advance(11_000);
  await service.processDue();
  await setImmediate();
  assert.equal(service.runs(work.id, created.id).find(run => run.status !== 'skipped').status, 'completed');
  // The rule kept its cadence: its next occurrence skipped while the first one was pending, then Chat finished it.
  assert.deepEqual(service.runs(work.id, moved.id).map(run => run.status), ['skipped', 'completed']);
  // While the task waits in Chat, Ambient reads its receipt with the same request ID instead of sending it again.
  assert.equal(reads.length, 3);
  assert.ok(reads.every(path => submissions.some(item => path.endsWith(item.body.requestId))));
  service.deleteSchedule(created.id);
  assert.throws(() => service.schedule(created.id), {status: 404});
});

test('the edit tool of a scheduled task takes only the fields that change', async t => {
  testModel(t);
  let checked = false;
  const harness = artifactDriver(async () => {
    const create = harness.registered.find(item => item.name === 'create_scheduled_task');
    const edit = harness.registered.find(item => item.name === 'edit_scheduled_task');
    assert.ok(create.parameters.required.includes('schedule'));
    assert.deepEqual(create.parameters.properties.schedule.required, ['unit', 'startDate', 'time', 'timeZone']);
    // A pause names the task and nothing else: the schedule is sent only when the timing changes.
    assert.deepEqual(edit.parameters.required, ['task_id']);
    // A schedule that is sent is still complete.
    assert.deepEqual(edit.parameters.properties.schedule.required, create.parameters.properties.schedule.required);
    assert.match(edit.description, /schedule only when the timing changes/);
    checked = true;
  });
  const f = fixture(harness.driver, [], undefined, []);
  t.after(async () => { await f.close(); await harness.driver.close(); });
  f.service.enqueueUser(f.service.createAssistant({name: 'Work'}).id, {text: 'Which tools exist?'});
  for (let i = 0; i < 20 && !checked; i++) await setImmediate();
  assert.equal(checked, true);
});

test('a task made in Assistant settings without a name is paused and retargeted from a conversation', async t => {
  const cadence = {unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC'};
  const executed = [];
  const asked = [];
  let taskId;
  const f = fixture({async run(turn) {
    if (turn.run.kind === 'schedule') { executed.push(turn.assistant.name); turn.notify('Done'); return 'Done'; }
    if (turn.run.kind !== 'message') return 'Done';
    // The model sends only what changes. A pause carries neither a name nor a schedule.
    const changes = {
      pause: {enabled: false},
      whole: {schedule: cadence, prompt: 'Monthly report', enabled: true},
      move: {target: {kind: 'ambient', assistant_id: f.executor}},
      here: {target: {kind: 'ambient', assistant_id: turn.run.assistantId}},
      text: {prompt: 'Keep the executor'},
    };
    asked.push(await turn.manageSchedule({action: 'edit', task_id: taskId, ...changes[turn.run.instruction]}));
    turn.notify('Updated.', true);
    return 'Done';
  }});
  t.after(() => f.close());
  const {service} = f;
  const a = service.createAssistant({name: 'A'});
  const b = service.createAssistant({name: 'B'});
  const c = service.createAssistant({name: 'C'});
  f.executor = b.id;
  // Assistant settings make a task with no name.
  const rule = await service.createRule(a.id, {type: 'schedule', task: 'Weekly report', schedule: cadence});
  assert.equal(service.schedule(rule.id).name, '');
  taskId = rule.id;
  const say = async (assistant, text) => {
    const before = asked.length;
    service.enqueueUser(assistant, {text});
    for (let i = 0; i < 20 && asked.length === before; i++) await setImmediate();
    assert.equal(asked.length, before + 1, 'the conversation reached the tool');
    return asked.at(-1);
  };
  // A conversation pauses it with the one field that changes, and with the whole original schedule.
  const paused = await say(a.id, 'pause');
  assert.equal(paused.enabled, false);
  assert.equal(paused.name, '');
  assert.deepEqual(paused.schedule, service.schedule(rule.id).schedule);
  f.advance(3 * 86_400_000);
  await service.processDue();
  await setImmediate();
  assert.deepEqual(service.runs(a.id, rule.id), [], 'a paused task does not run');
  const whole = await say(a.id, 'whole');
  assert.equal(whole.enabled, true);
  assert.equal(whole.prompt, 'Monthly report');
  service.manualRun(a.id, rule.id);
  for (let i = 0; i < 20 && executed.length < 1; i++) await setImmediate();
  assert.deepEqual(executed, ['A']);
  assert.equal(service.runs(a.id, rule.id).length, 1);
  // A new executor leaves the task and its run history with the Assistant that owns it.
  assert.equal((await say(a.id, 'move')).target.assistantId, b.id);
  service.manualRun(a.id, rule.id);
  for (let i = 0; i < 20 && executed.length < 2; i++) await setImmediate();
  assert.deepEqual(executed, ['A', 'B']);
  // The history lists the latest run first.
  assert.deepEqual(service.runs(a.id, rule.id).map(run => run.assistantId), [b.id, a.id]);
  assert.deepEqual(service.rules(a.id).map(item => item.id), [rule.id]);
  assert.deepEqual(service.rules(b.id), []);
  // The settings page keeps the owner as well, and an edit from another conversation that leaves the target
  // alone changes nothing about where it runs.
  await service.editRule(a.id, rule.id, {target: {module: 'ambient', assistant_id: a.id}});
  assert.equal((await say(c.id, 'text')).target.assistantId, a.id);
  // Explicitly selecting the speaker changes only where the task runs.
  assert.equal((await say(b.id, 'here')).target.assistantId, b.id);
  assert.deepEqual(service.rules(b.id), []);
  assert.equal(service.runs(a.id, rule.id).length, 2);
  // The same task and history are found again after a restart.
  const folder = mkdtempSync(join(tmpdir(), 'ambient-task-owner-'));
  const store = createStore(folder + '/ambient.sqlite');
  for (const [kind, owner] of [['assistant', ''], ['rule', 'assistantId'], ['message', 'assistantId'], ['run', 'ruleOwnerId']]) {
    for (const record of f.store.all(kind)) store.put(kind, record, record[owner] ?? '');
  }
  const reopened = createAmbient({store, driver: {async run() {}}, logger: {warn() {}}, connector: async () => ({}), peers: {}});
  try {
    assert.deepEqual(reopened.rules(a.id).map(item => item.id), [rule.id]);
    assert.equal(reopened.schedule(rule.id).target.assistantId, b.id);
    assert.deepEqual(reopened.runs(a.id, rule.id).map(run => run.assistantId), [b.id, a.id]);
    assert.deepEqual(reopened.rules(b.id), []);
  } finally {
    await reopened.stop();
    store.close();
    rmSync(folder, {recursive: true, force: true});
  }
});

test('scheduled task deletion shares its owner and pending delivery guard across settings and restart', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'ambient-schedule-delete-'));
  let store = createStore(folder + '/ambient.sqlite');
  let current = timeStart;
  let peerState = 'queued';
  const chat = async (path, body) => {
    const requestId = body ? body.requestId : path.split('/').at(-1);
    return { requestId, state: peerState };
  };
  const create = () => createAmbient({ store, driver: { async run() { return 'Done'; } },
    connector: async () => ({ sources: [] }), peers: { chat, code() {} }, now: () => current, logger: { warn() {} } });
  let service = create();
  t.after(async () => {
    await service?.stop();
    try { store.close(); } catch {}
    rmSync(folder, { recursive: true, force: true });
  });
  const owner = service.createAssistant({ name: 'Owner' });
  const other = service.createAssistant({ name: 'Other' });
  const cadence = { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' };
  const rule = service.createSchedule(owner.id, { name: 'Briefing', task: 'Summarize the release',
    schedule: cadence, target: { module: 'chat', thread_id: 'thread-1' } });
  const run = service.manualRun(owner.id, rule.id);
  let call = httpCall(service);
  const path = '/api/ambient/assistants/' + owner.id + '/rules/' + rule.id;
  const otherPath = '/api/ambient/assistants/' + other.id + '/rules/' + rule.id;
  const wait = 'Wait for the current run of this task to finish.';
  assert.equal(store.get('outbox', run.requestId).status, 'queued');
  assert.deepEqual(await call('DELETE', path), [409, { error: wait }]);
  assert.throws(() => service.deleteSchedule(rule.id), { status: 409, message: wait });
  assert.throws(() => service.removeRule(owner.id, rule.id), { status: 409, message: wait });
  assert.deepEqual(await call('DELETE', otherPath), [404, { error: 'Trigger not found.' }]);
  assert.throws(() => service.removeRule(other.id, rule.id), { status: 404 });
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'running');
  assert.deepEqual(service.rules(owner.id).map(item => item.id), [rule.id]);
  await service.processDue();
  for (let i = 0; i < 20 && store.get('outbox', run.requestId).status !== 'tracking'; i++) await setImmediate();
  assert.equal(store.get('outbox', run.requestId).status, 'tracking');
  assert.deepEqual(await call('DELETE', path), [409, { error: wait }]);
  assert.throws(() => service.deleteSchedule(rule.id), { status: 409 });
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'running');
  await service.stop();
  store.close();
  store = createStore(folder + '/ambient.sqlite');
  service = create();
  call = httpCall(service);
  service.start();
  await setImmediate();
  assert.equal(store.get('outbox', run.requestId).status, 'tracking');
  assert.equal(store.get('run', run.id).status, 'running');
  assert.deepEqual(await call('DELETE', path), [409, { error: wait }]);
  assert.throws(() => service.deleteSchedule(rule.id), { status: 409 });
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'running');
  peerState = 'completed';
  current += 11_000;
  await service.processDue();
  for (let i = 0; i < 20 && store.get('run', run.id).status !== 'completed'; i++) await setImmediate();
  assert.equal(store.get('outbox', run.requestId).status, 'completed');
  assert.equal(store.get('run', run.id).status, 'completed');
  assert.equal(service.runs(owner.id, rule.id)[0].status, 'completed');
  assert.deepEqual(await call('DELETE', otherPath), [404, { error: 'Trigger not found.' }]);
  assert.deepEqual(await call('DELETE', path), [200, { ok: true }]);
  assert.throws(() => service.schedule(rule.id), { status: 404 });
  assert.equal(service.schedules().some(item => item.id === rule.id), false);
  const second = service.createSchedule(owner.id, { name: 'Second', task: 'Check the queue',
    schedule: cadence, target: { module: 'chat', thread_id: 'thread-2' } });
  const secondRun = service.manualRun(owner.id, second.id);
  assert.throws(() => service.deleteSchedule(second.id), { status: 409 });
  await service.processDue();
  for (let i = 0; i < 20 && store.get('run', secondRun.id).status !== 'completed'; i++) await setImmediate();
  assert.equal(store.get('run', secondRun.id).status, 'completed');
  service.deleteSchedule(second.id);
  assert.throws(() => service.schedule(second.id), { status: 404 });
});

test('a queued or tracking Chat handoff keeps its scheduled task guarded after its run is terminal', async t => {
  let peerState = 'queued';
  const chat = async (path, body) => {
    const requestId = body ? body.requestId : path.split('/').at(-1);
    return { requestId, state: peerState };
  };
  const f = fixture({ async run() { return 'Done'; } }, [], { chat });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Owner' });
  const cadence = { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' };
  const rule = f.service.createSchedule(owner.id, { name: 'Briefing', task: 'Summarize the release',
    schedule: cadence, target: { module: 'chat', thread_id: 'thread-1' } });
  const run = f.service.manualRun(owner.id, rule.id);
  // A persisted run can already be terminal while the Chat handoff that belongs to it is still pending.
  f.store.put('run', { ...f.store.get('run', run.id), status: 'completed' }, owner.id);
  const call = httpCall(f.service);
  const path = '/api/ambient/assistants/' + owner.id + '/rules/' + rule.id;
  const wait = 'Wait for the current run of this task to finish.';
  assert.equal(f.store.get('outbox', run.requestId).status, 'queued');
  assert.deepEqual(await call('DELETE', path), [409, { error: wait }]);
  assert.throws(() => f.service.deleteSchedule(rule.id), { status: 409, message: wait });
  await f.service.processDue();
  for (let i = 0; i < 20 && f.store.get('outbox', run.requestId).status !== 'tracking'; i++) await setImmediate();
  assert.equal(f.store.get('outbox', run.requestId).status, 'tracking');
  assert.deepEqual(await call('DELETE', path), [409, { error: wait }]);
  assert.throws(() => f.service.deleteSchedule(rule.id), { status: 409, message: wait });
  peerState = 'completed';
  f.advance(11_000);
  await f.service.processDue();
  for (let i = 0; i < 20 && f.store.get('outbox', run.requestId).status !== 'completed'; i++) await setImmediate();
  assert.equal(f.store.get('outbox', run.requestId).status, 'completed');
  assert.deepEqual(await call('DELETE', path), [200, { ok: true }]);
  assert.throws(() => f.service.schedule(rule.id), { status: 404 });
});

test('the scheduled task tool keeps cross-owner task management under the pending delivery guard', async t => {
  testModel(t);
  let peerState = 'queued';
  const chat = async (path, body) => {
    const requestId = body ? body.requestId : path.split('/').at(-1);
    return { requestId, state: peerState };
  };
  let ruleId;
  let stage = 0;
  const attempts = [];
  const harness = artifactDriver(async () => {
    const tool = harness.registered.find(item => item.name === 'delete_scheduled_task');
    const attempt = { stage };
    try {
      const result = await tool.execute({ task_id: ruleId }, { agent: harness.agent, signal: new AbortController().signal });
      attempt.value = JSON.parse(result);
    } catch (error) {
      attempt.status = error.status;
      attempt.message = error.message;
    }
    attempts.push(attempt);
  });
  const f = fixture(harness.driver, [], { chat });
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const owner = f.service.createAssistant({ name: 'Owner' });
  const other = f.service.createAssistant({ name: 'Other' });
  const cadence = { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' };
  const rule = f.service.createSchedule(owner.id, { name: 'Briefing', task: 'Summarize the release',
    schedule: cadence, target: { module: 'chat', thread_id: 'thread-1' } });
  ruleId = rule.id;
  const run = f.service.manualRun(owner.id, rule.id);
  const say = async text => {
    const before = f.store.list('run', other.id).length;
    const seen = attempts.length;
    f.service.enqueueUser(other.id, { text });
    for (let i = 0; i < 100 && (attempts.length === seen || f.store.list('run', other.id).length === before ||
      f.store.list('run', other.id)[0]?.status !== 'completed'); i++) await setImmediate();
    assert.equal(attempts.length, seen + 1, 'the conversation reached the delete tool');
    assert.notEqual(f.store.list('run', other.id).length, before, 'the conversation run completed');
    await setImmediate();
  };
  await say('Delete the task');
  assert.deepEqual(attempts[0], { stage: 0, status: 409, message: 'Wait for the current run of this task to finish.' });
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'running');
  assert.equal(f.service.schedule(rule.id).id, rule.id);
  // A terminal run row still leaves its queued Chat handoff under the pending delivery guard.
  f.store.put('run', { ...f.store.get('run', run.id), status: 'completed' }, owner.id);
  await f.service.processDue();
  for (let i = 0; i < 20 && f.store.get('outbox', run.requestId).status !== 'tracking'; i++) await setImmediate();
  assert.equal(f.store.get('outbox', run.requestId).status, 'tracking');
  stage = 1;
  await say('Delete the task while tracking');
  assert.deepEqual(attempts[1], { stage: 1, status: 409, message: 'Wait for the current run of this task to finish.' });
  peerState = 'completed';
  f.advance(11_000);
  await f.service.processDue();
  for (let i = 0; i < 20 && f.store.get('outbox', run.requestId).status !== 'completed'; i++) await setImmediate();
  assert.equal(f.store.get('outbox', run.requestId).status, 'completed');
  stage = 2;
  await say('Delete the finished task');
  assert.equal(attempts[2].stage, 2);
  assert.equal(attempts[2].status, undefined);
  assert.equal(attempts[2].value.id, rule.id);
  assert.throws(() => f.service.schedule(rule.id), { status: 404 });
  const card = f.service.messages(other.id).find(message => message.schedule?.id === rule.id);
  assert.equal(card.schedule.action, 'deleted');
  assert.equal(card.schedule.name, 'Briefing');
});
