import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readModelProjection } from '../dist/host/model-projection.mjs';
import { loadModelSettings } from '../dist/host/model-settings.mjs';

function model(provider, id) {
  return { id, provider, model: id, name: id, efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' };
}

test('the Chat model policy comes from an atomically replaced local projection', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-projection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const localKeys = new Map();
  const providers = {};
  const configured = new Set(['deepseek-official']);
  const mutations = [];
  const writes = [];
  const context = {
    llm: { listProviders: () => [...configured].map(id => ({ id })) },
    get(name) {
      if (name === 'credentials') return {
        resolve: ref => localKeys.has(ref) ? { value: localKeys.get(ref) } : undefined,
        set: (ref, value) => { writes.push(ref); localKeys.set(ref, value); },
      };
      if (name === 'settings') return {
        writable: true,
        describe: () => [{ ns: 'llm-pi-ai', value: { providers }, revision: 1 }],
        mutate(ns, operations, revision) {
          assert.equal(ns, 'llm-pi-ai');
          assert.equal(revision, 1);
          for (const { op, path: [entry, provider], value } of operations) {
            assert.equal(op, 'set');
            assert.equal(entry, 'providers');
            providers[provider] = value;
            configured.add(provider);
            mutations.push(provider);
          }
        },
      };
    },
  };
  const updates = [];
  const reader = readModelProjection(context, () => { updates.push(true); }, path);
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
  assert.deepEqual(mutations, ['opencode-go']);
  assert.deepEqual(writes, [goRef, 'DEEPSEEK_API_KEY']);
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

  sources['opencode-go'].apiKey = 'test-go-2';
  await write('second', [go]);
  assert.deepEqual(await reader.catalog(), { defaultModel: go.id, models: [go] });
  assert.equal(configured.has('deepseek-official'), true, 'a running turn can finish after removal');
  assert.equal(localKeys.get(goRef), 'test-go-2');
  assert.equal((await settings.get()).organizerModel, go.id);
  assert.equal(updates.length, 2);
  assert.deepEqual(mutations, ['opencode-go']);

  await write('invalid', [go], { 'deepseek-official': sources['deepseek-official'] });
  await assert.rejects(reader.catalog(), { status: 503 });
  assert.deepEqual(writes, [goRef, 'DEEPSEEK_API_KEY', goRef]);
  await rm(path);
  await assert.rejects(reader.catalog(), { status: 503 });
});

test('Codex uses external credentials and DeepSeek Search works without assigning a DeepSeek model', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-search-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const writes = [];
  let changes = 0;
  const reader = readModelProjection({
    llm: { listProviders: () => [{ id: 'deepseek-official' }, { id: 'openai-codex' }] },
    get: name => name === 'credentials' ? { resolve: () => undefined, set: (...args) => writes.push(args) } : undefined,
  }, () => changes++, path);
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
  assert.deepEqual(writes, [['DEEPSEEK_API_KEY', 'search-only']]);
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
  const reader = readModelProjection({
    llm: { listProviders: () => [{ id: 'openai-codex' }, { id: 'deepseek-official' }] },
    get: () => undefined,
  }, () => {}, path);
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

test('a partly applied revision is re-imported when the projection rolls back', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-model-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const localKeys = new Map();
  const writes = [];
  const providers = {};
  const context = {
    llm: { listProviders: () => [{ id: 'opencode-go' }] },
    get(name) {
      if (name === 'credentials') return {
        resolve: ref => localKeys.has(ref) ? { value: localKeys.get(ref) } : undefined,
        set: (ref, value) => { writes.push(ref); localKeys.set(ref, value); },
      };
      if (name === 'settings') return {
        writable: true,
        describe: () => [{ ns: 'llm-pi-ai', value: { providers }, revision: 1 }],
        mutate(ns, operations) {
          assert.equal(ns, 'llm-pi-ai');
          for (const { path: [entry, provider], value } of operations) {
            assert.equal(entry, 'providers');
            providers[provider] = value;
          }
        },
      };
    },
  };
  const reader = readModelProjection(context, () => {}, path);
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
  assert.equal(localKeys.get(goRef), 'go-key-a');

  await write('revision-b', [go, later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  await assert.rejects(reader.catalog(), { status: 503 });
  assert.equal(localKeys.get(goRef), 'go-key-b', 'the failing revision was applied locally before it was rejected');
  assert.equal(localKeys.get(laterRef), 'later-key');

  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  assert.deepEqual(await reader.catalog(), { defaultModel: go.id, models: [go] });
  assert.equal(localKeys.get(goRef), 'go-key-a', 'rolling back re-imports the previous revision');
  assert.ok(writes.filter(ref => ref === goRef).length >= 3);
});
