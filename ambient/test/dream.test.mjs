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
import { createDreamClient, dreamContext, searchDreams } from '../src/dream.mjs';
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
      { id: 'chat:global', version: 3, text: 'global', unexpected: 'not a Dream field' },
      { id: 'ambient:unit:a', version: 4, text: 'ours' }, { id: 'code:global', version: 5, text: 'code' },
    ] }));
    if (req.url.endsWith('/search')) return res.end(JSON.stringify({ items: [
      { space: 'ambient:other:a', id: '1', key: 'item', text: 'permitted', sources: [], extra: true },
      { space: 'ambient:unit:b', id: '2', key: 'item', text: 'wrong assistant', sources: [] },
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
  const dreams = await dreamContext(client, 'a');
  assert.deepEqual(dreams.map(item => item.text), ['global', 'code', 'ours', 'other']);
  assert.equal(dreams[0].unexpected, undefined);
  assert.deepEqual(await searchDreams(client, 'a', { query: ' test ', space: 'b', scope: 'b' }), { items: [
    { space: 'ambient:other:a', id: '1', key: 'item', text: 'permitted', sources: [] },
  ] });
  assert.ok((await searchDreams(client, 'a', { query: 'x'.repeat(301) })).error);
  assert.ok((await searchDreams(client, 'a', { query: 'password: synthetic' })).error);
  await assert.rejects(client('ingest', { scope: 'a' }));
  assert.deepEqual(requests.map(r => r.path), ['/v1/dream/context', '/v1/dream/search', '/v1/dream/ingest']);
  assert.deepEqual(requests.map(r => r.body), [{ scope: 'a' }, { scope: 'a', query: 'test' }, { scope: 'a' }]);
  assert.ok(requests.every(r => r.method === 'POST' && r.authorized && r.json === 'application/json'));
});

// Exercise the real loop, request assembly and durable projection in memory. No profile, history or network.
test('DSH admits only changed Dreams, invalidates missing ones and restores all active Dreams on compaction', async t => {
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
  const driver = createDshDriver(ctx);
  t.after(async () => { await driver.close(); await ctx.fiber.dispose(); });
  const global = { id: 'chat:global', version: 1, text: 'literal {{value}}' };
  const local = { id: 'ambient:unit:a', version: 1, text: 'old' };
  const changed = { ...local, version: 2, text: 'new' };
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
  assert.match(first[0], /literal {{value}}.*old/);
  const system = calls[0].messages[0].content[0].text;
  assert.match(system, /Current rules.*explicit requests and corrections always take priority over Dreams/);
  assert.match(system, /chat:global > code:global > ambient:unit:.* > ambient:other:/);
  assert.doesNotMatch(system, /literal {{value}}/);
  assert.deepEqual(await run([global, { ...local, text: 'same version' }]), first);
  const next = await run([global, changed]);
  assert.equal(next.length, 2);
  assert.equal(next[0], first[0]); // The model can still resolve the unchanged version from the first snapshot.
  assert.match(next[1], /chat:global/);
  assert.match(next[1], /new/);
  assert.doesNotMatch(next[1], /literal|old/);
  assert.deepEqual(await run([global, changed]), next);
  const removed = await run([global]);
  assert.equal(removed.length, 3);
  assert.match(removed[2], /chat:global/);
  assert.doesNotMatch(removed[2], /ambient:unit:a|literal/);

  // Replace only the older span: the latest incremental snapshot survives but no longer has its base.
  const session = ctx.agents.get('ambient-a').session;
  const base = session.surface.nodes.find(seq => session.eventAt(seq).data.source?.kind === 'runtime-context');
  session.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'synthetic' },
    content: [{ type: 'text', text: 'Summary.' }] }), { surfaceOp: { op: 'replace', startSeq: base, endSeq: base }, sourceEventSeqs: [base] });
  const restored = await run([global]);
  assert.equal(restored.length, 3);
  assert.match(restored.at(-1), /literal {{value}}/);
  assert.deepEqual(await run([global]), restored);
  assert.match((await run([])).at(-1), /Earlier runtime-context snapshots no longer apply/);
  const resumed = await run([global]);
  assert.match(resumed.at(-1), /literal {{value}}/);
  assert.equal((await run([global], 'b')).length, 1);
  await run([global], 'b', 'delegation');
  assert.ok(!offered().includes('message'), 'a delegation on the same agent cannot send a conversation message');
  assert.deepEqual(await run([global], 'a', 'schedule'), resumed, 'schedule uses the same post-compaction main session');
});
