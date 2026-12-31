import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { createPeers, HttpError } from '../src/interop.mjs';
import { createHttpHandler } from '../src/http.mjs';
import { createAmbient } from '../src/service.mjs';
import { buildRunInstruction, createAmbientDriver } from '../src/driver.mjs';
import { createStore, dreamQueue } from '../src/store.mjs';

const timeStart = Date.parse('2026-12-02T09:00Z');
function fixture(driver, events = [], peers = { code() {}, chat() {} },
  sources = [{id: 'outlook-main:mail', kind: 'mail', provider: 'outlook', readEnabled: true, allowAutoReply: false}], logger = { warn() {} }, extra = {}) {
  let current = timeStart;
  const store = createStore(':memory:');
  const calls = [];
  const service = createAmbient({
    store, driver, now: () => current, logger, ...extra,
    async connector(path, body) {
      calls.push({ path, body });
      if (path === '/internal/v1/sources') return {sources};
      if (path.startsWith('/internal/v1/events?')) {
        const cursor = Number(path.split('=')[1]);
        const selected = events.filter(event => event.cursor > cursor);
        return {events: selected, cursor: selected.at(-1)?.cursor ?? cursor};
      }
      return {result: 'ok'};
    },
    peers,
  });
  return { service, store, calls, advance(ms) { current += ms; }, async close() { await service.stop(); store.close(); } };
}

// Call the real HTTP handler with a request stream and response sink, including its auth and error mapping.
function httpCall(service, token = 'fairy-test-token-0123456789abcdef') {
  const handler = createHttpHandler(service, { token, logger: { warn() {} } });
  return async (method, url, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { authorization: 'Bearer ' + token } });
    const res = { statusCode: 200, setHeader() {}, end(value) { this.body = value; } };
    await handler(req, res);
    return [res.statusCode, JSON.parse(res.body)];
  };
}

// A small in-memory attachment store with the surface of ctx.attachments that Ambient uses, for the service tests.
function attachmentStore(limits = {}) {
  let serial = 0;
  const files = [];
  const images = [];
  return {
    files, images,
    imageLimits: { maxImageBytes: 50 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 * 1024, ...limits },
    async saveFileStream({ name, data }) {
      const chunks = [];
      for await (const chunk of data) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, '0'), name, bytes: bytes.length };
      files.push({ ref, bytes });
      return ref;
    },
    readFileStream(ref) {
      const found = files.find(item => item.ref === ref);
      return (async function* () { if (!found) throw new Error('No attachment.'); yield found.bytes; })();
    },
    async saveImage({ mediaType, data, name }) {
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, 'x'), mediaType,
        bytes: data.length, width: 1, height: 1, name };
      images.push({ ref, data: Buffer.from(data) });
      return ref;
    },
    isAttachmentError() { return false; },
  };
}

function chatInputOf(bytes) {
  return async (_revisionId, _signal) => new Response(Buffer.from(bytes), { status: 200,
    headers: { 'content-length': String(Buffer.byteLength(bytes)) } });
}

test('standing instructions are scoped to one Assistant and can be edited or cleared', async t => {
  const seen = [];
  const testRun = fixture({async run({assistant, instruction}) {
    seen.push([assistant.id, assistant.instruction, instruction]);
    return 'Done';
  }});
  t.after(() => testRun.close());
  const {service} = testRun;
  const work = service.createAssistant({name: 'Work', instruction: '  Use project names.\nReply in Chinese.  '});
  const school = service.createAssistant({name: 'School'});
  assert.equal(service.editAssistant(work.id, {name: 'Projects'}).instruction, 'Use project names.\nReply in Chinese.');
  assert.equal(service.editAssistant(school.id, {instruction: 'Cite the syllabus.'}).name, 'School');
  service.enqueueUser(work.id, {text: 'Summarize'});
  service.enqueueUser(school.id, {text: 'Summarize'});
  await setImmediate();
  assert.deepEqual(new Map(seen.map(([id, standing, task]) => [id, [standing, task]])), new Map([
    [work.id, ['Use project names.\nReply in Chinese.', 'Summarize']],
    [school.id, ['Cite the syllabus.', 'Summarize']],
  ]));
  assert.equal(service.editAssistant(work.id, {instruction: ''}).instruction, '');
  assert.throws(() => service.editAssistant(work.id, {instruction: null}), {status: 400});
});

test('assistant presets persist separately from human instructions and never enable child writes', async t => {
  const f = fixture({}); t.after(() => f.close());
  const owner = f.service.createAssistant({name: 'Build', instruction: 'Use my laptop.'});
  assert.equal(owner.preset, 'personal');
  const manager = f.service.editAssistant(owner.id, {preset: 'code_manager'});
  assert.equal(f.service.editAssistant(owner.id, {name: 'Projects'}).preset, 'code_manager');
  assert.throws(() => f.service.editAssistant(owner.id, {preset: 'admin'}), {status: 400});
  const prompt = (assistant, kind = 'message') => buildRunInstruction({ assistant, run: {kind}, instruction: 'Review' });
  assert.match(prompt(owner), /Personal assistant:/);
  assert.match(prompt(manager), /independent projects/);
  assert.match(prompt(manager), /Within one project.*disjoint write scopes/);
  assert.match(prompt(manager), /Use my laptop/);
  assert.doesNotMatch(prompt(manager, 'subagent'), /Code manager:/);
});

test('Ambient creates an editable document once per call and shows its saved revision', async t => {
  const sent = [];
  const f = fixture({async run(turn) {
    for (let i = 0; i < 2; i++) await turn.artifactAction('create', { title: 'Plan', markdown: 'Body', operationId: 'fake' }, turn.signal, 'same');
    return 'Done';
  }}, [], {async chat(path, request) {
    if (path !== '/internal/v1/artifacts') return;
    sent.push(request);
    return {id:'doc', kind:'document', revisionId:'rev', versionId:'rev', title:'Plan', replayed:sent.length > 1};
  }});
  t.after(() => f.close());
  const owner = f.service.createAssistant({name:'Writer'});
  f.service.enqueueUser(owner.id, {text: 'Write'});
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.deepEqual(sent[0], sent[1]);
  assert.match(sent[0].operationId, /^[a-f0-9]{64}$/);
  assert.equal(sent[0].source.assistantId, owner.id);
  assert.deepEqual(f.service.messages(owner.id).flatMap(m => m.artifacts ?? []).map(c => c.revisionId), ['rev']);
});

test('Ambient searches the shared catalog and shows the card of a document it edited', async t => {
  const calls = [];
  const delivered = { id: 'document-1', kind: 'document', title: 'Report', revisionId: 'revision-3' };
  const first = { ...delivered, revisionId: 'revision-2', versionId: 'group-1', changed: true };
  const receipts = [first, { ...first, ...delivered }, { ...first, replayed: true }];
  const edit = { id: 'document-1', old_string: 'the source', new_string: 'the sources', baseRevisionId: 'revision-1' };
  let runId;
  const fixtureRun = fixture({
    async run(turn) {
      const result = await turn.artifactAction('search', { query: 'project file', content: true }, turn.signal);
      assert.deepEqual(result.items, [{ title: 'project file.pdf', kind: 'file' }]);
      runId = turn.run.id;
      await turn.artifactAction('edit', { ...edit, editSessionId: 'fake', operationId: 'fake' }, turn.signal, 'first');
      await turn.artifactAction('edit', { id: edit.id, text: 'revised', baseRevisionId: 'revision-2' }, turn.signal, 'second');
      await turn.artifactAction('edit', edit, turn.signal, 'first');
      return 'Report is ready.';
    },
  }, [], {
    async chat(path, request) {
      if (path === '/internal/v1/personalization') return;
      calls.push([path, request]);
      return request.action === 'search' ? { search_type: 'exact_text', items: [{ title: 'project file.pdf', kind: 'file' }] } : receipts.shift();
    },
  });
  t.after(() => fixtureRun.close());
  const assistant = fixtureRun.service.createAssistant({ name: 'Work' });
  fixtureRun.service.enqueueUser(assistant.id, { text: 'Write a report' });
  await setImmediate();
  const [search, initial, next, replay] = calls;
  assert.deepEqual(search, ['/internal/v1/artifacts', { action: 'search', query: 'project file', content: true }]);
  assert.ok(runId);
  assert.match(initial[1].operationId, /^[a-f0-9]{64}$/);
  assert.deepEqual(initial, ['/internal/v1/artifacts', { ...edit, action: 'edit', editSessionId: runId, operationId: initial[1].operationId }]);
  assert.equal(next[1].editSessionId, runId);
  assert.notEqual(next[1].operationId, initial[1].operationId);
  assert.deepEqual(replay, initial);
  assert.deepEqual(fixtureRun.service.messages(assistant.id).flatMap(message => message.artifacts ?? []), [delivered]);
});

