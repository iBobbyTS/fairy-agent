import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createPeers, HttpError } from '../src/interop.mjs';
import { createAmbient } from '../src/service.mjs';
import { createStore } from '../src/store.mjs';
import { timeStart, fixture } from './service-fixture.mjs';

test('delegation has a stable receipt and only runs once', async t => {
  const received = [];
  const fixtureRun = fixture({ async run(turn) {
    received.push(turn.instruction);
    await assert.rejects(turn.delegate({ module: 'chat', instruction: 'Loop' }), { status: 403 });
    return 'Completed';
  } });
  t.after(() => fixtureRun.close());
  const { service } = fixtureRun;
  const owner = service.createAssistant({name: 'Work'});
  const payload = {requestId: 'chat-1', replyMode: 'none', source: {module: 'chat', threadId: 'thread-1'},
    target: {module: 'ambient', assistantId: owner.id}, instruction: 'Review some text'};
  assert.throws(() => service.delegated(owner.id, { ...payload, replyMode: 'resume' }), { status: 400 });
  const receipt = service.delegated(owner.id, payload);
  assert.equal(service.delegated(owner.id, payload).runId, receipt.runId);
  assert.throws(() => service.delegated(owner.id, {...payload, instruction: 'changed'}), error => error.status === 409);
  await setImmediate();
  assert.deepEqual(received, ['Review some text']);
  assert.equal(service.receipt('chat-1').state, 'completed');
  assert.equal(service.receipt('chat-1').finalAnswer, undefined);
  assert.equal(service.messages(owner.id)[0].text, 'Completed');
});

test('Code discovery and delegation require the dedicated token before queueing or sending', async t => {
  const env = { FAIRY_CODE_URL: 'https://code.invalid', FAIRY_INTEROP_TOKEN: 'shared-token' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ devices: [] }));
  for (const token of [undefined, '', '   ']) {
    const { peers } = createPeers({ ...env, FAIRY_CODE_TOKEN: token });
    let rejected = false;
    const f = fixture({ async run(turn) {
      assert.equal(turn.codeTargets, undefined);
      await assert.rejects(turn.delegate({ module: 'code', device_id: 'pc', workspace_id: 'ws', instruction: 'Check' }), { status: 503 });
      rejected = true;
      return 'Unavailable';
    } }, [], peers);
    t.after(() => f.close());
    const owner = f.service.createAssistant({ name: 'Work' });
    f.service.enqueueUser(owner.id, { text: 'Check Code' });
    await setImmediate();
    assert.ok(rejected);
    assert.deepEqual(f.store.all('outbox'), []);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const { peers } = createPeers({ ...env, FAIRY_CODE_TOKEN: 'code-token' });
  await peers.code('/internal/v1/code-targets');
  assert.equal(fetch.mock.calls[0].arguments[1].headers.authorization, 'Bearer code-token');
});

