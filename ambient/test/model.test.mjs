import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntime } from '../../chat/packages/runtime/index.mjs';
import { createModelSelector } from '../src/model.mjs';

function model(id, provider, name) {
  return { id, provider, model: name, name, efforts: [], defaultEffort: null };
}

test('a rejected projection changes no credentials and Ambient can return to the previous revision', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-model-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const context = createRuntime();
  t.after(() => context.dispose());
  const key = async ref => (await context.credentials.resolve(ref))?.value;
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
  assert.equal(await key(goRef), 'go-key-a');

  await write('revision-b', [later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  await assert.rejects(select(), { status: 503 });
  assert.equal(await key(goRef), 'go-key-a', 'the rejected revision must not rotate existing credentials');
  assert.equal(await key(laterRef), undefined, 'the rejected revision must not introduce new credentials');

  await write('revision-a', [go], { 'opencode-go': { apiKey: 'go-key-a', credentialRef: goRef } });
  assert.deepEqual(await select(), { provider: 'opencode-go', model: 'a' });
  assert.equal(await key(goRef), 'go-key-a', 'falling back to the previous revision re-imports it');

  context.llm.registerAdapter(['later-provider'], { async *stream() { assert.fail('no inference during hydration'); } });
  await write('revision-b', [later], {
    'opencode-go': { apiKey: 'go-key-b', credentialRef: goRef },
    'later-provider': { apiKey: 'later-key', credentialRef: laterRef },
  });
  assert.deepEqual(await select(), { provider: 'later-provider', model: 'b' });
  assert.equal(await key(goRef), 'go-key-b');
  assert.equal(await key(laterRef), 'later-key');
  await write('revision-c', [go], { 'opencode-go': { apiKey: 'go-key-c', credentialRef: goRef } });
  assert.deepEqual(await select(), { provider: 'opencode-go', model: 'a' });
  assert.equal(await key(goRef), 'go-key-c');
  assert.equal(await key(laterRef), undefined, 'a removed provider loses its credential');
});

test('a projection may carry default Codex and extra providers, and exposes its optional search policy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ambient-model-search-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'models.json');
  const context = createRuntime();
  t.after(() => context.dispose());
  const key = async ref => (await context.credentials.resolve(ref))?.value;
  const select = createModelSelector(context, { AMBIENT_MODEL_PROJECTION: path });
  const search = { order: ['codex', 'deepseek'], cooldownMs: 3_600_000, providers: {
    codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: 42 },
  } };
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
  assert.equal(await key('DEEPSEEK_API_KEY'), 'deepseek-key', 'a provider that is not the selected model still receives its key');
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
  const main = { ...model('main', 'synthetic', 'chat'), inputModalities: ['text', 'image'], contextWindow: 64_000 };
  const classifier = { ...model('classify', 'other', 'fast'), defaultEffort: 'low' };
  let providers = [{ id: 'synthetic' }, { id: 'other' }];
  const applied = [];
  const select = createModelSelector({ llm: { applyProjection: value => applied.push(value), listProviders: () => providers } },
    { AMBIENT_MODEL_PROJECTION: path });
  await writeFile(path, JSON.stringify({ revision: 'both', catalog: { models: [main, classifier], defaultModel: main.id },
    providers: { synthetic: { apiKey: 'hidden' }, other: {} } }));
  assert.deepEqual(select.models(), { models: [{ id: 'main', name: 'chat' }, { id: 'classify', name: 'fast' }], defaultModel: 'main' });
  assert.deepEqual(await Promise.all([select(null), select('classify')]), [
    { provider: 'synthetic', model: 'chat' }, { provider: 'other', model: 'fast', reasoningEffort: 'low' },
  ]);
  assert.deepEqual(applied, [{ catalog: { models: [main, classifier] }, providers: { synthetic: { apiKey: 'hidden' }, other: {} } }]);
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
