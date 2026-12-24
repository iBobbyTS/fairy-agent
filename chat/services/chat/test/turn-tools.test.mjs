import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import { createConnectorTools } from '../dist/host/connector-tools.mjs';
import { chatDateContext, registerTurnTools } from '../dist/host/plugin.mjs';

test('Chat date context follows UTC rollover and is stable within the day', () => {
  const before = chatDateContext(new Date('2026-12-31T17:59:59-06:00'));
  const after = chatDateContext(new Date('2026-12-31T18:00:00-06:00'));
  assert.match(before, /UTC date: 2026-12-31/);
  assert.match(after, /UTC date: 2027-01-01/);
  assert.equal(after, chatDateContext(new Date('2027-01-01T23:59:59Z')));
});

test('an Agent sees only authorized turn tools and cannot inherit them from a prior turn or another Agent', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry, SessionStore, AgentRegistry, SystemPrompt, Tools, native, LlmRuntime, AgentLoop]) {
    await ctx.plugin(plugin);
  }
  const { tools } = createConnectorTools('https://connector.invalid', 'x'.repeat(32), () => undefined);
  const send = tools.find(tool => tool.definition.name === 'connector_send_email');
  const turn = registerTurnTools(ctx, [send], { ...send.definition, name: 'run_container' },
    { ...send.definition, name: 'delegate_task' });
  const names = ['connector_send_email', 'run_container', 'delegate_task'];
  const create = async sessionId => (await ctx.agents.create({
    sessionId, agentOptions: { provider: 'synthetic', model: 'example' },
    setup(agentCtx) { agentCtx.tools.restrict({ allow: names }); },
  })).agent;
  const first = await create('chat-first');
  const other = await create('chat-other');
  const visible = agent => ctx.tools.getAll(agent).map(tool => tool.name).sort();
  const connectorRun = { writable: false, sources: [{ kind: 'mail', allowAutoReply: true }] };
  turn.set(first, { connectorRun });
  assert.deepEqual(visible(first), []);
  connectorRun.writable = true;
  turn.set(first, { connectorRun, nativeReady: true, delegationAllowed: true });
  assert.deepEqual(visible(first), [...names].sort());
  assert.deepEqual(visible(other), []);
  for (const name of names) assert.ok(ctx.tools.get(name, first).parameters.required.includes('description'));
  connectorRun.sources[0].allowAutoReply = false;
  turn.set(first, { connectorRun, nativeReady: true });
  assert.deepEqual(visible(first), ['run_container']);
  turn.set(first);
  assert.deepEqual(visible(first), []);
});