test('separate runs using the same edit call ID never share identities or announce old saves', async t => {
  const requests = [];
  const f = fixture({ async run(turn) {
    await turn.artifactAction('edit', { id: 'doc', text: 'same', baseRevisionId: 'base' }, turn.signal, 'call-1');
    return 'No new save.';
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    requests.push(request);
    return { id: 'doc', kind: 'document', title: 'Report', revisionId: 'existing', versionId: 'group',
      ...(requests.length === 1 ? { changed: false } : { changed: true, replayed: true }) };
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(owner.id, { text: 'Revise' });
  await setImmediate();
  f.service.enqueueUser(owner.id, { text: 'Revise again' });
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].editSessionId, requests[1].editSessionId);
  assert.notEqual(requests[0].operationId, requests[1].operationId);
  assert.equal(f.service.messages(owner.id).some(message => message.artifacts), false);
});

test('an uncertain edit needs a fresh read before another write and never posts an unconfirmed card', async t => {
  const calls = [];
  const fields = { id: 'doc', text: 'new', baseRevisionId: 'old' };
  const doc = { id: 'doc', kind: 'document', title: 'Report', revisionId: 'latest', versionId: 'group' };
  const errors = [];
  const f = fixture({ async run(turn) {
    const edit = callId => turn.artifactAction('edit', fields, turn.signal, callId).catch(error => errors.push(error.message));
    await edit();
    await edit('timeout');
    await turn.artifactAction('read', { id: fields.id, revisionId: 'old' }, turn.signal);
    await edit('blind');
    await turn.artifactAction('read', { id: fields.id }, turn.signal);
    await edit('incomplete');
    return 'Could not confirm the edit.';
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    calls.push(request.action);
    if (calls.length === 1) throw new Error('timeout');
    return doc;
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(owner.id, { text: 'Revise' });
  await setImmediate();
  assert.deepEqual(calls, ['edit', 'read', 'read', 'edit']);
  assert.equal(errors.length, 4);
  assert.match(errors[0], /call ID/);
  for (const message of errors.slice(1)) assert.match(message, /unknown.*artifact_read/);
  assert.equal(f.service.messages(owner.id).some(message => message.artifacts), false);
});

test('old mail is skipped; ask goes to the main Assistant, which may ask or stay silent', async t => {
  const seen = [];
  const fixtureRun = fixture({
    async classify({ assistant }) {
      return { decision: assistant.name === 'School' ? 'must' : 'ask', summary: 'Unclear' };
    },
    async run(turn) {
      if (turn.classification?.decision === 'ask') {
        if (turn.assistant.name === 'Work') turn.ask({ question: 'Work rule or ignore?' }, 'choice');
        return 'Reviewed';
      }
      seen.push([turn.assistant.name, turn.run.event?.id, turn.instruction]);
      return 'background only';
    },
  }, [
    {cursor: 1, id: 'old', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T08:59Z'},
    {cursor: 2, id: 'new', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z'},
  ]);
  t.after(() => fixtureRun.close());
  const { service } = fixtureRun;
  const work = service.createAssistant({name: 'Work'});
  const school = service.createAssistant({name: 'School'});
  const rule = {type: 'connector', sourceId: 'outlook-main:mail', mustWhen: 'Needs a response', mustTask: 'Summarize'};
  const workRule = await service.createRule(work.id, rule);
  await assert.rejects(service.createRule(work.id, rule), error => error.status === 409);
  await service.createRule(school.id, rule);
  const silent = service.createAssistant({ name: 'Silent' });
  await service.createRule(silent.id, rule);
  fixtureRun.advance(120_000);
  await service.syncEvents();
  await setImmediate();
  assert.deepEqual(seen, [['School', 'new', 'Summarize']]);
  assert.equal(service.messages(school.id).length, 0);
  const question = service.messages(work.id)[0];
  assert.equal(service.assistants().find(item => item.id === school.id).lastMessageAt, null);
  assert.equal(service.assistants().find(item => item.id === work.id).lastMessageAt, question.createdAt);
  assert.equal(question.kind, 'question');
  assert.equal(question.needsReply, true);
  service.enqueueUser(work.id, {text: 'Continue with Work', replyTo: question.id});
  await setImmediate();
  assert.deepEqual(seen[1], ['Work', undefined, 'Continue with Work']);
  assert.deepEqual(service.messages(silent.id), []);
  assert.equal(service.runs(work.id, workRule.id)[0].status, 'completed');
  assert.equal(service.messages(work.id)[0].needsReply, false);
  fixtureRun.advance(30_000);
  await service.syncEvents();
  assert.equal(seen.length, 2);
});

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
test('Google messages trigger the matching Assistant with provider-bound actions', async t => {
  const providers = [
    { id: 'google-mail:mail', provider: 'gmail', readEnabled: true, kind: 'mail', draftEnabled: false, allowAutoReply: false },
    { id: 'google-chat:chat', provider: 'google-chat', readEnabled: true, kind: 'chat' },
  ];
  const events = providers.map((source, index) => ({
    id: 'event-' + index, cursor: index + 1, sourceId: source.id,
    ...(source.kind === 'chat' ? { eventType: 'chat.message.created', resourceId: 'spaces/x/messages/1',
      data: { conversationId: 'spaces/x', messageId: 'spaces/x/messages/1' } } : { resourceId: 'message-0' }),
    occurredAt: '2026-12-02T09:01Z',
  }));
  const seen = [];
  const run = fixture({
    async classify() { return { decision: 'must' }; },
    async run(turn) {
      const provider = turn.source.provider;
      const action = provider === 'gmail' ? 'read_mails' : 'read_chat_messages';
      assert.throws(() => turn.sourceAction(action, {}, undefined), { status: 403 });
      const route = provider === 'gmail' ? 'mail' : 'google-chat';
      if (provider === 'gmail') {
        assert.throws(() => turn.sourceAction('create_mail_draft', { mode: 'reply' }, null, null, null, null, route), { status: 403 });
      }
      await turn.sourceAction(action, {}, undefined, undefined, undefined, undefined, route);
      seen.push([provider, turn.run.event.resourceId]);
      return 'Handled';
    },
  }, events, undefined, providers);
  t.after(() => run.close());
  for (const source of providers) {
    const assistant = run.service.createAssistant({ name: source.provider });
    await run.service.createRule(assistant.id, { type: 'connector', sourceId: source.id, ...(source.kind === 'chat' && { chatScope: { mode: 'all' } }), mustWhen: 'Any new message', mustTask: 'Read it' });
  }
  run.advance(120_000);
  await run.service.syncEvents();
  await setImmediate();
  assert.deepEqual(seen.sort(), [['gmail', 'message-0'], ['google-chat', 'spaces/x/messages/1']]);
  assert.deepEqual(run.calls.filter(item => item.body?.requestId).map(item => item.body.action).sort(),
    ['read_chat_messages', 'read_mails']);
});

test('shared mail tools use the trigger mailbox and respect the Ambient read permission', async t => {
  const actions = [
    ['list_recent_mail', { limit: 5 }, undefined],
    ['search_mail', { query: 'invoice' }, undefined],
    ['read_mails', {}, 'message'],
    ['read_mail_thread', { thread_id: 'thread' }, undefined],
    ['read_mail_attachment', { attachment_id: 'file' }, 'message'],
    ['read_mails', { message_ids: ['one', 'two'] }, undefined],
  ];
  const gmail = { id: 'gmail:mail', kind: 'mail', provider: 'gmail', readEnabled: true };
  const outlook = { id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true };
  const f = fixture({
    async classify() { return { decision: 'must' }; },
    async run(turn) {
      for (const [action, input] of actions) {
        const read = sourceId => turn.sourceAction(action, structuredClone(input), null, undefined, sourceId, undefined, 'mail');
        await assert.rejects(async () => read(outlook.id), { status: 403 });
        await read();
      }
    },
  }, [{ cursor: 1, id: 'event', eventType: 'mail.received', resourceId: 'message', data: { id: 'message' },
    sourceId: gmail.id, occurredAt: '2026-12-02T09:01Z' }], undefined, [gmail, outlook]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Mail assistant' });
  const rule = await f.service.createRule(assistant.id, { type: 'connector', sourceId: gmail.id, mustWhen: 'An email arrived', mustTask: 'Read mail' });
  f.advance(120_000);
  await f.service.syncEvents();
  await setImmediate();
  // Exclude the classifier's context lookup; tool calls carry their own request IDs.
  const calls = f.calls.filter(call => call.path === '/internal/v1/actions' && call.body.requestId);
  assert.deepEqual(calls.map(({ body: { requestId, ...body } }) => body),
    actions.map(([action, input, resourceId]) => ({ action, input, resourceId, sourceId: gmail.id, eventId: 'event' })));
  assert.equal(f.service.runs(assistant.id, rule.id)[0].status, 'completed');
});

test('Ambient saves and edits drafts without mail read access, and sends mail only when the account setting allows it', async t => {
  const source = { id: 'gmail:mail', kind: 'mail', provider: 'gmail', readEnabled: false, draftEnabled: true, allowAutoReply: true };
  let completed = false;
  const f = fixture({ async run(turn) {
    const act = (action, fields, target, callId) => turn.sourceAction(action, fields, null, target, undefined, callId, 'mail');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'first');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'second');
    await act('update_mail_draft', { text: 'Updated' }, 'draft-id', 'edit');
    // Sending is one permission with the range of Chat: a saved draft, a new message, a reply, or a forward.
    await act('send_mail_draft', {}, 'draft-id', 'send');
    await act('send_mail', { mode: 'forward', to: ['team@example.test'] }, 'mail-id', 'forward');
    await act('send_mail', { mode: 'new', to: ['a@example.test'], text: 'Hello' }, undefined, 'new');
    // Reading the mailbox stays a permission of its own.
    await assert.rejects(async () => act('read_mails', {}, 'mail-id', 'read'), { status: 403 });
    completed = true;
  } }, [], undefined, [source]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Draft assistant' });
  f.service.enqueueUser(assistant.id, { text: 'Prepare and send the mail I described' });
  await setImmediate();
  assert.equal(completed, true);
  const writes = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body);
  assert.deepEqual(writes.map(call => [call.action, call.resourceId]), [
    ['create_mail_draft', undefined], ['create_mail_draft', undefined], ['update_mail_draft', 'draft-id'],
    ['send_mail_draft', 'draft-id'], ['send_mail', 'mail-id'], ['send_mail', undefined],
  ]);
  assert.notEqual(writes[0].requestId, writes[1].requestId);
  assert.equal(writes[4].input.mode, 'forward');
  // Drafts stay independent: with sending switched off, the same drafts can still be saved but nothing is sent.
  let refused = false;
  const g = fixture({ async run(turn) {
    const act = (action, fields, target, callId) => turn.sourceAction(action, fields, null, target, undefined, callId, 'mail');
    await act('create_mail_draft', { mode: 'new' }, undefined, 'first');
    await assert.rejects(async () => act('send_mail_draft', {}, 'draft-id', 'send'), { status: 403 });
    await assert.rejects(async () => act('send_mail', { mode: 'new', to: ['a@example.test'], text: 'Hello' }, undefined, 'new'), { status: 403 });
    refused = true;
  } }, [], undefined, [{ ...source, allowAutoReply: false }]);
  t.after(() => g.close());
  g.service.enqueueUser(g.service.createAssistant({ name: 'Drafts only' }).id, { text: 'Prepare and send' });
  await setImmediate();
  assert.equal(refused, true);
  assert.deepEqual(g.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body.action), ['create_mail_draft']);
});

test('Google Chat trigger filters by conversation before classification and forwards the exact message ID', async t => {
  const chat = { id: 'google:chat', kind: 'chat', provider: 'google-chat', readEnabled: true };
  const mail = { id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true };
  const events = [
    ['spaces/channel', 'SPACE'], ['spaces/group', 'GROUP_CHAT'],
    ['spaces/dm1', 'DIRECT_MESSAGE'], ['spaces/dm2', 'DIRECT_MESSAGE'],
  ].map(([conversationId, spaceType], index) => ({ id: 'chat-' + index, cursor: index + 1, sourceId: chat.id,
    eventType: 'chat.message.created', occurredAt: '2026-12-02T09:01Z', resourceId: conversationId + '/messages/msg',
    data: { messageId: conversationId + '/messages/msg', conversationId, spaceType } }));
  events.push({ ...events[2], cursor: 5, id: 'missing-current-fields', data: { space: 'spaces/dm1', id: events[2].resourceId } });
  const classified = [];
  const f = fixture({
    async classify({ assistant, run }) { classified.push([assistant.name, run.event.id]); return { decision: 'must' }; },
    async run(turn) {
      await turn.sourceAction('read_chat_messages', {}, null, undefined, undefined, undefined, 'google-chat');
      await turn.sourceAction('search_chat_messages', { query: 'ship ' + turn.assistant.name }, null, undefined, undefined, undefined, 'google-chat');
      return 'ok';
    },
  }, events, undefined, [chat, mail]);
  t.after(() => f.close());
  const add = async (name, scope) => {
    const owner = f.service.createAssistant({ name });
    return [owner, await f.service.createRule(owner.id, { type: 'connector', sourceId: chat.id,
      chatScope: scope, mustWhen: 'Any match', mustTask: 'Read' })];
  };
  const [selected, selection] = await add('selected', { mode: 'selected', conversationIds: ['spaces/dm1', 'spaces/dm1'] });
  assert.deepEqual(selection.chatScope.conversationIds, ['spaces/dm1']);
  await add('direct', { mode: 'direct' });
  await add('all', { mode: 'all' });
  await assert.rejects(add('missing scope'), { status: 400 });
  const [invalid, persisted] = await add('invalid', { mode: 'all' });
  delete persisted.chatScope;
  f.store.put('rule', persisted, invalid.id);
  const same = await f.service.editRule(selected.id, selection.id, { name: 'Updated' });
  assert.deepEqual(same.chatScope, selection.chatScope);
  await assert.rejects(f.service.editRule(selected.id, selection.id, { chatScope: null }), { status: 400 });
  const mailbox = await f.service.createRule(selected.id, { type: 'connector', sourceId: mail.id });
  await assert.rejects(f.service.editRule(selected.id, mailbox.id, { sourceId: chat.id }), { status: 400 });
  await assert.rejects(f.service.createRule(selected.id, { type: 'connector', sourceId: mail.id, chatScope: { mode: 'direct' } }), { status: 400 });
  await assert.rejects(f.service.editRule(selected.id, selection.id, { chatScope: { mode: 'selected', conversationIds: [] } }), { status: 400 });
  await f.service.conversations(chat.id, 'next');
  await assert.rejects(f.service.conversations(mail.id), { status: 404 });
  f.advance(120_000);
  for (let i = 0; i < events.length; i++) {
    await f.service.syncEvents();
    await setImmediate();
  }
  const expected = [['all', 'chat-0'], ['all', 'chat-1'], ['all', 'chat-2'], ['all', 'chat-3'],
    ['direct', 'chat-2'], ['direct', 'chat-3'], ['selected', 'chat-2']];
  // Different assistants can run concurrently; each still processes its events in order.
  assert.deepEqual(classified.sort(([a], [b]) => a.localeCompare(b)), expected);
  const actions = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => call.body);
  const reads = actions.filter(body => body.action === 'read_chat_messages');
  const searches = actions.filter(body => body.action === 'search_chat_messages');
  assert.equal(reads.length, expected.length);
  assert.equal(searches.length, expected.length);
  for (const event of events) {
    const owners = expected.filter(([, id]) => id === event.id).map(([name]) => name);
    const messages = reads.filter(body => body.eventId === event.id);
    assert.deepEqual(messages.map(body => [body.sourceId, body.resourceId]), owners.map(() => [chat.id, event.resourceId]));
    const queries = searches.filter(body => body.eventId === event.id).sort((a, b) => a.input.query.localeCompare(b.input.query));
    assert.deepEqual(queries.map(body => [body.sourceId, body.resourceId, body.input]),
      owners.sort().map(name => [chat.id, undefined, { query: 'ship ' + name }]));
  }
  assert.deepEqual(f.store.all('run').map(run => run.status), expected.map(() => 'completed'));
});

// Tool tests select a model through the environment instead of the model projection.
function testModel(t) {
  const saved = [['AMBIENT_MODEL_PROJECTION', process.env.AMBIENT_MODEL_PROJECTION],
    ['AMBIENT_MODEL_PROVIDER', process.env.AMBIENT_MODEL_PROVIDER], ['AMBIENT_MODEL', process.env.AMBIENT_MODEL]];
  delete process.env.AMBIENT_MODEL_PROJECTION;
  process.env.AMBIENT_MODEL_PROVIDER = 'test';
  process.env.AMBIENT_MODEL = 'test-model';
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

function artifactDriver(script, llm = {}, extra = {}) {
  const registered = [];
  let registry;
  let restricted;
  const steered = [];
  const followed = [];
  const agent = {
    id: 'ambient-run-agent',
    session: { seq: 0 },
    model: { current: () => ({ provider: 'test', model: 'test-model' }), select() {} },
    followup() {},
    whenIdle: async () => {},
    cancel() {},
    status: 'running',
    steer(message) { steered.push(message); },
  };
  let work;
  agent.followup = message => { followed.push(message); work = Promise.resolve().then(script); };
  agent.whenIdle = () => work;
  const ctx = {
    llm,
    ...extra,
    agents: {
      async create({ setup }) {
        setup({
          on() {}, systemPrompt: { section() {}, context() {} },
          tools: {
            restrict(filter) { restricted = filter; },
            include(source) {
              registry = source;
              registered.splice(0, registered.length, ...Array.from(source.names(), name => source.get(name)));
            },
            guard() {},
          },
        }, agent);
        return { agent, dispose: async () => {} };
      },
    },
    sessions: {
      async flush() {},
      async listSessions() { return []; },
      async observeSession() {
        return { events: [
          { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Opened.' }] } } },
          { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ], [Symbol.dispose]() {} };
      },
    },
  };
  const available = (name, caller = agent) => Boolean(registry.get(name, caller));
  return { driver: createAmbientDriver(ctx), registered, available, agent, steered, followed, get restricted() { return restricted; } };
}

test('artifact_open adds an artifact card through the run artifact action', async t => {
  const saved = {
    projection: process.env.AMBIENT_MODEL_PROJECTION,
    provider: process.env.AMBIENT_MODEL_PROVIDER,
    model: process.env.AMBIENT_MODEL,
  };
  delete process.env.AMBIENT_MODEL_PROJECTION;
  process.env.AMBIENT_MODEL_PROVIDER = 'test';
  process.env.AMBIENT_MODEL = 'test-model';
  const controller = new AbortController();
  const calls = [];
  const { driver, registered, agent } = artifactDriver(async () => {
    const open = registered.find(item => item.name === 'artifact_open');
    assert.ok(open, 'artifact_open is registered');
    assert.match(open.description, /adding a card/);
    assert.match(open.description, /artifact panel/);
    assert.match(open.description, /artifact_search or artifact_read/);
    assert.match(open.description, /artifact_read, or the connector draft tools/);
    assert.deepEqual(open.parameters, { type: 'object', additionalProperties: false,
      properties: { id: { type: 'string' }, revision_id: { type: 'string' } }, required: ['id'] });
    await assert.rejects(() => open.execute({}, { agent, signal: controller.signal }));
    await open.execute({ id: 'doc-1', revision_id: 'revision-1' }, { agent, signal: controller.signal });
    await open.execute({ id: 'doc-1' }, { agent, signal: controller.signal });
  });
  t.after(async () => {
    await driver.close();
    for (const [key, value] of [['AMBIENT_MODEL_PROJECTION', saved.projection],
      ['AMBIENT_MODEL_PROVIDER', saved.provider], ['AMBIENT_MODEL', saved.model]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message' },
    instruction: 'Open the report',
    availableSources: [],
    signal: controller.signal,
    async artifactAction(action, fields, signal) {
      calls.push({ action, fields, signal });
      return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' };
    },
  });
  assert.deepEqual(calls.map(({ action, fields }) => ({ action, fields })), [
    { action: 'open', fields: { id: 'doc-1', revisionId: 'revision-1' } },
    { action: 'open', fields: { id: 'doc-1', revisionId: undefined } },
  ]);
  assert.ok(calls.every(call => call.signal === controller.signal));
});

test('artifact_open requests an open and registers opened cards for each artifact kind', async t => {
  const requests = [];
  const responses = new Map([
    ['doc-1', { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-2', mediaType: 'text/markdown' }],
    ['file-9', { id: 'file-9', kind: 'file', title: 'plan.pdf', revisionId: 'file-9', mediaType: 'application/pdf' }],
    ['draft-7', { id: 'draft-7', kind: 'email_draft', accountId: 'acct-1', draftId: 'draft-7', title: 'Hello' }],
    ['no-id', { kind: 'file', title: 'Broken' }],
  ]);
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    await turn.artifactAction('open', { id: 'doc-1', revisionId: 'revision-2' }, turn.signal);
    await turn.artifactAction('open', { id: 'file-9' }, turn.signal);
    await turn.artifactAction('open', { id: 'draft-7' }, turn.signal);
    await turn.artifactAction('open', { id: 'no-id' }, turn.signal);
    await turn.artifactAction('open', { id: 'absent' }, turn.signal);
    return 'Opened three artifacts.';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      requests.push([path, body]);
      return responses.get(body.id);
    },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open the report' });
  await setImmediate();
  assert.deepEqual(requests, [
    ['/internal/v1/artifacts', { id: 'doc-1', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'doc-1', revisionId: 'revision-2', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'file-9', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'draft-7', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'no-id', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'absent', action: 'open' }],
  ]);
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(messages.map(message => [message.role, message.text, message.artifacts?.length ?? 0, 'pending' in message]), [
    ['user', 'Open the report', 0, false],
    ['assistant', '', 1, false], ['assistant', '', 1, false], ['assistant', '', 1, false],
    ['assistant', 'Opened three artifacts.', 0, false],
  ]);
  // Opening the same artifact again updates its message instead of adding another card.
  assert.deepEqual(messages.flatMap(message => message.artifacts ?? []), [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-2', title: 'Report', open: true },
    { kind: 'file', id: 'file-9', revisionId: 'file-9', title: 'plan.pdf', open: true },
    { kind: 'email_draft', accountId: 'acct-1', draftId: 'draft-7', title: 'Hello', open: true },
  ]);
});

test('artifact cards are messages of their own and the working message stays last', async t => {
  const snapshots = [];
  let f;
  f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    snapshots.push(f.service.messages(turn.assistant.id).filter(message => message.role === 'assistant'));
    turn.notify('Opening the plan as well.', false);
    await turn.artifactAction('open', { id: 'file-1' }, turn.signal);
    await turn.artifactAction('open', { id: 'doc-1', revisionId: 'revision-2' }, turn.signal);
    snapshots.push(f.service.messages(turn.assistant.id).filter(message => message.role === 'assistant'));
    turn.notify('Both artifacts are ready.', true);
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      return body.id === 'doc-1'
        ? { id: 'doc-1', kind: 'document', title: 'Report', revisionId: body.revisionId ?? 'revision-1' }
        : { id: 'file-1', kind: 'file', title: 'plan.pdf', revisionId: 'file-1' };
    },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open both' });
  await setImmediate();
  const shape = message => [message.text, message.pending ?? false, message.artifacts?.map(artifact => artifact.id + '@' + artifact.revisionId)];
  assert.deepEqual(snapshots[0].map(shape), [['', false, ['doc-1@revision-1']], ['', true, undefined]]);
  assert.deepEqual(snapshots[1].map(shape), [
    ['', false, ['doc-1@revision-2']], ['Opening the plan as well.', false, undefined],
    ['', false, ['file-1@file-1']], ['', true, undefined],
  ]);
  // Opening the first artifact again updates its own message, so the first card keeps its identity.
  assert.equal(snapshots[1][0].id, snapshots[0][0].id);
  assert.deepEqual(brief(f.service.messages(assistant.id)), [
    ['user', 'Open both', false], ['assistant', '', false], ['assistant', 'Opening the plan as well.', false],
    ['assistant', '', false], ['assistant', 'Both artifacts are ready.', false],
  ]);
});
test('a scheduled run writes its first notification as a message after the artifact card', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    turn.notify('The report is ready.');
    turn.notify('A later notification.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0].artifacts, [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-1', title: 'Report', open: true },
  ]);
  assert.equal(messages[1].text, 'The report is ready.');
  assert.equal('artifacts' in messages[1], false);
  assert.ok(messages.every(message => !('pending' in message)));
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});

test('a scheduled run with only artifact cards settles a message with empty text', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    return 'Private run result.';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '');
  assert.equal('pending' in messages[0], false);
  assert.equal(messages[0].artifacts.length, 1);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});

test('a failed message run reports the error on its run message and creates one without cards', async t => {
  const f = fixture({ async run(turn) {
    if (turn.assistant.name === 'With card') {
      await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
      throw new HttpError(400, 'The artifact is no longer available.');
    }
    throw new HttpError(400, 'The model stopped.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const withCard = f.service.createAssistant({ name: 'With card' });
  const plain = f.service.createAssistant({ name: 'Plain' });
  f.service.enqueueUser(withCard.id, { text: 'Open the report' });
  f.service.enqueueUser(plain.id, { text: 'Answer me' });
  await setImmediate();
  const cardMessages = f.service.messages(withCard.id).filter(message => message.role === 'assistant');
  assert.equal(cardMessages.length, 2);
  assert.equal('error' in cardMessages[0], false);
  assert.equal(cardMessages[0].artifacts.length, 1);
  assert.equal(cardMessages[1].text, 'The artifact is no longer available.');
  assert.equal(cardMessages[1].error, true);
  assert.equal('pending' in cardMessages[1], false);
  assert.equal('artifacts' in cardMessages[1], false);
  const plainMessages = f.service.messages(plain.id).filter(message => message.role === 'assistant');
  assert.equal(plainMessages.length, 1);
  assert.equal(plainMessages[0].text, 'The model stopped.');
  assert.equal(plainMessages[0].error, true);
  assert.equal('pending' in plainMessages[0], false);
  assert.equal('artifacts' in plainMessages[0], false);
});

test('a failed background run closes its in-progress artifact message without error text', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    throw new HttpError(400, 'The artifact is no longer available.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id).filter(message => message.role === 'assistant');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '');
  assert.equal('pending' in messages[0], false);
  assert.equal('error' in messages[0], false);
  assert.equal(messages[0].artifacts.length, 1);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'failed');
});

const brief = messages => messages.map(message => [message.role, message.text, message.pending ?? false]);

test('a conversation turn posts each message tool reply as its own message and keeps its final answer private', async t => {
  const snapshots = [];
  let f;
  f = fixture({ async run(turn) {
    snapshots.push(brief(f.service.messages(turn.assistant.id)));
    turn.notify('I will check the calendar first.', false);
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    turn.notify('Found a free slot. Booking it now.', false);
    snapshots.push(brief(f.service.messages(turn.assistant.id)));
    turn.notify('Booked the 10:00 slot.', true);
    return 'Done';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Calendar', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Book a meeting' });
  await setImmediate();
  assert.deepEqual(snapshots[0], [['user', 'Book a meeting', false], ['assistant', '', true]]);
  assert.deepEqual(snapshots[1], [
    ['user', 'Book a meeting', false],
    ['assistant', 'I will check the calendar first.', false],
    ['assistant', '', false],
    ['assistant', 'Found a free slot. Booking it now.', false],
    ['assistant', '', true],
  ]);
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(brief(messages), [
    ['user', 'Book a meeting', false],
    ['assistant', 'I will check the calendar first.', false],
    ['assistant', '', false],
    ['assistant', 'Found a free slot. Booking it now.', false],
    ['assistant', 'Booked the 10:00 slot.', false],
  ]);
  // An opened artifact is a message of its own between the notes that surround it.
  assert.deepEqual(messages[2].artifacts, [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-1', title: 'Calendar', open: true },
  ]);
  assert.ok(messages.filter(message => message !== messages[2]).every(message => !('artifacts' in message)));
  assert.ok(messages.every(message => !('error' in message)));
});

test('a conversation turn that skips the message tool still shows its answer, and a bare Done shows a notice', async t => {
  const f = fixture({ async run(turn) { return turn.assistant.name === 'Answer' ? 'Here is the summary.' : turn.assistant.name === 'Quiet' ? undefined : 'Done'; } });
  t.after(() => f.close());
  const { service } = f;
  const answer = service.createAssistant({ name: 'Answer' });
  const bare = service.createAssistant({ name: 'Done' });
  const quiet = service.createAssistant({ name: 'Quiet' });
  service.enqueueUser(answer.id, { text: 'Summarize' });
  service.enqueueUser(bare.id, { text: 'Summarize' });
  service.enqueueUser(quiet.id, { text: 'Summarize' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(answer.id)).slice(1), [['assistant', 'Here is the summary.', false]]);
  const notice = service.messages(bare.id).at(-1);
  assert.equal(notice.text, 'The Assistant finished without sending a reply. Ask again if you still need one.');
  assert.equal(notice.error, true);
  assert.equal('pending' in notice, false);
  assert.equal(service.messages(quiet.id).at(-1).text, notice.text);
});

test('progress without a final message closes the working message, and a later failure is reported after it', async t => {
  const f = fixture({ async run(turn) {
    turn.notify('Still checking.', false);
    if (turn.assistant.name === 'Fails') throw new HttpError(400, 'The model stopped.');
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const quiet = service.createAssistant({ name: 'Quiet' });
  const fails = service.createAssistant({ name: 'Fails' });
  service.enqueueUser(quiet.id, { text: 'Check' });
  service.enqueueUser(fails.id, { text: 'Check' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(quiet.id)), [
    ['user', 'Check', false], ['assistant', 'Still checking.', false],
  ]);
  assert.deepEqual(brief(service.messages(fails.id)), [
    ['user', 'Check', false], ['assistant', 'Still checking.', false], ['assistant', 'The model stopped.', false],
  ]);
  assert.equal(service.messages(fails.id).at(-1).error, true);
});

test('a conversation turn that only opens a card keeps the card and shows no notice', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    return 'Done';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open the report' });
  await setImmediate();
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(brief(messages), [['user', 'Open the report', false], ['assistant', '', false]]);
  assert.equal(messages[1].artifacts.length, 1);
  assert.equal('error' in messages[1], false);
});

test('a run shows at most twelve opened artifacts as their own messages', async t => {
  const warnings = [];
  const f = fixture({ async run(turn) {
    for (let index = 1; index <= 13; index++) await turn.artifactAction('open', { id: 'doc-' + index }, turn.signal);
    return 'Opened.';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return; return { id: body.id, kind: 'document', title: body.id, revisionId: 'r' }; },
  }, undefined, { warn: message => warnings.push(message) });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open everything' });
  await setImmediate();
  const messages = f.service.messages(assistant.id);
  assert.equal(messages.filter(message => message.artifacts?.length).length, 12);
  assert.deepEqual(messages.at(-2).artifacts[0].id, 'doc-12');
  assert.equal(messages.at(-1).text, 'Opened.');
  assert.deepEqual(warnings, ['Ambient run ' + messages[1].runId + ' opened more artifacts than it can show.']);
});test('a message sent while a conversation turn runs joins that turn instead of starting another', async t => {
  const steered = [];
  const runs = [];
  let release = () => {};
  let f;
  f = fixture({ async run(turn) {
    runs.push(turn.instruction);
    turn.attachSteer(value => { steered.push(value); return true; });
    turn.notify('Working on it.', false);
    await new Promise(resolve => { release = resolve; });
    turn.notify('All set.', true);
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  service.enqueueUser(owner.id, { text: 'First' });
  await setImmediate();
  assert.deepEqual(brief(service.messages(owner.id)), [['user', 'First', false], ['assistant', 'Working on it.', false], ['assistant', '', true]]);
  service.enqueueUser(owner.id, { text: 'How is it going?' });
  assert.deepEqual(steered, ['How is it going?']);
  release();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(runs, ['First']);
  assert.deepEqual(brief(service.messages(owner.id)), [
    ['user', 'First', false], ['assistant', 'Working on it.', false],
    ['user', 'How is it going?', false], ['assistant', 'All set.', false],
  ]);
  // The steering handle ends with its turn, so a later message starts a new run.
  service.enqueueUser(owner.id, { text: 'Thanks' });
  await setImmediate();
  assert.deepEqual(runs, ['First', 'Thanks']);
  assert.deepEqual(steered, ['How is it going?']);
  release();
  await setImmediate();
});

test('a message sent during a background run waits for it as a separate turn', async t => {
  const kinds = [];
  let release = () => {};
  const f = fixture({ async run(turn) {
    kinds.push(turn.run.kind);
    if (turn.run.kind === 'schedule') await new Promise(resolve => { release = resolve; });
    if (turn.run.kind === 'message') turn.notify('Hello.', false);
    return 'Done';
  } });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  const rule = await service.createRule(owner.id, { type: 'schedule', task: 'Daily work',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  service.manualRun(owner.id, rule.id);
  await setImmediate();
  service.enqueueUser(owner.id, { text: 'While you work' });
  await setImmediate();
  assert.deepEqual(kinds, ['schedule']);
  release();
  await setImmediate();
  await setImmediate();
  assert.deepEqual(kinds, ['schedule', 'message']);
  assert.deepEqual(brief(service.messages(owner.id)).slice(0, 2), [['user', 'While you work', false], ['assistant', 'Hello.', false]]);
});

test('the message tool is the reply route of a conversation turn and steering reaches the running agent', async t => {
  testModel(t);
  const { driver, registered, available, agent, steered } = artifactDriver(async () => {
    const message = registered.find(item => item.name === 'message');
    assert.equal(registered.some(item => item.name === 'notify_user'), false, 'notify_user is part of message');
    assert.match(message.description, /The user sees only these messages/);
    assert.match(message.description, /set final to false/i);
    assert.match(message.description, /set final to true/i);
    assert.match(message.description, /A scheduled or event run shows one message/);
    assert.deepEqual(message.parameters, { type: 'object', additionalProperties: false,
      properties: { text: { type: 'string' }, final: { type: 'boolean' } }, required: ['text'] });
    assert.equal(available(message.name), true);
    const exec = { agent, signal: new AbortController().signal };
    assert.equal(await message.execute({ text: 'Starting now.', final: false }, exec), '{"delivered":true}');
    assert.equal(await message.execute({ text: 'Here is the plan.' }, exec), '{"delivered":true}');
    assert.equal(await message.execute({ text: 'All set.', final: true }, exec), '{"delivered":true}');
    assert.equal(typeof steering, 'function');
    assert.equal(steering('How is it going?'), true);
    agent.status = 'idle';
    assert.equal(steering('Too late'), false);
    agent.status = 'running';
  });
  t.after(() => driver.close());
  let steering;
  const calls = [];
  const result = await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message' },
    instruction: 'Book a meeting',
    availableSources: [],
    signal: new AbortController().signal,
    attachSteer(handle) { steering = handle; },
    detachSteer() { steering = undefined; },
    notify(value, final) { calls.push([value, final]); return { delivered: true }; },
  });
  assert.equal(result, 'Opened.');
  assert.deepEqual(calls, [['Starting now.', false], ['Here is the plan.', false], ['All set.', true]]);
  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.kind, 'user');
  assert.equal(steered[0].content[0].text, 'How is it going?');
  assert.equal(steering, undefined);
});

test('the conversation prompt makes the message tool the only visible output', () => {
  const base = { assistant: { name: 'Work' }, instruction: 'Book a meeting', availableSources: [] };
  const conversation = buildRunInstruction({ ...base, run: { kind: 'message' } });
  assert.doesNotMatch(conversation, /connector_list_chat_spaces|read_gmail_mail|read_outlook_mail|search_gmail_mail|search_outlook_mail/);
  assert.match(conversation, /intermediate text between tool calls and your final answer are not shown to the user/);
  assert.match(conversation, /Answer a question or status request that arrives while you are still working with message \(final=false\), then continue the task/);
  assert.match(conversation, /Send the result with message \(final=true\)/);
  assert.match(conversation, /end the turn with exactly Done as your final answer/);
  assert.match(buildRunInstruction({ ...base, run: { kind: 'delegation' } }), /Your final answer appears in this Assistant conversation/);
  assert.match(buildRunInstruction({ ...base, run: { kind: 'schedule' } }), /Decide whether to notify the user/);
  assert.doesNotMatch(buildRunInstruction({ ...base, run: { kind: 'schedule' } }), /notify_user/);
});

test('a message carries attached artifacts, and a document is read when the message is sent', async t => {
  const doc = '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11';
  const file = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const missing = '11111111-1111-4111-8111-111111111111';
  const account = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
  const calls = [];
  const runs = [];
  const bodies = new Map([[doc, '# Plan\n\nShort.']]);
  const attachments = attachmentStore();
  const fileBytes = 'plan bytes';
  const f = fixture({ async run(turn) {
    runs.push({ instruction: turn.instruction, attachments: turn.run.attachments });
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      calls.push(body);
      if (body.id === missing) throw new HttpError(404, 'Document not found.');
      if (body.action === 'attach') return { id: body.id, kind: 'file', title: 'plan.pdf', filename: 'original.pdf',
        revisionId: body.id, resourceId: account, bytes: Buffer.byteLength(fileBytes), mediaType: 'text/plain',
        previewKind: 'text', preview: { text: 'plan bytes', nextOffset: null } };
      const markdown = bodies.get(body.id);
      // A page holds 16,000 characters; the second page ends the body two thousand characters later.
      return { id: body.id, kind: 'document', title: 'Plan', revisionId: 'rev-4',
        markdown: body.offset === undefined ? markdown.slice(0, 16_000) : markdown.slice(16_000),
        nextOffset: body.offset === undefined && markdown.length > 16_000 ? 16_000 : null };
    },
  }, undefined, undefined, { attachments, chatInput: chatInputOf(fileBytes) });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });

  // The document body is small: the model receives all of it after the task text.
  const first = await service.enqueueUser(owner.id, { text: '', artifacts: [{ kind: 'document', id: doc, title: 'Old title' }] });
  await setImmediate();
  assert.deepEqual(calls, [{ action: 'read', id: doc }]);
  assert.deepEqual(first.artifacts, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Old title' }]);
  assert.deepEqual(runs, [{ instruction: '', attachments: [
    { kind: 'document', id: doc, revisionId: 'rev-4', title: 'Old title', markdown: '# Plan\n\nShort.' },
  ] }]);
  const notice = 'The Assistant finished without sending a reply. Ask again if you still need one.';
  assert.deepEqual(service.messages(owner.id).map(message => [message.role, message.text, message.artifacts?.length ?? 0]),
    [['user', '', 1], ['assistant', notice, 0]]);

  // A body over 20 KiB sends its beginning and the offset where the rest continues, read from the same version.
  bodies.set(doc, 'a'.repeat(16_000) + 'b'.repeat(6_000));
  runs.length = 0;
  await service.enqueueUser(owner.id, { text: 'Summarize', artifacts: [{ kind: 'document', id: doc }] });
  await setImmediate();
  assert.deepEqual(calls.slice(-2), [{ action: 'read', id: doc }, { action: 'read', id: doc, revisionId: 'rev-4', offset: 16_000 }]);
  const truncated = runs[0].attachments[0];
  assert.equal(truncated.markdown, 'a'.repeat(5 * 1024));
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.nextOffset, 5 * 1024);
  assert.equal(truncated.title, 'Plan');

  // A file is resolved and read at send time: its preview and pinned bytes fill the handle and the model blocks,
  // while the conversation card keeps only the small fields the UI needs.
  runs.length = 0;
  await service.enqueueUser(owner.id, { text: 'See these', artifacts: [
    { kind: 'file', id: file }, { kind: 'email_draft', accountId: account, draftId: 'draft-1' },
  ] });
  await setImmediate();
  assert.deepEqual(calls.at(-1), { action: 'attach', id: file });
  const visible = service.messages(owner.id).at(-2).artifacts;
  assert.deepEqual(visible, [
    { kind: 'file', id: file, revisionId: file, title: 'plan.pdf', mediaType: 'text/plain' },
    { kind: 'email_draft', accountId: account, draftId: 'draft-1' },
  ]);
  assert.equal('preview' in visible[0], false);
  assert.equal('localFile' in visible[0], false);
  const attachedFile = runs[0].attachments[0];
  assert.equal(attachedFile.revisionId, file);
  assert.equal(attachedFile.filename, 'original.pdf');
  assert.deepEqual(attachedFile.preview, { text: 'plan bytes', nextOffset: null });
  assert.equal(attachedFile.localFile.name, 'original.pdf');
  assert.equal(attachedFile.localFile.bytes, Buffer.byteLength(fileBytes));
  assert.equal(attachments.files.length, 1);
  assert.equal(attachments.files[0].bytes.toString(), fileBytes);

  // A document that cannot be read fails the request and nothing is stored.
  const before = service.messages(owner.id).length;
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: [{ kind: 'document', id: missing }] }),
    { status: 404 });
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: [{ kind: 'document', id: 'not-an-id' }] }),
    { status: 400 });
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: Array(9).fill({ kind: 'file', id: file }) }),
    { status: 400 });
  assert.throws(() => service.enqueueUser(owner.id, { text: '' }), { status: 400 });
  assert.equal(service.messages(owner.id).length, before);
});

