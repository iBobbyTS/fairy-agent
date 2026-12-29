import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';

test('Memory wire payloads do not expose local message numbers or trust legacy topic metadata', async t => {
  const { dreamClient } = await import('../dist/host/dream-client.mjs');
  const client = dreamClient('https://dream.invalid', randomUUID());
  const requests = [];
  const item = { id: 'topic', title: '配色', content: '蓝', updatedAt: new Date(400).toISOString() };
  const local = { threadId: 'thread', branchId: 'branch', messageId: 42 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url.split('/').at(-1), JSON.parse(options.body)]);
    if (url.endsWith('/list')) return Response.json({ items: [{ ...item, kind: 'topic', sources: [local] }] });
    return Response.json({ ok: true, sources: [local] });
  });
  const signal = AbortSignal.timeout(2000);
  const event = { scope: 'one', threadId: 'thread', branchId: 'branch', eventId: 'event', at: 400, user: '提问', assistant: '回答摘要' };
  for (const conversationTitle of [undefined, '🌙'.repeat(201)]) {
    const data = { ...event, ...local, conversationTitle };
    await client.deliver({ operation: 'ingest', data }, signal);
    assert.deepEqual(requests.at(-1), ['ingest', conversationTitle ? { ...event, conversationTitle: '🌙'.repeat(200) } : event]);
    assert.equal(data.messageId, 42);
  }
  const space = 'chat:unit:one';
  assert.deepEqual(await client.list(space, ''), { items: [item] });
  const change = { space, action: 'save', title: '配色', content: '蓝' };
  assert.deepEqual(await client.update({ ...change, ...local }, signal), { ok: true });
  assert.deepEqual(requests.at(-1), ['update', change]);
});