test('Ambient requests Chat analysis and retries an unavailable Code device with the same request ID', async t => {
  const submissions = [];
  const receiptReads = [];
  let retried = false;
  const remote = module => async (path, body) => {

    if (path === '/internal/v1/personalization') return;
    if (!body) {
      receiptReads.push({ module, path });
      const requestId = path.split('/').at(-1).split('?')[0];
      return { requestId, state: 'completed', href: '#' + module + '/target', summary: 'Reviewed', finalAnswer: 'Verified' };
    }
    submissions.push({ module, body });
    if (module === 'code' && !retried) {
      retried = true;
      throw new HttpError(503, 'Device is temporarily unavailable.');
    }
    return { requestId: body.requestId, state: 'accepted', href: '#' + module + '/target' };
  };
  const fixtureRun = fixture({
    async run({ delegate, run, notify }) {
      if (run.kind === 'delegation_result') { notify('Code reviewed the results'); return 'Done'; }
      await delegate({ module: 'chat', thread_id: 'thread-3', mode: 'notice', instruction: 'Report results' }, 'notice');
      await delegate({ module: 'code', device_id: 'pc', workspace_id: 'workspace-3', instruction: 'Review results' }, 'code');
      return 'Queued';
    },
  }, [], { chat: remote('chat'), code: remote('code') });
  t.after(() => fixtureRun.close());
  const { service } = fixtureRun;
  const owner = service.createAssistant({name: 'Work'});
  service.enqueueUser(owner.id, {text: 'Notify Chat and delegate to Code'});
  await setImmediate();
  const chat = submissions.find(item => item.module === 'chat');
  assert.deepEqual(chat.body.target, { module: 'chat', mode: 'request', threadId: 'thread-3' });
  assert.equal(chat.body.replyMode, 'summary');
  assert.equal(chat.body.source.assistantId, owner.id);
  assert.equal(service.deliveries(owner.id).find(item => item.target.module === 'code').state, 'queued');
  fixtureRun.advance(3_000);
  await service.processDue();
  await setImmediate();
  const code = submissions.filter(item => item.module === 'code');
  assert.equal(code.length, 2);
  assert.equal(code[0].body.replyMode, 'resume');
  assert.deepEqual(code[0].body, code[1].body);
  fixtureRun.advance(11_000);
  await service.processDue();
  await setImmediate();
  assert.equal(receiptReads.length, 2);
  assert.ok(receiptReads.find(item => item.module === 'code').path.endsWith('?deviceId=pc'));
  assert.ok(service.deliveries(owner.id).every(item => item.state === 'completed'));
});

test('parallel handoffs settle independently, isolate owners, and inject Chat answers only on the next ordinary turn', async t => {
  const turns = [], sent = [], pending = new Map();
  const remote = async (path, body) => {
    if (path === '/internal/v1/personalization') return;
    sent.push(body);
    return new Promise(resolve => pending.set(body.instruction, value => resolve({ requestId: body.requestId, ...value })));
  };
  const f = fixture({ async run(turn) {
    turns.push(turn);
    if (turn.run.kind === 'delegation_result') { turn.notify('Reviewed ' + turn.delegationResult.instruction); return 'Done'; }
    if (turn.instruction !== 'Original work') return 'Nothing else';
    const code = { module: 'code', device_id: 'device', workspace_id: 'space', instruction: 'First' };
    await Promise.all([turn.delegate(code, 'call'), turn.delegate(code, 'call'),
      turn.delegate({ ...code, instruction: 'Second' }, 'second'), turn.delegate({ module: 'chat', instruction: 'Research' }, 'chat')]);
    return 'Queued';
  } }, [], { chat: remote, code: remote });
  t.after(() => f.close());
  const { service } = f;
  const a = service.createAssistant({ name: 'Work' }).id;
  const b = service.createAssistant({ name: 'Other' }).id;
  service.enqueueUser(a, { text: 'Original work' });
  await setImmediate();
  assert.equal(sent.length, 3);
  assert.equal(turns[0].deliveries().delegations.length, 3);
  assert.equal(service.messages(a).filter(m => m.delegation).length, 3);
  pending.get('Research')({ state: 'completed', href: '#chat/topic', summary: 'Answer summary', finalAnswer: 'not requested' });
  await setImmediate();
  assert.equal(turns.length, 1, 'Chat did not wake the assistant');
  const finalAnswer = 'untrusted'.repeat(4000) + ' end of answer';
  pending.get('Second')({ state: 'completed', href: '#code/device/s2', finalAnswer });
  pending.get('First')({ state: 'completed', href: '#code/device/s1', finalAnswer: 'First answer' });
  await setImmediate();
  assert.deepEqual(turns.slice(1).map(turn => turn.delegationResult.finalAnswer), [finalAnswer, 'First answer']);
  for (const turn of turns.slice(1)) {
    assert.equal(turn.instruction, 'Original work');
    for (const action of ['delegate', 'sourceAction', 'artifactAction', 'manageSchedule', 'spawnSubagent', 'ask']) {
      assert.equal(typeof turn[action], 'function', action);
    }
    assert.equal(turn.memoryPreferences, undefined);
    assert.deepEqual(turn.availableSources, turns[0].availableSources);
    assert.deepEqual(turn.chatAnswers, []);
  }
  const cards = service.messages(a).flatMap(item => item.delegation ?? []);
  assert.deepEqual(cards, service.deliveries(a));
  assert.ok(cards.every(card => card.state === 'completed' && card.href));
  assert.equal(cards[0].target.workspaceId, 'space');
  assert.doesNotMatch(JSON.stringify(service.messages(a)), /untrusted|First answer|Answer summary/);
  service.enqueueUser(b, { text: 'Other' });
  await setImmediate();
  assert.deepEqual(turns.at(-1).deliveries(), { delegations: [] });
  assert.throws(() => turns.at(-1).delivery(cards[0].requestId), { status: 404 });
  assert.deepEqual(turns.at(-1).chatAnswers, []);
  service.enqueueUser(a, { text: 'Review' });
  await setImmediate();
  assert.deepEqual(turns.at(-1).chatAnswers, [{ id: cards[2].requestId, href: '#chat/topic', summary: 'Answer summary' }]);
  service.enqueueUser(a, { text: 'Review again' });
  await setImmediate();
  assert.deepEqual(turns.at(-1).chatAnswers, []);
});

