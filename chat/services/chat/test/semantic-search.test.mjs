import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const endpoint = 'https://vectors.invalid/embeddings';
const token = randomUUID();
const concept = 'reduce infrastructure costs';
const visible = '将服务器搬到家中以节约租金';
const vector = text => Array.from({ length: 256 }, (_, i) => Number(i === (text === concept || text.includes(visible) ? 0 : 1)));

// Exercise the real plugin, HTTP handler, projection, backfill, provider client and sqlite-vec.
// Only the host runtime, transport and remote model are fixtures. No real profile or socket is used.
async function host(t, { history, files }) {
  const home = await mkdtemp(join(tmpdir(), 'search-host-'));
  const previous = process.env;
  process.env = { PATH: previous.PATH, DSH_HOME: home, CHAT_HTTP_PORT: '8781', FAIRY_INTEROP_TOKEN: token,
    CHAT_PROJECT_EMBEDDING_URL: endpoint, CHAT_PROJECT_EMBEDDING_KEY: randomUUID(),
    CHAT_HISTORY_EMBEDDING_ENABLED: history ? '1' : '', CHAT_FILE_EMBEDDING_ENABLED: files ? '1' : '' };
  let handler;
  const cleanup = [], outbound = [], tools = new Map(), listeners = [];
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop?.();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(http, 'createServer', (_, handle) => {
    handler = handle;
    return { listen() {}, close() {}, closeAllConnections() {} };
  });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path, ...args) => path instanceof URL && path.pathname.endsWith('/openui-prompt.txt')
    ? 'Test renderer' : read(path, ...args));
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), endpoint);
    assert.equal(options.redirect, 'error');
    const { input, dimensions } = JSON.parse(options.body);
    assert.equal(dimensions, 256);
    outbound.push(...input);
    if (input.includes('offline')) return new Response(null, { status: 429 });
    return Response.json({ data: input.map((text, index) => ({ index, embedding: vector(text) })).reverse() });
  });
  const { apply } = await import('../dist/host/plugin.mjs');
  const { createArtifactStore } = await import('../dist/host/artifact-store.mjs');
  const store = createArtifactStore(join(home, 'chat-artifacts.sqlite'));
  const doc = store.create({ title: 'Cost memo', markdown: visible }, 'user');
  store.recordEmailDraft({ accountId: randomUUID(), draftId: 'private-mail-id', title: 'Draft subject' });
  store.close();
  const branch = { id: randomUUID(), sessionId: 'session-test', title: 'Original' };
  const thread = { id: randomUUID(), title: 'Hosting', archived: true, branches: [branch] };
  await writeFile(join(home, 'chat-threads.json'), JSON.stringify([thread]));
  const events = [
    { type: 'user/message', time: 100, seq: 1, data: { source: { kind: 'user' }, content: [
      { type: 'text', text: visible }, { type: 'text', text: 'Chat attachment handles:\nprivate-attachment' }] } },
    { type: 'assistant/message', time: 200, seq: 2, data: { message: { content: [
      { type: 'text', text: 'private-commentary' }, { type: 'tool-call' }] } } },
  ];
  apply({
    attachments: {
      async saveFileStream({ name, data }) {
        const path = join(home, randomUUID());
        await writeFile(path, data);
        return { path, name, bytes: fs.statSync(path).size };
      },
      fileHostPath: file => file.path,
    }, systemPrompt: { context() {} },
    on(name, fn) { if (name === 'session/event') listeners.push(fn); },
    tools: { register(tool) { tools.set(tool.name, tool); }, include() {} },
    effect(fn) { cleanup.push(fn()); }, inject(_, fn) { fn(); },
    sessionQuery: { async observeSession() { return { events, [Symbol.dispose]() {} }; } },
  });
  for (const name of ['search_chats', 'search_chat_history', 'artifact_search']) {
    assert.deepEqual(tools.get(name).parameters.properties.search_type.enum, ['exact_text', 'semantic']);
  }
  async function request(path, input) {
    const headers = { host: '127.0.0.1:8781', 'content-type': 'application/json' };
    if (input) headers.authorization = 'Bearer ' + token;
    const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
      url: path, method: input ? 'POST' : 'GET', headers, setTimeout() {},
    });
    const result = {};
    await handler(req, Object.assign(new EventEmitter(), {
      setHeader() {}, writeHead(status) { result.status = status; }, end(body) { result.data = JSON.parse(body); },
    }));
    return result;
  }
  function append(event) {
    events.push(event);
    for (const notify of listeners) notify({ id: branch.sessionId }, event);
  }
  return { thread, branch, doc, request, outbound, tools, append };
}

