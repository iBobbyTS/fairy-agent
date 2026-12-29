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
  id, model: id, provider, defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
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
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected outbound request'); });
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
    assert.equal(outbound.mock.callCount(), 0);
  });
  process.env = { PATH: previous.PATH, CHAT_HTTP_PORT: String(port), CHAT_MODEL_PROJECTION: join(home, 'projection.json') };
  await writeFile(process.env.CHAT_MODEL_PROJECTION, JSON.stringify({
    revision: 'synthetic', providers: { [provider]: {} }, catalog: { defaultModel: models[0].id, models },
  }));
  const { startChat } = await import('../dist/host/main.mjs');
  const requests = [], events = [];
  function setup(ctx) {
    ctx.on('session/event', (_, event) => events.push(event));
    ctx.llm.registerAdapter([provider], {
      async *stream(request) {
        if (request.purpose === 'agent-loop') {
          requests.push(request);
          const calls = await respond(request, requests.length);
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
  return { id, requests, events, api, post, snapshot, idle, restart };
}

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
    enabled: true, pending: false, nextRunAt: Date.parse('2020-01-01T00:00Z'), runs: [],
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
    assert.deepEqual({ model: request.model, reasoningEffort: request.reasoningEffort }, selection);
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
