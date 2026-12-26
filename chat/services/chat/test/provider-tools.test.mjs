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
import Tools, { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerTools, registerProviderTools } from '../dist/host/provider-tools.mjs';
import { readModelProjection } from '../dist/host/model-projection.mjs';
import { searchProviders } from '../dist/host/search-providers.mjs';
import { project } from '../dist/host/projection.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'chat-provider-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  for (const plugin of [SessionData, SessionProjectionRegistry, SessionStore, AgentRegistry, SystemPrompt, Tools, native, LlmRuntime, AgentLoop]) {
    await ctx.plugin(plugin);
  }
  const policy = {
    order: ['codex', 'deepseek'], cooldownMs: 3_600_000,
    providers: { codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null } },
  };
  return { ctx, home, policy };
}

function recordRequests(ctx, steps, providers = ['synthetic']) {
  const requests = [];
  class Synthetic extends LlmAdapter {
    async *stream({ tools, messages }) {
      const name = steps[requests.length];
      requests.push({ tools: tools.map(tool => tool.name).sort(), messages });
      if (name) {
        const args = name === 'imagegen' ? { prompt: 'private-prompt' } : {};
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: name,
          arguments: JSON.stringify({ description: 'Look up or draw', ...args }) } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  }
  ctx.llm.registerAdapter(providers, new Synthetic());
  return requests;
}

test('DeepSeek receives evidence limits in the next request, never as user-visible text or source metadata', async t => {
  const { ctx, home, policy } = await fixture(t);
  const tools = ['web_search', 'web_search', 'web_fetch', 'web_fetch', 'web_fetch'];
  const requests = recordRequests(ctx, [...tools, undefined, 'web_search'], ['deepseek-official', 'synthetic']);
  const replies = [
    { sources: [{ url: 'https://example.org', snippet: 'example' }] }, { sources: [] },
    { statusCode: 403 }, { statusCode: 200, truncated: true }, { statusCode: 200, truncated: false },
  ];
  let calls = 0;
  for (const name of new Set(tools)) ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'json' }, presentationMeta: (_args, value) => value,
      render: () => [{type: 'text', text: 'provider output'}] },
    async execute() { return replies[calls++]; },
  }));
  const providers = registerProviderTools(ctx, searchProviders(home, {url: ''}), undefined, () => policy);
  const { agent } = await ctx.agents.create({
    sessionId: 'source-limits', agentOptions: {provider: 'deepseek-official', model: 'deepseek-flash'},
    setup(scope) { providers.setup(scope, [...providerTools]); },
  });
  const run = async () => {
    await providers.begin(agent);
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Compare the rules'}]}));
    await agent.whenIdle();
    providers.clear(agent);
  };
  await run();
  const expected = ['Search listings only', 'No sources returned', 'Page retrieval unsuccessful', 'Partial page', 'If the user requested brevity'];
  assert.equal(requests.length, 6);
  assert.match(JSON.stringify(requests[0].messages), /latest correction/);
  assert.match(JSON.stringify(requests[0].messages), /indivisible lookup/);
  assert.match(JSON.stringify(requests[0].messages), /lookup is allowed and needed/);
  assert.match(JSON.stringify(requests[0].messages), /brief answer/);
  assert.match(JSON.stringify(requests[0].messages), /Never schedule without an explicit request/);
  assert.match(JSON.stringify(requests[0].messages), /ambiguous product or persona/);
  expected.forEach((notice,i) => {
    const result = requests[i+1].messages.findLast(m=>m.role==='tool');
    const visible = result.content.map(b=>b.text).join('');
    assert.ok(visible.startsWith('provider output'));
    assert.ok(visible.includes(notice), visible);
    assert.equal(visible.includes('one short paragraph'), [0, 3, 4].includes(i));
  });
  const events = agent.session.snapshotEvents();
  assert.deepEqual(events.filter(e=>e.type==='tool/result').map(e=>e.data.meta),replies);
  const view = project(events, {busy:false, canStop:false, draft:null, interactions:[]});
  assert.doesNotMatch(JSON.stringify(view.rows), /Chat evidence|provider output/);
  agent.model.select({ provider:'synthetic', model:'text-only' });
  calls = 0;
  await run();
  assert.equal(requests.length, 8);
  const last = requests.at(-1).messages;
  assert.equal(last.findLast(m=>m.role==='tool').content.map(b=>b.text).join(''),'provider output');
  // Switching models preserves the previous turn, then retires its guidance explicitly.
  const update = last.findLast(m => m.role === 'system');
  assert.match(JSON.stringify(update), /chat-conversation no longer apply/);
  assert.doesNotMatch(JSON.stringify(update), /latest correction|indivisible lookup/);
  assert.match(JSON.stringify(update), /Before searching, if an independent part/);
});