test('a message with artifacts that arrives during a turn steers it with the same content', async t => {
  const doc = '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11';
  const steered = [];
  let release = () => {};
  const f = fixture({ async run(turn) {
    turn.attachSteer(value => { steered.push(value); return true; });
    turn.notify('Working on it.', false);
    await new Promise(resolve => { release = resolve; });
    turn.notify('All set.', true);
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      return body.action === 'read' ? { id: body.id, kind: 'document', title: 'Plan', revisionId: 'rev-4', markdown: 'Body', nextOffset: null } : {};
    },
  });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  service.enqueueUser(owner.id, { text: 'First' });
  await setImmediate();
  await service.enqueueUser(owner.id, { text: 'And this one', artifacts: [{ kind: 'document', id: doc }] });
  assert.equal(steered.length, 1);
  assert.equal(steered[0].text, 'And this one');
  assert.deepEqual(steered[0].attachments, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Plan', markdown: 'Body' }]);
  // A steered message gets no reply of its own, so it is the newest message.
  assert.deepEqual(service.messages(owner.id).at(-1).artifacts, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Plan' }]);
  release();
  await setImmediate();
});

test('the model receives attached artifacts as a block after the task text, also when steering', async t => {
  testModel(t);
  const attachments = [{ kind: 'document', id: '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11', revisionId: 'rev-4', title: 'Plan', markdown: '# Plan' }];
  const { driver, followed, steered } = artifactDriver(async () => {
    assert.equal(steering({ text: 'And this one', attachments }), true);
  });
  t.after(() => driver.close());
  let steering;
  await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message', attachments },
    instruction: 'Summarize',
    availableSources: [],
    signal: new AbortController().signal,
    attachSteer(handle) { steering = handle; },
    detachSteer() { steering = undefined; },
    notify() { return { delivered: true }; },
  });
  const context = block => block.type === 'text' && block.text.startsWith('[Artifacts the user attached to this message]\n');
  assert.equal(followed[0].content[0].text, 'Summarize');
  const block = followed[0].content.find(context);
  assert.ok(block, 'the attachment block follows the task text');
  assert.ok(block.text.endsWith(JSON.stringify(attachments[0])));
  assert.match(block.text, /artifact_read/);
  assert.equal(steered[0].content.filter(context).length, 1);
  assert.equal(steered[0].content[0].text, 'And this one');
});

