import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { BlockAssembler, chunkHasVisibleText, createAssistantMessage, createModels, createSystemMessage,
  createUserMessage, runFirstVisibleTime } from '../llm.mjs';

const official = { provider: 'deepseek-official', model: 'deepseek-flash' };
const go = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const codex = { provider: 'openai-codex', model: 'gpt-6.3-astra' };
const tools = [{ name: 'read', description: 'Read text', parameters: { type: 'object', properties: { id: { type: 'number' } } } }];
const image = { type: 'image', attachment: { mediaType: 'image/png', attachmentId: 'fixture' } };
const messages = [createSystemMessage('Rules'), createUserMessage([{ type: 'text', text: 'Read' }, image])];
const attachments = { async readImage(ref) { return { ref, data: Buffer.from([0, 1, 2]) }; } };
const result = { role: 'tool', name: 'read', toolCallId: 'call', content: [{ type: 'text', text: 'Result' }] };
async function homeFor(t) {
  const home = await mkdtemp(join(tmpdir(), 'fairy-llm-'));
  t.after(() => rm(home, { recursive: true }));
  return home;
}

function sse(events) {
  const bytes = Buffer.from(events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\r\n\r\n`).join(''));
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 11) controller.enqueue(bytes.subarray(offset, offset + 11));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(llm, options) {
  const chunks = await Array.fromAsync(llm.stream(options));
  const assembler = new BlockAssembler();
  for (const chunk of chunks) assembler.push(chunk);
  assert.equal(chunks.filter(c => c.type === 'finish').length, 1);
  assert.equal(chunks.at(-1).type, 'finish');
  return { chunks, blocks: assembler.blocks(), finish: assembler.finish, usage: assembler.usage };
}

const start = { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 4 } } };
const callEvents = [start,
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '推理' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"id":' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' }];
const textEvents = [start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '完成' } },
  { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  { type: 'message_stop' }];

test('DeepSeek Messages streams signed thinking and tools, replays only authorized media and counts cache once', async () => {
  const requests = [];
  const { llm } = createModels({ attachments, env: { DEEPSEEK_API_KEY: 'fixture' }, fetch: async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return sse(requests.length === 1 ? callEvents : textEvents);
  } });
  const first = await collect(llm, { ...official, messages, tools, reasoningEffort: 'high' });
  assert.equal(first.finish.kind, 'tool-calls');
  assert.deepEqual(first.blocks, [{ type: 'reasoning', text: '推理', signature: 'sig' },
    { type: 'tool-call', id: 'call', name: 'read', arguments: '{"id":1}' }]);
  assert.equal(first.chunks.filter(c => c.type === 'tool-call-delta').length, 2);
  assert.ok(!first.chunks.some(chunkHasVisibleText));
  assert.deepEqual(first.usage, { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 0, totalTokens: 16 });
  const { url, headers, body } = requests[0];
  assert.equal(url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(headers['x-api-key'], 'fixture');
  assert.equal(body.max_tokens, 384000); // Published output capacity, not a Chat-specific ceiling.
  assert.equal(body.output_config.effort, 'high');
  assert.equal(body.system, 'Rules');
  assert.deepEqual(body.messages[0].content[1].source, { type: 'base64', data: 'AAEC', media_type: 'image/png' });
  assert.deepEqual(body.tools[0].input_schema, tools[0].parameters);
  const next = await collect(llm, { ...official, messages: [...messages, createAssistantMessage(first.blocks, official), result], tools });
  assert.equal(next.finish.kind, 'stop');
  assert.deepEqual(next.blocks, [{ type: 'text', text: '完成' }]);
  assert.ok(next.chunks.some(chunkHasVisibleText));
  assert.equal(requests[1].body.messages[1].content[0].signature, 'sig');
  assert.deepEqual(requests[1].body.messages[1].content[1].input, { id: 1 });
  assert.equal(requests[1].body.messages[2].content[0].tool_use_id, 'call');
  assert.equal(runFirstVisibleTime({ texts: [' ', '', 'visible'], time0: 10, dt: [2, 7] }), 19);
});

test('aborts, incomplete tools, truncated streams and credential errors do not turn into successful responses', async () => {
  const replies = [sse(callEvents.slice(0, 7)), sse(textEvents.slice(0, -1)), new Response('fixture', { status: 401 })];
  const { llm } = createModels({ env: { DEEPSEEK_API_KEY: 'fixture' }, fetch: async () => replies.shift() });
  const options = { ...official, messages: [createUserMessage('hello')] };
  assert.equal((await collect(llm, { ...options, signal: AbortSignal.abort() })).finish.kind, 'aborted');
  const partial = await collect(llm, options);
  assert.equal(partial.finish.failure.code, 'STREAM_CLOSED');
  assert.ok(!partial.blocks.some(b => b.type === 'tool-call'));
  assert.equal((await collect(llm, options)).finish.failure.code, 'STREAM_CLOSED');
  const denied = await collect(llm, options);
  assert.equal(denied.finish.failure.code, 'AUTH');
  assert.ok(!JSON.stringify(denied).includes('fixture'));
});

test('OpenCode Go uses pi-ai streaming for multimodal tool calls, deltas, reasoning and cached token usage', async () => {
  const requests = [];
  const delta = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const { llm } = createModels({ attachments, env: { OPENCODE_GO_API_KEY: 'go-key' }, fetch: async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body), auth: new Headers(init.headers).get('authorization') });
    return sse([delta({ role: 'assistant', reasoning_content: 'plan' }),
      delta({ tool_calls: [{ index: 0, type: 'function', id: 'call', function: { name: 'read', arguments: '{"id":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '2}' } }] }, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18, prompt_tokens_details: { cached_tokens: 5 } } }, '[DONE]']);
  } });
  const first = await collect(llm, { ...go, messages, tools, reasoningEffort: 'high' });
  assert.equal(first.finish.kind, 'tool-calls');
  assert.equal(first.blocks[0].text, 'plan');
  assert.equal(first.blocks[1].arguments, '{"id":2}');
  assert.equal(first.usage.totalTokens, 18);
  assert.equal(first.usage.cacheReadTokens, 5);
  assert.equal(requests[0].url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer go-key');
  assert.equal(requests[0].body.reasoning_effort, 'high');
  assert.match(JSON.stringify(requests[0].body), /data:image\/png;base64,AAEC/);
  await collect(llm, { ...go, messages: [...messages, createAssistantMessage(first.blocks, go), result], tools });
  assert.equal(requests[1].body.messages.at(-1).tool_call_id, 'call');
  assert.equal(requests[1].body.messages.at(-2).reasoning_content, 'plan');
});

test('managed projection applies windows, images, credentials and revocation atomically, without ambient fallback', async () => {
  const { llm, credentials } = createModels({ env: { DEEPSEEK_API_KEY: 'local-key' } });
  const managed = { catalog: { models: [{ ...go, contextWindow: 4096, inputModalities: ['text'], efforts: [{ id: 'max', name: 'Maximum' }] }] },
    providers: { 'opencode-go': { credentialRef: 'TEAM_KEY', apiKey: 'new-key', profile: { apiKeyEnv: 'TEAM_KEY' } },
      'deepseek-official': { credentialRef: 'DEEPSEEK_API_KEY', apiKey: 'search-key' } } };
  llm.applyProjection(managed);
  const info = await llm.resolveModelInfo(go.provider, go.model);
  assert.equal(info.context.contextWindow, 4096);
  assert.deepEqual(info.inputModalities, ['text']);
  assert.equal(info.reasoning.efforts[0].name, 'Maximum');
  assert.equal((await credentials.resolve('DEEPSEEK_API_KEY')).value, 'search-key');
  await assert.rejects(llm.resolveModelInfo(official.provider, official.model), { code: 'MODEL_UNAVAILABLE' });
  const broken = structuredClone(managed);
  broken.providers['opencode-go'].apiKey = 'different';
  broken.catalog.models.push({ provider: 'missing', model: 'anything' });
  assert.throws(() => llm.applyProjection(broken));
  assert.equal((await credentials.resolve('TEAM_KEY')).value, 'new-key');
  llm.applyProjection({ catalog: { models: [] }, providers: {} });
  assert.equal(await credentials.resolve('TEAM_KEY'), undefined);
  assert.equal(await credentials.resolve('DEEPSEEK_API_KEY'), undefined);
  assert.equal((await collect(llm, { ...go, messages })).finish.failure.code, 'MODEL_UNAVAILABLE');
});

test('a projected route cannot dispatch after its authorization is withdrawn during image resolution', async () => {
  let sent = false;
  const { llm } = createModels({
    attachments: { async readImage(ref) {
      llm.applyProjection({ catalog: { models: [] }, providers: {} });
      return attachments.readImage(ref);
    } },
    fetch: async () => { sent = true; return sse(textEvents); },
  });
  llm.applyProjection({ catalog: { models: [official] }, providers: {
    'deepseek-official': { credentialRef: 'DEEPSEEK_API_KEY', apiKey: 'old-key' },
  } });
  const response = await collect(llm, { ...official, messages });
  assert.equal(response.finish.failure.code, 'MODEL_UNAVAILABLE');
  assert.equal(sent, false);
  llm.registerAdapter([official.provider], { async *stream() { assert.fail('revoked'); } });
  await assert.rejects(llm.resolveModelInfo(official.provider, official.model), { code: 'MODEL_UNAVAILABLE' });
  await assert.rejects(Array.fromAsync(llm.stream({ ...official, messages })), { code: 'MODEL_UNAVAILABLE' });
});

test('standalone API keys and provider settings survive restart, stay private and enable another pi-ai provider', async t => {
  const home = await homeFor(t);
  const { settings, credentials, llm } = createModels({ home, env: {} });
  const provider = llm.listConfigurableProviders().find(entry => entry.provider === 'groq');
  const [{ revision }] = settings.describe();
  const operation = { op: 'set', path: provider.settingsPath, value: { apiKeyEnv: 'TEAM_GROQ' } };
  await settings.mutate(provider.settingsNs, [operation], revision);
  await assert.rejects(settings.mutate(provider.settingsNs, [operation], revision), { code: 'SETTINGS_CONFLICT' });
  await assert.rejects(credentials.set('TEAM_GROQ', 'bad key'));
  await credentials.set('TEAM_GROQ', ' fixture-key ');
  assert.ok(!JSON.stringify(settings.describe()).includes('fixture-key'));
  const path = join(home, 'models.json');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).refs.TEAM_GROQ, 'fixture-key');
  let auth;
  const restored = createModels({ home, env: {}, fetch: async (_url, init) => {
    auth = new Headers(init.headers).get('authorization');
    return sse([{ choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }, '[DONE]']);
  } });
  const [{ id }] = await restored.llm.listModels('groq');
  const answer = await collect(restored.llm, { provider: 'groq', model: id, messages: [createUserMessage('Hello')] });
  assert.equal(auth, 'Bearer fixture-key');
  assert.equal(answer.blocks[0].text, 'OK');
});

test('Codex reads external OAuth on every request, streams Responses and rejects expired accounts', async t => {
  const home = await homeFor(t);
  const authPath = join(home, 'codex-auth.json');
  const save = async (accountId, expires = Date.now() + 60000) => {
    const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: accountId } };
    const access = `test.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.local`;
    await writeFile(authPath, JSON.stringify({ version: 1, credential: { type: 'oauth', access, accountId, expires } }));
    return access;
  };
  const requests = [];
  const { llm, openAICodex } = createModels({ home, env: { CHAT_MODEL_PROJECTION: join(home, 'models.json') }, fetch: async (url, init) => {
    const headers = new Headers(init.headers);
    const body = headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body) : init.body;
    requests.push({ url: String(url), headers, body: JSON.parse(body) });
    const item = { type: 'message', role: 'assistant', id: 'msg_1', content: [] };
    const part = { type: 'output_text', text: '', annotations: [] };
    return sse([{ type: 'response.created', response: { id: 'resp_1', model: codex.model, status: 'in_progress' } },
      { type: 'response.output_item.added', item, output_index: 0 },
      { type: 'response.content_part.added', part, output_index: 0, content_index: 0 },
      { type: 'response.output_text.delta', delta: 'answer', output_index: 0, content_index: 0 },
      { type: 'response.output_item.done', item: { ...item, content: [{ ...part, text: 'answer' }] }, output_index: 0 },
      { type: 'response.completed', response: { id: 'resp_1', model: codex.model, status: 'completed',
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }]);
  } });
  llm.applyProjection({ catalog: { models: [codex] }, providers: { 'openai-codex': {} } });
  const request = { ...codex, messages: [createUserMessage('hello')], reasoningEffort: 'high' };
  for (const accountId of ['one', 'two']) {
    const access = await save(accountId);
    assert.ok((await openAICodex.authStatus()).expiresAt instanceof Date);
    const answer = await collect(llm, request);
    assert.equal(answer.finish.kind, 'stop');
    assert.equal(answer.blocks[0].text, 'answer');
    assert.equal(answer.usage.totalTokens, 7);
    const { url, headers, body } = requests.at(-1);
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
    assert.equal(headers.get('authorization'), 'Bearer ' + access);
    assert.equal(headers.get('chatgpt-account-id'), accountId);
    assert.equal(body.reasoning.effort, 'high');
  }
  await save('two', Date.now() - 1);
  assert.equal((await openAICodex.authStatus()).authenticated, false);
  assert.equal((await collect(llm, request)).finish.failure.code, 'AUTH');
  assert.equal(requests.length, 2);
});
