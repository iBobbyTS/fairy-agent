import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRuntime, createUserMessage, defineTool } from '../index.mjs';

const selection = { provider: 'local', model: 'probe' };
const stop = { type: 'finish', reason: { kind: 'stop' } };
const answer = text => ({ type: 'block-end', index: 0, block: { type: 'text', text } });
const call = id => ({ type: 'block-end', index: Number(id), block: { type: 'tool-call', name: 'write', id, arguments: '{}' } });

test('stop during a write closes outstanding calls without dispatching the rest, even on resume', async t => {
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const entered = Promise.withResolvers();
  let writes = 0;
  ctx.tools.register(defineTool({ name: 'write', description: 'Test write', parameters: {},
    async execute(_, { signal }) {
      writes++;
      entered.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  }));
  let requests = 0;
  ctx.llm.registerAdapter(['local'], { async *stream() {
    if (requests++ === 0) { yield call('0'); yield call('1'); yield { type: 'finish', reason: { kind: 'tool-calls' } }; }
    else { yield answer('Checked'); yield stop; }
  } });
  const handle = await ctx.agents.create({ sessionId: 'orders', agentOptions: selection });
  handle.agent.followup(createUserMessage('Write'));
  await entered.promise;
  handle.agent.steer(createUserMessage('Must not leak into another turn'));
  handle.agent.cancel();
  await handle.agent.whenIdle();
  assert.equal(handle.agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
  await handle.dispose();
  const { agent } = await ctx.agents.resume({ resumeSessionId: 'orders', agentOptions: selection });
  agent.followup(createUserMessage('Check status only'));
  await agent.whenIdle();
  assert.equal(writes, 1);
  const view = agent.session.deriveMessages();
  assert.deepEqual(view.filter(m => m.role === 'tool').map(m => [m.toolCallId, m.isError]), [['0', true], ['1', true]]);
  assert.doesNotMatch(JSON.stringify(view), /Must not leak/);
  assert.equal(view.at(-1).content[0].text, 'Checked');
});

test('a failed compaction retains the admitted input and previous turns without sending an oversize request', async t => {
  const ctx = createRuntime({ countTokens: s => s.length, summarize: async () => { throw new Error('failed handoff'); } });
  t.after(() => ctx.dispose());
  let requests = 0;
  ctx.llm.registerAdapter(['local'], {
    resolveModelInfo: () => ({ context: { contextWindow: requests ? 1200 : 9000 } }),
    async *stream() { requests++; yield answer('completed '.repeat(200)); yield stop; },
  });
  const { agent } = await ctx.agents.create({ agentOptions: selection });
  for (const q of ['Initial', 'Do not lose this question']) { agent.followup(createUserMessage(q)); await agent.whenIdle(); }
  assert.equal(requests, 1);
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
  const messages = agent.session.deriveMessages();
  assert.equal(messages.at(-1).content[0].text, 'Do not lose this question');
  assert.equal(messages.at(-2).content[0].text, 'completed '.repeat(200));
});

test('competing resumes cannot share the same active session or grants', async t => {
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const handle = await ctx.agents.create({ sessionId: 'held', agentOptions: selection });
  await assert.rejects(ctx.agents.resume({ resumeSessionId: 'held', agentOptions: selection }), /active/);
  assert.equal(ctx.agents.get('held'), handle.agent);
});