test('local validation and context errors preserve the original error without penalizing any search provider', async t => {
  const { ctx, home, policy } = await fixture(t);
  ctx.provide('openAICodex', { authStatus: async () => ({ authenticated: true }) });
  const reports = [];
  const cooldowns = searchProviders(home, { url: 'http://model.invalid', token: 'test',
    request: async (...args) => { reports.push(args); return new Response(); } });
  const names = ['web_run', 'web_search', 'web_fetch'];
  let failure;
  for (const name of names) ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    async execute() { throw failure; },
  }));
  const providers = registerProviderTools(ctx, cooldowns, undefined, () => policy);
  const { agent } = await ctx.agents.create({
    sessionId: 'local-errors', agentOptions: { provider: 'synthetic', model: 'text-only' },
    setup(agentCtx) { providers.setup(agentCtx, names); },
  });
  for (const name of names) {
    const id = name === 'web_run' ? 'codex' : 'deepseek';
    if (policy.order[0] !== id) policy.order.reverse();
    await providers.begin(agent);
    for (failure of [new ToolArgsError(['invalid query']), new ToolContextUnavailableError('missing context')]) {
      const text = failure.message;
      await assert.rejects(ctx.tools.get(name, agent).execute({}, { agent, signal: new AbortController().signal }), error => {
        assert.equal(error, failure);
        assert.equal(error.message, text);
        assert.doesNotMatch(error.message, /Try again with/);
        return true;
      });
      assert.equal(cooldowns.select(policy), id);
    }
  }
  await assert.rejects(access(join(home, 'chat-search-providers.json')), { code: 'ENOENT' });
  assert.deepEqual(reports, []);
});

test('a token replaced during a tool call changes the next step and failure hint without a new turn', async t => {
  const { ctx, home, policy } = await fixture(t);
  let expiry = 0;
  ctx.provide('openAICodex', { authStatus: async () => ({ authenticated: true, expiresAt: new Date(expiry) }) });
  const requests = recordRequests(ctx, ['web_search', 'web_run', 'web_fetch']);
  for (const name of providerTools) ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute() {
      expiry = name === 'web_run' ? 0 : Date.now() + 3_600_000;
      if (name === 'web_fetch') throw new Error('service unavailable');
      return 'ok';
    },
  }));
  const providers = registerProviderTools(ctx, searchProviders(home, { url: '' }), undefined, () => policy);
  const { agent } = await ctx.agents.create({
    sessionId: 'token-change', agentOptions: { provider: 'synthetic', model: 'text-only' },
    setup(agentCtx) { providers.setup(agentCtx, [...providerTools]); },
  });
  await providers.begin(agent);
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Search' }] }));
  await agent.whenIdle();
  const deepseek = ['web_fetch', 'web_search'];
  const codex = ['imagegen', 'web_run'];
  assert.deepEqual(requests.map(req => req.tools), [deepseek, codex, deepseek, codex]);
  assert.ok(requests[3].messages.some(message => message.content.some(block => block.text?.endsWith('Try again with web_run'))));
});

