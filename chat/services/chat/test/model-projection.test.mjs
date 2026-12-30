import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntime, createUserMessage } from '../../../packages/runtime/index.mjs';
import { readModelProjection } from '../dist/host/model-projection.mjs';
import { loadModelSettings } from '../dist/host/model-settings.mjs';

function model(provider, id) {
  return { id, provider, model: id, name: id, efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' };
}

test('organizer choices require catalog IDs without mapping provider model names on read or write', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-organizer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'settings.json');
  const first = { ...model('provider', 'provider:first'), model: 'first' };
  const other = { ...model('provider', 'provider:other'), model: 'other' };
  const catalog = async () => [first, other];
  for (const shared of [undefined, async () => ({ models: await catalog(), defaultModel: first.id })]) {
    const original = JSON.stringify({ organizerModel: other.model });
    await writeFile(path, original);
    const settings = loadModelSettings(path, catalog, other, shared);
    assert.equal((await settings.get()).organizerModel, first.id);
    await assert.rejects(settings.change({ organizerModel: other.model }), { status: 400 });
    assert.equal(await readFile(path, 'utf8'), original);
    if (!shared) {
      const { assignments } = await settings.manage();
      assert.equal(assignments.chat.defaultModel, other.id);
      await settings.change({ assignments });
      assert.equal(JSON.parse(await readFile(path, 'utf8')).organizerModel, other.model);
    }
    assert.equal((await settings.change({ organizerModel: other.id })).organizerModel, other.id);
    assert.equal((await loadModelSettings(path, catalog, other, shared).get()).organizerModel, other.id);
  }
});

test('the Chat model policy comes from an atomically replaced local projection', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-projection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const key = async ref => (await ctx.credentials.resolve(ref))?.value;
  const apply = t.mock.method(ctx.llm, 'applyProjection');
  const updates = [];
  const reader = readModelProjection(ctx, () => { updates.push(true); }, path);
  const go = model('opencode-go', 'flash');
  const deepseek = model('deepseek-official', 'deepseek-flash');
  const goRef = 'OPENCODE_GO_API_KEY';
  const sources = {
    'opencode-go': { apiKey: 'test-go-1', credentialRef: goRef, profile: { apiKeyEnv: goRef, models: [{ id: 'flash' }] } },
    'deepseek-official': { apiKey: 'test-ds', credentialRef: 'DEEPSEEK_API_KEY' },
  };

  async function write(revision, models, credentials = Object.fromEntries(models.map(item => [item.provider, sources[item.provider]]))) {
    const stage = path + '.new';
    await writeFile(stage, JSON.stringify({
      revision, catalog: { defaultModel: models[0]?.id ?? '', models }, providers: credentials,
    }), { mode: 0o600 });
    await rename(stage, path);
  }

  await assert.rejects(reader.catalog(), { status: 503 });
  await write('first', [go, deepseek]);
  assert.deepEqual(await Promise.all([reader.catalog(), reader.catalog()]), [
    { defaultModel: go.id, models: [go, deepseek] },
    { defaultModel: go.id, models: [go, deepseek] },
  ]);
  assert.equal(apply.mock.callCount(), 1);
  assert.equal(await key(goRef), 'test-go-1');
  assert.equal(await key('DEEPSEEK_API_KEY'), 'test-ds');
  assert.equal((await ctx.llm.resolveModelInfo('opencode-go', go.model)).id, go.model);
  assert.equal(updates.length, 1);

  const settings = loadModelSettings(join(directory, 'organizer.json'), async () => {
    throw new Error('the local catalog is outside the shared policy');
  }, go, reader.catalog);
  await settings.change({ organizerModel: deepseek.id });
  const organizer = await settings.get();
  assert.equal(organizer.organizerModel, deepseek.id);
  assert.deepEqual(Object.keys(organizer), ['organizerModel', 'models']);
  await assert.rejects(settings.forSurface('ambient'), { status: 404 });
  await assert.rejects(settings.change({ assignments: {} }), { status: 400 });

  // Revocation must prevent new use, not invalidate a response already admitted.
  const transport = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(new Headers(init.headers).get('x-api-key'), 'test-ds');
    const frames = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'in flight' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
    ];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
  });
  const active = ctx.llm.stream({ provider: deepseek.provider, model: deepseek.model,
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })] });
  assert.equal((await active.next()).value.type, 'block-start');

  sources['opencode-go'].apiKey = 'test-go-2';
  await write('second', [go]);
  assert.deepEqual(await reader.catalog(), { defaultModel: go.id, models: [go] });
  assert.equal(await key('DEEPSEEK_API_KEY'), undefined, 'withdrawn credentials must not survive replacement');
  await assert.rejects(ctx.llm.resolveModelInfo(deepseek.provider, deepseek.model));
  const remaining = await Array.fromAsync(active);
  assert.equal(remaining.find(frame => frame.type === 'block-end').block.text, 'in flight');
  assert.equal(remaining.at(-1).reason.kind, 'stop');
  assert.equal(transport.mock.callCount(), 1);
  assert.equal(await key(goRef), 'test-go-2');
  assert.equal((await settings.get()).organizerModel, go.id);
  assert.equal(updates.length, 2);
  assert.equal(apply.mock.callCount(), 2);

  await write('invalid', [go], { 'deepseek-official': sources['deepseek-official'] });
  await assert.rejects(reader.catalog(), { status: 503 });
  assert.equal(await key(goRef), 'test-go-2');
  assert.equal(apply.mock.callCount(), 2);
  await rm(path);
  await assert.rejects(reader.catalog(), { status: 503 });
});

