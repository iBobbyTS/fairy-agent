import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { load as loadSqliteVec } from 'sqlite-vec';
import { createResourceIndex } from '../dist/host/resource-index.mjs';
import { SidecarError } from '../dist/host/sidecar.mjs';

const file = (name, id = randomUUID()) => ({ name, id, resourceId: randomUUID(), bytes: 123, mediaType: 'application/pdf', revisionId: id });
const signal = new AbortController().signal;

async function fixture(t, initialize) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-resource-index-'));
  let index;
  t.after(async () => {
    await index?.close();
    await rm(dir, { recursive: true, force: true });
  });
  initialize?.(join(dir, 'resource.sqlite'));
  return async options => {
    await index?.close();
    index = createResourceIndex(join(dir, 'resource.sqlite'), options);
    return index;
  };
}

async function eventually(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await setTimeout(5);
  }
  assert.fail('The index did not reach the expected state.');
}

test('commits searchable PDF pages and coverage before a restart, then resumes the remaining pages', async t => {
  const open = await fixture(t);
  const contract = file('施工合同.pdf');
  const calls = [];
  const index = await open({
    load: async (_file, cursor, signal) => {
      calls.push(cursor);
      if (cursor === 0) return {
        items: [{ location: 'Page 1', text: '采购型号 ＡＢ－１２' }],
        next: 120,
        coverage: { through: 120, total: 300, unit: 'page' },
      };
      return setTimeout(60_000, undefined, { signal });
    },
  });
  index.queue(contract);
  await eventually(() => calls.includes(120));
  assert.deepEqual(index.status(contract.id).coverage, { through: 120, total: 300, unit: 'page' });
  assert.equal(index.status(contract.id).indexStatus, 'processing');
  await assert.rejects(index.search([contract], '采购型号 AB-12', 5, signal, true), { status: 400 });
  assert.equal((await index.search([contract], '采购型号 AB-12', 5, signal, 'exact_text'))[0].location, 'Page 1');
  assert.deepEqual(await index.search([contract], '采购型号 ZZ-56', 5, signal, 'exact_text'), []);

  const resumed = await open({
    load: async (_file, cursor) => {
      assert.equal(cursor, 120);
      return { items: [{ location: 'Page 280', text: '提前解除合同应支付一万元赔偿。' }], next: null,
        coverage: { through: 300, total: 300, unit: 'page' } };
    },
  });
  await eventually(() => resumed.status(contract.id).indexStatus === 'ready');
  assert.equal(resumed.status(contract.id).indexedChunks, 2);
  assert.deepEqual(resumed.status(contract.id).coverage, { through: 300, total: 300, unit: 'page' });
  assert.equal((await resumed.search([contract], '提前解除合同', 5, signal, 'exact_text'))[0].location, 'Page 280');
  assert.equal((await resumed.search([contract], '采购型号 AB-12', 5, signal, 'exact_text'))[0].location, 'Page 1');
  assert.deepEqual(await resumed.search([], '提前解除合同', 5, signal), []);
});

function embeddingAt(index) {
  return Array.from({ length: 256 }, (_, position) => position === index ? 1 : 0);
}

test('semantic search ranks synonyms in SQL and limits ranking to authorized revisions', async t => {
  const open = await fixture(t);
  const shared = file('Project invoice.pdf');
  const secret = file('Independent project.pdf');
  const plain = file('Personal attachment.pdf');
  const documents = new Map([
    [shared.id, '报价包含现场部署'],
    [secret.id, '第三方案包含上门安装'],
    [plain.id, '不应传给嵌入服务的私密文字'],
  ]);
  const sent = [];
  const index = await open({
    load: async file => ({ items: [{ text: documents.get(file.id), location: 'Page 1' }], next: null }),
    loadVectorExtension: loadSqliteVec,
    embed: async input => {
      sent.push(...input);
      return input.map(text => embeddingAt(text.includes('现场部署') || text.includes('上门安装') ? 0 : 1));
    },
  });
  index.queue(shared, { semantic: true });
  index.queue(secret, { semantic: true });
  index.queue(plain, { semantic: false });
  await eventually(() => [shared, secret, plain].every(file => index.status(file.id).indexStatus === 'ready'));
  assert.equal(index.status(plain.id).semanticStatus, 'disabled');
  assert.ok(!sent.includes(documents.get(plain.id)));
  assert.ok(!sent.includes(plain.name));
  const indexed = sent.length;
  assert.deepEqual(await index.search([shared, plain], '上门安装', 5, signal), []);
  assert.deepEqual(await index.search([shared], '现场部署 ZZ-56', 5, signal), []);
  assert.equal(sent.length, indexed);
  const hits = await index.search([shared, plain], '上门安装', 5, signal, 'semantic');
  assert.deepEqual(hits.map(hit => hit.id), [shared.id]);
  assert.equal(hits[0].version, shared.revisionId);
  assert.equal(hits[0].score, 1);
  assert.deepEqual(await index.search([shared, plain], '上门安装', 5, signal, 'exact_text'), []);
  index.queue(shared, { semantic: false });
  assert.equal(index.status(shared.id).semanticStatus, 'disabled');
  await assert.rejects(index.search([shared], '上门安装', 5, signal, 'semantic'), { status: 503 });
  assert.equal((await index.search([shared], '现场部署', 5, signal, 'exact_text'))[0].id, shared.id);
});

