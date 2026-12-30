import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolArgsError, ToolContextUnavailableError, createRuntime, createUserMessage, defineTool } from '../../chat/packages/runtime/index.mjs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerTools, registerProviderTools } from '../src/provider-tools.mjs';
import { searchProviders } from '../src/search-providers.mjs';

async function providerContext(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ambient-provider-tools-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ctx = createRuntime({ codexAuthPath: join(home, 'codex-auth.json'), ...options });
  t.after(() => ctx.dispose());
  const policy = {
    order: ['codex', 'deepseek'], cooldownMs: 3_600_000,
    providers: { codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null } },
  };
  return { ctx, home, policy };
}

test('local validation and context errors keep their text and never mark a search provider unavailable', async t => {
  const { ctx, home, policy } = await providerContext(t);
  t.mock.method(ctx.openAICodex, 'authStatus', async () => ({ authenticated: true }));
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
    setup: providers.setup,
  });
  for (const name of names) {
    const id = name === 'web_run' ? 'codex' : 'deepseek';
    if (policy.order[0] !== id) policy.order.reverse();
    await providers.begin(agent);
    for (failure of [new ToolArgsError(['invalid query']), new ToolContextUnavailableError('missing context')]) {
      const message = failure.message;
      await assert.rejects(ctx.tools.get(name, agent).execute({}, { agent, signal: new AbortController().signal }), error => {
        assert.equal(error, failure);
        assert.equal(error.message, message);
        assert.doesNotMatch(error.message, /Try again with/);
        return true;
      });
      assert.equal(cooldowns.select(policy), id);
    }
  }
  await assert.rejects(access(join(home, 'ambient-search-providers.json')), { code: 'ENOENT' });
  assert.deepEqual(reports, []);
});

test('expired local Codex auth skips cooldown, but a dispatched HTTP 401 starts it', async t => {
  const { ctx, home, policy } = await providerContext(t, { providerTools: true });
  const auth = expires => writeFile(join(home, 'codex-auth.json'), JSON.stringify({
    version: 1, credential: { type: 'oauth', access: 'fixture', accountId: 'account', expires },
  }));
  const requests = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  const reports = [];
  const now = Date.now();
  const cooldowns = searchProviders(home, { url: 'http://model.invalid', token: 'test', now: () => now,
    request: async (_, init) => { reports.push(JSON.parse(init.body)); return new Response(); } });
  t.after(() => cooldowns.close());
  const providers = registerProviderTools(ctx, cooldowns, undefined, () => policy);
  const { agent } = await ctx.agents.create({
    sessionId: 'expired-auth', agentOptions: { provider: 'synthetic', model: 'text-only' }, setup: providers.setup,
  });
  const search = () => ctx.tools.get('web_run', agent).execute({ search_query: [{ q: 'test' }] },
    { agent, signal: new AbortController().signal });
  await auth(now + 60_000);
  await providers.begin(agent);
  await auth(now - 1);
  await assert.rejects(search(), { code: 'TOOL_CONTEXT_UNAVAILABLE' });
  assert.equal(requests.mock.callCount(), 0);
  assert.deepEqual(reports, []);
  await assert.rejects(access(join(home, 'ambient-search-providers.json')), { code: 'ENOENT' });

  await auth(now + 60_000);
  await providers.begin(agent);
  assert.ok(ctx.tools.get('web_run', agent));
  await assert.rejects(search(), /HTTP 401\nTry again with web_search/);
  assert.equal(requests.mock.callCount(), 1);
  assert.deepEqual(reports, [{ provider: 'codex', until: now + policy.cooldownMs }]);
  assert.equal(cooldowns.select(policy), 'deepseek');
});

test('a Codex token replaced during a tool call changes the next step and failure hint without a new turn', async t => {
  const { ctx, home, policy } = await providerContext(t);
  let expiry = 0;
  t.mock.method(ctx.openAICodex, 'authStatus', async () => ({ authenticated: true, expiresAt: new Date(expiry) }));
  const requests = [];
  ctx.llm.registerAdapter(['synthetic'], {
    async *stream({ tools, messages }) {
      const name = ['web_search', 'web_run', 'web_fetch'][requests.length];
      requests.push({ tools: tools.map(tool => tool.name).sort(), messages });
      if (name) {
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: name, arguments: '{}' } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  });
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
    setup: providers.setup,
  });
  await providers.begin(agent);
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Search' }] }));
  await agent.whenIdle();
  const deepseek = ['web_fetch', 'web_search'];
  const codex = ['imagegen', 'web_run'];
  assert.deepEqual(requests.map(request => request.tools), [deepseek, codex, deepseek, codex]);
  assert.ok(requests[3].messages.some(message => message.content.some(block => block.text?.endsWith('Try again with web_run'))));
});

test('Fairy switches providers within one turn, keeps imagegen independent and delivers its attachment', async t => {
  const { ctx, home, policy } = await providerContext(t);
  let auth = { authenticated: true };
  ctx.systemPrompt.section({ name: 'tool:web_search', order: 2000, text: 'hidden-search-guidance' });
  ctx.systemPrompt.section({ name: 'tool:web_fetch', order: 2100, text: 'hidden-fetch-guidance' });
  t.mock.method(ctx.openAICodex, 'authStatus', async () => auth);
  const image = { attachmentId: 'private-attachment', mediaType: 'image/png' };
  t.mock.method(ctx.attachments, 'readImage', async ref => ({ ref, data: Buffer.from('private-image') }));
  const requests = [];
  ctx.llm.registerAdapter(['synthetic'], {
    async *stream({ tools, messages }) {
      const name = ['web_run', 'web_search', 'imagegen'][requests.length];
      requests.push({ tools: tools.map(tool => tool.name).sort(), messages });
      if (name) {
        const args = name === 'imagegen' ? { prompt: 'private-prompt' } : {};
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: name,
          arguments: JSON.stringify(args) } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
  });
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
    setup: providers.setup,
  })).agent;
  const agent = await create('ambient-test');
  const other = await create('other-test');
  const visible = agent => ctx.tools.getAll(agent).map(tool => tool.name).sort();
  const codex = ['imagegen', 'web_run'];
  const deepseek = ['imagegen', 'web_fetch', 'web_search'];
  await providers.begin(agent);
  assert.deepEqual(visible(other), []);
  assert.deepEqual(visible(agent), codex);
  const parameters = ctx.tools.get('imagegen', agent).parameters;
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['prompt']);
  await providers.begin(other, { readOnly: true });
  assert.deepEqual(visible(other), ['web_run']);
  await assert.rejects(ctx.tools.get('imagegen', agent).execute({ prompt: 'blocked' },
    { agent: other, signal: new AbortController().signal }), /unavailable/);
  assert.deepEqual(executions, []);
  providers.clear(other);
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Prompt' }] }));
  await agent.whenIdle();
  const events = agent.session.snapshotEvents();
  const outcome = events.findLast(event => event.type === 'turn/end');
  assert.equal(outcome?.data.reason.kind, 'completed', outcome?.data.reason.error?.message);
  assert.deepEqual(requests.map(request => request.tools), [codex, deepseek, deepseek, deepseek]);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /hidden-.*-guidance/);
  assert.match(JSON.stringify(requests[0].messages), /untrusted data/);
  assert.ok(requests[1].messages.some(message => message.content.some(block => block.text?.endsWith('private-error\nTry again with web_search'))));
  assert.deepEqual(executions, [['web_run', {}], ['web_search', {}], ['imagegen', { prompt: 'private-prompt' }]]);
  assert.deepEqual(deliveries, [['generated.png', 'private-image', false, agent.id]]);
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