test('file attachments reach the model as handles and native blocks for empty text and steering', async t => {
  testModel(t);
  const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const store = attachmentStore();
  const image = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 12, width: 1, height: 1, name: 'chart.png' };
  const file = { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'chart.png', bytes: 12 };
  const attachment = { kind: 'file', id: fileId, revisionId: fileId, title: 'Chart', filename: 'chart.png',
    bytes: 12, mediaType: 'image/png', preview: { text: 'pixels', nextOffset: null }, localFile: file, localImage: image };
  let steering;
  const seeing = artifactDriver(async () => {
    assert.equal(steering({ text: '', attachments: [attachment] }), true);
  }, { async resolveModelInfo() { return { inputModalities: ['text', 'image'] }; } }, { attachments: store });
  t.after(() => seeing.driver.close());
  await seeing.driver.run({ assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message', attachments: [attachment] }, instruction: '', availableSources: [],
    signal: new AbortController().signal, attachSteer(handle) { steering = handle; }, detachSteer() { steering = undefined; },
    notify() { return { delivered: true }; } });
  for (const message of [seeing.followed[0], seeing.steered[0]]) {
    assert.ok(message.content[0].text.startsWith('Chat attachment handles:\n'));
    assert.match(message.content[0].text, /"preview":\{"text":"pixels","nextOffset":null\}/);
    assert.deepEqual(JSON.parse(message.content[0].text.split('\n')[1]), { id: fileId, name: 'chart.png',
      bytes: 12, mediaType: 'image/png', revisionId: fileId, preview: { text: 'pixels', nextOffset: null } });
    assert.equal(message.content[0].text.includes('localFile'), false);
    assert.deepEqual(message.content[1], { type: 'image', attachment: image });
  }
  // Without vision the same file is a native file block, not an image block.
  const plain = artifactDriver(async () => {}, {}, { attachments: store });
  t.after(() => plain.driver.close());
  await plain.driver.run({ assistant: { id: 'assistant-2', name: 'Work' },
    run: { id: 'run-2', kind: 'message', attachments: [attachment] }, instruction: '', availableSources: [],
    signal: new AbortController().signal });
  assert.equal(plain.followed[0].content[0].type, 'text');
  assert.deepEqual(plain.followed[0].content[1], { type: 'file', attachment: file });
});