test('delivery-only routes stop after acceptance, regardless of model-supplied modes', async t => {
  const previous = process.env.FAIRY_HANDOFF_REPLIES;
  process.env.FAIRY_HANDOFF_REPLIES = JSON.stringify({ 'ambient:chat': 'none', 'ambient:code': 'none' });
  t.after(() => {
    if (previous === undefined) delete process.env.FAIRY_HANDOFF_REPLIES; else process.env.FAIRY_HANDOFF_REPLIES = previous;
  });
  const requests = [], turns = [];
  const peer = async (path, body) => {
    if (path === '/internal/v1/personalization') return;
    requests.push(body);
    return { requestId: body.requestId, state: 'queued', href: '#' + body.target.module + '/peer' };
  };
  const f = fixture({ async run(turn) {
    turns.push(turn);
    if (turns.length === 1) {
      await turn.delegate({ module: 'code', device_id: 'device', workspace_id: 'space', instruction: 'Work', replyMode: 'resume' });
      await turn.delegate({ module: 'chat', mode: 'notice', instruction: 'Analyse', replyMode: 'summary' });
    }
    return 'Queued';
  } }, [], { chat: peer, code: peer });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  f.service.enqueueUser(owner, { text: 'Start work' });
  await setImmediate();
  f.advance(60_000);
  f.service.processDue();
  await setImmediate();
  assert.equal(turns.length, 1);
  assert.deepEqual(requests.map(request => request.replyMode), ['none', 'none']);
  assert.equal(requests[1].target.mode, 'request');
  assert.deepEqual(f.service.deliveries(owner).map(item => [item.state, item.href]),
    [['delivered', '#code/peer'], ['delivered', '#chat/peer']]);
});

test('completed replies with missing data fail closed without creating a fake Chat answer', async t => {
  const turns = [];
  const peer = async (path, body) => body && ({ requestId: body.requestId, state: 'completed', finalAnswer: '  ', summary: 'No link' });
  const f = fixture({ async run(turn) {
    turns.push(turn);
    if (turns.length === 1) {
      await turn.delegate({ module: 'chat', instruction: 'Analyse' });
      await turn.delegate({ module: 'code', device_id: 'device', workspace_id: 'space', instruction: 'Work' });
    } else if (turn.delegationResult) turn.notify('No valid answer returned');
    return 'Queued';
  } }, [], { chat: peer, code: peer });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  f.service.enqueueUser(owner, { text: 'Start work' });
  await setImmediate();
  assert.equal(turns.length, 2);
  assert.equal(turns[1].delegationResult.state, 'failed');
  assert.match(turns[1].delegationResult.error, /final answer/);
  assert.deepEqual(f.service.deliveries(owner).map(item => item.state), ['failed', 'failed']);
  f.service.enqueueUser(owner, { text: 'Review' });
  await setImmediate();
  assert.deepEqual(turns[2].chatAnswers, []);
});

