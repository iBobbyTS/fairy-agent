import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createModelSelector } from '../src/model.mjs';

function model(id, provider, name) {
  return { id, provider, model: name, name, efforts: [], defaultEffort: null };
}

test('a partly applied projection is re-imported when Ambient falls back to the previous revision', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-model-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const localKeys = new Map();
  const providers = {};
  const registered = new Set(['opencode-go']);
  const context = {
    llm: { listProviders: () => [...registered].map(id => ({ id })) },
    get(name) {
      if (name === 'credentials') return {
        resolve: ref => localKeys.has(ref) ? { value: localKeys.get(ref) } : undefined,
        set: (ref, value) => { localKeys.set(ref, value); },
      };
      if (name === 'settings') return {
        writable: true,
        describe: () => [{ ns: 'llm-pi-ai', value: { providers }, revision: 1 }],
        async mutate(ns, updates) {
          assert.equal(ns, 'llm-pi-ai');
          for (const { path: [entry, provider], value } of updates) {
            assert.equal(entry, 'providers');
            providers[provider] = value;
          }
        },
      };
    },
  };
  const select = createModelSelector(context, { AMBIENT_MODEL_PROJECTION: path });
  const go = model('go:a', 'opencode-go', 'a');
  const later = model('later:b', 'later-provider', 'b');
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
  assert.deepEqual(await select(), { provider: 'opencode-go', model: 'a' });
  assert.equal(localKeys.get(goRef), 'go-key-a');

  await write('revision-b', [later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  await assert.rejects(select(), { status: 503 });
  assert.equal(localKeys.get(goRef), 'go-key-b', 'the rejected revision still changed local dependencies');
  assert.equal(localKeys.get(laterRef), 'later-key');

  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  assert.deepEqual(await select(), { provider: 'opencode-go', model: 'a' });
  assert.equal(localKeys.get(goRef), 'go-key-a', 'falling back to the previous revision re-imports it');

  registered.add('later-provider');
  await write('revision-b', [later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  assert.deepEqual(await select(), { provider: 'later-provider', model: 'b' });
  assert.equal(localKeys.get(goRef), 'go-key-b');
});

test('a projection may carry default Codex and extra providers, and exposes its optional search policy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-model-search-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const localKeys = new Map();
  const search = { order: ['codex', 'deepseek'], cooldownMs: 3_600_000, providers: {
    codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: 42 },
  } };
  const context = {
    llm: { listProviders: () => [{ id: 'openai-codex' }] },
    get(name) {
      if (name === 'credentials') return {
        resolve: ref => localKeys.has(ref) ? { value: localKeys.get(ref) } : undefined,
        set: (ref, value) => { localKeys.set(ref, value); },
      };
      if (name === 'settings') return {
        writable: true,
        describe: () => [{ ns: 'llm-pi-ai', value: { providers: {} }, revision: 1 }],
        async mutate() { throw new Error('the empty Codex provider needs no profile'); },
      };
    },
  };
  const select = createModelSelector(context, { AMBIENT_MODEL_PROJECTION: path });
  const codex = model('codex:gpt', 'openai-codex', 'gpt');
  const write = async value => writeFile(path, JSON.stringify({
    revision: 'codex-revision', catalog: { defaultModel: codex.id, models: [codex] },
    providers: {
      'openai-codex': {},
      'deepseek-official': { credentialRef: 'DEEPSEEK_API_KEY', apiKey: 'deepseek-key' },
      'unregistered-provider': {},
    },
    ...value,
  }), { mode: 0o600 });
  await write({ search });
  assert.deepEqual(await select(), { provider: 'openai-codex', model: 'gpt' });
  assert.equal(localKeys.get('DEEPSEEK_API_KEY'), 'deepseek-key', 'a provider that is not the selected model still receives its key');
  assert.deepEqual(select.search(), search);
  // The optional search policy is read from the projection at each call, not cached with the model.
  const reordered = { ...search, order: ['deepseek', 'codex'] };
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), search: reordered }), { mode: 0o600 });
  assert.deepEqual(select.search(), reordered);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), search: { ...search, cooldownMs: 1 } }), { mode: 0o600 });
  assert.equal(select.search(), undefined, 'an invalid search policy exposes no search tools');
  const withoutSearch = JSON.parse(await readFile(path, 'utf8'));
  delete withoutSearch.search;
  await writeFile(path, JSON.stringify(withoutSearch), { mode: 0o600 });
  assert.equal(select.search(), undefined, 'search is optional in the projection');
});

test('model selection shares hydration but not concurrent routes, and never falls back from an explicit ID', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-model-routes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const main = model('main', 'synthetic', 'chat');
  const classifier = { ...model('classify', 'other', 'fast'), defaultEffort: 'low' };
  let providers = [{ id: 'synthetic' }, { id: 'other' }];
  const select = createModelSelector({ get() {}, llm: { listProviders: () => providers } }, { AMBIENT_MODEL_PROJECTION: path });
  await writeFile(path, JSON.stringify({ revision: 'both', catalog: { models: [main, classifier], defaultModel: main.id },
    providers: { synthetic: { apiKey: 'hidden' }, other: {} } }));
  assert.deepEqual(select.models(), { models: [{ id: 'main', name: 'chat' }, { id: 'classify', name: 'fast' }], defaultModel: 'main' });
  assert.deepEqual(await Promise.all([select(null), select('classify')]), [
    { provider: 'synthetic', model: 'chat' }, { provider: 'other', model: 'fast', reasoningEffort: 'low' },
  ]);
  providers = [{ id: 'synthetic' }];
  await assert.rejects(select('classify'), { status: 503 });
  await assert.rejects(select('unassigned'), { status: 503 });
  await writeFile(path, '{');
  assert.deepEqual(select.models(), { models: [], defaultModel: null });
  await assert.rejects(select(), { status: 503 });
});

test('standalone deployments expose at most the configured model', async () => {
  assert.deepEqual(createModelSelector({}, {}).models(), { models: [], defaultModel: null });
  const select = createModelSelector({}, { AMBIENT_MODEL_PROVIDER: 'synthetic', AMBIENT_MODEL: 'chat' });
  const { models, defaultModel } = select.models();
  assert.deepEqual(models, [{ id: defaultModel, name: 'chat' }]);
  assert.deepEqual(await select(defaultModel), { provider: 'synthetic', model: 'chat' });
  await assert.rejects(select('unassigned'), { status: 503 });
});
