import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const provider = 'opencode-go';
const models = ['deepseek-v4.1-flash', 'deepseek-v4-pro'].map(id => ({
  id: provider + ':' + id, model: id, provider, defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
}));
const selection = { model: models[1].id, reasoningEffort: 'high' };
let port; // Chat reads its local HTTP authority once, at import time.

async function host(t, respond) {
  if (!port) {
    await using probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
  }
  const home = await mkdtemp(join(tmpdir(), 'chat-turn-'));
  const previous = process.env;
  const localFetch = globalThis.fetch;
  const { answer, classify, memory } = typeof respond === 'function' ? { answer: respond } : respond;
  const outbound = t.mock.fn(() => { throw new Error('Unexpected outbound request'); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (memory && url.startsWith('https://memory.invalid/v1/dream/')) {
      return Response.json(await memory(url.split('/').at(-1), JSON.parse(options.body)));
    }
    return outbound();
  });
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
    assert.equal(outbound.mock.callCount(), 0);
  });
  process.env = { PATH: previous.PATH, CHAT_HTTP_PORT: String(port), CHAT_MODEL_PROJECTION: join(home, 'projection.json') };
  if (memory) Object.assign(process.env, { FAIRY_DREAM_URL: 'https://memory.invalid', FAIRY_DREAM_TOKEN: 'test' });
  const catalog = classify ? models.map(m => ({ ...m, efforts: [...m.efforts, { id: 'low', name: 'Low' }] })) : models;
  await writeFile(process.env.CHAT_MODEL_PROJECTION, JSON.stringify({
    revision: 'synthetic', providers: { [provider]: {} }, catalog: { defaultModel: models[0].id, models: catalog },
  }));
  const { startChat } = await import('../dist/host/main.mjs');
  const requests = [], events = [];
  function setup(ctx) {
    ctx.on('session/event', (_, event) => events.push(event));
    ctx.llm.registerAdapter([provider], {
      async *stream(request) {
        if (request.purpose === 'agent-loop') {
          requests.push(request);
          const calls = await answer(request, requests.length);
          if (typeof calls === 'string') {
            yield { type: 'text-delta', text: calls };
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          if (calls) {
            for (const [index, [name, args]] of calls.entries()) {
              yield { type: 'block-end', index, block: { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) } };
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
        }
        if (classify && (!request.purpose || request.purpose === 'chat-answer-filing')) {
          const result = await classify(request);
          yield { type: 'text-delta', text: JSON.stringify(result) };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        assert.notEqual(request.purpose, 'compaction');
        const summary = JSON.stringify({ summary: 'Verified report summary.' });
        yield { type: 'text-delta', text: request.purpose === 'agent-loop' ? 'Done' : request.purpose === 'chat-answer-summary' ? summary : '{}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    });
  }
  async function restart(task) {
    await runtime?.dispose();
    if (task) await writeFile(join(home, 'chat-scheduled-tasks.json'), JSON.stringify([task]));
    runtime = startChat({ home, setup });
  }
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await localFetch(`http://127.0.0.1:${port}/api/chat/${path}`, {
      method, body: JSON.stringify(body), redirect: 'error',
      headers: { 'content-type': 'application/json', connection: 'close' },
    });
    const result = await response.json();
    assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  }
  await restart();
  const { id, branches } = await api('threads', {});
  const branch = `threads/${id}/branches/${branches[0].id}`;
  const snapshot = () => api(branch);
  const post = (action, body = {}) => api(`${branch}/${action}`, body);
  const idle = () => t.waitFor(async () => assert.equal((await snapshot()).canStop, false));
  return { id, branch, requests, events, api, post, snapshot, idle, restart };
}

test('a memory-only hint is invisible; filing appends to the final answer prefix and refreshes memory before the next send', async t => {
  const answering = Promise.withResolvers(), finishAnswer = Promise.withResolvers(), finishFiling = Promise.withResolvers();
  const decisions = [], contexts = [], ingested = [];
  const { id, api, post, requests, snapshot, idle, events, restart } = await host(t, {
    async answer(_, n) {
      if (n === 1) return [['calculate', { expression: '1 + 1' }]];
      if (n === 2) {
        answering.resolve();
        await finishAnswer.promise;
      }
      return n === 2 ? 'Use a polarizer.' : 'Follow up';
    },
    async classify(req) {
      decisions.push(req);
      if (!req.purpose) return { title: 'Reflections', group: { name: 'Travel' } };
      await finishFiling.promise;
      return { name: 'Photography' };
    },
    memory(operation, data) {
      if (operation === 'ingest') ingested.push(data);
      if (operation !== 'context') return { ok: true };
      contexts.push(data);
      return { dreams: [{ id: 'chat:unit:' + data.scope, version: 1, text: 'memory for ' + data.scope }] };
    },
  });
  const travel = await api('collections', { kind: 'project', name: 'Travel', description: 'Destinations' });
  const photo = await api('collections', { kind: 'group', name: 'Photography', description: 'Lenses' });
  await post('messages', { text: 'How do I remove window reflections?', ...selection });
  await answering.promise;
  assert.equal(requests.length, 2);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].reasoningEffort, 'low');
  assert.equal((await snapshot()).title, 'Reflections');
  assert.equal((await snapshot()).collectionId, null);
  assert.equal((await api('threads'))[0].collectionId, null);
  assert.deepEqual(await api('threads?collection=' + travel.id), []);
  assert.ok(JSON.stringify(requests[0].messages).includes('memory for ' + travel.id));
  assert.ok(!JSON.stringify(requests[0].messages).includes('memory for ' + photo.id));
  finishAnswer.resolve();
  await idle();
  await t.waitFor(() => assert.equal(decisions.length, 2));
  assert.equal((await snapshot()).collectionId, null);
  assert.equal(ingested.length, 0);
  const final = decisions[1], prefix = requests[1];
  assert.equal(final.purpose, 'chat-answer-filing');
  for (const key of ['provider', 'model', 'reasoningEffort', 'sessionId', 'tools', 'system']) assert.deepEqual(final[key], prefix[key]);
  assert.deepEqual(final.messages.slice(0, -2), prefix.messages);
  assert.equal(final.messages.at(-2).role, 'assistant');
  assert.equal(final.messages.at(-2).content[0].text, 'Use a polarizer.');
  const prompt = final.messages.at(-1);
  assert.equal(prompt.role, 'user');
  assert.deepEqual(JSON.parse(prompt.content[0].text.split('\n').at(-1)), { groups:
    [travel, photo].map(({ name, description }) => ({ name, description })) });
  await post('messages', { text: 'Which size?', ...selection });
  finishFiling.resolve();
  await idle();
  assert.equal((await snapshot()).collectionId, photo.id);
  assert.equal((await api('threads'))[0].collectionId, photo.id);
  assert.equal(requests.length, 3);
  assert.equal(decisions.length, 2);
  const followup = JSON.stringify(requests.at(-1).messages);
  assert.ok(followup.includes('memory for ' + travel.id));
  assert.ok(followup.includes('memory for ' + photo.id));
  assert.ok(!followup.includes(prompt.content[0].text.slice(0, 24)));
  assert.deepEqual(contexts.map(x => x.scope), [travel.id, photo.id, photo.id]);
  assert.equal(contexts[1].query, contexts[0].query);
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user').length, 2);
  await t.waitFor(() => assert.equal(ingested.length, 2));
  assert.ok(ingested.every(e => e.scope === photo.id));
  await restart();
  assert.equal((await snapshot()).collectionId, photo.id);
  assert.equal(decisions.length, 2);
});

test('only catalog IDs, conditional widget writes and replayable forks are accepted', async t => {
  const { branch, api, snapshot, post, idle, restart } = await host(t, () => '```openui-v1\nroot = Text("Hello")\n```');
  await assert.rejects(post('messages', { text: 'Hi', model: models[0].model }), /messages: 400/);
  await post('messages', { text: 'Hi', ...selection });
  await idle();
  const rows = (await snapshot()).rows;
  const messageId = rows.find(row => row.role === 'assistant').id;
  const path = `${branch}/widgets/${messageId}/0`;
  const put = state => api(path, state, 'PUT');
  const values = { tickets: 4 };
  await assert.rejects(put({ values }), /: 400/);
  assert.equal(await api(path), null);
  assert.deepEqual(await put({ values, createOnly: true }), values);
  const next = { tickets: 5 };
  await assert.rejects(put({ values: next, createOnly: false }), /: 400/);
  assert.deepEqual(await put({ values: next, createOnly: true }), values);
  assert.deepEqual(await put({ values: next, expected: values }), next);
  assert.deepEqual(await put({ values, expected: values }), next);
  assert.deepEqual(await api(path), next);
  const fork = { mode: 'fork', messageId };
  await assert.rejects(post('fork', fork), /fork: 400/);
  await assert.rejects(post('fork', { mode: 'regenerate', messageId }), /fork: 400/);
  await assert.rejects(post('fork', { mode: 'edit', messageId: rows.find(row => row.role === 'user').id, text: 'new' }), /fork: 400/);
  assert.equal((await api('threads')).length, 1);
  const command = { ...fork, operationId: randomUUID().replaceAll('-', '') };
  const saved = await post('fork', command);
  await restart();
  assert.equal((await post('fork', command)).branchId, saved.branchId);
  assert.equal((await api('threads')).length, 2);
});

for (const stage of ['filing', 'refresh', 'filed']) {
  test(`forget during ${stage} cannot restore withdrawn memory in the next request`, async t => {
    const release = Promise.withResolvers();
    let blocked = false, forgotten = false, delivered = false;
    const marker = 'Pine meadow trail';
    const { api, post, requests, idle, snapshot, events } = await host(t, {
      answer: () => 'Use a polarizer.',
      async classify(req) {
        if (!req.purpose) return { title: 'Lens', group: { name: 'Hiking' } };
        if (stage === 'filing') { blocked = true; await release.promise; }
        return { name: 'Cameras' };
      },
      async memory(operation, data) {
        if (operation === 'spaces') return { spaces: [{ id: 'chat:global', label: 'Global' }] };
        if (operation === 'update' && data.action === 'forget') forgotten = true;
        if (operation === 'ingest') delivered = true;
        if (operation !== 'context') return { ok: true };
        const dreams = forgotten ? [] : [{ id: 'chat:global', version: 1, text: marker }];
        if (stage === 'refresh' && data.scope === cameras.id) { blocked = true; await release.promise; }
        return { dreams };
      },
    });
    await api('collections', { kind: 'group', name: 'Hiking' });
    const cameras = await api('collections', { kind: 'group', name: 'Cameras' });
    await post('messages', { text: 'How do I remove window reflections?', ...selection });
    await idle();
    await t.waitFor(() => assert.ok(stage === 'filed' ? delivered : blocked));
    assert.ok(JSON.stringify(requests[0].messages).includes(marker));
    const count = events.length;
    const result = await api('memory', { space: 'chat:global', id: 'trail', action: 'forget' }, 'PATCH');
    assert.equal(result.ok, true);
    assert.ok(forgotten);
    release.resolve();
    await post('messages', { text: 'Which diameter?', ...selection });
    await idle();
    assert.equal((await snapshot()).collectionId, cameras.id);
    assert.equal(requests.length, 2);
    assert.ok(!JSON.stringify(requests[1].messages).includes(marker));
    assert.ok(!events.slice(count).some(e => e.type === 'user/message' && JSON.stringify(e.data).includes(marker)));
  });
}

test('restarting during filing delivers the first question once without classifying a later turn', async t => {
  const release = Promise.withResolvers(), ingested = [];
  let filings = 0;
  const { api, post, restart, idle, snapshot } = await host(t, {
    answer: (_, n) => n === 1 ? 'A portrait lens.' : 'Read the novel.',
    async classify(req) {
      if (!req.purpose) return { title: 'Lens', group: { name: 'Cameras' } };
      filings++;
      await release.promise;
      return { name: 'Cameras' };
    },
    memory(op, data) {
      if (op === 'ingest') ingested.push([data.user, data.scope]);
      return op === 'context' ? { dreams: [] } : { ok: true };
    },
  });
  await api('collections', { kind: 'group', name: 'Cameras' });
  await post('messages', { text: 'Choose a lens.', ...selection });
  await idle();
  await t.waitFor(() => assert.equal(filings, 1));
  assert.deepEqual(ingested, []);
  await restart();
  release.resolve();
  assert.match(JSON.stringify(await snapshot()), /A portrait lens/);
  await t.waitFor(() => assert.deepEqual(ingested, [['Choose a lens.', 'unfiled']]));
  await restart();
  await post('messages', { text: 'Recommend a book.', ...selection });
  await idle();
  await t.waitFor(() => assert.equal(ingested.length, 2));
  assert.deepEqual(ingested[1], ['Recommend a book.', 'unfiled']);
  assert.equal(filings, 1);
  assert.equal((await snapshot()).collectionId, null);
});

test('only a completed answer can create a group, and manual unfiling wins while classification is running', async t => {
  const decisions = [], finish = Promise.withResolvers();
  const { id, api, post, snapshot, idle } = await host(t, {
    answer: () => 'Here is the schedule.',
    async classify(req) {
      if (!req.purpose) return { title: 'Schedule' };
      decisions.push(req);
      await finish.promise;
      return { name: 'Travel', description: 'Trips' };
    },
  });
  await post('messages', { text: 'Plan a trip', ...selection });
  await idle();
  await t.waitFor(() => assert.equal(decisions.length, 1));
  assert.deepEqual(await api('collections'), []);
  await api('threads/' + id + '/collection', { collectionId: null }, 'PUT');
  finish.resolve();
  await post('messages', { text: 'Next', ...selection });
  await idle();
  assert.deepEqual(await api('collections'), []);
  assert.equal((await snapshot()).collectionId, null);
  assert.equal(decisions.length, 1);
});

test('stopped answers never file; the first completed answer can still create a new group', async t => {
  const finals = [];
  const { api, post, requests, snapshot, idle } = await host(t, {
    async answer({ signal }, n) { if (n === 1) await once(signal, 'abort'); return 'Done'; },
    async classify(req) {
      if (!req.purpose) return { title: 'Draft', group: { name: 'Premature', description: 'Never create this' } };
      finals.push(req);
      return { name: 'Travel', description: 'Trips' };
    },
  });
  await post('messages', { text: 'Plan a trip', ...selection });
  await t.waitFor(() => assert.equal(requests.length, 1));
  await post('stop');
  await idle();
  assert.equal(finals.length, 0);
  assert.deepEqual(await api('collections'), []);
  await post('messages', { text: 'Try this route', ...selection });
  await idle();
  await t.waitFor(async () => assert.ok((await snapshot()).collectionId));
  const groups = await api('collections');
  assert.deepEqual(groups.map(g => g.name), ['Travel']);
  assert.equal((await snapshot()).collectionId, groups[0].id);
  assert.equal(finals.length, 1);
});

test('a stale group name still refers to its original owner after the answer', async t => {
  const gate = Promise.withResolvers();
  let started = false;
  const { api, post, snapshot, idle } = await host(t, {
    answer: () => 'Plan for the garden.',
    async classify(req) {
      if (!req.purpose) return { title: 'Planning' };
      started = true;
      await gate.promise;
      return { name: 'Garden' };
    },
  });
  const original = await api('collections', { kind: 'group', name: 'Garden' });
  await post('messages', { text: 'Plan plantings', ...selection });
  await idle();
  await t.waitFor(() => assert.ok(started));
  await api('collections/' + original.id, { name: 'Orchard', description: '' }, 'PATCH');
  await api('collections', { kind: 'project', name: 'Garden' });
  gate.resolve();
  await t.waitFor(async () => assert.equal((await snapshot()).collectionId, original.id));
});

test('invalid final filing cannot promote the preview or file a subsequent answer', async t => {
  let filings = 0;
  const { api, post, snapshot, idle } = await host(t, {
    answer: () => 'On the weekend.',
    classify(req) {
      if (!req.purpose) return { title: 'Schedule', group: { name: 'Travel' } };
      filings++;
      return { name: 'Missing', id: 'forged' };
    },
  });
  await api('collections', { kind: 'group', name: 'Travel' });
  for (const text of ['Plan a trip', 'Which dates?']) {
    await post('messages', { text, ...selection });
    await idle();
    assert.equal((await snapshot()).collectionId, null);
  }
  assert.equal(filings, 1);
  assert.equal((await api('collections')).length, 1);
});

test('scheduled targets must exist and match the destination type on create and edit', async t => {
  const { id, api, restart, requests } = await host(t, () => 'Unexpected run');
  const group = await api('collections', { kind: 'group', name: 'Field notes' });
  const create = target => api('tasks', { name: 'Briefing', prompt: 'Review the notes', target,
    schedule: { frequency: 'once', date: '2099-01-01', time: '10:00', timeZone: 'UTC' } });
  const wrongKind = { kind: 'new_chat', title: 'Briefing', organization: 'project', collection_id: group.id };
  const thread = { kind: 'thread', thread_id: id };
  await assert.rejects(create({ ...thread, thread_id: randomUUID() }), /tasks: 404.*no longer exists/);
  await assert.rejects(create(wrongKind), /tasks: 400.*new chat in a project/);
  assert.deepEqual(await api('tasks'), []);

  const saved = await create(thread);
  assert.deepEqual(saved.target, { kind: 'thread', threadId: id });
  const path = 'tasks/' + saved.id;
  const edit = target => api(path, { target }, 'PATCH');
  await assert.rejects(edit(wrongKind), /: 400.*new chat in a project/);
  await api('threads/' + id, undefined, 'DELETE');
  await assert.rejects(edit(thread), /: 404.*no longer exists/);
  assert.deepEqual(await api('tasks'), [saved]);
  await restart();
  assert.deepEqual(await api('tasks'), [saved]);

  const moved = await edit({ ...wrongKind, organization: 'group' });
  assert.deepEqual(moved.target, { kind: 'new_chat', title: 'Briefing', organization: 'group', collectionId: group.id });
  await restart();
  assert.deepEqual(await api(path), moved);
  assert.equal(requests.length, 0);
});

test('a scheduled turn in a resumed chat keeps the chosen model but cannot ask questions or manage tasks', async t => {
  const attempts = [
    ['ask_user_question', { questions: [{ id: 'choice', question: 'Which one?' }] }],
    ['list_scheduled_tasks', {}],
    ['create_scheduled_task', { name: 'Extra', prompt: 'Check again', target: { kind: 'new_chat', title: 'Extra', organization: 'none' },
      schedule: { frequency: 'daily', timeZone: 'UTC', time: '12:00' } }],
  ];
  const { id, requests, events, api, post, idle, restart } = await host(t, (_, n) => n === 2 ? attempts : undefined);
  await post('messages', { text: 'Remember this topic', ...selection });
  await idle();
  await restart({
    id: randomUUID(), target: { kind: 'thread', threadId: id }, name: 'Review', prompt: 'Review this topic',
    schedule: { frequency: 'once', date: '2020-01-01', timeZone: 'UTC', time: '00:00' },
    enabled: true, nextRunAt: Date.parse('2020-01-01T00:00Z'), runs: [],
  });
  await t.waitFor(async () => assert.equal((await api('tasks'))[0].runs[0]?.status, 'completed'));
  assert.equal((await api('tasks')).length, 1);
  await post('messages', { text: 'Continue' });
  await idle();
  assert.equal(requests.length, 4);
  const interactive = ['ask_user_question', 'list_scheduled_tasks', 'view_scheduled_task', 'create_scheduled_task',
    'edit_scheduled_task', 'delete_scheduled_task'];
  for (const [i, request] of requests.entries()) {
    assert.equal(request.sessionId, requests[0].sessionId);
    assert.deepEqual({ model: request.provider + ':' + request.model, reasoningEffort: request.reasoningEffort }, selection);
    const names = request.tools.map(tool => tool.name);
    assert.ok(names.includes('calculate'));
    for (const name of interactive) assert.equal(names.includes(name), i === 0 || i === 3, `${name} on request ${i}`);
  }
  const results = events.filter(event => event.type === 'tool/result').map(event => event.data.message);
  assert.deepEqual(results.map(result => [result.name, result.isError]), attempts.map(([name]) => [name, true]));
  for (const result of results) assert.match(result.content[0].text, /unavailable/);
});

test('stopping before a promoted message enters the log delivers the queued message exactly once', async t => {
  const { requests, events, post, snapshot, idle, restart } = await host(t, async ({ signal }, n) => {
    if (n === 1) await once(signal, 'abort');
  });
  await post('messages', { text: 'Wait here' });
  await t.waitFor(() => assert.equal(requests.length, 1));
  const text = 'Please use the updated dates';
  await post('messages', { text });
  const [{ id }] = (await snapshot()).queued;
  await post(`queue/${id}/send`);
  assert.deepEqual((await snapshot()).steering.map(item => item.id), [id]);
  const admitted = () => events.filter(event => event.type === 'user/message' && event.data.id === id);
  assert.equal(admitted().length, 0);
  await post('stop');
  await idle();
  assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['aborted', 'completed']);
  assert.equal(admitted().length, 1);
  await restart();
  await idle();
  const { queued, steering, rows } = await snapshot();
  assert.deepEqual([...queued, ...steering], []);
  assert.deepEqual(rows.filter(row => row.role === 'user').map(row => row.text), ['Wait here', text]);
  assert.equal(requests.length, 2);
});

test('Chat delivers one full answer, reuses its stored summary at pressure and restores it without altering the transcript', async t => {
  const tail = '这是一段正式的报告内容。'.repeat(90);
  const { post, snapshot, idle, restart, requests, events } = await host(t, (_, n) => {
    if (n === 1) return ['First', 'Second'].map(markdown => ['publish_answer_part', { markdown }]);
    if (n === 2) return tail;
    if (n === 3) return ' more'.repeat(100_000);
  });
  await post('messages', { text: 'Publish in sections' });
  await idle();
  assert.deepEqual(events.filter(e => e.type === 'tool/result').map(e => e.data.message.isError), [false, false]);
  const answer = 'First\n\nSecond\n\n' + tail;
  assert.equal((await snapshot()).rows.find(row => row.role === 'assistant').text, answer);
  await t.waitFor(() => assert.ok(events.some(event => event.type === 'chat/answer-summary')));
  await post('messages', { text: 'More' });
  await idle();
  await post('messages', { text: 'Continue' });
  await idle();
  const before = requests.at(-1).messages;
  assert.equal(before.find(m => m.role === 'assistant').content[0].text, 'Verified report summary.');
  assert.equal(before.filter(m => m.id === 'chat-summary-boundary').length, 1);
  assert.equal(before.filter(m => m.id === 'chat-work-boundary').length, 1);
  assert.ok(!before.some(m => m.role === 'tool'));
  await restart();
  await post('messages', { text: 'After restart' });
  await idle();
  assert.equal(requests.at(-1).messages.find(m => m.role === 'assistant').content[0].text, 'Verified report summary.');
  assert.equal((await snapshot()).rows.find(row => row.role === 'assistant').text, answer);
  assert.equal(requests.length, 5);
});

test('document groups preserve a pinned mid-edit attachment through Chat edits, restore and restart', async t => {
  let current, path;
  const { api, post, idle, events, snapshot, restart } = await host(t, async (_, n) => {
    if (n === 1) return 'Pinned.';
    const edit = (text, final = false) => ['artifact_edit', { description: 'Revise the report',
      id: current.id, base_revision_id: current.revisionId, text, create_revision: final }];
    if (n === 2) return Array.from({length: 10}, (_, i) => edit('step ' + i));
    if (n === 4) return [edit(current.markdown, true)];
    if (n === 6) return [edit('explicit', true)];
    if (n === 7) {
      current = await api(path);
      return [edit('after explicit')];
    }
  });
  const editor = { editSessionId: randomUUID(), saveKind: 'auto' };
  const creation = { ...editor, title: 'Document', markdown: 'start', operationId: randomUUID() };
  const doc = await api('artifacts', creation);
  path = 'artifacts/' + doc.id;
  const save = body => api(path, body, 'PATCH');
  const patch = { ...editor, operationId: randomUUID(), baseRevisionId: doc.revisionId, markdown: 'middle' };
  const middle = await save(patch);
  await post('messages', { text: 'Keep this version', artifacts: [{ kind: 'document', id: doc.id }] });
  await idle();
  current = await save({ ...patch, operationId: randomUUID(), baseRevisionId: middle.revisionId, markdown: 'end' });
  assert.equal(current.versionId, doc.versionId);
  const groups = () => api(path + '/revisions').then(result => result.items);
  assert.deepEqual((await groups()).map(v => [v.revisionId, v.saveCount]), [[current.revisionId, 3]]);
  await post('messages', { text: 'Edit ten times' });
  await idle();
  const staged = events.filter(e => e.type === 'tool/result').map(e => e.data.message);
  assert.equal(staged.length, 10, JSON.stringify(events.map(e => e.type)));
  assert.deepEqual(staged.filter(m => m.isError).map(m => m.content), []);
  await t.waitFor(() => assert.equal(events.filter(e => e.type === 'fairy/artifact-saved').length, 1));
  current = await api(path);
  assert.equal(current.markdown, 'step 9');
  await post('messages', { text: 'No change' });
  await idle();
  const result = events.filter(e => e.type === 'tool/result').at(-1).data;
  assert.equal(result.message.isError, false);
  assert.equal(JSON.parse(result.message.content[0].text).changed, false);
  assert.ok(!result.meta);
  assert.equal((await groups()).length, 2);
  await post('messages', { text: 'Save explicitly then continue' });
  await idle();
  await t.waitFor(() => assert.equal(events.filter(e => e.type === 'fairy/artifact-saved').length, 2));
  assert.ok(events.filter(e => e.type === 'tool/result').every(e => !e.data.message.isError));
  const versions = await groups();
  assert.deepEqual(versions.map(v => [v.createdBy, v.saveCount]), [['chat',1], ['chat',1], ['chat',1], ['user',3]]);
  assert.equal((await api(path + '?revisionId=' + versions[1].revisionId)).markdown, 'explicit');
  const saves = await api(path + '/revisions?versionId=' + doc.versionId);
  assert.deepEqual(saves.items.map(item => item.revisionId), [versions.at(-1).revisionId, middle.revisionId, doc.revisionId]);
  const restored = await api(path + '/restore', { baseRevisionId: versions[0].revisionId, revisionId: middle.revisionId, operationId: randomUUID() });
  assert.notEqual(restored.versionId, middle.versionId);
  assert.equal(restored.markdown, middle.markdown);
  await restart();
  assert.equal((await groups())[0].restoredFrom, middle.revisionId);
  assert.equal((await api('artifacts', creation)).id, doc.id);
  assert.equal((await save(patch)).replayed, true);
  assert.equal((await api(path)).revisionId, restored.revisionId);
  const pinned = (await snapshot()).rows.find(r => r.role === 'user').artifacts[0];
  assert.equal(pinned.revisionId, middle.revisionId);
  assert.equal((await api(path + '?revisionId=' + pinned.revisionId)).markdown, 'middle');
});

test('stopping a turn settles only accepted edits and never retries a conflicted proposal', async t => {
  let current;
  const { api, post, idle, events, requests } = await host(t, async ({ signal }, n) => {
    const edit = text => ['artifact_edit', { description: 'Edit report', id: current.id, base_revision_id: current.revisionId, text }];
    if (n === 1 || n === 3) return [edit('pending')];
    if (n === 2 || n === 4) await once(signal, 'abort');
  });
  current = await api('artifacts', { title: 'Stop', markdown: 'first', editSessionId: randomUUID(), operationId: randomUUID() });
  const path = 'artifacts/' + current.id;
  await post('messages', { text: 'Stage' });
  await t.waitFor(() => assert.equal(requests.length, 2));
  await post('stop');
  await idle();
  await t.waitFor(() => assert.equal(events.filter(e => e.type === 'fairy/artifact-saved').length, 1));
  assert.equal((await api(path)).markdown, 'pending');
  current = await api(path, { baseRevisionId: (await api(path)).revisionId, markdown: 'second', editSessionId: randomUUID(), operationId: randomUUID() }, 'PATCH');
  await post('messages', { text: 'Stage again' });
  await t.waitFor(() => assert.equal(requests.length, 4));
  const manual = await api(path, { baseRevisionId: current.revisionId, markdown: 'manual', editSessionId: randomUUID(), operationId: randomUUID() }, 'PATCH');
  await post('stop');
  await idle();
  await t.waitFor(() => assert.equal(events.filter(e => e.type === 'fairy/artifact-unsaved').length, 1));
  assert.equal(events.filter(e => e.type === 'fairy/artifact-saved').length, 1);
  assert.equal((await api(path)).revisionId, manual.revisionId);
  assert.equal((await api(path + '/revisions')).items.length, 4);
});
