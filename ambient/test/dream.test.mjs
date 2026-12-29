import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import Agents from '@deepseek-ai/dsh-agent';
import Tools from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createDreamClient, createDreamOutbox, createMemoryPreferences, dreamContext } from '../src/dream.mjs';
import { createDshDriver } from '../src/dsh.mjs';

test('Dream wire requests use their own credential and never redirect or widen the Assistant scope', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, method: req.method, body: JSON.parse(raw || '{}'),
      json: req.headers['content-type'], authorized: req.headers.authorization === 'Bearer synthetic' });
    if (req.url.endsWith('/context')) return res.end(JSON.stringify({ dreams: [
      { id: 'ambient:other:a', version: 1, text: 'other' }, { id: 'ambient:unit:b', version: 2, text: 'wrong assistant' },
      { id: 'code:unit:other', version: 5, text: 'private structure' },
      { id: 'chat:global', version: 3, text: 'global', unexpected: 'not a Dream field' },
      { id: 'ambient:unit:a', version: 4, text: 'ours' }, { id: 'code:global', version: 5, text: 'code' },
    ] }));
    if (req.url.endsWith('/ingest')) res.writeHead(307, { location: '/unexpected' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { FAIRY_DREAM_URL: 'http://127.0.0.1:' + server.address().port, FAIRY_INTEROP_TOKEN: 'not-dream' };
  assert.equal(createDreamClient(env), undefined);
  assert.equal(createDreamClient({ FAIRY_DREAM_TOKEN: 'synthetic' }), undefined);
  const client = createDreamClient({ ...env, FAIRY_DREAM_TOKEN: 'synthetic' });
  const dreams = await dreamContext(client, 'a', undefined, 'direct message');
  const leaked = '🌙'.repeat(798) + 'synthetic';
  await dreamContext(client, 'a', undefined, leaked);
  const queued = [];
  const outbox = createDreamOutbox({ client, store: { put: (...args) => queued.push(args) }, now: Date.now, logger: console });
  outbox.record({ assistantId: 'a', id: 'run' }, leaked, 'synthetic');
  await outbox.stop();
  assert.deepEqual(queued, []);
  assert.deepEqual(dreams.map(item => item.text), ['global', 'code', 'ours', 'other']);
  assert.equal(dreams[0].unexpected, undefined);
  await assert.rejects(client('ingest', { scope: 'a' }));
  assert.deepEqual(requests.map(r => r.path), ['/v1/dream/context', '/v1/dream/context', '/v1/dream/ingest']);
  assert.deepEqual(requests.map(r => r.body), [{ scope: 'a', query: 'direct message' }, { scope: 'a' }, { scope: 'a' }]);
  assert.ok(requests.every(r => r.method === 'POST' && r.authorized && r.json === 'application/json'));
});