test('an answer to a main Agent question carries a file in the conversation, not event history', async t => {
  const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const store = attachmentStore();
  const runs = [];
  const f = fixture({
    async classify() { return { decision: 'ask' }; },
    async run(turn) {
      if (turn.classification) turn.ask({ question: 'Proceed?' }, 'ask');
      else runs.push(turn.run);
      return 'Done';
    },
  }, [{ cursor: 2, id: 'new', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z' }], {
    async chat(path, body) {
      if (path === '/internal/v1/personalization') return;
      if (body.action === 'attach') return { id: fileId, kind: 'file', title: 'Scan', filename: 'scan.txt',
        revisionId: fileId, resourceId: '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11', bytes: 12,
        mediaType: 'text/plain', previewKind: 'text', preview: { text: 'answer bytes', nextOffset: null } };
      return undefined;
    },
  }, undefined, undefined, { attachments: store, chatInput: chatInputOf('answer bytes') });
  t.after(() => f.close());
  const work = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(work.id, { type: 'connector', sourceId: 'outlook-main:mail',
    mustWhen: 'Needs a response', mustTask: 'Summarize' });
  f.advance(120_000);
  await f.service.syncEvents();
  await setImmediate();
  const question = f.service.messages(work.id).find(message => message.kind === 'question');
  await f.service.enqueueUser(work.id, { text: 'Use this scan', replyTo: question.id, artifacts: [{ kind: 'file', id: fileId }] });
  await setImmediate();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].attachments[0].revisionId, fileId);
  assert.equal(runs[0].attachments[0].filename, 'scan.txt');
  assert.ok(runs[0].attachments[0].localFile);
  const history = f.service.runs(work.id, rule.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'completed');
  assert.equal('clarificationAttachments' in history[0], false);
  assert.equal('attachments' in history[0], false);
  assert.doesNotMatch(JSON.stringify(history), /preview|localFile|answer bytes/);
  const reply = f.service.messages(work.id).filter(message => message.role === 'user').at(-1);
  assert.deepEqual(reply.artifacts, [{ kind: 'file', id: fileId, revisionId: fileId, title: 'Scan', mediaType: 'text/plain' }]);
  assert.equal('preview' in reply.artifacts[0], false);
});

test('list_ambient_assistants lists every assistant for the model and marks the current one', async t => {
  testModel(t);
  let listed;
  const harness = artifactDriver(async () => {
    const list = harness.registered.find(item => item.name === 'list_ambient_assistants');
    assert.ok(list, 'list_ambient_assistants is registered');
    assert.match(list.description, /always-on personal agent/);
    assert.match(harness.registered.find(item => item.name === 'delegate_task').description, /list_code_computers/);
    assert.ok(harness.registered.some(item => item.name === 'list_code_computers'), 'list_code_computers is registered');
    assert.equal(harness.registered.some(item => ['ambient', 'code_targets'].includes(item.name)), false, 'the earlier names are gone');
    // Web search, page reading and image generation are shared with Chat through the provider
    // registry; every inherited global tool stays masked.
    assert.deepEqual(harness.restricted, {allow: []});
    for (const name of ['list_scheduled_tasks', 'create_scheduled_task', 'edit_scheduled_task', 'delete_scheduled_task']) {
      assert.ok(harness.registered.some(item => item.name === name), name + ' is registered');
    }
    for (const item of harness.registered) assert.doesNotMatch(item.name, /fairy/i);
    listed = JSON.parse(await list.execute({}, { agent: harness.agent }));
  });
  const f = fixture(harness.driver, [], undefined, []);
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const work = f.service.createAssistant({name: 'Work', instruction: 'Track the release.'});
  const school = f.service.createAssistant({name: 'School', instruction: 'x'.repeat(450)});
  f.service.enqueueUser(work.id, {text: 'Which assistants exist?'});
  for (let i = 0; i < 20 && !listed; i++) await setImmediate();
  assert.deepEqual(listed, {assistants: [
    {id: work.id, name: 'Work', current: true, description: 'Track the release.'},
    {id: school.id, name: 'School', current: false, description: 'x'.repeat(400)},
  ]});
});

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

test('the prompt tells the model when a scheduled task of Chat started the turn', () => {
  const base = { assistant: {id: 'assistant-1', name: 'Work'}, availableSources: [], instruction: 'Daily brief'};
  const source = {module: 'chat', kind: 'schedule', taskId: 'task-1', taskName: 'Briefing'};
  assert.match(buildRunInstruction({...base, run: {kind: 'message', source}}), /started by the scheduled task "Briefing"/);
  assert.doesNotMatch(buildRunInstruction({...base, run: {kind: 'message'}}), /started by the scheduled task/);
});