test('failed embedding and failed later pages leave previously committed text searchable', async t => {
  const open = await fixture(t);
  const source = file('Mixed report.pdf');
  const index = await open({
    load: async (_file, cursor) => {
      if (cursor) throw new Error('Corrupt page.');
      return { items: [{ text: '资产章程', location: 'Page 1' }], next: 1 };
    },
    loadVectorExtension: loadSqliteVec,
    embed: async () => { throw new Error('Provider unavailable.'); },
  });
  index.queue(source, { semantic: true });
  await eventually(() => index.status(source.id).textStatus === 'partial');
  assert.equal(index.status(source.id).semanticStatus, 'partial');
  assert.equal((await index.search([source], '资产章程', 5, signal))[0].location, 'Page 1');

  const resumed = await open({
    load: async (_file, cursor) => {
      assert.equal(cursor, 1);
      return { items: [{ text: '季度财报', location: 'Page 2' }], next: null };
    },
    loadVectorExtension: loadSqliteVec,
    embed: async input => input.map(() => embeddingAt(0)),
  });
  assert.equal(resumed.status(source.id).indexStatus, 'partial');
  resumed.queue(source, { semantic: true, retry: true });
  await eventually(() => resumed.status(source.id).indexStatus === 'ready');
  assert.equal(resumed.status(source.id).indexedChunks, 2);
  assert.equal((await resumed.search([source], '季度财报', 5, signal, 'exact_text'))[0].location, 'Page 2');
  resumed.remove(source.id);
  assert.deepEqual(await resumed.search([source], '资产章程', 5, signal), []);
});

test('temporary parser and embedding failures resume after restart without blocking another revision', async t => {
  const open = await fixture(t);
  const parser = file('Report with a parser outage.pdf');
  const provider = file('Report with an embedding outage.pdf');
  const options = {
    load: async file => {
      if (file.id === parser.id) throw new SidecarError('The service is busy. Try again shortly.', 503);
      return { items: [{ text: 'relevant table contents', location: 'Page 1' }], next: null };
    },
    loadVectorExtension: loadSqliteVec,
    embed: async () => { throw Object.assign(new Error('Embedding service returned HTTP 429.'), { status: 429 }); },
  };
  const index = await open(options);
  index.queue(parser);
  index.queue(provider, { semantic: true });
  await eventually(() => [parser, provider].every(file => index.status(file.id).indexError) && index.status(provider.id).textStatus === 'ready');
  assert.equal(index.status(parser.id).indexStatus, 'processing');
  assert.equal(index.status(provider.id).indexStatus, 'processing');
  assert.equal((await index.search([provider], 'relevant table', 1, signal, 'exact_text'))[0].location, 'Page 1');

  let loaded = 0;
  let embedded = 0;
  const resumed = await open({
    ...options,
    load: async file => {
      assert.equal(file.id, parser.id);
      loaded++;
      return { items: [{ text: 'document recovered', location: 'Page 1' }], next: null };
    },
    embed: async input => { embedded++; return input.map(() => embeddingAt(0)); },
  });
  assert.equal(loaded, 0);
  assert.equal(embedded, 0);
  await eventually(() => [parser, provider].every(file => resumed.status(file.id).indexStatus === 'ready'));
  assert.equal(loaded, 1);
  assert.equal(embedded, 1);
  assert.equal((await resumed.search([parser], 'document recovered', 1, signal, 'exact_text'))[0].location, 'Page 1');
});

test('with neither a loaded vector operator nor allowed files, searches never call the provider', async t => {
  const open = await fixture(t);
  const source = file('Test.pdf');
  let requests = 0;
  const index = await open({
    load: async () => ({ items: [{ text: '折扣 25%', location: 'Page 4' }], next: null }),
    embed: async () => { requests++; return [embeddingAt(0)]; },
  });
  index.queue(source, { semantic: true });
  await eventually(() => index.status(source.id).indexStatus === 'ready');
  assert.equal(index.status(source.id).semanticStatus, 'disabled');
  assert.equal((await index.search([source], '折扣', 5, signal))[0].location, 'Page 4');
  await assert.rejects(index.search([source], '折扣', 5, signal, 'semantic'), { status: 503 });
  assert.equal(requests, 0);
});

test('distinct file search ranks within each file before applying the candidate limit', async t => {
  const open = await fixture(t);
  const first = file('Contract A.pdf', 'a');
  const second = file('Contract B.pdf', 'b');
  const index = await open({
    load: async file => ({
      items: Array.from({ length: file.id === 'a' ? 20 : 1 }, (_, offset) => ({
        text: '保留款项', location: 'Page ' + (offset + 1),
      })),
      next: null,
    }),
  });
  index.queue(first);
  index.queue(second);
  await eventually(() => [first, second].every(file => index.status(file.id).indexStatus === 'ready'));
  assert.deepEqual((await index.search([first, second], '保留款项', 2, signal)).map(hit => hit.id), ['a', 'a']);
  assert.deepEqual((await index.search([first, second], '保留款项', 2, signal, 'exact_text', { distinctFiles: true })).map(hit => hit.id), ['a', 'b']);
});