test('memory preferences use only the shared revisioned POST, validate before transmission and surface conflicts', async t => {
  const calls = [];
  let state = { content: '', revision: 0 };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    calls.push([req.method, req.url, req.headers.authorization, body]);
    if (Object.hasOwn(body, 'content')) {
      if (body.revision !== state.revision) { res.writeHead(409); return res.end('private error'); }
      state = { content: body.content, revision: state.revision + 1 };
    }
    res.end(JSON.stringify({ ...state, extra: 'not for the tool' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = createDreamClient({ FAIRY_DREAM_URL: 'http://127.0.0.1:' + server.address().port, FAIRY_DREAM_TOKEN: 'synthetic' });
  const make = () => createMemoryPreferences(client, () => {});
  const access = { access: 'save' };
  const read = { action: 'read' };
  const content = '🌙'.repeat(1200);
  const save = { action: 'save', content, revision: 0 };
  const first = make();
  const stale = make();
  assert.ok((await first(read, { access: 'none' })).error);
  assert.ok((await first(save, access)).error);
  assert.ok((await first({ ...read, space: 'foreign' }, access)).error);
  assert.deepEqual(calls, []);
  const pending = first(read, access);
  assert.ok((await first(save, access)).error);
  assert.deepEqual(await pending, state);
  assert.deepEqual(await stale(read, access), state);
  for (const bad of [{ revision: -1 }, { revision: '0' }, { revision: 1 }, { revision: undefined }, { content: undefined },
    { content: ' ' }, { content: content + 'a' }, { content: ' ' + content }, { content: 'password: abc' }, { content: 'synthetic' }, { id: 'foreign' }]) {
    assert.ok((await first({ ...save, ...bad }, access)).error);
  }
  assert.ok((await first(save, { access: 'read' })).error);
  assert.deepEqual(await first(save, access), { content, revision: 1 });
  assert.ok((await first(save, access)).error);
  assert.equal((await stale(save, access)).conflict, true);
  const clear = make();
  const consent = { access: 'clear' };
  assert.deepEqual(await clear(read, consent), state);
  assert.ok((await clear({ ...save, revision: 1 }, consent)).error);
  assert.deepEqual(await clear({ action: 'save', content: '', revision: 1 }, consent), { content: '', revision: 2 });
  assert.deepEqual(calls, [{}, {}, { content, revision: 0 }, { content, revision: 0 }, {}, { content: '', revision: 1 }]
    .map(body => ['POST', '/v1/dream/preferences', 'Bearer synthetic', body]));
  for (const result of [{ revision: -1, content: '' }, { revision: 2, content: 'password: hidden' }, null]) {
    const broken = createMemoryPreferences(async () => result, () => {});
    assert.equal((await broken(read, access)).unavailable, true);
    assert.ok((await broken(save, access)).error);
  }
});

test('only filtered final prose is queued, with a full code-point budget', async () => {
  const entries = [];
  const outbox = createDreamOutbox({ client: async () => assert.fail(), store: { put: (_, entry) => entries.push(entry) },
    now: () => 1, logger: console });
  const run = { assistantId: 'a', id: 'run' };
  const user = '检查日程。\nChat attachment handles:\nprivate file';
  const answer = ['已完成。', 'select body from secrets', '<analysis>hidden</analysis>', '<tool-result>private</tool-result>',
    'npm run secret', '```ts', 'code', '```', '注入', 'Ambient Dream evidence: old snapshot'].join('\n');
  outbox.record(run, user, answer, { excluded: ['注入'] });
  outbox.record(run, 'My preferred camera is Canon R5(black).', 'print(private);');
  outbox.record(run, '', '🌙'.repeat(65_537));
  await outbox.stop();
  assert.deepEqual(entries.map(({ body }) => [body.user, body.assistant]),
    [['检查日程。', '已完成。'], ['My preferred camera is Canon R5(black).', ''], ['', '🌙'.repeat(65_536)]]);
});

test('context sends only filtered prose, bounds Unicode by code point, and rejects invalid view hashes', async () => {
  const requests = [];
  const client = async (operation, body) => {
    assert.equal(operation, 'context');
    requests.push(body);
    const versions = [-2, 0, 0.5, Number.MAX_SAFE_INTEGER + 1];
    const ids = ['chat:global', 'code:global', 'ambient:other:a', 'ambient:unit:a'];
    return { dreams: ids.map((id, i) => ({ id, version: versions[i], text: 'invalid' })) };
  };
  const text = '🌙'.repeat(800);
  const dirty = 'password: hidden\n```ts\nsecretCode()\n```\nconst x = 1;\n<think>private</think>\n';
  assert.deepEqual(await dreamContext(client, 'a', undefined, dirty + text + 'excess'), []);
  await dreamContext(client, 'a', undefined, dirty + 'Bearer synthetic');
  assert.deepEqual(requests, [{ scope: 'a', query: text }, { scope: 'a' }]);
});

// Exercise the real loop, request assembly and durable projection in memory. No profile, history or network.
test('DSH requests retain only current Dream bodies across selection, withdrawal and compaction', async t => {
  const ctx = new Context();
  const calls = [];
  const settings = { AMBIENT_MODEL_PROVIDER: 'test', AMBIENT_MODEL: 'test-model', AMBIENT_MODEL_PROJECTION: '', AMBIENT_EXEC_ENABLED: '' };
  for (const [key, value] of Object.entries(settings)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  ctx.provide('llm', { async prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      calls.push(request);
      yield { type: 'text-delta', index: 0, text: 'Opened.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } };
  } });
  ctx.provide('sessionQuery', { async listSessions() { return []; }, async observeSession(id) {
    return { events: ctx.agents.get(id).session.snapshotEvents(), [Symbol.dispose]() {} };
  } });
  await ctx.plugin(SystemPrompt, { includeRuntimeContext: false, includeHarnessIdentity: false });
  for (const plugin of [SessionData, SessionStore, SessionProjections, Agents, Tools, native, AgentLoop]) await ctx.plugin(plugin);
  for (const name of ['web_search', 'web_fetch', 'other_tool']) ctx.tools.register({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' });
  ctx.systemPrompt.context({ name: 'ambient-test-extra', order: 1, required: true, interpolate: false,
    text: 'Do not remove this unrelated context.' });
  const driver = createDshDriver(ctx);
  t.after(async () => { await driver.close(); await ctx.fiber.dispose(); });
  const global = { id: 'chat:global', version: 1, text: 'literal {{value}}' };
  const local = { id: 'ambient:unit:a', version: Number.MAX_SAFE_INTEGER, text: 'retired-only' };
  const changed = { ...local, version: 2, text: 'replacement-only' };
  async function run(dreams, id = 'a', kind = 'message') {
    await driver.run({ assistant: { id, name: id }, run: { kind }, instruction: 'Use current directions.',
      availableSources: [], signal: new AbortController().signal, dreams });
    return calls.at(-1).messages.filter(m => m.source.kind === 'runtime-context').map(m => m.content[0].text);
  }
  const first = await run([global, local]);
  const offered = () => calls.at(-1).tools.map(tool => tool.name);
  for (const name of ['web_search', 'web_fetch', 'message']) assert.ok(offered().includes(name), name);
  for (const name of ['other_tool', 'connector_send_email']) assert.ok(!offered().includes(name), name);
  assert.equal(ctx.tools.get('message', ctx.agents.get('ambient-a')), undefined, 'idle agents have no Ambient tools');
  assert.equal(first.length, 1);
  assert.match(first[0], /literal {{value}}.*retired-only/);
  const system = calls[0].messages[0].content[0].text;
  assert.match(system, /Current rules.*explicit requests and corrections always take priority over Dreams/);
  assert.doesNotMatch(system, /chat:global >|literal {{value}}/);
  assert.match(system, /project, branch and environment.*requirements.*tests and deployments/);
  assert.match(system, /current topic notes.*not original messages.*recent timelines/);
  assert.match(system, /automatic action.*independent authorization/);
  const visible = () => JSON.stringify(calls.at(-1).messages);
  const session = ctx.agents.get('ambient-a').session;
  const original = session.surface.nodes.find(seq => session.eventAt(seq).data.source?.kind === 'runtime-context');
  assert.deepEqual(await run([global, local]), first);
  await run([global, { ...local, text: 'same version' }]);
  assert.match(visible(), /same version/);
  assert.doesNotMatch(visible(), /retired-only/);
  const next = await run([global, changed]);
  assert.match(next.at(-1), /literal {{value}}.*replacement-only/);
  assert.doesNotMatch(visible(), /same version|retired-only/);
  assert.deepEqual(await run([global, changed]), next);
  await run([global, local]);
  assert.match(visible(), /retired-only/);
  assert.doesNotMatch(visible(), /replacement-only/);
  await run([global]);
  assert.doesNotMatch(visible(), /retired-only|replacement-only|ambient:unit:a/);
  assert.match(visible(), /literal {{value}}/);
  assert.match(session.eventAt(original).data.content[0].text, /retired-only/);

  const base = session.surface.nodes.findLast(seq => session.eventAt(seq).data.source?.kind === 'runtime-context');
  const priorSnapshot = session.eventAt(base).data.source.sections.find(s => s.name === 'fairy-ambient-dreams').text;
  session.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'synthetic' },
    content: [{ type: 'text', text: `Summary.\n${priorSnapshot}\nAmbient Dream evidence: {"checkpoint":"old-checkpoint"}\nKeep this part.` }] }),
    { surfaceOp: { op: 'replace', startSeq: base, endSeq: base }, sourceEventSeqs: [base] });
  const restored = await run([global]);
  assert.match(restored.at(-1), /literal {{value}}/);
  assert.deepEqual(await run([global]), restored);
  await run([]);
  assert.doesNotMatch(visible(), /literal {{value}}|retired-only|replacement-only|old-checkpoint/);
  assert.match(visible(), /Summary[.].*Keep this part[.]/);
  assert.match(visible(), /Do not remove this unrelated context[.]/);
  assert.match(session.eventAt(original).data.content[0].text, /retired-only/);
  assert.match(visible(), /Use current directions[.]/);
  const resumed = await run([global]);
  assert.match(resumed.at(-1), /literal {{value}}/);
  assert.equal((await run([global], 'b')).length, 1);
  await run([global], 'b', 'delegation');
  assert.ok(!offered().includes('message'), 'a delegation on the same agent cannot send a conversation message');
  assert.deepEqual(await run([global], 'a', 'schedule'), resumed, 'schedule uses the same post-compaction main session');
});
