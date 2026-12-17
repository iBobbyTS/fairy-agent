import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { createDshDriver } from '../src/dsh.mjs';

// Exercise the Ambient driver with the real DSH loop, request assembly and tool registry.
// Only the model stream and the session observer are synthetic.
test('Ambient offers only the selected search tool and switches within the turn after failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-driver-providers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projection = join(directory, 'models.json');
  const search = { order: ['codex', 'deepseek'], cooldownMs: 3_600_000, providers: {
    codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null },
  } };
  await writeFile(projection, JSON.stringify({
    revision: 'driver-search-revision',
    catalog: { defaultModel: 'synthetic:text-only', models: [{
      id: 'synthetic:text-only', provider: 'synthetic', model: 'text-only', name: 'text-only',
      efforts: [], defaultEffort: null,
    }] },
    providers: { synthetic: {} },
    search,
  }), { mode: 0o600 });
  const home = join(directory, 'dsh-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const environment = { AMBIENT_MODEL_PROJECTION: projection, DSH_HOME: home,
    AMBIENT_MODEL_MANAGEMENT_URL: '', MODEL_SERVICE_TOKEN: '' };
  const savedEnvironment = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
  const savedRoute = ['AMBIENT_MODEL_PROVIDER', 'AMBIENT_MODEL'].map(key => [key, process.env[key]]);
  Object.assign(process.env, environment);
  delete process.env.AMBIENT_MODEL_PROVIDER;
  delete process.env.AMBIENT_MODEL;
  t.after(() => {
    for (const [key, value] of [...savedEnvironment, ...savedRoute]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const ctx = new Context();
  const requests = [];
  let pendingTool;
  ctx.provide('llm', {
    listProviders: () => [{ id: 'synthetic' }],
    async prepareCall(config) {
      return { config, adapterDefaults: {}, async *stream(request) {
        requests.push(request);
        if (pendingTool && request.tools.some(tool => tool.name === pendingTool)) {
          const name = pendingTool;
          pendingTool = undefined;
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: name, arguments: '{}' } };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
        } else {
          yield { type: 'text-delta', index: 0, text: 'Done' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      } };
    },
  });
  ctx.provide('sessionQuery', { async listSessions() { return []; }, async observeSession(id) {
    return { events: ctx.agents.get(id).session.snapshotEvents(), [Symbol.dispose]() {} };
  } });
  await ctx.plugin(SystemPrompt, { includeRuntimeContext: false, includeHarnessIdentity: false });
  for (const plugin of [SessionData, SessionStore, SessionProjections, Agents, Tools, native, AgentLoop]) await ctx.plugin(plugin);
  ctx.provide('openAICodex', { authStatus: async () => ({ authenticated: true }) });
  ctx.provide('attachments', { readImage: async ref => ({ ref, data: Buffer.from('unused') }) });
  for (const name of ['web_run', 'web_search', 'web_fetch', 'imagegen', 'audio_understanding', 'video_understanding', 'other_tool']) {
    ctx.tools.register({ name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      async execute() { if (name === 'web_run') throw new Error('network down'); return ''; } });
  }
  const driver = createDshDriver(ctx);
  t.after(async () => { await driver.close(); await ctx.fiber.dispose(); });
  const offered = request => request.tools.map(tool => tool.name)
    .filter(name => ['web_run', 'web_search', 'web_fetch', 'imagegen'].includes(name)).sort();
  const run = (pending) => { pendingTool = pending; return driver.run({ assistant: { id: 'a', name: 'A' },
    run: { kind: 'message' }, instruction: 'Search the web.', availableSources: [], signal: new AbortController().signal }); };

  const started = Date.now();
  assert.equal(await run('web_run'), 'Done');
  assert.equal(requests.length, 2);
  assert.deepEqual(offered(requests[0]), ['imagegen', 'web_run']);
  assert.deepEqual(offered(requests[1]), ['imagegen', 'web_fetch', 'web_search']);
  for (const request of requests) {
    for (const name of ['audio_understanding', 'video_understanding', 'other_tool']) {
      assert.ok(!request.tools.some(tool => tool.name === name), name + ' stays out of the Agent tool set');
    }
  }
  assert.match(JSON.stringify(requests[1].messages), /network down\\nTry again with web_search/);
  const marks = JSON.parse(await readFile(join(home, 'ambient-search-providers.json'), 'utf8'));
  assert.ok(marks.codex >= started + search.cooldownMs && marks.codex <= Date.now() + search.cooldownMs);
  const agent = ctx.agents.get('ambient-a');
  assert.equal(ctx.tools.get('web_run', agent), undefined, 'idle agents expose no provider tools');
  assert.equal(ctx.tools.get('message', agent), undefined, 'idle agents expose no Ambient tools');

  assert.equal(await run(), 'Done');
  assert.deepEqual(offered(requests[2]), ['imagegen', 'web_fetch', 'web_search']);

});