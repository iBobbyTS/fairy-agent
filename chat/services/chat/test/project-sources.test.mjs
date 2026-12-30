import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../../../packages/runtime/index.mjs';
import { createFiles } from '../dist/host/files.mjs';
import { createProjectSources } from '../dist/host/project-sources.mjs';
import { createResourceIndex } from '../dist/host/resource-index.mjs';
import { ThreadStore } from '../dist/host/store.mjs';
import { setTimeout } from 'node:timers/promises';

test('project source handles are separate from chat attachments and respect live project membership', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-project-sources-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ThreadStore(join(directory, 'threads.json'));
  const first = store.createCollection('project', 'First project', '');
  const other = store.createCollection('project', 'Other project', '');
  const group = store.createCollection('group', 'Group', '');
  function thread(sessionId, collectionId) {
    const value = { id: randomUUID(), title: sessionId, branches: [{ id: randomUUID(), sessionId, title: 'Original' }],
      membership: { source: 'manual', collectionId } };
    store.save(value);
    return value;
  }
  const moves = thread('moves', first.id);
  thread('second-chat', first.id);
  thread('other-chat', other.id);
  thread('group-chat', group.id);
  const storage = {
    async saveFileStream({ name, data }) {
      const path = join(directory, randomUUID());
      const chunks = [];
      for await (const chunk of data) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      await writeFile(path, bytes);
      return { name, bytes: bytes.length, path };
    },
    fileHostPath: ref => ref.path,
  };
  const projectPath = join(directory, 'project-sources');
  const catalog = createResourceCatalog(':memory:');
  t.after(() => catalog.close());
  const sources = createProjectSources(projectPath, storage, store, catalog);
  const ordinaryFiles = createFiles(join(directory, 'attachments'), storage, catalog);
  const bytes = Buffer.from('项目专属资料');
  function upload() {
    return Object.assign(new EventEmitter(), {
      headers: { 'content-length': bytes.length.toString() },
      async *iterator() { yield bytes; },
    });
  }

  await assert.rejects(sources.upload(upload(), group.id, 'guide.txt', false), { status: 404 });
  const uploaded = await sources.upload(upload(), first.id, 'guide.txt', false);
  const ctx = createRuntime({ includeRuntimeContext: false });
  t.after(() => ctx.dispose());
  ctx.systemPrompt.context(sources.prompt);
  async function snapshot(id) {
    const prompt = await ctx.systemPrompt.assemble({ agent: { id } });
    return prompt.contexts.find(c => c.name === 'chat-project-sources')?.text;
  }
  assert.equal(await snapshot('moves'), 'This chat has shared project sources.');
  assert.equal(await snapshot('group-chat'), '');
  assert.equal(await snapshot('other-chat'), '');
  assert.deepEqual(sources.info(first.id, uploaded.id), uploaded);
  assert.throws(() => ordinaryFiles.info(uploaded.id), { status: 404 });
  assert.throws(() => sources.info(other.id, uploaded.id), { status: 404 });
  assert.deepEqual(sources.workspaceFile('second-chat', uploaded.id), uploaded);
  assert.equal(sources.workspaceFile('group-chat', uploaded.id), undefined);
  assert.deepEqual(await sources.indexedRevision(uploaded.id).readText(0), { text: '项目专属资料', nextOffset: null });
  assert.equal(sources.workspaceFile('other-chat', uploaded.id), undefined);

  const restored = createProjectSources(projectPath, storage, new ThreadStore(join(directory, 'threads.json')), catalog);
  assert.deepEqual(restored.list(first.id), [uploaded]);
  store.assign(moves.id, other.id);
  assert.equal(await snapshot('moves'), '');
  assert.equal(sources.workspaceFile('moves', uploaded.id), undefined);
  // Every saved change runs the store's change hook, for what follows where a chat is filed.
  let changes = 0;
  store.onChange = () => { changes++; };
  store.assign(moves.id, first.id);
  assert.deepEqual(sources.workspaceFile('moves', uploaded.id), uploaded);
  assert.equal(changes, 1);
  store.onChange = undefined;
  sources.remove(first.id, uploaded.id);
  assert.equal(await snapshot('second-chat'), '');
  assert.deepEqual(sources.list(first.id), []);
  assert.equal(sources.workspaceFile('second-chat', uploaded.id), undefined);
  assert.equal(sources.indexedRevision(uploaded.id), undefined);
});

test('local resource text uses normalized literal matches and only searches supplied files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-file-index-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = (name, id = randomUUID()) => ({ id, name, resourceId: randomUUID(), revisionId: id, bytes: 12, mediaType: 'text/plain' });
  const first = file('采购记录.txt');
  const other = file('独立项目.txt');
  const index = createResourceIndex(join(directory, 'index.sqlite'), {
    async load(file, offset) {
      if (file.id === other.id) return { items: [{ location: 'Page 5', text: '其他报价 蓝色型号 AB-12' }], next: null };
      if (!offset) return { items: [{ location: 'Byte 0', text: '采购第一批' }], next: 12 };
      return { items: [{ location: 'Byte 12', text: '蓝色型号 ＡＢ－１２' }], next: null };
    },
  });
  const signal = new AbortController().signal;
  index.queue(first);
  index.queue(other);
  for (let retry = 0; retry < 100 && [first, other].some(file => index.status(file.id).indexStatus === 'processing'); retry++) {
    await setTimeout(5);
  }
  assert.equal(index.status(first.id).indexStatus, 'ready');
  assert.equal(index.status(other.id).indexStatus, 'ready');
  const hits = await index.search([first], '蓝色型号 AB-12', 6, signal, 'exact_text');
  assert.deepEqual(hits.map(({ id, location }) => ({ id, location })), [{ id: first.id, location: 'Byte 12' }]);
  assert.deepEqual(await index.search([first], '其他报价', 6, signal, 'exact_text'), []);
  await index.close();
});
