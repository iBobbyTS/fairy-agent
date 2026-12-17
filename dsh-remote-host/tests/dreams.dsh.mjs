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
let version = 1;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  if (req.url === '/v1/dream/ingest') {
    collected.push(payload);
    return res.end(JSON.stringify({ ok: true }));
  }
  assert.equal(req.url, '/v1/dream/context');
  const dreams = version ? [{ id: 'code:unit:' + payload.scope, version, text: '项目约定 {{literal}}' }] : [];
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
  // Unrelated bridge/notification dependencies, no registry URL or live agent.
  ctx.provide('webServer', { port: 0 });
  ctx.provide('connection', {});
  ctx.provide('agents', { get: () => undefined });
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
  console.log('PASS: Desktop plugin loaded, real session events, version admission, compaction rebuild and withdrawal');
} finally {
  detach?.();
  await data?.close();
  await ctx.fiber.dispose();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