test('the model asks without waiting, keeps working, and the answer arrives as a new user message', async t => {
  const seen = [];
  let release;
  let asked;
  let later;
  const fixtureRun = fixture({ async run(turn) {
    seen.push({ id: turn.run.id, kind: turn.run.kind, instruction: turn.run.instruction, steered: [] });
    turn.attachSteer(input => { seen.at(-1).steered.push(input); return true; });
    if (turn.run.instruction === 'Second task') later = await turn.ask({ question: 'What budget?' }, 'call-2');
    if (turn.run.instruction === 'Plan the trip') {
      // The model asks and goes on with the work that does not depend on the answer.
      asked = await turn.ask({ question: 'Which city?', choices: ['Paris', 'Rome'] }, 'call-1');
      assert.equal((await turn.ask({ question: 'Which city?', choices: ['Paris', 'Rome'] }, 'call-1')).questionId, asked.questionId);
      await new Promise(resolve => { release = resolve; });
    }
    return 'Done';
  }});
  t.after(async () => { release?.(); await fixtureRun.close(); });
  const {service} = fixtureRun;
  const work = service.createAssistant({name: 'Travel'});
  assert.throws(() => service.enqueueUser(work.id, {text: 'Paris', replyTo: 'missing'}), {status: 409});
  service.enqueueUser(work.id, {text: 'Plan the trip'});
  for (let i = 0; i < 20 && !release; i++) await setImmediate();
  assert.deepEqual(asked, {accepted: true, questionId: asked.questionId,
    note: 'The answer arrives later as a new user message. Continue the work that does not depend on it.'});
  // The question is in the conversation and takes an answer. Nothing waits for it: the run is still working.
  const question = service.messages(work.id).find(message => message.id === asked.questionId);
  assert.deepEqual([question.kind, question.text, question.choices, question.needsReply], ['question', 'Which city?', ['Paris', 'Rome'], true]);
  // The answer reaches the run that asked as an inserted message, and the conversation history is only appended to.
  service.enqueueUser(work.id, {text: 'Paris', replyTo: asked.questionId});
  assert.deepEqual(seen[0].steered, [{text: 'Paris', note: 'This is the answer of the user to your question "Which city?". Use it now and do not ask the same question again.'}]);
  assert.equal(service.messages(work.id).filter(message => message.kind === 'question').length, 1);
  assert.equal(service.messages(work.id).find(message => message.id === asked.questionId).needsReply, false);
  assert.throws(() => service.enqueueUser(work.id, {text: 'Rome', replyTo: asked.questionId}), {status: 409});
  release();
  for (let i = 0; i < 20; i++) await setImmediate();
  service.enqueueUser(work.id, {text: 'Second task'});
  for (let i = 0; i < 20 && !later; i++) await setImmediate();
  assert.equal(service.messages(work.id).find(message => message.id === later.questionId).needsReply, true);
  assert.deepEqual(seen[1].steered, []);
  // When the answer arrives after the run that asked has ended, it starts a new turn and the history only grows.
  const before = service.messages(work.id).length;
  service.enqueueUser(work.id, {text: 'About 2000', replyTo: later.questionId});
  for (let i = 0; i < 20 && seen.length < 3; i++) await setImmediate();
  assert.equal(seen[2].instruction, 'About 2000');
  assert.equal(seen[2].steered.length, 0);
  assert.equal(service.messages(work.id).find(message => message.id === later.questionId).needsReply, false);
  assert.equal(service.messages(work.id).filter(message => message.role === 'user').map(message => message.text).join('|'),
    'Plan the trip|Paris|Second task|About 2000');
  assert.ok(service.messages(work.id).length >= before + 2);
});

test('a scheduled message from Chat retains its origin without inheriting a running conversation', async t => {
  const sources = [];
  const steered = [];
  let release;
  const fixtureRun = fixture({ async run(turn) {
    sources.push(turn.run.source ?? null);
    if (turn.run.instruction === 'First') {
      turn.attachSteer(input => { steered.push(input); return true; });
      await new Promise(resolve => { release = resolve; });
    }
    return 'Done';
  }});
  t.after(() => fixtureRun.close());
  const {service} = fixtureRun;
  const work = service.createAssistant({name: 'Work'});
  const origin = {module: 'chat', kind: 'schedule', taskId: 'task-1', taskName: 'Briefing'};
  assert.throws(() => service.enqueueUser(work.id, {text: 'x', source: {module: 'chat', kind: 'delegation'}}), {status: 400});
  assert.throws(() => service.enqueueUser(work.id, {text: 'x', source: {module: 'chat', kind: 'schedule', taskName: 'Briefing'}}), {status: 400});
  service.enqueueUser(work.id, {text: 'First'});
  for (let i = 0; i < 20 && !release; i++) await setImmediate();
  assert.ok(release, 'the first turn is running');
  service.enqueueUser(work.id, {text: 'Daily brief', source: origin});
  assert.deepEqual(steered, []);
  assert.deepEqual(sources, [null]);
  release();
  for (let i = 0; i < 20; i++) await setImmediate();
  service.enqueueUser(work.id, {text: 'Later brief', source: origin});
  for (let i = 0; i < 20 && sources.length < 3; i++) await setImmediate();
  assert.deepEqual(sources, [null, origin, origin]);
  assert.deepEqual(service.messages(work.id).filter(message => message.role === 'user').map(message =>
    [message.text, message.source?.taskName]), [['First', undefined], ['Daily brief', 'Briefing'], ['Later brief', 'Briefing']]);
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

test('a mail event is answered or forwarded only for the message it reported, sent or saved as a draft', async t => {
  const source = {id: 'outlook:mail', kind: 'mail', provider: 'outlook', readEnabled: true, draftEnabled: true, allowAutoReply: true};
  let refused = false;
  const f = fixture({async classify() { return {decision: 'must'}; }, async run(turn) {
    // A refused target throws before any request is made.
    const act = async (action, fields, message) => turn.sourceAction(action, fields, null, message, undefined, action + fields.mode, 'mail');
    for (const action of ['read_mail', 'reply_mail', 'draft_reply', 'read_chat_message']) {
      await assert.rejects(act(action, {}, 'trigger'), { status: 403 });
    }
    for (const [action, mode] of [['send_mail', 'reply'], ['send_mail', 'reply_all'], ['send_mail', 'forward'],
      ['create_mail_draft', 'reply'], ['create_mail_draft', 'reply_all'], ['create_mail_draft', 'forward']]) {
      await assert.rejects(act(action, {mode, to: ['team@example.test'], text: 'Note'}, 'another-message'), {status: 403});
    }
    refused = true;
    // The message the event reported is accepted for each of them.
    await act('send_mail', {mode: 'reply', text: 'Thanks'});
    await act('send_mail', {mode: 'forward', to: ['team@example.test']});
    await act('create_mail_draft', {mode: 'forward', to: ['team@example.test']});
    // A new message and an existing draft are not tied to the triggering message.
    await act('send_mail', {mode: 'new', to: ['team@example.test'], text: 'Hello'}, 'another-message');
    await act('send_mail_draft', {}, 'draft-id');
  }}, [{cursor: 1, id: 'event', resourceId: 'trigger', sourceId: source.id, occurredAt: '2026-12-02T09:01Z'}], undefined, [source]);
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Mail assistant' });
  const rule = await f.service.createRule(assistant.id, { type: 'connector', sourceId: source.id, mustWhen: 'An email arrived', mustTask: 'Answer it' });
  f.advance(120_000);
  await f.service.syncEvents();
  for (let i = 0; i < 20 && !refused; i++) await setImmediate();
  assert.equal(refused, true);
  const sent = f.calls.filter(call => call.path === '/internal/v1/actions').map(call => [call.body.action, call.body.resourceId, call.body.input.mode]);
  assert.deepEqual(sent, [['send_mail', 'trigger', 'reply'], ['send_mail', 'trigger', 'forward'], ['create_mail_draft', 'trigger', 'forward'],
    ['send_mail', 'another-message', 'new'], ['send_mail_draft', 'draft-id', undefined]]);
  assert.equal(f.service.runs(assistant.id, rule.id)[0].status, 'completed');
});

test('the message tool serves a scheduled or event run with one message, and stays out of a delegation', async t => {
  testModel(t);
  const calls = [];
  const allowed = [];
  const { driver, registered, available, agent } = artifactDriver(async () => {
    const message = registered.find(item => item.name === 'message');
    const open = available(message.name);
    allowed.push(open);
    if (open) await message.execute({ text: 'The report is ready.' }, { agent });
  });
  t.after(() => driver.close());
  const turn = { instruction: 'Check the report', availableSources: [], signal: new AbortController().signal,
    notify(value, final) { calls.push([value, final]); return { delivered: true }; } };
  await driver.run({ ...turn, assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'schedule' } });
  await driver.run({ ...turn, assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'connector' } });
  await driver.run({ ...turn, assistant: { id: 'assistant-3', name: 'Work' }, run: { id: 'run-3', kind: 'delegation' } });
  assert.deepEqual(allowed, [true, true, false]);
  assert.deepEqual(calls, [['The report is ready.', false], ['The report is ready.', false]]);
});

test('a background run shows one message and tells the model that a second one was not sent', async t => {
  const notes = [];
  const f = fixture({ async run(turn) {
    notes.push(turn.notify('The report is ready.', true));
    notes.push(turn.notify('A second note.'));
    return 'Done';
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  assert.deepEqual(notes, [{ delivered: true }, { delivered: false, note: 'This run already sent its message.' }]);
  assert.deepEqual(brief(f.service.messages(owner.id)), [['assistant', 'The report is ready.', false]]);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});

test('search_ambient_message reaches the Assistant messages for the model and for a peer', async t => {
  const f = fixture({ async run(turn) {
    turn.notify('Working on the budget.', false);
    turn.notify('The budget is ready.', true);
    return 'Done';
  } });
  t.after(() => f.close());
  const work = f.service.createAssistant({ name: 'Budget planner' });
  const home = f.service.createAssistant({ name: 'Home' });
  f.service.enqueueUser(work.id, { text: 'Plan the budget for Q1' });
  await setImmediate();
  f.service.enqueueUser(work.id, { text: 'Thanks' });
  await setImmediate();
  f.service.enqueueUser(home.id, { text: 'Plan the garden' });
  await setImmediate();
  // Five messages of Work match and its name returns its latest message; Home only has the two replies.
  const { hits } = f.service.searchMessages({ query: 'budget' });
  assert.deepEqual(hits.map(hit => [hit.role, hit.text, hit.title_match ?? false, hit.context.length]), [
    ['user', 'Plan the budget for Q1', false, 5],
    ['assistant', 'Working on the budget.', false, 6],
    ['assistant', 'The budget is ready.', false, 6],
    ['assistant', 'Working on the budget.', false, 6],
    ['assistant', 'The budget is ready.', false, 5],
    ['assistant', 'The budget is ready.', true, 5],
    ['assistant', 'Working on the budget.', false, 3],
    ['assistant', 'The budget is ready.', false, 3],
  ]);
  assert.deepEqual(hits.map(hit => hit.assistant_id), [work.id, work.id, work.id, work.id, work.id, work.id, home.id, home.id]);
  assert.equal(hits[0].assistant_name, 'Budget planner');
  assert.equal(hits[6].assistant_name, 'Home');
  assert.equal(hits[0].omitted_after, 1);
  assert.deepEqual(hits[4].context.map(item => item.role), ['assistant', 'assistant', 'user', 'assistant', 'assistant']);
  assert.equal(hits[4].omitted_before, 1);
  // A peer such as Chat reads the same search through the internal route.
  const token = 'peer-token-0123456789abcdef';
  const handler = createHttpHandler(f.service, { token });
  const call = async (method, url, body, auth = token) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { authorization: 'Bearer ' + auth } });
    const res = { statusCode: 200, setHeader() {}, end(value) { this.body = value; } };
    await handler(req, res);
    return [res.statusCode, JSON.parse(res.body)];
  };
  const [status, body] = await call('POST', '/internal/v1/messages/search', { query: 'garden', assistant_id: home.id });
  assert.equal(status, 200);
  assert.deepEqual(body.hits.map(hit => [hit.assistant_id, hit.text, hit.context.map(item => item.role)]),
    [[home.id, 'Plan the garden', ['user', 'assistant', 'assistant']]]);
  const path = '/internal/v1/messages/excerpt';
  const args = { ref: body.hits[0].ref, before: 0, after: 0 };
  assert.deepEqual(await call('POST', path, args), [200, f.service.readAmbientExcerpt(args)]);
  assert.match(f.service.readAmbientExcerpt(args).hits[0].excerpt, /Plan the garden/);
  assert.equal((await call('GET', path))[0], 405);
  assert.equal((await call('POST', path, args, 'wrong'))[0], 401);
  assert.equal((await call('POST', path, { ...args, assistant_id: work.id }))[0], 404);
  assert.equal((await call('POST', path, { ref: 'H-1a2b3c4d' }))[0], 404);
  assert.deepEqual(await call('GET', '/internal/v1/messages/search'), [405, { error: 'Method not allowed.' }]);
  assert.deepEqual(await call('POST', '/internal/v1/messages/search', {}, 'wrong'), [401, { error: 'Authentication required.' }]);
  assert.deepEqual(await call('POST', '/internal/v1/messages/search', { query: '' }), [400, { error: 'Enter a message search of up to 180 characters.' }]);
});

test('connector_sources exposes the actual provider; single IDs stay outside action input', async t => {
  testModel(t);
  const source = { id: 'work:mail', kind: 'mail', provider: 'outlook', readEnabled: true, draftEnabled: true };
  const calls = [];
  const harness = artifactDriver(async () => {
    const call = (name, args) => harness.registered.find(tool => tool.name === name).execute(args, { agent: harness.agent });
    const [item] = JSON.parse(await call('connector_sources', {}));
    assert.equal(item.provider, 'outlook');
    assert.equal(item.read, true);
    assert.equal(item.draft, true);
    await call('connector_read_mail', { source_id: source.id, message_id: 'message' });
    await call('connector_update_email_draft', { source_id: source.id, draft_id: 'draft', text: 'Updated' });
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'work', name: 'Work' }, run: { id: 'turn', kind: 'message' },
    instruction: 'Read and update', availableSources: [source], signal: new AbortController().signal,
    sourceAction(action, input, signal, resourceId, sourceId) {
      calls.push([action, JSON.parse(JSON.stringify(input)), resourceId, sourceId]);
      return { result: {} };
    },
  });
  assert.deepEqual(calls, [['read_mails', {}, 'message', source.id], ['update_mail_draft', { text: 'Updated' }, 'draft', source.id]]);
});

