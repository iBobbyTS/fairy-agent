import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { installDelegations, pluginPath } from '../integrations/dsh/plugin/delegations.js';

const secret = 'a'.repeat(64);

function mockResponse() {
  const response = new Writable({
    write(value, _, callback) { response.chunks.push(Buffer.from(value)); callback(); },
  });
  Object.assign(response, {
    chunks: [],
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this; },
  });
  return response;
}

async function invoke(handler, { method = 'GET', url = pluginPath, headers = {}, body } = {}) {
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers });
  const response = mockResponse();
  const completed = new Promise((resolve, reject) => { response.once('finish', resolve); response.once('error', reject); });
  await handler(request, response);
  await completed;
  return { status: response.statusCode, headers: response.headers, data: JSON.parse(Buffer.concat(response.chunks)) };
}

function fixture(path, { wrapped = false, busy = false } = {}) {
  const workspaces = [
    { id: 'workspace-a', title: 'Work', sessionIds: ['session-a', 'archived-a'] },
    { id: 'workspace-b', title: 'Study', sessionIds: ['session-b'] },
  ];
  const messages = [];
  const sessions = [];
  const listeners = new Map();
  let route;
  const context = {
    get(kind) {
      if (kind === 'workspaceRegistry') return {
        get: (id) => workspaces.find((workspace) => workspace.id === id),
        list: () => workspaces,
        archivedSessionIds: ['archived-a'],
      };
      if (kind === 'sessionController') return {
        async create({ workspaceId }) {
          const workspace = workspaces.find(({ id }) => id === workspaceId);
          assert(workspace);
          const sessionId = `new-session-${sessions.length + 1}`;
          workspace.sessionIds.push(sessionId);
          sessions.push({ workspaceId, sessionId });
          return { sessionId };
        },
        async resolveAgent(id) {
          const agent = { status: busy ? 'running' : 'idle', followup(message) { messages.push({ id, message }); } };
          return wrapped ? { agent } : agent;
        },
      };
    },
    on(name, callback) { listeners.set(name, callback); },
    webServer: { register(definition) { route = definition; return () => {}; } },
    effect(setup) { setup(); },
  };
  assert.equal(installDelegations(context, path, secret), true);
  assert.equal(route.path, pluginPath);
  const body = {
    source: { module: 'chat', threadId: 'chat-1' }, target: { module: 'code', deviceId: 'mac1', workspaceId: 'workspace-a', sessionId: 'session-a' },
    requestId: 'request-1', instruction: 'Check the parser tests.',
  };
  return {
    body, messages, sessions, handler: route.handler,
    call: (input) => invoke(route.handler, input),
    list: () => invoke(route.handler, { headers: { 'x-fairy-local-dispatch': secret } }),
    status: (id = body.requestId) => invoke(route.handler, { headers: { 'x-fairy-local-dispatch': secret }, url: `${pluginPath}?requestId=${id}` }),
    submit: (value = body) => invoke(route.handler, { method: 'POST', headers: { 'x-fairy-local-dispatch': secret, 'content-type': 'application/json' }, body: value }),
    event: (id, type, data) => listeners.get('session/event')({ id }, { type, data }),
    approval: (id, next) => listeners.get('approval/request')({ agent: { session: { id } } }, next),
  };
}

test('plugin requires local authority and matches existing sessions to their selected workspaces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-dsh-workspace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = fixture(join(directory, 'delegations.json'));
  assert.equal((await f.call({ headers: { 'x-fairy-local-dispatch': 'b'.repeat(64) } })).status, 403);
  assert.equal((await f.call({ method: 'POST', body: f.body })).status, 403);
  assert.deepEqual((await f.list()).data.workspaces.map(({ id }) => id), ['workspace-a', 'workspace-b']);
  for (const workspaceId of [undefined, 'workspace-a']) {
    const target = { ...f.body.target, workspaceId, workspace: 'workspace-a' };
    assert.equal((await f.submit({ ...f.body, target })).status, 400);
  }
  assert.equal((await f.submit({ ...f.body, target: { ...f.body.target, workspaceId: 'workspace-b' } })).status, 404);
  assert.equal((await f.submit({ ...f.body, target: { ...f.body.target, sessionId: 'archived-a' } })).status, 404);
  assert.equal(f.messages.length, 0);
  assert.equal((await f.submit()).status, 202);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].id, 'session-a');
  assert.deepEqual(f.messages[0].message.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'chat-1' });
});

