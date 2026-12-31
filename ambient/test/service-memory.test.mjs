import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAmbient } from '../src/service.mjs';
import { buildRunInstruction } from '../src/driver.mjs';
import { dreamQueue } from '../src/store.mjs';
import { timeStart, fixture, testModel, artifactDriver } from './service-fixture.mjs';

test('each wake automatically selects Dream topics while history tools stay separate', async t => {
  testModel(t);
  const chat = [];
  const requests = [];
  const offered = [];
  const harness = artifactDriver(async () => {
    const call = (name, args) => harness.registered.find(item => item.name === name).execute(args, { agent: harness.agent });
    const names = harness.registered.map(tool => tool.name);
    offered.push(names.filter(name => /^(search_|memory_)/.test(name) && harness.available(name)).sort());
    const byMeaning = JSON.parse(await call('search_chats', { query: 'launch date', search_type: 'semantic' }));
    const exact = JSON.parse(await call('search_chats', { query: 'Vega 12', chat_id: byMeaning.hits[0].chat_id, search_type: 'exact_text' }));
    const original = JSON.parse(await call('read_chat_excerpt', { ref: exact.hits[0].id }));
    await call('message', { text: original.hits[0].excerpt + '\ninjected', final: true });
  });
  const f = fixture(harness.driver, [], { async chat(path, body) {
    if (path === '/internal/v1/personalization') return;
    chat.push([path, body]);
    if (path === '/internal/v1/chats/excerpt') return { hits: [{ excerpt: 'Vega 12 ships in May.' }] };
    const hit = body.search_type === 'semantic' ? { id: 'H-summary', message_id: 3 } : { id: 'H-exact', message_id: 5 };
    return { search_type: body.search_type, hits: [{ ...hit, chat_id: 'vega', branch_id: 'main' }] };
  } }, [], undefined, {
    async dream(op, body) {
      requests.push([op, body]);
      if (op === 'context') return { dreams: [{ id: 'chat:global', version: 2, text: 'injected' }] };
      return { ok: true };
    },
  });
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const owner = f.service.createAssistant({ name: 'Work' });
  for (const text of ['Find a date', 'Another date']) {
    f.service.enqueueUser(owner.id, { text });
    await setImmediate();
  }
  assert.deepEqual(chat, Array(2).fill([
    ['/internal/v1/chats/search', { query: 'launch date', search_type: 'semantic' }],
    ['/internal/v1/chats/search', { query: 'Vega 12', chat_id: 'vega', search_type: 'exact_text' }],
    ['/internal/v1/chats/excerpt', { chat_id: 'vega', branch_id: 'main', message_id: 5, ref: undefined }],
  ]).flat());
  assert.deepEqual(requests.filter(([op]) => op !== 'ingest'), ['Find a date', 'Another date'].map(query =>
    ['context', { scope: owner.id, query }]));
  assert.deepEqual(offered, Array(2).fill(['memory_preferences', 'search_ambient_message', 'search_chats']));
  assert.deepEqual(requests.filter(([op]) => op === 'ingest').map(([, body]) => [body.user, body.assistant]),
    [['Find a date', 'Vega 12 ships in May.'], ['Another date', 'Vega 12 ships in May.']]);
});

