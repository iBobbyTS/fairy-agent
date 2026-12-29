import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';

test('memory management preserves pagination and deletion, edits only by ID, and exposes no Dream through interop', async t => {
  let handle;
  t.mock.method(http, 'createServer', (_, callback) => {
    handle = callback;
    return { listen() {}, close() {}, closeAllConnections() {} };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const interop = randomUUID();
  process.env.CHAT_HTTP_PORT = '8781';
  process.env.FAIRY_INTEROP_TOKEN = interop;
  for (const name of ['CHAT_ACCESS_ISSUER', 'CHAT_ACCESS_AUDIENCE', 'CHAT_ACCESS_OWNER_SUBJECT']) delete process.env[name];
  const { startHttp } = await import('../dist/host/http.mjs');
  const { memoryAdmin, dreamClient } = await import('../dist/host/dream-client.mjs');
  const updates = [], requests = [], retracted = [];
  const space = 'chat:unit:one';
  const source = { threadId: 'thread', branchId: 'branch', messageId: 1, observedAt: 400 };
  const item = { id: 'fact', key: '颜色', title: 'Indigo', topic: '配色', kind: 'decision', muted: true,
    timestamp: new Date(400).toISOString(), sources: [source] };
  const store = { collections: [{ id: 'one', name: 'Project One' }],
    get: id => id === source.threadId ? { branches: [{ id: 'branch' }] } : undefined };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const input = JSON.parse(options.body);
    requests.push(input);
    if (url.endsWith('/spaces')) return Response.json({ spaces: [{ id: space, label: 'Chat' }] });
    if (url.endsWith('/list')) return Response.json({ items: [{ ...item, sources: [source, { id: 'external' },
      { ...source, threadId: 'deleted' }] }], next: 3 });
    if (url.endsWith('/update')) {
      updates.push(input);
      return Response.json({ ok: input.id !== 'failed', sources: [source, { id: 'external' }] });
    }
    throw Error('Unexpected operation');
  });
  const client = dreamClient('https://dream.invalid', randomUUID());
  let stop;
  startHttp({ effect(fn) { stop = fn(); } }, { modelSettings: {}, memoryAdmin: memoryAdmin(client, store, items => retracted.push(items)) });
  t.after(() => stop());
  const api = '/api/chat/memory';
  async function request(method, path, body, headers = {}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url: path, method, headers: { 'content-type': 'application/json', host: '127.0.0.1:8781', ...headers },
    });
    const result = {};
    await handle(req, { setHeader() {}, writeHead(status) { result.status = status; }, end(value) { result.data = JSON.parse(value); } });
    return result;
  }
  const internal = '/internal/v1/memory/';
  const auth = { authorization: 'Bearer ' + interop };
  assert.equal((await request('GET', internal + 'context')).status, 403);
  assert.deepEqual((await request('GET', internal + 'context', null, auth)).data, { enabled: false, context: '' });
  assert.deepEqual((await request('POST', internal + 'search', { query: 'color', space }, auth)).data, { enabled: false, matches: [] });
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'mute' }, { origin: 'https://foreign.invalid' })).status, 403);
  assert.equal(requests.length, 0);
  assert.deepEqual((await request('GET', api)).data, { enabled: true, spaces: [{ id: space, label: 'Project One' }] });
  assert.deepEqual((await request('GET', api + '?space=' + space + '&page=2&q=blue')).data, { items: [item], next: 3 });
  assert.deepEqual(requests.at(-1), { space, query: 'blue', page: 2 });
  for (const kind of ['fact', 'preference', 'episode']) {
    item.kind = kind;
    assert.deepEqual((await request('GET', api + '?space=' + space)).data, { items: [item], next: 3 });
  }
  assert.equal((await request('GET', api + '?space=unknown')).status, 404);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'forget' })).status, 400);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'save', text: '   ' })).status, 400);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'save', text: 'token=example' })).status, 400);
  for (const action of ['save', 'mute', 'unmute']) {
    assert.deepEqual((await request('PATCH', api, { space, id: 'fact', action, text: 'Red', key: 'other' })).data, { ok: true });
  }
  assert.deepEqual((await request('DELETE', api, { space, id: 'fact' })).data, { deleted: true });
  assert.deepEqual(updates, ['save', 'mute', 'unmute', 'forget'].map(action => ({ space, id: 'fact', action,
    ...(action === 'save' && { text: 'Red' }) })));
  assert.equal((await request('DELETE', api, { space, id: 'failed' })).status, 503);
  const expected = [{ threadId: 'thread', branchId: 'branch', messageId: 1 }];
  assert.deepEqual(retracted, [expected, expected, expected, expected]); // not the rejected delete
  assert.deepEqual(await memoryAdmin(undefined, store, () => {}).spaces(), []);
});