test('Code tracks the correlated turn, records approval waits, and persists duplicate receipts', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-dsh-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'delegations.json');
  const f = fixture(path, { wrapped: true });
  const { sessionId } = (await f.submit()).data;
  const messageId = f.messages[0].message.id;
  f.event(sessionId, 'user/message', { id: 'other-work' });
  f.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal((await f.status()).data.state, 'accepted');

  f.event(sessionId, 'turn/start', { turn: 2 });
  f.event(sessionId, 'user/message', { id: messageId });
  assert.equal((await f.status()).data.state, 'running');
  const approval = f.approval(sessionId, async () => {
    assert.equal((await f.status()).data.state, 'waiting_input');
  });
  await approval;
  assert.equal((await f.status()).data.state, 'running');
  f.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  assert.equal((await f.status()).data.state, 'completed');

  const reload = fixture(path);
  const duplicate = await reload.submit();
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.sessionId, sessionId);
  assert.equal(duplicate.data.state, 'completed');
  assert.equal(reload.messages.length, 0);
  assert.equal((await reload.submit({ ...f.body, instruction: 'Different work' })).status, 409);
  const failed = { ...f.body, requestId: 'request-2', target: { ...f.body.target, sessionId: undefined } };
  const created = await reload.submit(failed);
  assert.equal(created.status, 202);
  assert.deepEqual(reload.sessions, [{ workspaceId: 'workspace-a', sessionId: created.data.sessionId }]);
  reload.event(created.data.sessionId, 'user/message', { id: reload.messages[0].message.id });
  reload.event(created.data.sessionId, 'turn/end', { turn: 1, reason: { kind: 'error' } });
  assert.equal((await reload.status(failed.requestId)).data.state, 'failed');
});

test('Bridge delivers instructions to the authenticated plugin and returns its correlated receipts', { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-bridge-delegation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = join(directory, 'registry.json');
  const changes = { DSH_BRIDGE_REGISTRY: registry, DSH_BRIDGE_SHARED_KEY: 'bridge-secret', DSH_BRIDGE_IDLE_MS: '0', DSH_BRIDGE_LAUNCHD_SOCKET: '0' };
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const plugin = fixture(join(directory, 'delegations.json'));
  const forwarded = [];
  const host = http.createServer((req, res) => {
    if (req.url === '/?token=fixture') {
      res.writeHead(303, { 'set-cookie': 'dsh-auth-test=local; HttpOnly' }).end();
      return;
    }
    forwarded.push({ method: req.method, url: req.url, headers: req.headers });
    res.setHeader('set-cookie', 'never return me to the caller');
    return plugin.handler(req, res);
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => host.close());
  const { port } = host.address();
  const origin = `http://127.0.0.1:${port}`;
  // Capture only the public listener; use real HTTP for authentication and dispatch.
  let bridgeHandler;
  t.mock.method(http, 'createServer', (handler) => {
    bridgeHandler = handler;
    return { on() {}, listen() {} };
  });
  await import('../integrations/dsh/mac/bridge.mjs');
  const path = '/bridge/delegations';
  const headers = { 'x-dsh-bridge-key': 'bridge-secret', 'x-fairy-local-dispatch': 'user-value', cookie: 'user-cookie', origin: 'https://fairy.example' };
  assert.equal((await invoke(bridgeHandler, { url: path })).status, 403);
  assert.equal((await invoke(bridgeHandler, { url: path, headers })).status, 503);
  const snapshot = { url: `${origin}/?token=fixture`, port };
  await writeFile(registry, JSON.stringify(snapshot), { mode: 0o600 });
  assert.equal((await invoke(bridgeHandler, { url: path, headers })).status, 422);
  await writeFile(registry, JSON.stringify({ ...snapshot, delegationKey: secret }), { mode: 0o600 });
  const { body, messages } = plugin;
  const { requestId, instruction, target: { sessionId } } = body;
  const submitted = await invoke(bridgeHandler, {
    method: 'POST', url: path, headers: { ...headers, 'content-type': 'application/json' }, body,
  });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.headers['set-cookie'], undefined);
  assert.deepEqual(submitted.data, { requestId, sessionId, state: 'accepted' });
  assert.equal(messages.length, 1);
  const [{ id, message }] = messages;
  assert.equal(id, sessionId);
  assert.equal(message.role, 'user');
  assert.deepEqual(message.content, [{ type: 'text', text: `Fairy chat delegated this task (${requestId}).\n\n${instruction}` }]);

  plugin.event(sessionId, 'user/message', { id: message.id });
  plugin.event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  const result = await invoke(bridgeHandler, { url: `${path}?requestId=${requestId}&unused=1`, headers });
  assert.equal(result.status, 200);
  assert.equal(result.headers['set-cookie'], undefined);
  assert.deepEqual(result.data, { requestId, sessionId, state: 'completed' });
  assert.deepEqual(forwarded.map(({ method, url }) => [method, url]), [
    ['POST', pluginPath], ['GET', `${pluginPath}?requestId=${requestId}`],
  ]);
  for (const { method, headers: received } of forwarded) {
    // Exclude only transport framing added by Node, not application headers.
    const { connection, 'transfer-encoding': encoding, 'content-length': length, ...sent } = received;
    assert.deepEqual(sent, {
      host: `127.0.0.1:${port}`, cookie: 'dsh-auth-test=local', origin, 'x-fairy-local-dispatch': secret,
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    });
  }
});