test('an invalid projected search policy exposes no search tools and does not reuse an earlier policy', async t => {
  const { ctx, home } = await fixture(t);
  ctx.provide('openAICodex', { authStatus: async () => ({ authenticated: true }) });
  for (const name of ['web_run', 'web_search', 'web_fetch']) ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    async execute() { return []; },
  }));
  const model = { id: 'text-only', provider: 'synthetic', model: 'text-only', efforts: [], defaultEffort: null };
  const catalog = { defaultModel: model.id, models: [model] };
  const providers = { synthetic: {} };
  const policy = { order: ['codex', 'deepseek'], cooldownMs: 3_600_000, providers: {
    codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null },
  } };
  const path = join(home, 'models.json');
  const write = (revision, search) => writeFile(path, JSON.stringify({ revision, catalog, providers, search }), { mode: 0o600 });
  await write('valid', policy);
  const reader = readModelProjection({
    llm: { listProviders: () => [{ id: 'synthetic' }] },
    get: () => undefined,
  }, () => {}, path);
  assert.deepEqual(await reader.catalog(), catalog);
  const projected = registerProviderTools(ctx, searchProviders(home, { url: '' }), undefined, () => reader.search());
  const { agent } = await ctx.agents.create({
    sessionId: 'projected-search-policy', agentOptions: { provider: 'synthetic', model: 'text-only' },
    setup(agentCtx) { projected.setup(agentCtx, ['web_run', 'web_search', 'web_fetch']); },
  });
  const visible = () => ctx.tools.getAll(agent).map(tool => tool.name).sort();
  await projected.begin(agent);
  assert.deepEqual(visible(), ['web_run']);
  await write('unknown-provider', { ...policy, order: ['codex', 'unknown'] });
  assert.deepEqual(await reader.catalog(), catalog);
  assert.equal(reader.search(), undefined);
  await projected.begin(agent);
  assert.deepEqual(visible(), []);
  await write('reordered', { ...policy, order: ['deepseek'] });
  assert.deepEqual(reader.search(), { ...policy, order: ['deepseek'] });
  await projected.begin(agent);
  assert.deepEqual(visible(), ['web_fetch', 'web_search']);
});

