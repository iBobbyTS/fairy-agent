import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignmentRevision, openAssignments } from '../src/assignments.mjs';

const initial = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', seedMemoryFromChat: true };
const other = { id: 'deepseek-official:same', provider: 'deepseek-official', model: initial.model, contextWindow: 65_536 };
const go = { id: initial.model, provider: initial.provider, model: initial.model, contextWindow: 32_768 };
const first = { id: 'deepseek-official:first', provider: other.provider, model: 'first', contextWindow: 16_384 };
const catalog = [first, other, go];
const empty = { models: [], defaultModel: null };
const selection = id => ({ models: [id], defaultModel: id });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'fairy-initial-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'model-assignments.json');
}

test('local opt-in uses only the compatible Chat default including its provider', async t => {
  const path = await fixture(t);
  const current = (overrides, entries = catalog) => openAssignments(path, { ...initial, ...overrides }).current(entries);
  assert.deepEqual(current({}).memory, selection(go.id));
  assert.deepEqual(current({ provider: other.provider }).memory, selection(other.id));
  const fallback = current({ provider: other.provider, model: 'missing' });
  assert.equal(fallback.chat.defaultModel, first.id);
  assert.deepEqual(fallback.memory, selection(first.id));
  assert.deepEqual(current({}, [other]).memory, empty);
  assert.deepEqual(current({}, []).memory, empty);
  assert.deepEqual(current({ seedMemoryFromChat: false }).memory, empty);
  assert.deepEqual(current({ memoryModel: first.model }).memory, empty);
  assert.deepEqual(current({ memoryModel: first.id }).memory, selection(first.id));
  assert.deepEqual(current({ memoryModel: go.id }).memory, selection(go.id));
  assert.deepEqual(current({ memoryModel: 'missing' }).memory, empty);
  const codex = { ...go, provider: 'openai-codex', id: 'openai-codex:same' };
  assert.deepEqual(current({ provider: codex.provider }, [codex, ...catalog]).memory, selection(codex.id));
  const unsupported = { ...go, id: 'unsupported', model: 'unsupported' };
  assert.deepEqual(current({ model: unsupported.model }, [...catalog, unsupported]).memory, empty);
});

test('Memory requires a known positive context window for defaults and explicit assignments', async t => {
  const path = await fixture(t);
  const store = openAssignments(path, { ...initial, memoryModel: first.id });
  for (const contextWindow of [undefined, null, 0, -1, 1.5, '8000', Number.MAX_SAFE_INTEGER + 1]) {
    const entries = [go, { ...first, contextWindow }];
    const defaults = store.current(entries);
    assert.deepEqual(defaults.memory, empty);
    assert.throws(() => store.update(entries, { ...defaults, memory: selection(first.id) }, undefined, assignmentRevision(defaults)), /available model for Memory/);
  }
});

test('local seeding never replaces saved Memory choices', async t => {
  const path = await fixture(t);
  const saved = { chat: selection(go.id), ambient: empty };
  for (const memory of [empty, selection(other.id)]) {
    await writeFile(path, JSON.stringify({ ...saved, memory, search: { order: [] } }));
    assert.deepEqual(openAssignments(path, initial).current(catalog), { ...saved, memory });
  }
});

test('Dream defaults to the exact subscription, preserves overrides and validates efforts against its default model', async t => {
  const path = await fixture(t);
  const model = 'gpt-6.3-astra';
  const id = 'openai-codex:' + model;
  const astra = { id, model, provider: 'openai-codex', contextWindow: 128_000, defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh'].map(id => ({ id })) };
  const namesake = { id: 'deepseek-official:' + model, model, provider: other.provider, contextWindow: 65_536, efforts: [{ id: 'max' }] };
  const entries = [namesake, go, astra];
  const settings = overrides => openAssignments(path, { provider: go.provider, ...overrides });
  const defaults = settings().current(entries);
  assert.deepEqual(defaults.memory, { ...selection(id), reasoningEffort: 'high' });
  assert.deepEqual(settings().current([namesake, go]).memory, empty);
  assert.deepEqual(settings({ memoryModel: id }).current([namesake, go]).memory, empty);
  assert.deepEqual(settings({ memoryModel: '', seedMemoryFromChat: true }).current(entries).memory, empty);
  assert.deepEqual(settings({ memoryModel: namesake.id }).current(entries).memory,
    { ...selection(namesake.id), reasoningEffort: 'max' });
  assert.deepEqual(settings({ memoryModel: id, seedMemoryFromChat: true }).current(entries), defaults);
  const store = settings();
  const update = input => store.update(entries, input, undefined, assignmentRevision(store.current(entries)));
  const memory = { models: [id, namesake.id], defaultModel: id, reasoningEffort: 'xhigh' };
  for (const reasoningEffort of ['max', 'default', '', null, 1, ['high']]) {
    assert.throws(() => update({ ...defaults, memory: { ...memory, reasoningEffort } }), /supported reasoning/);
  }
  assert.throws(() => update({ ...defaults, memory: { ...empty, reasoningEffort: 'high' } }), /supported reasoning/);
  update({ ...defaults, memory });
  const before = assignmentRevision(store.current(entries));
  assert.deepEqual(settings({ memoryModel: namesake.id }).current([go, namesake]).memory, memory);
  update({ ...defaults, memory: { ...memory, reasoningEffort: 'low' } });
  assert.throws(() => store.update(entries, defaults, undefined, before), /access changed/);
  update({ ...defaults, memory: empty });
  assert.deepEqual(settings().current(entries).memory, empty);
});
