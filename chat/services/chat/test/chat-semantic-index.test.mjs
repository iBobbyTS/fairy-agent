import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { load as loadVectorExtension } from 'sqlite-vec';
import { createChatSearch } from '../dist/host/chat-search.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

const id = n => `a5a5a5a5-a5a5-45a5-85a5-${String(n).padStart(12, '0')}`;
const signal = new AbortController().signal;
const semantic = { query: '上门安装', search_type: 'semantic' };
const row = (n, text) => ({ id: n, time: Date.UTC(2026, 0, n), role: n % 2 ? 'user' : 'assistant', text });
const branch = n => ({ id: id(1000 + n), sessionId: 'session-' + n, title: 'Branch ' + n });
const thread = n => ({ id: id(n), title: 'Chat ' + n, branches: [branch(n)] });
function vector(text) {
  const xy = text.includes('现场部署') || text === '上门安装' ? [1, 0] : text.includes('本地部署') ? [3, 4] : [0, 1];
  return [...xy, ...Array(254).fill(0)];
}

function fixture(t, threads, sessions, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-semantic-'));
  const store = new ThreadStore(join(dir, 'threads.json'));
  for (const item of threads) store.save(item);
  const sent = [];
  const reads = [];
  let search;
  function open(overrides) {
    search?.close();
    search = createChatSearch({ directory: join(dir, 'index'), store,
      messagesFor: async session => { reads.push(session); return sessions[session] ?? []; },
      semantic: { path: join(dir, 'chats.sqlite'), loadVectorExtension,
        embed: async (input, signal, purpose) => {
          sent.push({ input, purpose });
          return input.map(vector);
        }, ...options, ...overrides },
    });
    return search;
  }
  t.after(() => { search?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, sent, reads, open, search: open() };
}

async function ready(search, params = {}) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const result = await search.search({ ...semantic, ...params }, signal);
    if (!result.incomplete) return result;
    await delay(10);
  }
  assert.fail('Semantic indexing did not finish.');
}

test('semantic-only cosine ranking, one best message per list item, and local exact queries', async t => {
  const { store, sent, search } = fixture(t, [thread(1), thread(2), thread(3)], {
    'session-1': [row(1, '现场部署'), row(2, '附赠本地部署')],
    'session-2': [row(3, '本地部署方案')],
    'session-3': [row(4, '上门安装的字面文本')],
  });
  const result = await ready(search);
  assert.equal(result.search_type, 'semantic');
  assert.deepEqual(result.hits.map(hit => hit.message_id), [1, 3, 2]);
  assert.equal(result.hits[0].score, 1);
  assert.ok(Math.abs(result.hits[1].score - 0.6) < 0.00001);
  assert.deepEqual(result.hits.map(hit => hit.id), result.sources.map(source => source.id));
  assert.deepEqual(result.refs.map(ref => ref.messageId), [1, 3, 2]);
  for (const search_type of ['exact_text', undefined]) {
    const before = sent.length;
    const exact = await search.search({ search_type, query: semantic.query }, signal);
    assert.equal(exact.search_type, 'exact_text');
    assert.equal(exact.incomplete, false);
    assert.deepEqual(exact.hits.map(hit => hit.message_id), [4]);
    assert.equal(exact.hits[0].score, undefined);
    assert.equal(sent.length, before);
  }
  const page = (threads, offset) => search.semanticPage(semantic.query, threads, offset, 1, signal);
  const first = await page(store.threads, 0);
  assert.deepEqual(first, { hits: [result.hits[0]], next: 1, incomplete: false });
  assert.deepEqual(await page(store.threads, first.next), { hits: [result.hits[1]], next: null, incomplete: false });
  assert.deepEqual((await page([store.get(id(2))], 0)).hits, [result.hits[1]]);
});