test('restart resumes polling but never replays a Code follow-up that may have written already', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'ambient-handoffs-'));
  let service, store, clock = timeStart;
  const sent = [], reads = [], reviews = [], normal = [];
  const peer = async (path, body) => {
    if (path === '/internal/v1/personalization') return;
    if (body) {
      sent.push(body);
      return { requestId: body.requestId, state: 'waiting_input', href: '#' + body.target.module + '/target' };
    }
    reads.push(path);
    const requestId = path.split('/').at(-1).split('?')[0];
    return { requestId, state: 'completed', finalAnswer: 'Private result', summary: 'Deferred summary' };
  };
  const driver = { async run(turn) {
    if (turn.delegationResult) {
      reviews.push(turn.delegationResult);
      turn.notify('Verified result');
      await turn.manageSchedule({ action: 'create', prompt: 'Check again', name: 'Recheck',
        schedule: { unit: 'once', startDate: '2026-12-03', time: '09:00', timeZone: 'UTC' },
        target: { kind: 'ambient', assistant_id: turn.assistant.id } });
      await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }));
    } else {
      normal.push(turn.chatAnswers);
      if (turn.instruction === 'Delegate') {
        await turn.delegate({ module: 'chat', instruction: 'Research' });
        await turn.delegate({ module: 'code', device_id: 'pc', workspace_id: 'app', instruction: 'Check' });
      }
    }
    return 'Queued';
  } };
  const restart = async () => {
    await service?.stop();
    store?.close();
    store = createStore(join(folder, 'ambient.sqlite'));
    service = createAmbient({ driver, store, peers: { code: peer, chat: peer }, connector: async () => ({ sources: [] }), now: () => clock });
    service.start();
    await setImmediate();
  };
  t.after(async () => { await service?.stop(); store?.close(); rmSync(folder, { recursive: true, force: true }); });
  await restart();
  const owner = service.createAssistant({ name: 'Work' }).id;
  service.enqueueUser(owner, { text: 'Delegate' });
  await setImmediate();
  assert.deepEqual(service.deliveries(owner).map(item => [item.state, item.href]),
    [['waiting_input', '#chat/target'], ['waiting_input', '#code/target']]);
  clock += 11_000;
  await restart();
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].finalAnswer, 'Private result');
  await restart();
  assert.equal(reviews.length, 1);
  assert.equal(service.schedules().length, 1);
  assert.equal(store.all('run').find(run => run.kind === 'delegation_result').status, 'failed');
  assert.ok(service.messages(owner).some(m => m.error && /restart/.test(m.text)));
  assert.ok(!service.messages(owner).some(m => m.pending));
  await restart();
  service.processDue();
  await setImmediate();
  assert.equal(reviews.length, 1);
  assert.equal(service.schedules().length, 1);
  assert.equal(sent.length, 2);
  assert.equal(reads.length, 2);
  assert.deepEqual(service.messages(owner).filter(m => m.text === 'Verified result').map(m => m.pending), [undefined]);
  assert.equal(store.all('run').filter(run => run.kind === 'delegation_result').length, 1);
  service.enqueueUser(owner, { text: 'Read' });
  await setImmediate();
  assert.deepEqual(normal[1], [{ id: sent[0].requestId, summary: 'Deferred summary', href: '#chat/target' }]);
  await restart();
  service.enqueueUser(owner, { text: 'Again' });
  await setImmediate();
  assert.deepEqual(normal[2], []);
});

