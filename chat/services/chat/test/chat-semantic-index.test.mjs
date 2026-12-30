import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { load as loadVectorExtension } from 'sqlite-vec';
import { createChatSearch } from '../dist/host/chat-search.mjs';
import { dreamJournal } from '../dist/host/dream-journal.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

const id = n => `a5a5a5a5-a5a5-45a5-85a5-${String(n).padStart(12, '0')}`;
const signal = new AbortController().signal;
const semantic = { query: '上门安装', search_type: 'semantic' };
const row = (n, text) => ({ id: n, time: Date.UTC(2026, 0, n), role: n % 2 ? 'user' : 'assistant', text });
const branch = n => ({ id: id(1000 + n), sessionId: 'session-' + n, title: 'Branch ' + n });
const thread = n => ({ id: id(n), title: 'Chat ' + n, branches: [branch(n)], membership: { source: 'manual', collectionId: null } });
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
  return { store, sent, reads, open, search: open(), path: join(dir, 'chats.sqlite') };
}

async function ready(search, params = {}) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const result = await search.search({ ...semantic, ...params }, signal);
    if (!result.incomplete) return result;
    await delay(10);
  }
  assert.fail('Semantic indexing did not finish.');
}

test('semantic-only cosine ranking, bounded results, and local exact queries', async t => {
  const { sent, search } = fixture(t, [thread(1), thread(2), thread(3)], {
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
  assert.deepEqual((await search.search({ ...semantic, limit: 1 }, signal)).hits, [result.hits[0]]);
  assert.deepEqual((await search.search({ ...semantic, chat_id: id(2) }, signal)).hits, [result.hits[1]]);
});

test('branch reuse, date and reference bounds, current chat exclusion and title anchors retain evidence', async t => {
  const project = id(50);
  const shared = row(1, '现场部署');
  const { store, sent, search } = fixture(t, [
    { ...thread(1), membership: { source: 'manual', collectionId: project }, branches: [branch(1), branch(2)], visitedBranches: [branch(2).id] },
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

// Wait for indexing without including gaps in the date range, then inspect full coverage.
async function withGaps(search) {
  await ready(search, { before: '2026-01-01' });
  const result = await search.search(semantic, signal);
  assert.equal(result.incomplete, true);
  return result;
}

test('missing summaries never send long answers or fallback quotes; exact search still sees the original', async t => {
  const detail = '不上传的背景段落'.repeat(60) + '。';
  const answer = '检查配置。' + detail + '确认后才能现场部署。';
  const user = '用户原文'.repeat(120);
  const short = '选项一。选项二。选项三。选项四。';
  const { search, sent } = fixture(t, [thread(1)], { 'session-1': [
    row(1, user), row(2, answer), row(6, short),
    row(8, '这里只能现场部署。\n```js\nprivateCode()\n```'), row(10, 'password: TEST-ONLY。请现场部署。'),
    row(12, '需要`check()`才能现场部署。'),
  ] });
  const { hits } = await withGaps(search);
  const indexed = sent.filter(call => call.purpose === 'index').flatMap(call => call.input);
  assert.deepEqual(indexed.sort(), ['Chat 1', user, short, '这里只能现场部署。'].sort());
  assert.deepEqual(hits.map(hit => hit.message_id), [8]);
  const exact = await search.search({ query: '不上传的背景段落' }, signal);
  assert.deepEqual(exact.hits.map(hit => hit.message_id), [2]);
  assert.equal(exact.incomplete, false);
  const references = [{ threadId: id(1), branchId: branch(1).id, through: 1 }];
  assert.equal((await search.search({ ...semantic, references }, signal)).incomplete, false);
});

test('a long answer without a summary can still anchor its title within search bounds', async t => {
  const answer = '现场部署'.repeat(100);
  const { sent, search } = fixture(t, [{ ...thread(1), title: '现场部署计划' }], { 'session-1': [row(2, answer)] });
  const { hits } = await withGaps(search);
  assert.deepEqual(sent.filter(call => call.purpose === 'index').flatMap(call => call.input), ['现场部署计划']);
  assert.deepEqual(hits.map(hit => [hit.message_id, hit.excerpt]), [[2, '']]);
  const filtered = await search.search({ ...semantic, before: '2026-01-02' }, signal);
  assert.deepEqual(filtered.hits, []);
  assert.equal(filtered.incomplete, false);
});

test('late paraphrases index by safe answer, survive model changes and never replace original evidence', async t => {
  const answer = '首先核对信息。' + '详细背景和说明。'.repeat(70) + '确认后上门安装。';
  const summary = '核实后再现场部署。';
  const sessions = { 'session-1': [row(2, answer)] };
  const { search, open, sent, path } = fixture(t, [thread(1)], sessions);
  const indexed = () => sent.filter(call => call.purpose === 'index').flatMap(call => call.input);
  assert.deepEqual((await withGaps(search)).hits, []);
  assert.deepEqual(indexed(), ['Chat 1']);
  sent.length = 0;
  search.recordSummary('session-1', answer, 'token=TEST');
  search.recordSummary('session-1', answer, '🌱'.repeat(161));
  search.recordSummary('unavailable', answer, summary);
  search.recordSummary('session-1', answer, summary);
  assert.equal((await search.search(semantic, signal)).incomplete, true);
  const first = await ready(search);
  assert.deepEqual(indexed(), [summary]);
  assert.equal(first.hits[0].excerpt, answer.slice(0, 400) + '…');
  assert.doesNotMatch(JSON.stringify(first), /现场部署/);
  const original = await search.readExcerpt({ ref: first.hits[0].id, before: 0, after: 0 }, signal,
    ref => first.refs.find(item => item.id === ref));
  assert.ok(original.hit.excerpt.includes(answer));
  assert.deepEqual((await search.search({ query: '现场部署' }, signal)).hits, []);
  sent.length = 0;
  assert.deepEqual((await ready(open())).hits, first.hits);
  assert.deepEqual(indexed(), []);
  const changed = open({ embeddingVersion: 'replacement' });
  assert.deepEqual((await ready(changed)).hits, first.hits);
  assert.deepEqual(indexed().sort(), ['Chat 1', summary]);
  sessions['session-1'] = [row(2, '修订后的可见正文。')];
  changed.markSessionDirty('session-1');
  changed.recordSummary('session-1', answer, summary);
  assert.deepEqual((await ready(changed)).hits, []);
  changed.close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT * FROM summaries').all(), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM vectors').get().n, 2);
});

test('confirmed fallback embeds visible safe prose across restarts; missing summaries never opt in', async t => {
  const answer = '先确认。' + '条件。'.repeat(180) + '再现场部署。';
  const old = '仅供检查旧数据。'.repeat(80);
  const sessions = { 'session-1': [row(2, answer + '\n```js\nprivateCode()\n```'), row(4, old)] };
  const { search, open, sent, path } = fixture(t, [thread(1)], sessions);
  search.close();
  const live = open();
  const indexed = () => sent.filter(call => call.purpose === 'index').flatMap(call => call.input);
  live.recordSummary('session-1', answer, answer + '不匹配');
  await withGaps(live);
  assert.deepEqual(indexed(), ['Chat 1']);
  live.recordSummary('session-1', answer, answer);
  assert.deepEqual((await withGaps(live)).hits.map(hit => hit.message_id), [2]);
  assert.deepEqual(indexed(), ['Chat 1', answer]);
  live.close();
  const db = new DatabaseSync(path);
  assert.deepEqual(db.prepare('SELECT summary, original FROM summaries').all().map(row => ({ ...row })),
    [{ summary: '', original: 1 }]);
  db.close();
  sent.length = 0;
  const restored = open({ embeddingVersion: 'replacement' });
  assert.deepEqual((await withGaps(restored)).hits.map(hit => hit.message_id), [2]);
  assert.deepEqual(indexed(), [answer, 'Chat 1']);
  sessions['session-1'][0] = row(2, answer + '已变更');
  restored.markSessionDirty('session-1');
  assert.deepEqual((await withGaps(restored)).hits, []);
  assert.deepEqual(indexed(), [answer, 'Chat 1']);
});

test('recent summaries from disabled indexing backfill only safe hash matches and deduplicate by original', async t => {
  const a = '先确认。' + '独立细节。'.repeat(80);
  const b = a + '额外条件。';
  const summary = '确认后再现场部署。';
  const digest = value => createHash('sha256').update(value).digest('hex');
  const sessions = { 'session-1': [row(2, a + '\n```js\nprivateCode()\n```'), row(4, b)] };
  const { store, sent, open, path } = fixture(t, [thread(1)], sessions, { loadVectorExtension: undefined });
  let now = Date.UTC(2026, 0, 5);
  const journal = dreamJournal(':memory:', store, undefined, () => now);
  t.after(() => journal.close());
  for (const [messageId, assistant] of [[1, a], [3, b]]) {
    const event = { threadId: id(1), branchId: branch(1).id, messageId, at: now, user: '问题', assistant };
    journal.user(event);
    journal.summary(event, summary);
  }
  assert.deepEqual(sent, []);
  const enabled = { loadVectorExtension, summaryFor: journal.summaryFor };
  const search = open(enabled);
  const result = await ready(search);
  assert.deepEqual(result.hits.map(hit => hit.message_id), [4, 2]);
  assert.deepEqual(sent.filter(call => call.purpose === 'index').flatMap(call => call.input), [summary, 'Chat 1']);
  now += 15 * 86400_000;
  assert.equal(journal.summaryFor(digest(a)), undefined);
  search.close();
  const db = new DatabaseSync(path);
  db.prepare('UPDATE summaries SET summary = ? WHERE answer = ?').run('password: TEST', digest(a));
  db.close();
  sent.length = 0;
  const rebuilt = open({ ...enabled, embeddingVersion: 'replacement' });
  assert.deepEqual((await withGaps(rebuilt)).hits.map(hit => hit.message_id), [4]);
  assert.deepEqual(sent.filter(call => call.purpose === 'index').flatMap(call => call.input), [summary, 'Chat 1']);
});

test('a summary arriving in flight retires the provisional embedding before it can become searchable', { timeout: 5000 }, async t => {
  const answer = '现场部署。' + '基本准备。'.repeat(90) + '最后确认。';
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { search, sent } = fixture(t, [thread(1)], { 'session-1': [row(2, answer)] }, {
    async embed(input, signal, purpose) {
      if (purpose === 'index' && input.some(text => text.includes('现场部署'))) {
        started.resolve(signal);
        await release.promise;
      }
      sent.push({ input, purpose });
      return input.map(vector);
    },
  });
  search.recordSummary('session-1', answer, '准备现场部署。');
  const pending = await started.promise;
  search.recordSummary('session-1', answer, '最后确认。');
  assert.equal(pending.aborted, true);
  release.resolve();
  assert.deepEqual((await ready(search)).hits, []);
  assert.ok(sent.some(call => call.input.includes('最后确认。')));
});

test('a shared answer uses the same summary only after the originating session confirms visibility', async t => {
  const answer = '首先核对信息。现场部署。' + '详细背景和说明。'.repeat(70) + '结论不变。';
  const { search, sent } = fixture(t, [{ ...thread(1), branches: [branch(1), branch(2)] }, thread(3)], {
    'session-1': [row(2, answer)], 'session-2': [row(2, answer)], 'session-3': [row(2, '不同的内容。')],
  });
  assert.deepEqual((await withGaps(search)).hits, []);
  search.recordSummary('session-3', answer, '现场部署。');
  search.markSessionDirty('session-2');
  assert.deepEqual((await withGaps(search)).hits, []);
  search.recordSummary('session-1', answer, '现场部署。');
  const references = [{ threadId: id(1), branchId: branch(1).id, through: 1 }];
  const { hits } = await ready(search, { references });
  assert.deepEqual(hits.map(hit => hit.branch_id), [branch(2).id]);
  assert.equal(sent.filter(call => call.purpose === 'index' && call.input.includes('现场部署。')).length, 1);
});

for (const extraTable of [false, true]) {
  test(`rejects a semantic cache with ${extraTable ? 'obsolete selections' : 'no original consent field'} before model invalidation`, async t => {
    const { path, sent, search, open } = fixture(t, [thread(1)], { 'session-1': [row(2, '现场部署')] });
    await ready(search);
    search.close();
    sent.length = 0;
    const db = new DatabaseSync(path);
    try {
      if (extraTable) db.exec("CREATE TABLE selections(value TEXT); INSERT INTO selections VALUES ('retained');");
      else db.exec(`DROP TABLE summaries;
        CREATE TABLE summaries(answer TEXT PRIMARY KEY, summary TEXT NOT NULL);`);
    } finally { db.close(); }
    const before = readFileSync(path);
    const refused = open({ embeddingVersion: 'next-model' });
    await assert.rejects(refused.search(semantic, signal), { status: 503 });
    assert.deepEqual(sent, []);
    assert.deepEqual(readFileSync(path), before);
  });
}

test('legacy full-answer vectors cannot be reused even if a hash and model match', async t => {
  const { search, open, path, sent } = fixture(t, [thread(1)], { 'session-1': [row(2, '现场部署')] });
  await ready(search);
  search.close();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version = 0');
  const digest = createHash('sha256').update('旧长答'.repeat(300)).digest('hex');
  db.prepare('INSERT INTO vectors VALUES (?, ?)').run(digest, Buffer.alloc(1024));
  sent.length = 0;
  const before = db.prepare('SELECT * FROM vectors').all();
  const refused = open();
  await assert.rejects(refused.search(semantic, signal), { status: 503 });
  assert.deepEqual(db.prepare('SELECT * FROM vectors').all(), before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
  assert.deepEqual(sent, []);
  db.close();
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
  const list = search.search({ ...semantic, limit: 10 }, signal);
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
  const { search, sent, reads, open } = fixture(t, [thread(1)], { 'session-1': [row(1, '上门安装')] },
    { loadVectorExtension: undefined });
  await assert.rejects(search.search(semantic, signal), { status: 503 });
  assert.deepEqual(reads, []);
  const failed = open({ loadVectorExtension, embed: async (input, signal, purpose) => {
    if (purpose === 'query') { sent.push(input); throw new Error('offline'); }
    return input.map(vector);
  } });
  for (const params of [{ search_type: 'mixed' }, { regex: true }, { case_sensitive: true }, { regex: 'true' },
    { chat_id: 'x' }, { after: '2026-02-31' }, { limit: 21 }, { query: '' }]) {
    await assert.rejects(failed.search({ ...semantic, ...params }, signal), { status: 400 });
  }
  assert.deepEqual(sent, []);
  await assert.rejects(failed.search(semantic, signal), { status: 503 });
  assert.deepEqual(sent, [[semantic.query]]);
});