test('branch reuse, date and reference bounds, current chat exclusion and title anchors retain evidence', async t => {
  const project = id(50);
  const shared = row(1, '现场部署');
  const { store, sent, search } = fixture(t, [
    { ...thread(1), membership: { collectionId: project }, branches: [branch(1), branch(2)], visitedBranches: [branch(2).id] },
    { ...thread(3), title: '现场部署计划' },
  ], {
    'session-1': [shared, row(2, '新增现场部署')], 'session-2': [shared],
    'session-3': [row(3, '可见'), row(4, '后续')],
  });
  store.collections = [{ id: project, name: 'Project', kind: 'project', description: '' }];
  const all = await ready(search);
  assert.deepEqual(all.hits.map(hit => hit.message_id), [4, 2, 1]);
  assert.equal(all.hits[2].branch_id, branch(2).id);
  assert.equal(sent.filter(call => call.purpose === 'index').flatMap(call => call.input).filter(text => text === shared.text).length, 1);
  const find = params => search.search({ ...semantic, ...params }, signal);
  assert.deepEqual((await find({ excludeThreadId: id(1) })).hits.map(hit => hit.chat_id), [id(3)]);
  assert.deepEqual((await find({ project_id: project, after: '2026-01-02' })).hits.map(hit => hit.message_id), [2]);
  const requests = sent.length;
  assert.deepEqual((await find({ chat_id: id(3), project_id: project })).hits, []);
  assert.equal(sent.length, requests, 'an empty authorized scope must not transmit the query');
  assert.deepEqual((await find({ project_id: 'none', before: '2026-01-04' })).hits.map(hit => hit.message_id), [3]);
  const refs = [1, 3].map(n => ({ threadId: id(n), branchId: branch(n).id, through: n }));
  const scoped = await find({ references: refs });
  assert.deepEqual(scoped.hits.map(hit => [hit.message_id, hit.branch_id]), [[3, branch(3).id], [1, branch(1).id]]);
  const excerpt = await search.readExcerpt({ ref: scoped.hits[0].id }, signal, ref => scoped.refs.find(r => r.id === ref));
  assert.match(excerpt.hit.excerpt, /可见/);
  assert.doesNotMatch(excerpt.hit.excerpt, /后续/);
  assert.deepEqual((await find({ chat_id: id(1), excludeThreadId: id(1), limit: 1 })).hits.map(hit => hit.message_id), [2]);
});

test('edits invalidate immediately, unchanged chunks survive restart, model changes rebuild', async t => {
  const long = 'a'.repeat(1600) + '现场部署';
  const sessions = { 'session-1': [row(1, long), row(2, '其他段落')] };
  const { search, open, sent, store } = fixture(t, [thread(1)], sessions);
  const indexed = () => sent.filter(call => call.purpose === 'index').flatMap(call => call.input);
  const first = await ready(search);
  assert.match(first.hits[0].excerpt, /现场部署/);
  assert.equal(indexed().length, 4);
  sent.length = 0;
  const resumed = open();
  assert.deepEqual((await ready(resumed)).hits, first.hits);
  assert.deepEqual(indexed(), []);
  sessions['session-1'][0] = row(1, '新文本');
  resumed.markSessionDirty('session-1');
  assert.deepEqual((await resumed.search(semantic, signal)).hits, []);
  assert.deepEqual((await ready(resumed)).hits, []);
  assert.deepEqual(indexed(), ['新文本']);
  store.updateThread(id(1), { title: '现场部署计划' });
  resumed.markStoreDirty();
  assert.equal((await ready(resumed)).hits[0].message_id, 2);
  sent.length = 0;
  const changed = open({ embeddingVersion: 'changed' });
  await ready(changed);
  assert.deepEqual(indexed().sort(), ['新文本', '其他段落', '现场部署计划'].sort());
  sessions['session-1'] = [];
  assert.deepEqual((await ready(open({ embeddingVersion: 'changed' }))).hits, []);
});

test('late embedding completion cannot resurrect changed or deleted chats', { timeout: 5000 }, async t => {
  const sessions = { 'session-1': [row(1, '现场部署')] };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { search, store } = fixture(t, [thread(1)], sessions, {
    embed: async (input, signal, purpose) => {
      if (purpose === 'index' && input.includes('现场部署')) { started.resolve(signal); await release.promise; }
      return input.map(vector);
    },
  });
  const old = await started.promise;
  assert.equal((await search.search(semantic, signal)).incomplete, true);
  sessions['session-1'] = [row(1, '新消息')];
  search.markSessionDirty('session-1');
  assert.equal(old.aborted, true);
  release.resolve();
  assert.deepEqual((await ready(search)).hits, []);
  sessions['session-1'] = [row(2, '现场部署')];
  search.markSessionDirty('session-1');
  assert.equal((await ready(search)).hits[0].message_id, 2);
  const list = search.semanticPage(semantic.query, store.threads, 0, 10, signal);
  store.deleteThread(id(1));
  search.removeThread(id(1));
  assert.deepEqual((await list).hits, []);
  assert.deepEqual((await search.search(semantic, signal)).hits, []);
});

