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
import { createInteractiveGuide } from '../dist/host/interactive-guide.mjs';

test('interactive reference follows the answering model, active turn and visualization preference', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry, SessionStore, AgentRegistry, SystemPrompt, Tools, native, LlmRuntime, AgentLoop]) {
    await ctx.plugin(plugin);
  }
  const spec = 'Widget library: full syntax and examples';
  const guide = createInteractiveGuide(spec, true);
  const turns = registerTurnTools(ctx, [], undefined, undefined, guide);
  const { agent } = await ctx.agents.create({ sessionId: 'interactive',
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' } });
  const available = () => ctx.tools.get(guide.tool.name, agent);
  assert.equal(available(), undefined);
  const standard = createInteractiveGuide(spec, false);
  assert.match(standard.text(agent, 'Default'), /openui_reference/);
  assert.doesNotMatch(standard.text(agent, 'Default'), /preview_ui/);
  assert.ok(!standard.text(agent, 'Default').includes(spec));
  assert.match(standard.text(agent, 'Default'), /restore widget state/);
  assert.equal(standard.enabled(agent, 'Default'), true);
  assert.equal(standard.enabled(undefined, 'Default'), false);
  assert.ok(standard.text(undefined, 'Default').startsWith(spec));
  turns.set(agent, { personalization: { visualization: 'Default' } });
  const hint = guide.text(agent, 'Default');
  assert.match(hint, /openui_reference/);
  assert.match(hint, /preview_ui/);
  assert.match(hint, /do not update a source file/);
  assert.ok(!hint.includes(spec));
  const text = await available().execute({ description: 'Read components' }, { agent, signal: new AbortController().signal });
  assert.ok(text.startsWith(spec));
  assert.match(text, /Text sizes stop at "lg"/);
  turns.set(agent, { personalization: { visualization: 'Simple' } });
  assert.equal(available(), undefined);
  assert.equal(guide.text(agent, 'Simple'), '');
  agent.model.select({ provider: 'openai-codex', model: 'gpt-6.2-sol' });
  turns.set(agent, { personalization: { visualization: 'Default' } });
  assert.equal(available(), undefined);
  assert.ok(guide.text(agent, 'Default').startsWith(spec));
  agent.model.select({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
  turns.set(agent, { personalization: { visualization: 'Default' } });
  assert.ok(available());
  assert.doesNotMatch(standard.text(agent, 'Default'), /preview_ui/);
  turns.set(agent);
  assert.equal(available(), undefined);
});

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