test('Codex uses external credentials and DeepSeek Search works without assigning a DeepSeek model', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-search-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  let changes = 0;
  const reader = readModelProjection(ctx, () => changes++, path);
  const codex = model('openai-codex', 'codex-model');
  const catalog = { defaultModel: codex.id, models: [codex] };
  const providers = {
    'openai-codex': {}, 'deepseek-official': { credentialRef: 'DEEPSEEK_API_KEY', apiKey: 'search-only' },
  };
  const search = {
    order: ['deepseek', 'codex'], cooldownMs: 3_600_000,
    providers: { codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: 100 } },
  };
  await writeFile(path, JSON.stringify({ revision: 'initial', providers, catalog, search }));
  assert.deepEqual(await reader.catalog(), catalog);
  assert.equal((await ctx.credentials.resolve('DEEPSEEK_API_KEY')).value, 'search-only');
  assert.equal(await ctx.credentials.resolve('OPENAI_API_KEY'), undefined);
  assert.deepEqual(reader.search(), search);
  search.order.reverse();
  await writeFile(path, JSON.stringify({ revision: 'reordered', providers, catalog, search }));
  assert.deepEqual(reader.search(), search);
  assert.deepEqual(await reader.catalog(), catalog);
  assert.equal(changes, 1);
  search.order = ['unknown'];
  await writeFile(path, JSON.stringify({ revision: 'bad', providers, catalog, search }));
  assert.equal(reader.search(), undefined);
  assert.deepEqual(await reader.catalog(), catalog, 'an invalid optional search policy does not reject a valid catalog');
  assert.equal(changes, 2);
  search.order = ['codex'];
  await writeFile(path, JSON.stringify({ revision: 'recovered', providers, catalog, search }));
  assert.deepEqual(reader.search(), search);
  assert.deepEqual(await reader.catalog(), catalog);
  assert.equal(changes, 3);
});

test('invalid models or credentials still reject the projection when search is valid', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-search-validation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const reader = readModelProjection(ctx, () => {}, path);
  const codex = model('openai-codex', 'codex-model');
  const catalog = { defaultModel: codex.id, models: [codex] };
  const providers = { 'openai-codex': {}, 'deepseek-official': {} };
  const search = { order: ['codex'], cooldownMs: 3_600_000, providers: {
    codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null },
  } };
  const write = (revision, value) => writeFile(path, JSON.stringify({ revision, ...value, search }));

  await write('valid', { catalog, providers });
  assert.deepEqual(await reader.catalog(), catalog);
  assert.deepEqual(reader.search(), search);
  await write('bad-default', { catalog: { ...catalog, defaultModel: 'missing' }, providers });
  await assert.rejects(reader.catalog(), { status: 503 });
  await write('duplicate-model', { catalog: { defaultModel: codex.id, models: [codex, codex] }, providers });
  await assert.rejects(reader.catalog(), { status: 503 });
  await write('invalid-model', { catalog: { defaultModel: codex.id, models: [{ ...codex, efforts: [{ id: '', name: '' }] }] }, providers });
  await assert.rejects(reader.catalog(), { status: 503 });
  await write('missing-provider', { catalog, providers: {} });
  await assert.rejects(reader.catalog(), { status: 503 });
  await write('invalid-credential-ref', { catalog, providers: { 'openai-codex': {}, 'deepseek-official': { credentialRef: 'not-valid' } } });
  await assert.rejects(reader.catalog(), { status: 503 });
  await write('api-key-without-ref', { catalog, providers: { 'openai-codex': {}, 'deepseek-official': { apiKey: 'secret-without-ref' } } });
  await assert.rejects(reader.catalog(), { status: 503 });
});

test('a rejected revision never publishes partial credentials and a rollback retains the previous route', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const ctx = createRuntime();
  t.after(() => ctx.dispose());
  const key = async ref => (await ctx.credentials.resolve(ref))?.value;
  const apply = t.mock.method(ctx.llm, 'applyProjection');
  const reader = readModelProjection(ctx, () => {}, path);
  const go = model('opencode-go', 'flash');
  const later = model('later-provider', 'later-flash');
  const goRef = 'OPENCODE_GO_API_KEY';
  const laterRef = 'LATER_PROVIDER_API_KEY';

  async function write(revision, models, credentials) {
    const stage = path + '.new';
    await writeFile(stage, JSON.stringify({
      revision, catalog: { defaultModel: models[0].id, models }, providers: credentials,
    }), { mode: 0o600 });
    await rename(stage, path);
  }

  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  assert.deepEqual(await reader.catalog(), { defaultModel: go.id, models: [go] });
  assert.equal(await key(goRef), 'go-key-a');

  await write('revision-b', [go, later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  await assert.rejects(reader.catalog(), { status: 503 });
  assert.equal(await key(goRef), 'go-key-a');
  assert.equal(await key(laterRef), undefined);
  assert.equal((await ctx.llm.resolveModelInfo(go.provider, go.model)).id, go.model);

  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  assert.deepEqual(await reader.catalog(), { defaultModel: go.id, models: [go] });
  assert.equal(await key(goRef), 'go-key-a');
  assert.equal(await key(laterRef), undefined);
  assert.equal(apply.mock.callCount(), 2, 'the failed revision never displaced the active one');

  await write('revision-c', [go], { 'opencode-go': { apiKey: 'go-key-c', credentialRef: goRef } });
  await reader.catalog();
  assert.equal(await key(goRef), 'go-key-c');
  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  await reader.catalog();
  assert.equal(await key(goRef), 'go-key-a');
  assert.equal(apply.mock.callCount(), 4);
});