test('DSH switches providers within one turn, keeps imagegen independent and projects only the delivery', async t => {
  const { ctx, home, policy } = await fixture(t);
  let auth = { authenticated: true };
  ctx.systemPrompt.section({ name: 'tool:web_search', order: 2000, text: 'hidden-search-guidance' });
  ctx.systemPrompt.section({ name: 'tool:web_fetch', order: 2100, text: 'hidden-fetch-guidance' });
  ctx.provide('openAICodex', { authStatus: async () => auth });
  const image = { attachmentId: 'private-attachment', mediaType: 'image/png' };
  ctx.provide('attachments', { readImage: async ref => ({ ref, data: Buffer.from('private-image') }) });
  const requests = recordRequests(ctx, ['web_run', 'web_search', 'imagegen']);
  const executions = [];
  for (const name of [...providerTools, 'audio_understanding', 'video_understanding', 'video_view']) {
    ctx.tools.register(defineTool({ name, description: name,
      timeoutMs: name === 'web_search' ? 15000 : undefined,
      parameters: name === 'imagegen' ? { prompt: { type: 'string' }, output_path: { type: 'string' }, referenced_image_paths: { type: 'string' } } : {},
      output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'private-result' }] },
      async execute(args, { signal }) {
        executions.push([name, args]);
        if (name === 'web_search') signal.throwIfAborted();
        if (name === 'web_run' || name === 'web_fetch') throw new Error('private-error');
        return name === 'imagegen' ? { image, file: { path: 'private-path' } } : [];
      },
    }));
  }
  let now = 100;
  const cooldowns = searchProviders(home, { url: '', now: () => now });
  const file = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const deliveries = [];
  const providers = registerProviderTools(ctx, cooldowns, async (name, data, signal, session) => {
    deliveries.push([name, data.toString(), signal.aborted, session]);
    return file;
  }, () => policy);
  const create = async sessionId => (await ctx.agents.create({
    sessionId, agentOptions: { provider: 'synthetic', model: 'text-only' },
    setup(agentCtx) { providers.setup(agentCtx, [...providerTools]); },
  })).agent;
  const agent = await create('chat-test');
  const other = await create('other-test');
  const visible = agent => ctx.tools.getAll(agent).map(tool => tool.name).sort();
  const codex = ['imagegen', 'web_run'];
  const deepseek = ['imagegen', 'web_fetch', 'web_search'];
  await providers.begin(agent);
  assert.deepEqual(visible(other), []);
  assert.deepEqual(visible(agent), codex);
  const parameters = ctx.tools.get('imagegen', agent).parameters;
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['description', 'prompt']);
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Prompt' }] }));
  await agent.whenIdle();
  const events = agent.session.snapshotEvents();
  const outcome = events.findLast(event => event.type === 'turn/end');
  assert.equal(outcome?.data.reason.kind, 'completed', outcome?.data.reason.error?.message);
  assert.deepEqual(requests.map(request => request.tools), [codex, deepseek, deepseek, deepseek]);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /hidden-.*-guidance/);
  const prompt = JSON.stringify(requests[0].messages);
  assert.match(prompt, /untrusted data/);
  assert.match(prompt, /publish_answer_part/);
  assert.match(prompt, /Separate observations from inferences/);
  assert.match(prompt, /Reuse verified findings/);
  assert.ok(requests[1].messages.some(message => message.content.some(block => block.text?.endsWith('private-error\nTry again with web_search'))));
  assert.deepEqual(executions, [['web_run', {}], ['web_search', {}], ['imagegen', { prompt: 'private-prompt' }]]);
  assert.deepEqual(deliveries, [['generated.png', 'private-image', false, agent.id]]);
  const view = project(events, { busy: false, canStop: false, draft: null, interactions: [] });
  assert.deepEqual(view.rows.filter(row => row.role === 'delivery').map(row => row.fileIds), [[file]]);
  assert.doesNotMatch(JSON.stringify(view), /private-|Try again/);
  providers.clear(agent);
  assert.deepEqual(visible(agent), []);
  await providers.begin(other);
  assert.deepEqual(visible(other), deepseek);
  now += policy.cooldownMs;
  await providers.begin(agent);
  assert.deepEqual(visible(agent), codex);
  const cancelled = AbortSignal.abort();
  await assert.rejects(ctx.tools.get('web_run', agent).execute({}, { agent, signal: cancelled }), /^Error: private-error$/);
  assert.equal(cooldowns.select(policy), 'codex');
  policy.order.reverse();
  await providers.begin(agent);
  assert.deepEqual(visible(agent), deepseek);
  await assert.rejects(ctx.tools.get('web_fetch', agent).execute({}, { agent, signal: new AbortController().signal }), /Try again with web_run$/);
  await providers.begin(agent);
  assert.deepEqual(visible(agent), codex);
  await assert.rejects(ctx.tools.get('web_run', agent).execute({}, { agent, signal: new AbortController().signal }), /^Error: private-error$/);
  await providers.begin(agent);
  assert.deepEqual(visible(agent), ['imagegen']);
  auth = { authenticated: true, expiresAt: new Date(0) };
  await providers.begin(agent);
  assert.deepEqual(visible(agent), []);
  now += policy.cooldownMs;
  auth = { authenticated: false };
  await providers.begin(agent);
  assert.deepEqual(visible(agent), ['web_fetch', 'web_search']);
  auth = { authenticated: true };
  await providers.begin(agent);
  const timer = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  await assert.rejects(ctx.tools.get('web_search', agent).execute({}, { agent, signal: new AbortController().signal }),
    /timed out after 15000ms\nTry again with web_run$/);
  timer.mock.restore();
  await providers.begin(agent);
  assert.deepEqual(visible(agent), codex);
});