test('new messages preempt multi-batch backfill, while queued edits and deleted sessions are skipped', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const batches = [];
  const sessions = {
    'session-1': [row(1, 'stale')],
    'session-2': [row(1, 'deleted')],
    'session-3': Array.from({ length: 20 }, (_, i) => row(i + 1, `history ${i}`)),
  };
  const { search, store } = fixture(t, [thread(1), thread(2), thread(3)], sessions, {
    embed: async (input, signal, purpose) => {
      if (purpose === 'index') {
        batches.push(input);
        if (batches.length === 1) { started.resolve(); await release.promise; }
      }
      return input.map(vector);
    },
  });
  await started.promise;
  search.markSessionDirty('session-1');
  sessions['session-1'] = [row(2, '现场部署')];
  search.markSessionDirty('session-1');
  store.deleteThread(id(2));
  search.markStoreDirty();
  release.resolve();
  assert.deepEqual((await ready(search)).hits.map(hit => hit.chat_id), [id(1)]);
  assert.ok(batches[0].every(text => text.startsWith('history ')));
  assert.ok(batches[1].includes('现场部署'));
  assert.ok(batches.every(batch => batch.length <= 8));
  assert.equal(batches.flat().filter(text => text.startsWith('history ')).length, 20);
  assert.ok(!batches.flat().some(text => text === 'deleted' || text === 'stale'));
});

test('removing or closing cancels active indexing before another batch can start', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const next = Promise.withResolvers();
  const release = Promise.withResolvers();
  const inputs = [];
  const { search, store } = fixture(t, [thread(1), thread(2), thread(3)], {
    'session-1': [row(1, 'queued')], 'session-2': [row(1, 'closing')], 'session-3': [row(1, 'deleted')],
  }, { embed: async (input, signal) => {
    inputs.push(input[0]);
    if (inputs.length === 1) {
      started.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } else { next.resolve(signal); await release.promise; }
    return input.map(vector);
  } });
  const first = await started.promise;
  store.deleteThread(id(3));
  search.removeThread(id(3));
  assert.equal(first.aborted, true);
  const second = await next.promise;
  search.close();
  assert.equal(second.aborted, true);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(inputs, ['deleted', 'closing']);
});

test('an edit queued as the last embedding batch settles wakes the idle index', async t => {
  const sessions = { 'session-1': [row(1, 'original')] };
  const edited = Promise.withResolvers();
  const { search } = fixture(t, [thread(1)], sessions, {
    async embed(input, signal, purpose) {
      if (purpose === 'index' && input.includes('original')) {
        // Deliver the edit after the batch and its drain loop resume, before chained cleanup handlers.
        Promise.resolve().then(() => {}).then(() => {}).then(() => {
          sessions['session-1'] = [row(2, '现场部署')];
          search.markSessionDirty('session-1');
          edited.resolve();
        });
      }
      return input.map(vector);
    },
  });
  await edited.promise;
  await t.waitFor(async () => {
    const result = await search.search(semantic, signal);
    assert.equal(result.incomplete, false);
    assert.deepEqual(result.hits.map(hit => hit.message_id), [2]);
  }, { timeout: 1500 });
});

test('transient index failures remain incomplete until the missing batch succeeds', async t => {
  let calls = 0;
  const failed = Promise.withResolvers();
  const { search } = fixture(t, [thread(1)], { 'session-1': [row(1, '现场部署')] }, {
    embed: async (input, signal, purpose) => {
      if (purpose === 'index' && ++calls === 1) {
        failed.resolve();
        throw Object.assign(new Error('Busy'), { status: 429 });
      }
      return input.map(vector);
    },
  });
  await failed.promise;
  assert.equal((await search.search(semantic, signal)).incomplete, true);
  assert.deepEqual((await ready(search)).hits.map(hit => hit.message_id), [1]);
  assert.equal(calls, 2);
});

test('unavailable vectors, failed query and invalid input never silently use literal matching', async t => {
  const { search, sent, store, reads, open } = fixture(t, [thread(1)], { 'session-1': [row(1, '上门安装')] },
    { loadVectorExtension: undefined });
  await assert.rejects(search.search(semantic, signal), { status: 503 });
  await assert.rejects(search.semanticPage(semantic.query, store.threads, 0, 1, signal), { status: 503 });
  assert.deepEqual(reads, []);
  const failed = open({ loadVectorExtension, embed: async (input, signal, purpose) => {
    if (purpose === 'query') { sent.push(input); throw new Error('offline'); }
    return input.map(vector);
  } });
  for (const params of [{ search_type: 'mixed' }, { regex: true }, { case_sensitive: true }, { regex: 'true' },
    { chat_id: 'x' }, { after: '2026-02-31' }, { limit: 21 }, { query: '' }]) {
    await assert.rejects(failed.search({ ...semantic, ...params }, signal), { status: 400 });
  }
  await assert.rejects(failed.semanticPage(' ', store.threads, 0, 1, signal), { status: 400 });
  assert.deepEqual(sent, []);
  await assert.rejects(failed.search(semantic, signal), { status: 503 });
  assert.deepEqual(sent, [[semantic.query]]);
});