test('refuses an incomplete file index without resetting any vectors', async t => {
  const source = file('original.pdf');
  let path;
  const open = await fixture(t, file => {
    path = file;
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE resource_index_files (
        id TEXT PRIMARY KEY, generation TEXT, file TEXT, semantic INTEGER, cursor INTEGER DEFAULT 0,
        chunk_count INTEGER DEFAULT 0, done INTEGER DEFAULT 0, partial INTEGER DEFAULT 0,
        extract_error TEXT, embed_error TEXT, coverage TEXT
      );
      CREATE TABLE resource_index_chunks (
        id INTEGER PRIMARY KEY, file_id TEXT REFERENCES resource_index_files(id) ON DELETE CASCADE,
        location TEXT, text TEXT, normalized TEXT, vector BLOB
      );
      CREATE TABLE resource_index_config (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO resource_index_config VALUES ('embedding_version', 'first');`);
      db.prepare(`INSERT INTO resource_index_files (id, generation, file, semantic, chunk_count, done)
        VALUES (?, ?, ?, 1, 1, 1)`).run(source.id, randomUUID(), JSON.stringify(source));
      db.prepare(`INSERT INTO resource_index_chunks VALUES (1, ?, 'Page 1', 'contract', 'contract', ?)`)
        .run(source.id, new Uint8Array(Float32Array.from(embeddingAt(0)).buffer));
    } finally { db.close(); }
  });
  const before = await readFile(path);
  await assert.rejects(open({ loadVectorExtension: loadSqliteVec }), /Invalid Chat database schema/);
  assert.deepEqual(await readFile(path), before);
});

test('reopening preserves title and body vectors; changing the model invalidates both', async t => {
  const open = await fixture(t);
  const source = file('original.pdf');
  const title = 'Renewal';
  const displayed = { ...source, name: title };
  const indexed = [];
  let loads = 0;
  const options = {
    embeddingVersion: 'first', loadVectorExtension: loadSqliteVec,
    async load() { loads++; return { items: [{ location: 'Page 1', text: 'contract' }], next: null }; },
    embed: async (input, _signal, purpose) => {
      if (purpose === 'index') indexed.push(...input);
      return input.map(text => embeddingAt(purpose === 'query' || text === 'contract' ? 0 : 1));
    },
  };
  const initial = await open(options);
  initial.queue(source, { title, semantic: true });
  await eventually(() => initial.status(source.id).indexStatus === 'ready');
  assert.deepEqual(indexed.slice().sort(), [title, 'contract'].sort());
  const search = index => index.search([displayed], 'agreement', 5, signal, 'semantic');
  assert.equal((await search(initial))[0].location, 'Page 1');
  const resumed = await open(options);
  resumed.queue(source, { title, semantic: true });
  assert.equal(resumed.status(source.id).semanticStatus, 'ready');
  assert.equal((await search(resumed))[0].location, 'Page 1');
  assert.equal(indexed.length, 2);
  const changed = await open({ ...options, embeddingVersion: 'second',
    async embed(input, _signal, purpose) {
      if (purpose === 'index') indexed.push(...input);
      return input.map(() => embeddingAt(purpose === 'query' ? 0 : 1));
    },
  });
  assert.equal(changed.status(source.id).semanticStatus, 'processing');
  await eventually(() => changed.status(source.id).indexStatus === 'ready');
  assert.deepEqual(indexed.slice(2).sort(), [title, 'contract'].sort());
  assert.equal(loads, 1);
  assert.deepEqual(await search(changed), []);
  assert.equal((await changed.search([displayed], 'contract', 5, signal))[0].location, 'Page 1');
});

test('renaming while title embedding is in flight cancels the obsolete vector without extracting text', async t => {
  const open = await fixture(t);
  const source = file('obsolete.pdf');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const loads = [];
  const index = await open({
    loadVectorExtension: loadSqliteVec,
    async load(file) { loads.push(file.name); return { items: [], next: null }; },
    async embed(input, signal) {
      if (input.includes(source.name)) {
        started.resolve(signal);
        await release.promise;
      }
      return input.map(text => embeddingAt(text === 'renewed' ? 1 : 0));
    },
  });
  index.queue(source, { semantic: true, content: false });
  const request = await started.promise;
  index.rename(source.id, 'renewed');
  release.resolve();
  assert.equal(request.aborted, true);
  await eventually(() => index.status(source.id, false).semanticStatus === 'ready');
  assert.deepEqual(await index.search([{ ...source, name: 'renewed' }], 'obsolete', 1, signal, 'semantic'), []);
  assert.deepEqual(loads, []);
  index.queue(source, { semantic: true, title: 'renewed' });
  await eventually(() => index.status(source.id).indexStatus === 'ready');
  assert.deepEqual(loads, [source.name]);
});