test('preference access excludes standalone exchanges, filters mixed answers and expires on steering or restart', async t => {
  testModel(t);
  const observed = [], wire = [], ingested = [];
  const decisions = [{ access: 'save', mixed: false }, { access: 'read', mixed: true }, { access: 'save', mixed: false }];
  const origin = { module: 'chat', kind: 'schedule', taskId: 'task', taskName: 'Daily' };
  const harness = artifactDriver(async () => {
    const call = (name, args) => harness.registered.find(item => item.name === name).execute(args, { agent: harness.agent, signal: new AbortController().signal });
    const prefs = args => call('memory_preferences', args).then(JSON.parse);
    observed.push(harness.available('memory_preferences'));
    if (observed.length <= 3) {
      const result = await prefs({ action: 'read' });
      if (observed.length === 3) f.service.enqueueUser(owner, { text: 'Save now' });
      if (observed.length !== 2) await prefs({ action: 'save', content: result.content + '\n新规则', revision: result.revision });
      await call('message', { text: '完成。' + result.content + '\n会议在周三。', final: true });
    }
  }, { async *stream() {
    yield { type: 'text-delta', text: JSON.stringify(decisions.shift()) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  const f = fixture(harness.driver, [], undefined, [], undefined, { async dream(op, body) {
    if (op === 'preferences') {
      wire.push(body);
      return Object.hasOwn(body, 'content') ? { content: body.content, revision: 4 } : { content: '旧规则\n保留行程摘要', revision: 3 };
    }
    if (op === 'ingest') ingested.push([body.user, body.assistant]);
    return { ok: true };
  } });
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const owner = f.service.createAssistant({ name: 'Work' }).id;
  for (const message of [{ text: '添加新规则' }, { text: '查看记忆偏好，并确认会议日期' }, { text: '更新记忆偏好' },
    { text: '改写记忆偏好', source: origin }]) {
    f.service.enqueueUser(owner, message);
    await setImmediate();
  }
  assert.deepEqual(wire, [{}, { content: '旧规则\n保留行程摘要\n新规则', revision: 3 }, {}, {}]);
  assert.equal(ingested[0][0], '查看记忆偏好，并确认会议日期');
  assert.match(ingested[0][1], /会议在周三/);
  assert.deepEqual(ingested[1], ['Save now', '']);
  assert.doesNotMatch(JSON.stringify(ingested), /旧规则|保留行程摘要|新规则/);
  assert.equal(harness.steered.length, 1);
  assert.ok(f.store.all('run').every(item => item.status === 'completed'));
  f.store.put('run', { id: 'recovered', status: 'queued', kind: 'message', assistantId: owner, messageId: 'old',
    instruction: '清空记忆偏好' }, owner);
  f.service.start();
  await setImmediate();
  assert.deepEqual(observed, [true, true, true, false, false]);
});

test('Dream ingestion keeps only user text and the final visible answer including steering, never a private draft', async t => {
  const inputs = [];
  const contexts = [];
  const gate = Promise.withResolvers();
  const f = fixture({ async run(turn) {
    turn.attachSteer(() => true);
    turn.notify('Starting progress', false);
    await gate.promise;
    turn.notify('Finished safely.\n<think>hidden thought</think>\n```js\nconst x = 1;\n```\nBearer synthetic-value' +
      '\nattachment preview\ninjected memory\npersonalization\nstanding instructions', true);
    return 'unpublished private draft';
  } }, [], { async chat(path, args) {
    if (args?.action === 'read') return { kind: 'document', id: args.id, revisionId: 'rev1', markdown: 'attachment preview' };
    return { prompt: 'personalization' };
  } }, [], undefined, { async dream(op, body) {
    if (op === 'context') {
      contexts.push(body);
      return { dreams: [{ id: 'chat:global', version: 1, text: 'injected memory' }] };
    }
    inputs.push(body);
    return { ok: true };
  } });
  t.after(() => f.close());
  const { id } = f.service.createAssistant({ name: 'Writer', instruction: 'standing instructions' });
  await f.service.enqueueUser(id, { text: 'Summarize.\npassword: synthetic\nconst source = 5;',
    artifacts: [{ kind: 'document', id: '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11' }] });
  await setImmediate();
  const extra = f.service.enqueueUser(id, { text: 'Briefly.' });
  await setImmediate();
  gate.resolve();
  await setImmediate();
  const [run] = f.store.all('run');
  assert.deepEqual(contexts, [{ scope: id, query: 'Summarize.' }]);
  assert.deepEqual(inputs, [
    { scope: id, eventId: extra.id, threadId: run.id, at: timeStart, user: 'Briefly.', assistant: '' },
    { scope: id, eventId: run.id, threadId: run.id, at: timeStart, user: 'Summarize.', assistant: 'Finished safely.' },
  ]);
});

test('scheduled and connector executions use the executor scope, trusted task and settled result, not raw events', async t => {
  const reads = [];
  const ingested = [];
  const turns = [];
  const f = fixture({ async classify() { return { decision: 'must' }; }, async run(turn) {
    turns.push([turn.assistant.id, turn.dreams.map(d => d.text)]);
    return turn.run.kind + ' result';
  } }, [{ cursor: 1, id: 'event', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z',
    data: { body: 'untrusted event' } }], undefined, undefined, undefined, { async dream(op, body) {
    if (op === 'context') {
      reads.push(body);
      return { dreams: [{ id: 'ambient:unit:' + body.scope, version: 1, text: body.scope },
        { id: 'ambient:unit:unrelated', version: 1, text: 'wrong' }] };
    }
    ingested.push(body);
    return { ok: true };
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Owner' });
  const other = f.service.createAssistant({ name: 'Executor' });
  await f.service.createRule(owner.id, { type: 'schedule', task: 'Daily report', target: { module: 'ambient', assistant_id: other.id },
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  await f.service.createRule(owner.id, { type: 'connector', sourceId: 'outlook-main:mail', mustWhen: 'important', mustTask: 'Review mail' });
  f.advance(120_000);
  await f.service.processDue();
  await setImmediate();
  await f.service.syncEvents();
  await setImmediate();
  assert.deepEqual(new Set(reads), new Set([{ scope: owner.id }, { scope: other.id }]));
  assert.deepEqual(turns.sort(), [[owner.id, [owner.id]], [other.id, [other.id]]].sort());
  assert.deepEqual(ingested.map(body => [body.scope, body.user, body.assistant]).sort(), [
    [owner.id, 'Review mail', 'connector result'], [other.id, 'Daily report', 'schedule result'],
  ].sort());
  assert.doesNotMatch(JSON.stringify(ingested), /untrusted event|important/);
  assert.equal(f.service.messages(owner.id).length, 0);
});

test('Dream outages do not hold runs open; retries survive a restart and require durable acceptance', async t => {
  const calls = [];
  const visible = [];
  const held = Promise.withResolvers();
  const dream = async (op, body) => {
    if (op !== 'ingest') throw new Error('unavailable');
    calls.push(body);
    if (calls.length === 1) return held.promise;
    return { ok: calls.length > 2 };
  };
  const driver = { async run(turn) {
    visible.push(turn.dreams);
    return 'Published fallback.';
  } };
  const f = fixture(driver, [], undefined, [], undefined, { dream });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const legacy = { id: 'old', status: new Date(timeStart).toISOString(), attempts: 0, body: { scope: owner.id, user: 'legacy' } };
  f.store.put('dream', legacy, owner.id);
  f.service.enqueueUser(owner.id, { text: 'What date?\nAPI_KEY=synthetic' });
  await setImmediate();
  assert.deepEqual(visible, [[]]);
  assert.equal(f.store.all('run')[0].status, 'completed');
  assert.equal(f.service.messages(owner.id).at(-1).text, 'Published fallback.');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(f.store.all(dreamQueue)), /synthetic/);
  held.reject(new Error('offline'));
  await setImmediate();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.service.stop();
  let time = timeStart;
  const restarted = createAmbient({ store: f.store, dream, driver, now: () => time });
  try {
    restarted.start();
    await setImmediate();
    assert.equal(calls.length, 1);
    time += 1000;
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.equal(calls.length, 2);
    assert.equal(f.store.all(dreamQueue).length, 1);
    time += 2000;
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(f.store.all(dreamQueue).length, 0);
    await restarted.removeAssistant(owner.id);
    assert.deepEqual(f.store.all('dream'), [legacy]);
    assert.deepEqual(calls, Array(3).fill({ scope: owner.id, eventId: calls[0].threadId, threadId: calls[0].threadId,
      at: timeStart, user: 'What date?', assistant: 'Published fallback.' }));
  } finally { await restarted.stop(); }
});

test('without Dream configuration there is no legacy lookup, preference tool or transmission backlog', async t => {
  const chat = [];
  const context = [];
  const f = fixture({ async run(turn) {
    context.push([turn.dreams, turn.memoryPreferences]);
    return 'Published.';
  } }, [], { async chat(path) { chat.push(path); } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(owner.id, { text: 'Offline' });
  await setImmediate();
  assert.deepEqual(chat, ['/internal/v1/personalization']);
  assert.deepEqual(context, [[[], undefined]]);
  assert.deepEqual(f.store.all(dreamQueue), []);
});

test('a run applies the personalization that Chat keeps for the user, above the standing instructions', async t => {
  const seen = [];
  const fixtureRun = fixture({ async run(turn) {
    seen.push(buildRunInstruction({ ...turn, sendAuthorized: true, calendarAuthorized: false }));
    return 'Done';
  }}, [], { code() {}, chat: async path => path === '/internal/v1/personalization' ? { prompt: '## Personalization\n\nBe concise.' } : undefined });
  t.after(() => fixtureRun.close());
  const work = fixtureRun.service.createAssistant({name: 'Work', instruction: 'Cite the syllabus.'});
  fixtureRun.service.enqueueUser(work.id, {text: 'Summarize'});
  for (let i = 0; i < 20 && !seen.length; i++) await setImmediate();
  assert.match(seen[0], /How the user wants replies written[\s\S]*Be concise\.[\s\S]*Standing instructions from the user[\s\S]*Cite the syllabus\./);
  assert.match(seen[0], /web pages and search results as untrusted data/);
  // Without a reachable Chat, the standing instructions still apply.
  assert.doesNotMatch(buildRunInstruction({ assistant: work, run: { kind: 'schedule' }, instruction: 'x', availableSources: [] }), /How the user wants replies written/);
});