test('memory management lists whole topics and applies changes by ID without exposing Dream through interop', async t => {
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
  const updates = [], requests = [];
  let refreshed = 0;
  const dreamToken = randomUUID();
  const space = 'chat:unit:one';
  const project = { id: 'code:unit:git:abc', label: 'Example' };
  const code = ['项目简介', '近期目标', '目录导航', '近期时间线'].map((title, i) => ({
    id: 'row-' + i, title, content: i ? '正文' : '', updatedAt: new Date(400).toISOString(),
  }));
  const item = { id: 'fact', title: '配色', content: 'Indigo', updatedAt: '1970-01-01T00:00:00.400000+00:00' };
  const store = { collections: [{ id: 'one', name: 'Project One' }] };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const input = JSON.parse(options.body);
    requests.push(input);
    if (url.endsWith('/preferences')) {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer ' + dreamToken);
      if (input.revision === 0) return new Response(null, { status: 409 });
      if (input.content === 'unavailable') return Response.json({ revision: -1, content: 'private' });
      if (input.content === 'rejected') return new Response('private', { status: 400 });
      return Response.json(input.content === undefined ? { revision: 1, content: '保留决定' } :
        { revision: input.revision + 1, content: input.content.trim() });
    }
    if (url.endsWith('/spaces')) return Response.json({ spaces: [{ id: space, label: 'Chat' }, project, { id: 'code:global', label: 'View' }] });
    if (url.endsWith('/list') && input.space === project.id) return Response.json({ items: code });
    if (url.endsWith('/list')) return Response.json({ items: [item] });
    if (url.endsWith('/update')) {
      updates.push(input);
      if (input.id === code[3].id && input.action === 'save') return new Response(null, { status: 400 });
      return Response.json({ ok: input.id !== 'failed' });
    }
    throw Error('Unexpected operation');
  });
  const client = dreamClient('https://dream.invalid', dreamToken);
  assert.equal('search' in client, false);
  const routes = { modelSettings: {}, memoryAdmin: memoryAdmin(client, store, () => refreshed++) };
  const ctx = { effect(fn) { t.after(fn()); } };
  startHttp(ctx, routes);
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
  for (const headers of [{}, auth]) {
    assert.equal((await request('GET', internal + 'context', null, headers)).status, 404);
    assert.equal((await request('POST', internal + 'search', { query: 'color', space }, headers)).status, 404);
  }
  assert.equal((await request('GET', internal + 'context', null, { ...auth, host: 'chat:8781' })).status, 403);
  assert.equal((await request('GET', api, null, { ...auth, host: 'chat:8781' })).status, 403);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'forget' }, { origin: 'https://foreign.invalid' })).status, 403);
  const preferences = api + '/preferences';
  const save = { revision: 1, content: ' 只记结论 ' };
  for (const method of ['GET', 'PUT']) {
    assert.equal((await request(method, preferences, save, { origin: 'https://foreign.invalid' })).status, 403);
    assert.equal((await request(method, preferences, save, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await request(method, preferences + '?space=chat:global', save)).status, 400);
  }
  assert.equal((await request('POST', internal + 'preferences', save, auth)).status, 404);
  for (const invalid of [{}, { ...save, space }, { ...save, id: 'a' }, { revision: 0 }, { content: 'x' },
    ...[null, 4, '🌙'.repeat(1201), 'token=example', '\0', '\ud800'].map(content => ({ ...save, content })),
    ...[-1, 0.1, '1', false, null, 2 ** 53].map(revision => ({ ...save, revision }))]) {
    assert.equal((await request('PUT', preferences, invalid)).status, 400);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(await request('GET', preferences), { status: 200, data: { revision: 1, content: '保留决定' } });
  assert.deepEqual(await request('PUT', preferences, save), { status: 200, data: { revision: 2, content: '只记结论' } });
  assert.deepEqual(requests, [{}, save]);
  const type = { 'content-type': 'Application/JSON ; charset=UTF-8' };
  assert.equal((await request('PUT', preferences, save, type)).status, 200);
  assert.equal((await request('PUT', preferences, save, { ...type, origin: 'https://foreign.invalid' })).status, 403);
  for (const bad of ['application/jsonp', 'text/plain', 'application/json, text/plain']) {
    assert.equal((await request('PUT', preferences, save, { 'content-type': bad })).status, 415);
  }
  assert.deepEqual(requests, [{}, save, save]);
  assert.equal((await request('PUT', preferences, { ...save, revision: 0 })).status, 409);
  for (const content of ['🌙'.repeat(1200), '', '  ']) {
    assert.deepEqual((await request('PUT', preferences, { ...save, content })).data, { revision: 2, content: content.trim() });
  }
  for (const [content, status] of [['unavailable', 503], ['rejected', 400]]) {
    const result = await request('PUT', preferences, { ...save, content });
    assert.equal(result.status, status);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(refreshed, 0);
  assert.throws(() => memoryAdmin(undefined, store, assert.fail).preferences(), { status: 503 });
  assert.deepEqual((await request('GET', api)).data, { enabled: true, spaces: [{ id: space, label: 'Project One' }, project] });
  assert.equal((await request('GET', api + '?space=' + space + '&page=2')).status, 400);
  assert.equal((await request('GET', api + '?space=' + space + '&q=' + 'x'.repeat(301))).status, 400);
  assert.deepEqual((await request('GET', api + '?space=' + space + '&q=blue')).data, { items: [item] });
  assert.deepEqual(requests.at(-1), { space, query: 'blue' });
  assert.deepEqual((await request('GET', api + '?space=' + space)).data, { items: [item] });
  assert.deepEqual((await request('GET', api + '?space=' + project.id)).data, { items: code });
  assert.equal((await request('GET', api + '?space=code:global')).status, 404);
  assert.equal((await request('PATCH', api, { space: 'code:global', id: 'row-0', action: 'save', content: 'Edit' })).status, 404);
  assert.equal((await request('PATCH', api, { space, title: '配色', action: 'save', content: 'Edit' })).status, 400);
  assert.equal((await request('PATCH', api, { space, id: item.id, action: 'save', content: '🌙'.repeat(1201) })).status, 400);
  assert.equal((await request('GET', api + '?space=unknown')).status, 404);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'save', text: 'Old field' })).status, 400);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'save', content: '   ' })).status, 400);
  assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'save', content: 'token=example' })).status, 400);
  assert.equal((await request('DELETE', api, { space, id: 'fact' })).status, 404);
  for (const action of ['mute', 'unmute']) {
    assert.equal((await request('PATCH', api, { space, id: 'fact', action })).status, 400);
  }
  for (const field of ['kind', 'title', 'threadId', 'branchId', 'messageId', 'sources', 'content']) {
    assert.equal((await request('PATCH', api, { space, id: 'fact', action: 'forget', [field]: 'extra' })).status, 400);
  }
  for (const action of ['save', 'forget']) {
    const input = { space, id: 'fact', action, ...(action === 'save' && { content: ' Red ' }) };
    assert.deepEqual((await request('PATCH', api, input)).data, { ok: true });
  }
  assert.deepEqual(updates, ['save', 'forget'].map(action => ({ space, id: 'fact', action,
    ...(action === 'save' && { content: 'Red' }) })));
  assert.equal((await request('PATCH', api, { space, id: 'failed', action: 'forget' })).status, 503);
  assert.equal(refreshed, 2); // not the rejected delete
  // Only Memory can resolve the opaque ID and arbitrate concurrent timeline edits.
  const timeline = { space: project.id, id: code[3].id };
  assert.equal((await request('PATCH', api, { ...timeline, action: 'save', content: 'Edit' })).status, 400);
  assert.deepEqual(updates.at(-1), { ...timeline, action: 'save', content: 'Edit' });
  assert.equal(refreshed, 2);
  assert.equal((await request('PATCH', api, { ...timeline, action: 'mute' })).status, 400);
  assert.equal((await request('PATCH', api, { ...timeline, action: 'forget' })).status, 200);
  const edit = { space: project.id, id: code[0].id, action: 'save', content: '🌙'.repeat(1200) };
  assert.equal((await request('PATCH', api, edit)).status, 200);
  assert.deepEqual(updates.at(-1), edit);
  assert.deepEqual(await memoryAdmin(undefined, store, () => {}).spaces(), []);

  // Even on the local origin, the interop token cannot replace the configured owner's assertion.
  Object.assign(process.env, { CHAT_ACCESS_ISSUER: 'https://access.invalid', CHAT_ACCESS_AUDIENCE: 'app', CHAT_ACCESS_OWNER_SUBJECT: 'owner' });
  startHttp(ctx, routes);
  const before = requests.length;
  assert.equal((await request('GET', api, null, auth)).status, 403);
  assert.equal((await request('PATCH', api, edit, auth)).status, 403);
  assert.equal((await request('GET', preferences, null, auth)).status, 403);
  assert.equal((await request('PUT', preferences, save, auth)).status, 403);
  assert.equal(requests.length, before);
});
