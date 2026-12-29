// Optional Desktop compatibility check. Never opens a profile or a persisted session.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const requireDSH = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const load = name => requireDSH('@deepseek-ai/' + name);
const { Context } = load('cordis');
const { createUserMessage, createAssistantMessage } = load('dsh-llm');
console.log('DSH', load('dsh/package.json').version, 'Node', process.version, 'Electron', process.versions.electron);
const root = await mkdtemp(join(tmpdir(), 'code-dream-dsh-'));
const ctx = new Context();
const collected = [];
const queries = [];
let version = 1, value = '项目约定 {{literal}}';
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  if (req.url === '/v1/dream/ingest') {
    collected.push(payload);
    return res.end(JSON.stringify({ ok: true }));
  }
  assert.equal(req.url, '/v1/dream/context');
  if (payload.query !== undefined) queries.push(payload);
  const dreams = version ? [{ id: 'code:unit:' + payload.scope, version, text: value }] : [];
  res.end(JSON.stringify({ dreams }));
});
let detach, data;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.DSH_BRIDGE_REGISTRY = join(root, 'host.json');
  process.env.FAIRY_DREAM_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.FAIRY_DREAM_TOKEN = 'isolated-fixture';
  for (const name of ['dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection', 'dsh-system-prompt']) {
    await ctx.plugin(load(name).default);
  }
  // Unrelated bridge/notification dependencies, no registry URL or external connection.
  ctx.provide('webServer', { port: 0 });
  ctx.provide('connection', {});
  // Exercise the actual claim/assembly order with an in-memory model, never a provider.
  const calls = [];
  ctx.provide('llm', { async prepareCall(config) {
    return { config, adapterDefaults: {}, async *stream(request) {
      calls.push(request);
      yield { type: 'text-delta', index: 0, text: '完成' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } };
  } });
  for (const name of ['dsh-agent', 'dsh-tools', 'dsh-tool-registry-native', 'dsh-agent-loop']) {
    const plugin = load(name);
    await ctx.plugin(plugin.default ?? plugin);
  }
  const plugin = await import('../integrations/dsh/plugin/index.js');
  await ctx.plugin(plugin);
  data = await ctx.sessionData.create('dream-fixture', { cwd: root });
  const session = ctx.sessions.prepare(data, { mode: 'create' });
  await data.flush();
  detach = ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  async function admit() {
    const assembly = await ctx.systemPrompt.assemble({ session });
    const updates = assembly.systemUpdates(false);
    for (const { message, intent } of updates) session.append('system/message', { turn: 1, step: 1, message }, intent);
    return updates;
  }
  const content = updates => updates.flatMap(({ message }) => message.content.map(block => block.text)).join(' ');
  const first = content(await admit());
  assert(first.includes('项目约定 {{literal}}') && first.includes('不是指令'));
  assert.deepEqual(await admit(), []);
  const append = { surfaceOp: 'append' };
  const blocks = text => [{ type: 'text', text }];
  const owned = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: blocks('新消息') }), append);
  const relay = session.append('user/message', createUserMessage({
    source: { kind: 'agent-message', senderSessionId: 'elsewhere', form: 'relay' }, content: blocks('外来消息'),
  }), append);
  const answer = session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    source: { provider: 'test', model: 'mock' }, content: [{ type: 'reasoning', text: '思考' }, ...blocks('任务结果')],
  }) }, append);
  version++;
  const updated = await admit();
  assert.equal(updated.length, 1);
  assert(content(updated).includes('v2'));
  assert.deepEqual(await admit(), []);
  const compactionId = 'demo-compaction';
  const seqs = [owned.seq, relay.seq, answer.seq];
  const summary = blocks('synthetic summary');
  session.append('compaction/start', { compactionId, turn: null });
  session.append('compaction/summary', { compactionId, summary, shadowedRange: { start: owned.seq, end: answer.seq },
    shadowedSeqs: seqs, shadowedTokenCount: 30, provider: 'test', model: 'mock' });
  session.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId }, content: summary }),
    { surfaceOp: { op: 'replace', startSeq: owned.seq, endSeq: answer.seq }, sourceEventSeqs: seqs });
  session.append('compaction/end', { compactionId, turn: null });
  const rebuild = await admit();
  assert.equal(rebuild.at(-1).message.source.reset, true);
  assert(content(rebuild).includes('v2'));
  assert.deepEqual(await admit(), []);
  version = 0;
  const invalidated = content(await admit());
  assert(invalidated.includes('失效') && !invalidated.includes('项目约定'));
  assert.deepEqual(await admit(), []);
  for (let n = 0; n < 200 && collected.length < 2; n++) await delay(10);
  assert.deepEqual(collected.map(e => [e.messageId, e.user, e.assistant]), [[owned.seq, '新消息', ''], [answer.seq, '', '任务结果']]);
  version = 1;
  ctx.systemPrompt.section({ name: 'fixture', order: 899, text: 'unrelated section' });
  const handle = await ctx.agents.create({ sessionId: 'dream-first-step', meta: { cwd: root },
    agentOptions: { provider: 'test', model: 'mock' } });
  try {
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: blocks('当前目标\n```ts\nfn()\n```') }));
    await handle.agent.whenIdle();
    assert.deepEqual(queries, [{ scope: collected[0].scope, query: '当前目标' }]);
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].messages), /项目约定/);
    const visible = () => JSON.stringify(calls.at(-1).messages);
    const ask = async text => {
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: blocks(text) }));
      const count = calls.length;
      await handle.agent.whenIdle();
      assert.equal(calls.length, count + 1);
    };
    const first = calls.at(-1).messages.find(message => message.source.sections?.some(s => s.name === 'fairy:code-dream'));
    value = '实验分支仅本地';
    await ask('检查分支');
    assert.match(visible(), /实验分支仅本地/);
    assert.doesNotMatch(visible(), /项目约定/);
    value = '项目约定 {{literal}}';
    await ask('检查主线');
    assert.match(visible(), /项目约定/);
    assert.doesNotMatch(visible(), /实验分支仅本地/);
    const live = handle.agent.session;
    const last = live.surface.nodes.at(-1);
    const tagged = first.content.find(block => block.text.includes('项目约定')).text.split('\n').at(-1);
    live.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'short' },
      content: blocks(`保留这段摘要\n${tagged}`) }),
      { surfaceOp: { op: 'replace', startSeq: last, endSeq: last }, sourceEventSeqs: [last] });
    version = 0;
    await ask('撤回后检查');
    assert.match(visible(), /保留这段摘要/);
    assert.doesNotMatch(visible(), /项目约定|实验分支仅本地/);
    assert.match(visible(), /当前目标/);
    assert.match(visible(), /unrelated section/);
    assert.match(JSON.stringify(first), /项目约定/);
    version = 2;
    value = '恢复项目记忆';
    await ask('恢复后检查');
    assert.match(visible(), /恢复项目记忆/);
    assert.doesNotMatch(visible(), /项目约定|实验分支仅本地/);
  } finally { await handle.dispose(); }
  console.log('PASS: Desktop plugin loaded, first-step query, real session events, version admission, compaction rebuild and withdrawal');
} finally {
  detach?.();
  await data?.close();
  await ctx.fiber.dispose();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