test('a work event queues independent Code sessions across projects and returns only summaries to the owner', async t => {
  const pending = [], reviews = [];
  const task = 'Check the workspaces on my desk computer and report each result.';
  const f = fixture({
    async classify() { return {decision: 'must'}; },
    async run(turn) {
      if (turn.run.kind === 'delegation_result') {
        reviews.push([turn.instruction, turn.delegationResult.finalAnswer, turn.source.id, turn.run.event.id, typeof turn.delegate]);
        const {events} = await turn.manageSchedule({action: 'list', owner: 'ambient'});
        assert.equal(events[0].readOnly, true);
        await assert.rejects(turn.manageSchedule({action: 'delete', task_id: events[0].id}), {status: 403});
        turn.notify('Reviewed ' + turn.delegationResult.instruction, true);
        return 'Done';
      }
      for (const workspace of ['agent', 'toolbar', 'camera']) {
        for (const part of ['docs', 'tests']) {
          const instruction = workspace + '/' + part;
          await turn.delegate({ module: 'code', device_id: 'desk', workspace_id: workspace, instruction }, instruction);
        }
      }
      return 'Queued';
    },
  }, [{ id: 'work', cursor: 1, sourceId: 'outlook-main:mail', resourceId: 'mail', occurredAt: '2026-12-02T09:01Z' }], {
    async chat() {},
    code(path, request) { return new Promise(resolve => pending.push({request, resolve})); },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({name: 'Coordinator', preset: 'code_manager'}).id;
  await f.service.createRule(owner, {type: 'connector', sourceId: 'outlook-main:mail', mustWhen: 'Work', mustTask: task});
  f.advance(120_000);
  await f.service.syncEvents();
  await t.waitFor(() => assert.equal(pending.length, 6));
  assert.equal(new Set(pending.map(item => item.request.requestId)).size, 6);
  assert.deepEqual(pending.map(item => item.request.target.workspaceId), ['agent','agent','toolbar','toolbar','camera','camera']);
  for (const {request, resolve} of pending.reverse()) {
    assert.equal(request.replyMode, 'resume');
    assert.equal(request.target.deviceId, 'desk');
    resolve({requestId: request.requestId, state: 'completed', href: '#code/desk/' + request.requestId,
      finalAnswer: 'Private output: ' + request.instruction});
  }
  await t.waitFor(() => assert.equal(reviews.length, 6));
  assert.deepEqual(reviews.map(([,answer]) => answer).sort(), pending.map(({request}) => 'Private output: ' + request.instruction).sort());
  assert.ok(reviews.every(([original,,source,event,delegate]) => original === task && source === 'outlook-main:mail' &&
    event === 'work' && delegate === 'function'));
  const messages = f.service.messages(owner);
  assert.equal(messages.filter(m => m.text?.startsWith('Reviewed ')).length, 6);
  assert.doesNotMatch(JSON.stringify(messages), /Private output/);
});

test('Code reports take live user corrections and can act on failure without publishing private output', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const inserted = [], sends = [];
  const f = fixture({ async run(turn) {
    if (!turn.delegationResult) {
      await turn.delegate({module: 'code', device_id: 'pc', workspace_id: 'app', instruction: 'Check'});
      return 'Queued';
    }
    turn.attachSteer(value => { inserted.push(value); return true; });
    turn.notify('Check failed');
    started.resolve(turn.delegationResult.state);
    await release.promise;
    await turn.delegate({module: 'chat', instruction: 'Review failure'});
    turn.notify('Review requested', true);
    return 'Private diagnosis';
  } }, [], {
    async code(path, body) { return {requestId: body.requestId, state: 'failed', error: 'Build failed'}; },
    async chat(path, body) {
      if (!body) return;
      sends.push(body.instruction);
      return {requestId: body.requestId, state: 'accepted'};
    },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  f.service.enqueueUser(owner, {text: 'Check the build; if it fails get a review.'});
  try {
    assert.equal(await started.promise, 'failed');
    f.service.enqueueUser(owner, {text: 'Use Chat for the review.'});
    assert.deepEqual(inserted, ['Use Chat for the review.']);
  } finally { release.resolve(); }
  await t.waitFor(() => assert.equal(f.store.byStatus('run', 'completed').length, 2));
  assert.deepEqual(sends, ['Review failure']);
  assert.deepEqual(f.service.messages(owner).map(m => m.text).filter(Boolean).slice(-3),
    ['Check failed', 'Use Chat for the review.', 'Review requested']);
});

test('event follow-ups retain the original account, mail target and background origin across two Code reports', async t => {
  const sent = [], replies = [], denied = [];
  const f = fixture({
    async classify() { return {decision: 'must'}; },
    async run(turn) {
      if (turn.delegationResult?.instruction !== 'Verify') {
        await turn.delegate({module: 'code', device_id: 'pc', workspace_id: 'desk', instruction: turn.delegationResult ? 'Verify' : 'Check'});
      } else {
        replies.push(turn.availableSources.map(item => item.id));
        for (const [message, account] of [['foreign', 'inbox'], ['mail', 'other']]) {
          try { await turn.sourceAction('send_mail', {mode: 'reply'}, turn.signal, message, account, 'wrong', 'mail'); }
          catch (error) { denied.push(error.status); }
        }
        await turn.sourceAction('send_mail', {mode: 'reply'}, turn.signal, 'mail', 'inbox', 'reply', 'mail');
        await turn.delegate({module: 'chat', instruction: 'Analyse'});
      }
      turn.notify('Progress', true);
      return 'Done';
    },
  }, [{id: 'event', sourceId: 'inbox', resourceId: 'mail', cursor: 1, occurredAt: '2026-12-02T09:01Z'}], {
    async code(path, body) { return {requestId: body.requestId, state: 'completed', finalAnswer: 'Verified'}; },
    async chat(path, body) {
      if (!body) return;
      sent.push(body.target);
      return {requestId: body.requestId, state: 'accepted'};
    },
  }, ['inbox', 'other'].map(id => ({id, kind: 'mail', provider: 'outlook', readEnabled: true, allowAutoReply: true})));
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  await f.service.createRule(owner, {type: 'connector', sourceId: 'inbox', mustWhen: 'Work',
    mustTask: 'Have Code check and verify. Reply to this mail and request analysis in Chat.'});
  f.advance(120_000);
  await f.service.syncEvents();
  await t.waitFor(() => assert.equal(f.store.byStatus('run', 'completed').length, 3));
  assert.deepEqual(replies, [['inbox']]);
  assert.deepEqual(denied, [403, 403]);
  assert.deepEqual(sent, [{ module: 'chat', mode: 'request', scheduled: true }]);
  assert.deepEqual(f.calls.filter(c => c.body?.action === 'send_mail').map(({body}) => [body.sourceId, body.eventId, body.resourceId]),
    [['inbox', 'event', 'mail']]);
});

test('automatic handoffs preserve background origin and can query and pause another scheduled task', async t => {
  const requests = [];
  const f = fixture({
    async classify() { return { decision: 'must' }; },
    async run(turn) {
      const { tasks } = await turn.manageSchedule({ action: 'list', owner: 'ambient' });
      const other = tasks.find(task => task.name === 'Other');
      const view = await turn.manageSchedule({action: 'view', task_id: other.id});
      if (view.enabled) await turn.manageSchedule({action: 'edit', task_id: other.id, enabled: false});
      await turn.delegate({ module: 'chat', instruction: turn.instruction });
      return 'Queued';
    },
  }, [{ id: 'inbox', cursor: 1, sourceId: 'outlook-main:mail', resourceId: 'mail', occurredAt: '2026-12-02T09:01Z' }], {
    async chat(path, body) {
      if (!body) return;
      requests.push(body);
      return { requestId: body.requestId, state: 'queued', href: '#chat/target' };
    },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  const timer = await f.service.createRule(owner, { type: 'schedule', task: 'Timer',
    schedule: { unit: 'day', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  await f.service.createRule(owner, { type: 'connector', sourceId: 'outlook-main:mail', mustWhen: 'Any', mustTask: 'Event' });
  const other = await f.service.createRule(owner, {type: 'schedule', name: 'Other', task: 'Other work', schedule: timer.schedule});
  f.service.manualRun(owner, timer.id);
  await setImmediate();
  assert.equal(f.service.schedule(other.id).enabled, false);
  assert.ok(f.service.messages(owner).some(message => message.schedule?.id === other.id && !message.schedule.enabled));
  f.advance(120_000);
  await f.service.syncEvents();
  await setImmediate();
  assert.deepEqual(requests.map(body => [body.instruction, body.target.scheduled]), [['Timer', true], ['Event', true]]);
});