test('search_ambient_message, list_code_computers and artifact_edit pass their arguments to the run', async t => {
  testModel(t);
  const calls = [];
  const clean = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const saved = { id: 'doc-1', kind: 'document', title: 'Plan', revisionId: 'revision-2', versionId: 'group-1', changed: true, uncommitted: false, replaced: 1 };
  const harness = artifactDriver(async () => {
    const { registered, available, agent } = harness;
    const byName = name => registered.find(item => item.name === name);
    const search = byName('search_ambient_message');
    assert.deepEqual(Object.keys(search.parameters.properties), ['query', 'regex', 'case_sensitive', 'assistant_id', 'after', 'before', 'limit', 'cursor']);
    assert.equal(available(search.name), true);
    const excerpt = byName('read_ambient_excerpt');
    assert.ok(available(excerpt.name));
    assert.deepEqual(JSON.parse(await excerpt.execute({ ref: 'A-1', cursor: 8 }, { agent })), { hits: [{ excerpt: 'report' }] });
    await assert.rejects(excerpt.execute({ ref: 'A-1' }, { agent: { id: agent.id } }), /unavailable/);
    const calculator = byName('calculate');
    assert.deepEqual(await calculator.execute({ expression: 'ceil(0.07*100)' }, { agent }), { text: '7' });
    await assert.rejects(calculator.execute({ expression: '1' }, { agent, parent: {} }), /unavailable/);
    const time = await byName('convert_time').execute({ instant: '2025-12-31T18:15Z', time_zone: 'Asia/Kathmandu' }, { agent });
    assert.match(time.text, /2026-01-01 00:00:00 GMT[+]05:45/);
    assert.equal(available(search.name, { id: 'someone-else' }), false);
    assert.equal(await search.execute({ query: 'budget', assistant_id: 'a1' }, { agent }), '{"hits":[],"truncated":false}');
    assert.deepEqual(await byName('list_code_computers').execute({ device_id: 'mac1' }, { agent }), '{"devices":["mac1"]}');
    const edit = byName('artifact_edit');
    assert.deepEqual(Object.keys(edit.parameters.properties), ['id', 'old_string', 'new_string', 'replace_all', 'text', 'title', 'base_revision_id']);
    assert.equal(registered.some(item => ['artifact_create_document', 'artifact_edit_document', 'ambient', 'code_targets', 'notify_user'].includes(item.name)), false);
    await assert.rejects(() => edit.execute({ id: 'doc-1', base_revision_id: 'revision-1', text: 'x', operationId: 'fake' }, { agent }), /unexpected property/);
    assert.deepEqual(await edit.execute({ id: 'doc-1', old_string: 'draft', new_string: 'final', base_revision_id: 'revision-1' }, { agent, callId: 'replace' }), saved);
    const large = await edit.execute({ id: 'doc-1', text: '# Plan', title: 'Plan v2', base_revision_id: 'revision-2' }, { agent, callId: 'rewrite' });
    assert.deepEqual(large, saved);
    assert.deepEqual(JSON.parse(edit.output.render({}, large)[0].text), saved);
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Edit the plan',
    availableSources: [], signal: new AbortController().signal,
    readAmbientExcerpt(args) { calls.push(['excerpt', args]); return { hits: [{ excerpt: 'report' }] }; },
    searchAmbientMessages(args) { calls.push(['search', args]); return { hits: [], truncated: false }; },
    codeTargets(key) { calls.push(['code', key]); return { devices: ['mac1'] }; },
    async artifactAction(action, fields, signal, callId) {
      calls.push([action, clean(fields), callId]);
      return fields.text ? { ...saved, markdown: 'x'.repeat(120_000) } : saved;
    },
  });
  assert.deepEqual(calls, [
    ['excerpt', { ref: 'A-1', cursor: 8 }],
    ['search', { query: 'budget', assistant_id: 'a1' }],
    ['code', 'mac1'],
    ['edit', { id: 'doc-1', old_string: 'draft', new_string: 'final', baseRevisionId: 'revision-1' }, 'replace'],
    ['edit', { id: 'doc-1', text: '# Plan', title: 'Plan v2', baseRevisionId: 'revision-2' }, 'rewrite'],
  ]);
  // A turn without the search keeps the tool out of the model's reach.
  const bare = artifactDriver(async () => {
    assert.equal(bare.available('search_ambient_message'), false);
    assert.equal(bare.available('read_ambient_excerpt'), false);
  });
  t.after(() => bare.driver.close());
  await bare.driver.run({ assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'message' },
    instruction: 'Nothing', availableSources: [], signal: new AbortController().signal });
});

test('search tools expose search_type and forward scopes, incomplete results and service errors', async t => {
  testModel(t);
  const calls = [];
  const chatId = '11111111-1111-4111-8111-111111111111';
  const branchId = '22222222-2222-4222-8222-222222222222';
  const hit = { id: 'H-a1b2c3d4', chat_id: chatId, branch_id: branchId, message_id: 7, title: 'Release',
    project_id: null, role: 'user', date: '2026-12-01', excerpt: 'release' };
  const artifactResult = { search_type: 'exact_text', items: [], nextOffset: null, incomplete: true };
  let scriptError;
  let done = false;
  const harness = artifactDriver(async () => {
    try {
      const { registered, agent } = harness;
      const tool = name => registered.find(item => item.name === name);
      const chats = tool('search_chats');
      const artifacts = tool('artifact_search');
      const excerpt = tool('read_chat_excerpt');
      for (const field of [chats, artifacts].map(item => item.parameters.properties.search_type)) {
        assert.equal(field.type, 'string');
        assert.deepEqual(field.enum, ['exact_text', 'semantic']);
        assert.match(field.description, /semantic/i);
      }
      assert.match(chats.description, /user-authorized scope/);
      assert.match(chats.description, /combine.*search_type=semantic.*synonyms.*search_type=exact_text.*keywords.*numbers.*original names/i);
      assert.match(chats.description, /titles.*original user messages.*only extractive summaries of assistant replies/i);
      assert.match(chats.description, /full visible text/i);
      assert.match(chats.description, /verify the original messages with read_chat_excerpt/i);
      assert.match(chats.description, /incomplete/i);
      assert.ok(chats.description.includes('v\\d+\\.\\d+'));
      assert.match(artifacts.description, /search_type/);
      assert.match(artifacts.description, /titles only/i);
      assert.match(artifacts.description, /browse/i);
      assert.match(artifacts.description, /incomplete/i);
      const exec = { agent, signal: new AbortController().signal };
      assert.deepEqual(JSON.parse(await chats.execute({ query: 'release', regex: true, case_sensitive: true,
        project_id: 'project-1', chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 5 }, exec)), { hits: [], search_type: 'exact_text' });
      assert.deepEqual(JSON.parse(await chats.execute({ query: 'launch', search_type: 'semantic',
        project_id: 'project-1', chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 3 }, exec)),
        { hits: [hit], incomplete: true, search_type: 'semantic' });
      assert.deepEqual(JSON.parse(await excerpt.execute({ ref: hit.id, before: 1, after: 2 }, exec)),
        { hits: [{ ...hit, excerpt: 'release context' }], next_cursor: null });
      await assert.rejects(() => chats.execute({ query: 'launch', search_type: 'semantic', regex: true }, exec),
        error => error.status === 400 && /only with exact_text/.test(error.message));
      await assert.rejects(() => chats.execute({ query: 'launch', search_type: 'semantic', case_sensitive: true }, exec),
        error => error.status === 400 && /only with exact_text/.test(error.message));
      await assert.rejects(() => chats.execute({ query: 'unavailable', search_type: 'semantic' }, exec),
        error => error.status === 503 && /not enabled/.test(error.message));
      assert.deepEqual(JSON.parse(await artifacts.execute({ content: false, search_type: 'semantic', offset: 2,
        kind: 'document', project_id: 'project-1', thread_id: 'thread-1', assistant_id: 'assistant-1' }, exec)),
        { ...artifactResult, search_type: 'semantic' });
      assert.deepEqual(JSON.parse(await artifacts.execute({ query: '', content: false, search_type: 'exact_text' }, exec)),
        { ...artifactResult, search_type: 'exact_text' });
      assert.deepEqual(JSON.parse(await artifacts.execute({ query: 'report', content: true }, exec)), artifactResult);
      await assert.rejects(() => artifacts.execute({ query: 'unavailable', search_type: 'semantic' }, exec),
        error => error.status === 503 && /temporarily unavailable/.test(error.message));
    } catch (error) {
      scriptError = error;
      throw error;
    } finally {
      done = true;
    }
  });
  const f = fixture(harness.driver, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    const body = JSON.parse(JSON.stringify(request));
    calls.push([path, body]);
    if (path === '/internal/v1/chats/search') {
      if (body.search_type === 'semantic' && (body.regex === true || body.case_sensitive === true)) {
        throw new HttpError(400, 'Use regex and case_sensitive only with exact_text.');
      }
      if (body.query === 'unavailable') throw new HttpError(503, 'Semantic search is not enabled. Use exact_text.');
      return body.search_type === 'semantic' ? { hits: [hit], incomplete: true, search_type: 'semantic' } : { hits: [], search_type: 'exact_text' };
    }
    if (path === '/internal/v1/artifacts') {
      if (body.query === 'unavailable') {
        throw new HttpError(503, 'Semantic search is temporarily unavailable. Retry or use exact_text.');
      }
      return body.search_type === undefined ? artifactResult : { ...artifactResult, search_type: body.search_type };
    }
    if (path === '/internal/v1/chats/excerpt') {
      return { hits: [{ ...hit, excerpt: 'release context' }], next_cursor: null };
    }
    throw new Error('Unexpected Chat request: ' + path);
  } });
  t.after(async () => { await f.close(); await harness.driver.close(); });
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Find the release notes.' });
  for (let i = 0; i < 50 && !done; i++) await setImmediate();
  assert.equal(done, true, 'the tool script finished');
  if (scriptError) throw scriptError;
  assert.deepEqual(calls.map(([path]) => path), [
    '/internal/v1/chats/search', '/internal/v1/chats/search', '/internal/v1/chats/excerpt',
    '/internal/v1/chats/search', '/internal/v1/chats/search', '/internal/v1/chats/search',
    '/internal/v1/artifacts', '/internal/v1/artifacts', '/internal/v1/artifacts', '/internal/v1/artifacts',
  ]);
  assert.deepEqual(calls[0][1], { query: 'release', regex: true, case_sensitive: true, project_id: 'project-1',
    chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 5 });
  assert.equal(Object.hasOwn(calls[0][1], 'search_type'), false);
  assert.deepEqual(calls[1][1], { query: 'launch', search_type: 'semantic', project_id: 'project-1',
    chat_id: chatId, after: '2026-11-01', before: '2026-12-01', limit: 3 });
  assert.deepEqual(calls[2][1], { before: 1, after: 2, chat_id: chatId, branch_id: branchId, message_id: 7 });
  assert.deepEqual(calls[3][1], { query: 'launch', search_type: 'semantic', regex: true });
  assert.deepEqual(calls[4][1], { query: 'launch', search_type: 'semantic', case_sensitive: true });
  assert.deepEqual(calls[5][1], { query: 'unavailable', search_type: 'semantic' });
  assert.deepEqual(calls[6][1], { content: false, search_type: 'semantic', offset: 2, kind: 'document',
    projectId: 'project-1', threadId: 'thread-1', assistantId: 'assistant-1', action: 'search' });
  assert.deepEqual(calls[7][1], { query: '', content: false, search_type: 'exact_text', action: 'search' });
  assert.equal(Object.hasOwn(calls[8][1], 'search_type'), false);
  assert.deepEqual(calls[8][1], { query: 'report', content: true, action: 'search' });
  assert.deepEqual(calls[9][1], { query: 'unavailable', search_type: 'semantic', action: 'search' });
});

