import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import Agents from '@deepseek-ai/dsh-agent';
import Tools, { defineTool } from '@deepseek-ai/dsh-tools';
import * as native from '@deepseek-ai/dsh-tool-registry-native';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { createDshDriver } from '../src/dsh.mjs';

const fileId = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';

test('a Codex imagegen tool on any Ambient model delivers its attachment through Chat into a conversation card', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-driver-imagegen-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const projection = join(directory, 'models.json');
  const home = join(directory, 'dsh-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(projection, JSON.stringify({
    revision: 'driver-imagegen-revision',
    catalog: { defaultModel: 'synthetic:text-only', models: [{
      id: 'synthetic:text-only', provider: 'synthetic', model: 'text-only', name: 'text-only',
      efforts: [], defaultEffort: null,
    }] },
    providers: { synthetic: {} },
  }), { mode: 0o600 });
  const llmRequests = [];
  const deliveries = [];
  const token = 't'.repeat(32);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveries.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: fileId, name: 'generated.png' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const environment = {
    AMBIENT_MODEL_PROJECTION: projection, DSH_HOME: home,
    AMBIENT_MODEL_MANAGEMENT_URL: '', MODEL_SERVICE_TOKEN: '',
    FAIRY_CHAT_URL: 'http://127.0.0.1:' + server.address().port, FAIRY_INTEROP_TOKEN: token,
  };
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
  ctx.provide('llm', {
    listProviders: () => [{ id: 'synthetic' }],
    async prepareCall(config) {
      return { config, adapterDefaults: {}, async *stream(request) {
        llmRequests.push(request);
        if (llmRequests.length === 1) {
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: 'imagegen', id: 'imagegen', arguments: JSON.stringify({ prompt: 'Draw a cat' }) } };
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
  ctx.provide('attachments', { readImage: async ref => ({ ref, data: Buffer.from('png-bytes') }) });
  const executions = [];
  ctx.tools.register(defineTool({
    name: 'imagegen', description: 'imagegen',
    parameters: {
      prompt: { type: 'string', required: true },
      num_last_images_to_include: { type: 'integer' },
      output_path: { type: 'string' },
      referenced_image_paths: { type: 'array', items: { type: 'string' } },
    },
    output: { schema: { type: 'json' }, render: () => [] },
    async execute(args) {
      executions.push(args);
      return { image: { attachmentId: 'private-attachment', mediaType: 'image/png' }, file: { path: 'private-path' } };
    },
  }));
  const driver = createDshDriver(ctx);
  t.after(async () => { await driver.close(); await ctx.fiber.dispose(); });
  const delivered = [];
  const result = await driver.run({
    assistant: { id: 'assistant-1', name: '☃ Work' }, run: { kind: 'message', assistantId: 'assistant-1' }, instruction: 'Draw a cat.',
    availableSources: [], signal: new AbortController().signal, delivered(ids) { delivered.push(...ids); },
  });
  assert.equal(result, 'Done');
  assert.equal(llmRequests.length, 2);
  const imagegen = llmRequests[0].tools.find(tool => tool.name === 'imagegen');
  assert.ok(imagegen, 'imagegen is available to the text-only model');
  assert.deepEqual(Object.keys(imagegen.parameters.properties).sort(), ['num_last_images_to_include', 'prompt']);
  assert.equal(llmRequests.some(request => request.tools.some(tool => ['web_run', 'web_search', 'web_fetch'].includes(tool.name))), false);
  assert.equal(llmRequests.some(request => request.tools.some(tool => ['audio_understanding', 'video_understanding'].includes(tool.name))), false);
  assert.equal(llmRequests[1].tools.some(tool => tool.name === 'imagegen'), true);
  assert.deepEqual(executions, [{ prompt: 'Draw a cat' }]);
  assert.deepEqual(delivered, [fileId]);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].url, '/internal/v1/execution/deliver');
  assert.equal(deliveries[0].method, 'POST');
  assert.equal(deliveries[0].headers.authorization, 'Bearer ' + token);
  assert.equal(deliveries[0].headers['content-type'], 'application/octet-stream');
  assert.equal(deliveries[0].headers['x-fairy-file-name'], 'generated.png');
  assert.deepEqual(JSON.parse(decodeURIComponent(deliveries[0].headers['x-fairy-output'])), { name: 'generated.png' });
  assert.deepEqual(JSON.parse(deliveries[0].headers['x-fairy-file-source']), { assistantId: 'assistant-1', assistantName: '☃ Work' });
  assert.equal(deliveries[0].body, 'png-bytes');
});