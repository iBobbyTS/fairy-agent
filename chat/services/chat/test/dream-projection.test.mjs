import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import { registerMemoryPrompt } from '../dist/host/dream-client.mjs';

test('the DSH loop retains unchanged versions and clears the active view when the service disappears', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry, SessionStore, AgentRegistry, SystemPrompt, Tools, native, LlmRuntime, AgentLoop]) {
    await ctx.plugin(plugin);
  }
  const requests = [];
  class Synthetic extends LlmAdapter {
    async *stream({ messages }) {
      requests.push(messages);
      yield { type: 'block-start', blockType: 'text', index: 0 };
      yield { type: 'text-delta', text: 'Acknowledged', index: 0 };
      yield { type: 'block-end', block: { type: 'text', text: 'Acknowledged' }, index: 0 };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['synthetic'], new Synthetic());
  let recent = '';
  let dreams = [{ id: 'code:global', version: 1, text: 'global-marker' }, { id: 'chat:unit:one', version: 1, text: 'local-marker' }];
  const { agent } = await ctx.agents.create({ sessionId: 'chat-projection', agentOptions: { provider: 'synthetic', model: 'example' },
    setup({ systemPrompt }, agent) {
      registerMemoryPrompt(systemPrompt, agent.session, () => recent, () => ({ scope: 'one', items: dreams }));
    } });
  const send = async () => {
    const index = requests.length;
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Prompt' }] }));
    await agent.whenIdle();
    const outcome = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end');
    assert.equal(outcome?.data.reason.kind, 'completed', outcome?.data.reason.error?.message);
    assert.equal(requests.length, index + 1);
    return requests[index].filter(message => message.source.kind === 'runtime-context').map(message => message.content[0].text);
  };
  const first = await send();
  assert.equal(first.length, 1);
  assert.match(first[0], /global-marker.*local-marker/);
  assert.deepEqual(await send(), first);
  dreams[1] = { ...dreams[1], version: 2, text: 'new-local' };
  const changed = await send();
  assert.equal(changed.length, 2);
  assert.match(changed[0], /global-marker/);
  assert.match(changed[1], /new-local/);
  assert.doesNotMatch(changed[1], /global-marker|local-marker/);
  recent = 'follow-up';
  const updated = await send();
  assert.equal(updated.length, 3);
  assert.match(updated[2], /follow-up/);
  assert.doesNotMatch(updated[2], /new-local|global-marker/);
  // Shadow the first Dream evidence, but keep the newer delta on the DSH surface. Its active list alone
  // cannot establish that the unchanged global text is still available after a checkpoint.
  const removed = agent.session.surface.nodes.slice(1, 4);
  agent.session.append('user/message', createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'compact' },
    content: [{ type: 'text', text: 'Earlier conversation summary' }] }), {
    surfaceOp: { op: 'replace', startSeq: removed[0], endSeq: removed.at(-1) }, sourceEventSeqs: removed,
  });
  const restored = await send();
  assert.match(restored.at(-1), /global-marker.*new-local/);
  assert.deepEqual(await send(), restored);
  dreams = [];
  recent = '';
  const cleared = await send();
  assert.equal(cleared.length, restored.length + 1);
  assert.doesNotMatch(cleared.at(-1), /follow-up|new-local|global-marker|chat:unit/);
});