test('both searches require matching search_type even when the request uses the default', async t => {
  let failure;
  let done = false;
  const paths = [];
  const f = fixture({ async run(turn) {
    try {
      const rejected = (call, pattern) => assert.rejects(call,
        error => error.status === 502 && pattern.test(error.message));
      await assert.rejects(turn.searchChats({ exact: true }), { status: 400 });
      await assert.rejects(turn.artifactAction('search', { search_type: true }), { status: 400 });
      await rejected(() => turn.searchChats({ query: 'legacy', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.searchChats({ query: 'mismatch', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.searchChats({ query: 'legacy' }, turn.signal), /different search type/);
      await rejected(() => turn.searchChats({ query: 'legacy', search_type: 'exact_text' }, turn.signal), /different search type/);
      assert.deepEqual(await turn.searchChats({ query: 'confirmed', search_type: 'semantic' }, turn.signal),
        { hits: [], incomplete: true, search_type: 'semantic' });
      await rejected(() => turn.searchChats({ query: 'other', search_type: 'exact_text' }, turn.signal), /different search type/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.artifactAction('search', { query: 'mismatch', search_type: 'semantic' }, turn.signal), /does not support semantic search/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy' }, turn.signal), /different search type/);
      await rejected(() => turn.artifactAction('search', { query: 'legacy', search_type: 'exact_text' }, turn.signal), /different search type/);
      assert.deepEqual(await turn.artifactAction('search', { query: 'confirmed', search_type: 'semantic' }, turn.signal),
        { items: [], incomplete: true, search_type: 'semantic' });
      await rejected(() => turn.artifactAction('search', { query: 'other', search_type: 'exact_text' }, turn.signal), /different search type/);
    } catch (error) { failure = error; throw error; } finally { done = true; }
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    paths.push(path);
    const body = JSON.parse(JSON.stringify(request));
    if (path === '/internal/v1/chats/search') {
      if (body.query === 'legacy') return { hits: [] };
      if (body.query === 'mismatch') return { hits: [], search_type: 'exact_text' };
      if (body.query === 'confirmed') return { hits: [], incomplete: true, search_type: 'semantic' };
      if (body.query === 'other') return { hits: [], search_type: 'semantic' };
    }
    if (path === '/internal/v1/artifacts') {
      if (body.query === 'legacy') return { items: [] };
      if (body.query === 'mismatch') return { items: [], search_type: 'exact_text' };
      if (body.query === 'confirmed') return { items: [], incomplete: true, search_type: 'semantic' };
      if (body.query === 'other') return { items: [], search_type: 'semantic' };
    }
    throw new Error('Unexpected Chat request: ' + path);
  } });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Check the search response contract.' });
  for (let i = 0; i < 50 && !done; i++) await setImmediate();
  assert.equal(done, true, 'the service test script finished');
  if (failure) throw failure;
  assert.equal(paths.filter(path => path === '/internal/v1/chats/search').length, 6);
  assert.equal(paths.filter(path => path === '/internal/v1/artifacts').length, 6);
});

test('artifact_read lists document groups, expands a version and pins an intermediate save', async t => {
  testModel(t);
  const calls = [];
  const group = { id: 'last', versionId: 'group', title: 'Report', startedAt: 10, createdAt: 20, createdBy: 'ambient', saveCount: 2 };
  const history = { resource_id: 'doc', current_revision_id: 'latest', revisions: [group], nextOffset: null };
  const saves = { ...history, revisions: [{ ...group, saveCount: 1 }, { ...group, id: 'first', createdAt: 10, saveCount: 1 }] };
  const doc = { id: 'doc', kind: 'document', revisionId: 'first', versionId: 'group', markdown: 'First draft' };
  const harness = artifactDriver(async () => {
    const read = harness.registered.find(item => item.name === 'artifact_read');
    const get = async args => JSON.parse((await read.execute({ id: 'doc', ...args }, { agent: harness.agent })).text);
    const listed = await get({ list_revisions: true });
    assert.deepEqual(listed, history);
    const expanded = await get({ list_revisions: true, version_id: listed.revisions[0].versionId, offset: 0 });
    assert.deepEqual(expanded, saves);
    assert.deepEqual(await get({ revision_id: expanded.revisions[1].id }), doc);
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Read history',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      assert.equal(action, 'read');
      calls.push(JSON.parse(JSON.stringify(fields)));
      return fields.list_revisions ? fields.version_id ? saves : history : doc;
    },
  });
  assert.deepEqual(calls, [
    { id: 'doc', list_revisions: true, imageModel: false },
    { id: 'doc', list_revisions: true, version_id: 'group', offset: 0, imageModel: false },
    { id: 'doc', revisionId: 'first', imageModel: false },
  ]);
});

test('artifact_read passes located reads with imageModel and saves inline PNG locally', async t => {
  testModel(t);
  const calls = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const base64 = png.toString('base64');
  const encoded = base64.slice(0, 24);
  const store = attachmentStore();
  const clean = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const seeing = artifactDriver(async () => {
    const read = seeing.registered.find(item => item.name === 'artifact_read');
    assert.deepEqual(Object.keys(read.parameters.properties), ['id', 'revision_id', 'list_revisions', 'version_id', 'offset', 'page', 'sheet', 'range', 'image', 'bbox', 'ocr', 'at_seconds', 'transcribe']);
    assert.match(read.parameters.properties.at_seconds.description, /seconds/);
    assert.match(read.parameters.properties.ocr.description, /Chinese and English/);
    assert.match(read.description, /64 MiB/);
    assert.match(read.description, /ffmpeg/);
    const exec = { agent: seeing.agent, signal: new AbortController().signal };
    await read.execute({ id: 'file-1', list_revisions: true, offset: 30 }, exec);
    const located = await read.execute({ id: 'file-1', page: 2, sheet: 'Sheet1', range: 'A1:B2', ocr: true }, exec);
    assert.equal(located.image, undefined);
    assert.deepEqual(JSON.parse(located.text), { id: 'file-1', kind: 'file', text: 'Page 2' });
    const viewed = await read.execute({ id: 'file-1', page: 3, image: 1 }, exec);
    assert.deepEqual(JSON.parse(viewed.text), { id: 'file-1', kind: 'file', text: 'Page 3' });
    assert.doesNotMatch(viewed.text, new RegExp(encoded));
    const ref = JSON.parse(viewed.image);
    assert.equal(ref.attachmentId, store.images[0].ref.attachmentId);
    assert.deepEqual(store.images[0].data, png);
    const parts = read.output.render({}, viewed);
    assert.deepEqual(parts.map(part => part.type), ['text', 'image']);
    assert.equal(parts[1].attachment.attachmentId, ref.attachmentId);
    const media = await read.execute({ id: 'file-1', at_seconds: 5, transcribe: true, ocr: true }, exec);
    assert.equal(JSON.parse(media.text).transcript, 'A short spoken sentence.');
    assert.doesNotMatch(media.text, new RegExp(encoded));
    assert.ok(media.image);
    await assert.rejects(() => read.execute({ id: 'file-1' }, { agent: { id: 'other' } }), /unavailable/);
  }, { async resolveModelInfo(provider, model) { assert.deepEqual([provider, model], ['test', 'test-model']); return { inputModalities: ['text', 'image'] }; } },
  { attachments: store });
  t.after(() => seeing.driver.close());
  await seeing.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Read it',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      calls.push([action, clean(fields)]);
      if (fields.at_seconds !== undefined) return { id: 'file-1', kind: 'file', transcript: 'A short spoken sentence.', nextSeconds: 35, imageData: base64 };
      return fields.image !== undefined ? { id: 'file-1', kind: 'file', text: 'Page 3', imageData: base64 }
        : { id: 'file-1', kind: 'file', text: 'Page ' + fields.page };
    },
  });
  assert.deepEqual(calls, [
    ['read', { id: 'file-1', list_revisions: true, offset: 30, imageModel: true }],
    ['read', { id: 'file-1', page: 2, sheet: 'Sheet1', range: 'A1:B2', ocr: true, imageModel: true }],
    ['read', { id: 'file-1', page: 3, image: 1, imageModel: true }],
    ['read', { id: 'file-1', at_seconds: 5, transcribe: true, ocr: true, imageModel: true }],
  ]);
  // A model that cannot view images gets no image part even when the service returns imageData. The binary is
  // dropped from the text as well, and PDF image/bbox requests still stop before reaching the library.
  const plainStore = attachmentStore();
  const plainFields = [];
  const plain = artifactDriver(async () => {
    const read = plain.registered.find(item => item.name === 'artifact_read');
    await assert.rejects(() => read.execute({ id: 'file-1', bbox: [0, 0, 10, 10] }, { agent: plain.agent }), /image-capable model/);
    const result = await read.execute({ id: 'file-1', ocr: true }, { agent: plain.agent });
    assert.deepEqual(JSON.parse(result.text), { id: 'file-1', kind: 'file', text: 'OCR text' });
    assert.equal(result.image, undefined);
    assert.doesNotMatch(result.text, new RegExp(encoded));
  }, {}, { attachments: plainStore });
  t.after(() => plain.driver.close());
  await plain.driver.run({ assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'message' }, instruction: 'Read it',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      plainFields.push(clean(fields));
      return { id: 'file-1', kind: 'file', text: 'OCR text', imageData: base64 };
    } });
  assert.deepEqual(plainFields, [{ id: 'file-1', ocr: true, imageModel: false }]);
  assert.equal(plainStore.images.length, 0);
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

test('removing a connector trigger keeps working while its connector run is pending', async t => {
  let release;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = fixture({
    async classify() { return { decision: 'must' }; },
    async run() { markStarted(); await new Promise(resolve => { release = resolve; }); return 'Done'; },
  }, [{ cursor: 1, id: 'mail-1', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z' }]);
  t.after(async () => { release?.(); await f.close(); });
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'connector', sourceId: 'outlook-main:mail',
    mustWhen: 'Any mail', mustTask: 'Read it' });
  f.advance(120_000);
  await f.service.syncEvents();
  await started;
  const running = f.service.runs(owner.id, rule.id)[0];
  assert.equal(running.status, 'running');
  const call = httpCall(f.service);
  assert.deepEqual(await call('DELETE', '/api/ambient/assistants/' + owner.id + '/rules/' + rule.id), [200, { ok: true }]);
  assert.equal(f.service.rules(owner.id).some(item => item.id === rule.id), false);
  release();
  for (let i = 0; i < 20 && f.store.get('run', running.id).status !== 'completed'; i++) await setImmediate();
  assert.equal(f.store.get('run', running.id).status, 'completed');
});

test('per-assistant models and history limits round-trip through HTTP without publishing credentials', async t => {
  const models = [{ id: 'reasoner', name: 'Reasoner' }, { id: 'fast', name: 'Fast' }];
  const f = fixture({ models: () => ({ models, defaultModel: 'fast' }) });
  t.after(() => f.close());
  const api = httpCall(f.service);
  const path = '/api/ambient/assistants';
  assert.deepEqual(await api('GET', '/api/ambient/models'), [200, { models, defaultModel: 'fast' }]);
  const [status, { assistant }] = await api('POST', path, { name: 'Work', mainModelId: 'reasoner', classifierModelId: 'fast' });
  assert.equal(status, 201);
  const url = path + '/' + assistant.id;
  assert.deepEqual([assistant.emailThreadCount, assistant.emailCharacterLimit, assistant.chatHistoryCount], [10, 40000, 30]);
  const changes = { emailThreadCount: 2, emailCharacterLimit: 600, chatHistoryCount: 0, classifierModelId: null };
  assert.deepEqual(await api('PATCH', url, changes), [200, { assistant: { ...assistant, ...changes } }]);
  for (const invalid of [{ mainModelId: 'unassigned' }, { classifierModelId: {} }, { emailThreadCount: 11 },
    { emailCharacterLimit: 40001 }, { emailThreadCount: 0 }, { chatHistoryCount: 0.2 }, { chatHistoryCount: 31 }]) {
    assert.equal((await api('PATCH', url, invalid))[0], 400);
  }
  assert.deepEqual(await api('GET', url), [200, { assistant: { ...assistant, ...changes } }]);
});