test('semantic queries cross the browser and interop routes; local and hidden text stay out of query requests', async t => {
  const { request, thread, branch, outbound, doc, tools } = await host(t, { history: true, files: true });
  const q = new URLSearchParams({ q: concept, search_type: 'semantic', limit: '10' });
  const query = { query: concept, search_type: 'semantic' };
  await t.waitFor(async () => {
    const result = await request('/api/chat/threads?' + q);
    assert.equal(result.status, 200);
    assert.equal(result.data.incomplete, false);
    assert.equal(result.data.items[0].id, thread.id);
    assert.equal(result.data.items[0].hit.messageId, 1);
    const library = await request('/api/chat/artifacts?' + q);
    assert.equal(library.data.incomplete, false);
    assert.deepEqual(library.data.items.map(item => item.id), [doc.id]);
  }, { interval: 50, timeout: 5000 });
  const interop = await request('/internal/v1/chats/search', query);
  assert.equal(interop.data.hits[0].branch_id, branch.id);
  assert.equal(interop.data.hits[0].excerpt, visible);
  assert.equal(interop.data.search_type, 'semantic');
  const library = await request('/internal/v1/artifacts', { action: 'search', ...query });
  assert.equal(library.data.items[0].id, doc.id);
  const result = await tools.get('artifact_search').execute(query, { signal: AbortSignal.timeout(2000) });
  assert.equal(JSON.parse(result).items[0].id, doc.id);
  assert.ok(outbound.includes('Draft subject'));
  assert.ok(!outbound.some(text => text.includes('private-')));
  const upload = await request('/api/chat/files?name=unsent.txt', { content: 'sentinel-file-body' });
  assert.equal(upload.status, 201);
  await t.waitFor(() => assert.ok(outbound.some(text => text.includes('sentinel-file-body'))), { timeout: 4000 });
  const count = outbound.length;
  assert.deepEqual((await request('/api/chat/threads?q=' + encodeURIComponent(concept) + '&limit=10')).data.items, []);
  assert.deepEqual((await request('/api/chat/artifacts?q=' + encodeURIComponent(concept) + '&exact=1')).data.items, []);
  assert.equal((await request('/api/chat/threads?q=x&search_type=bad')).status, 400);
  assert.equal((await request('/internal/v1/chats/search', { ...query, regex: true })).status, 400);
  assert.equal((await request('/api/chat/artifacts?search_type=semantic')).data.items.length, 3);
  assert.equal(outbound.length, count);
  assert.equal((await request('/api/chat/threads?q=offline&search_type=semantic&limit=10')).status, 503);
  assert.equal((await request('/api/chat/artifacts?q=offline&search_type=semantic')).status, 503);
});

test('a new final reply invalidates the visible session and becomes searchable without a restart', async t => {
  const { append, request, outbound } = await host(t, { history: true, files: false });
  const search = () => request('/internal/v1/chats/search', { query: concept, search_type: 'semantic' });
  await t.waitFor(async () => assert.equal((await search()).data.incomplete, false));
  const reply = visible + '。';
  append({ type: 'assistant/message', time: 300, seq: 3, data: { message: { content: [
    { type: 'reasoning', text: 'private-reasoning' }, { type: 'text', text: reply }] } } });
  await t.waitFor(async () => {
    const result = (await search()).data;
    assert.equal(result.incomplete, false);
    assert.deepEqual(result.hits.map(hit => hit.message_id), [3, 1]);
  });
  assert.equal(outbound.filter(text => text === visible).length, 1);
  assert.ok(outbound.includes(reply));
  assert.ok(!outbound.some(text => text.includes('private-')));
});

test('configuring project embeddings alone sends neither chat history nor private artifacts', async t => {
  const { request, outbound, tools } = await host(t, { history: false, files: false });
  for (const name of ['search_chats', 'search_chat_history']) {
    const { properties } = tools.get(name).parameters;
    assert.match(properties.search_type.description, /semantic is disabled/);
    assert.match(properties.after.description, /Inclusive .*UTC/);
    assert.match(properties.before.description, /Exclusive .*UTC/);
  }
  assert.ok(tools.has('read_chat_excerpt') && tools.has('chat_list_project'));
  const history = await request('/internal/v1/chats/search', { query: visible, after: '1970-01-01', before: '1970-01-02' });
  assert.equal(history.status, 200);
  assert.equal(history.data.search_type, 'exact_text');
  assert.equal(history.data.hits[0].excerpt, visible);
  assert.equal((await request('/api/chat/threads?q=Hosting&limit=10')).data.items.length, 1);
  assert.equal((await request('/api/chat/artifacts?q=Cost')).data.items.length, 1);
  assert.equal((await request('/internal/v1/chats/search', { query: concept, search_type: 'semantic' })).status, 503);
  assert.equal((await request('/api/chat/artifacts?q=Cost&search_type=semantic')).status, 503);
  assert.deepEqual(outbound, []);
});

test('history and private file consent are independent, including background backfill', async t => {
  for (const history of [true, false]) {
    await t.test(history ? 'history only' : 'files only', async sub => {
      const { request, outbound } = await host(sub, { history, files: !history });
      const search = '?q=cost&search_type=semantic&limit=10';
      const chats = '/api/chat/threads' + search, artifacts = '/api/chat/artifacts' + search;
      await sub.waitFor(async () => {
        const active = await request(history ? chats : artifacts);
        assert.equal(active.status, 200);
        assert.equal(active.data.incomplete, false);
      }, { interval: 50, timeout: 5000 });
      assert.equal((await request(history ? artifacts : chats)).status, 503);
      assert.equal(outbound.includes('Hosting'), history);
      assert.equal(outbound.includes('Cost memo'), !history);
      assert.equal(outbound.includes('Draft subject'), !history);
    });
  }
});

test('a canceled queued index batch is never transmitted and a lookup bypasses backfill', async t => {
  const { embeddingProvider } = await import('../dist/host/file-embedding.mjs');
  const previous = process.env;
  process.env = { ...previous, CHAT_PROJECT_EMBEDDING_URL: endpoint, CHAT_PROJECT_EMBEDDING_KEY: randomUUID() };
  t.after(() => { process.env = previous; });
  const { embed } = embeddingProvider();
  const calls = [];
  const release = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { input } = JSON.parse(options.body);
    calls.push(input[0]);
    if (input[0] === 'backfill') await release.promise;
    return Response.json({ data: [{ index: 0, embedding: vector(input[0]) }] });
  });
  const signal = AbortSignal.timeout(3000);
  const first = embed(['backfill'], signal);
  const controller = new AbortController();
  const queued = embed(['removed'], controller.signal);
  await Promise.resolve();
  await embed(['lookup'], signal, 'query');
  controller.abort();
  release.resolve();
  await first;
  await assert.rejects(queued, { name: 'AbortError' });
  assert.deepEqual(calls, ['backfill', 'lookup']);
});
