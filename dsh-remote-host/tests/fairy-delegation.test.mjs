import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

function fixture(path, { wrapped = false, busy = false, query } = {}) {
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
      if (kind === 'sessionQuery') return query;
      if (kind === 'sessionController') return {
        async list() { return { items: [{ sessionId: 'session-a', projections: { values: { title: 'Parser', private: 'hidden' } } }] }; },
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
    event: (id, type, data, extra) => listeners.get('session/event')({ id }, { type, data, surfaceOp: 'append', ...extra }),
    approval: (id, next) => listeners.get('approval/request')({ agent: { session: { id } } }, next),
  };
}

test('plugin requires local authority and matches existing sessions to their selected workspaces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-dsh-workspace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = fixture(join(directory, 'delegations.json'));
  assert.equal((await f.call({ headers: { 'x-fairy-local-dispatch': 'b'.repeat(64) } })).status, 403);
  assert.equal((await f.call({ method: 'POST', body: f.body })).status, 403);
  assert.deepEqual((await f.list()).data.workspaces, [
    { id: 'workspace-a', label: 'Work', sessions: [{ id: 'session-a', label: 'Parser' }] },
    { id: 'workspace-b', label: 'Study', sessions: [{ id: 'session-b', label: 'session-b' }] },
  ]);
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
    await f.approval(sessionId, async () => assert.equal((await f.status()).data.state, 'waiting_input'));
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

function resume(f, requestId = f.body.requestId, target = f.body.target) {
  return { ...f.body, requestId, target, source: { module: 'ambient', assistantId: 'helper', runId: 'run' }, replyMode: 'resume' };
}

function answer(turn, text) {
  return { turn, step: 2,
    stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    message: { role: 'assistant', source: { kind: 'model', replayState: 'private' }, content: [
      { type: 'reasoning', text: 'private' }, { type: 'text', text }, { type: 'text', text: '\n  done  ' },
    ] } };
}

test('only the matching final public message is returned, independently for parallel sessions and retries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-code-parallel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'delegations.json');
  const f = fixture(path);
  assert.equal((await f.submit({ ...f.body, replyMode: 'resume' })).status, 400);
  const a = resume(f), b = resume(f, 'second', { ...a.target, workspaceId: 'workspace-b', sessionId: 'session-b' });
  const c = resume(f, 'third', { ...a.target, sessionId: undefined });
  const tasks = [a, b, c];
  const receipts = await Promise.all(tasks.map(f.submit));
  assert.deepEqual(receipts.map(r => r.status), [202, 202, 202]);
  assert.equal((await f.submit(resume(f, 'later'))).status, 503);
  assert.equal((await f.submit({ ...a, replyMode: 'none' })).status, 409);
  assert.equal((await f.submit({ ...a, target: { ...a.target, deviceId: 'pc1' } })).status, 409);
  for (const { id, message } of f.messages) {
    f.event(id, 'turn/start', { turn: 7 });
    f.event(id, 'assistant/message', answer(7, 'unrelated'));
    f.event(id, 'user/message', message);
    f.event(id, 'user/message', { id: 'context', source: { kind: 'runtime-context' } });
    f.event(id, 'assistant/message', answer(7, 'intermediate'));
    f.event(id, 'step/start', { turn: 7, step: 2 });
    f.event(id, 'turn/end', { turn: 6, reason: { kind: 'completed' } });
  }
  const text = ' 🚀 完整正文 '.repeat(15000);
  for (const i of [2, 0, 1]) {
    const { sessionId } = receipts[i].data;
    f.event(sessionId, 'assistant/message', answer(7, text + i));
    f.event(sessionId, 'assistant/message', answer(8, 'other turn'));
    const prior = (await f.status(tasks[i].requestId)).data;
    assert.equal(prior.state, 'running');
    assert.equal('finalAnswer' in prior, false);
    f.event(sessionId, 'turn/end', { turn: 7, reason: { kind: 'completed' } });
    f.event(sessionId, 'assistant/message', answer(8, 'later'));
  }
  const reload = fixture(path);
  for (const [i, task] of tasks.entries()) {
    const receipt = (await reload.submit(task)).data;
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.finalAnswer, text + i + '\n  done  ');
    assert.deepEqual((await reload.status(task.requestId)).data, receipt);
  }
  assert.equal(reload.messages.length, 0);
  assert.doesNotMatch(await readFile(path, 'utf8'), /private|intermediate|unrelated|other turn|later|完整正文/);
  const files = await readdir(path + '.answers');
  assert.equal(files.length, 3);
  for (const file of files) assert.doesNotMatch(await readFile(join(path + '.answers', file), 'utf8'), /private|intermediate|unrelated|other turn|later/);
});

test('non-resume, interrupted, mixed, tool, replayed and failed turns never persist or return their text', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-code-visible-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'delegations.json');
  const f = fixture(path);
  for (const kind of ['none', 'status', 'interrupted', 'mixed', 'tool', 'reasoning', 'replay', 'error', 'max-tokens']) {
    const plain = kind === 'none' || kind === 'status';
    const body = plain ? { ...f.body, requestId: kind, replyMode: kind } : resume(f, kind);
    const { sessionId } = (await f.submit(body)).data;
    f.event(sessionId, 'turn/start', { turn: 1 });
    f.event(sessionId, 'user/message', f.messages.at(-1).message);
    f.event(sessionId, 'assistant/message', answer(1, 'stale'));
    const data = answer(1, 'not-visible');
    if (kind === 'mixed') f.event(sessionId, 'user/message', { id: 'human', source: { kind: 'user' } });
    if (kind === 'interrupted') data.interrupted = true;
    if (kind === 'tool') data.message.content.push({ type: 'tool-call', arguments: 'private' });
    if (kind === 'reasoning') data.message.content.length = 1;
    if (kind === 'max-tokens') data.stream[0].chunk.reason.kind = 'max-tokens';
    f.event(sessionId, 'assistant/message', data, kind === 'replay' ? { sourceEventSeqs: [1] } : {});
    f.event(sessionId, 'turn/end', { turn: 1, reason: { kind: kind === 'error' ? kind : 'completed' } });
    const result = (await f.status(kind)).data;
    assert.equal(result.state, plain ? 'completed' : 'failed');
    assert.equal('finalAnswer' in result, false);
  }
  assert.doesNotMatch(await readFile(path, 'utf8'), /private|stale|not-visible/);
  assert.deepEqual(await readdir(directory), ['delegations.json']);
});

test('failed writes block admission, retry on poll, and recover only the matched turn after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fairy-code-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'delegations.json');
  const f = fixture(path);
  const body = resume(f);
  await mkdir(path + '.new');
  assert.equal((await f.submit(body)).status, 503);
  assert.equal(f.messages.length, 0);
  await rm(path + '.new', { recursive: true });
  const { sessionId } = (await f.submit(body)).data;
  f.event(sessionId, 'user/message', f.messages[0].message);
  const before = await readFile(path);
  await mkdir(path + '.new');
  f.event(sessionId, 'assistant/message', answer(2, 'matched'));
  f.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  assert.equal((await f.status()).status, 503);
  await rm(path + '.new', { recursive: true });
  assert.equal((await f.status()).data.finalAnswer, 'matched\n  done  ');
  assert.equal((await fixture(path).status()).data.state, 'completed');
  await writeFile(path, before);
  let attempts = 0;
  const recovered = fixture(path, { query: { async readSession(id) {
    assert.equal(id, sessionId);
    if (!attempts++) throw Error('temporarily unavailable');
    return { events: [1, 2, 3].flatMap(turn => [
      { type: 'turn/start', data: { turn } },
      { type: 'user/message', surfaceOp: 'append', data: turn === 2 ? f.messages[0].message : { id: 'unrelated' } },
      { type: 'assistant/message', surfaceOp: 'append', data: answer(turn, String(turn)) },
      { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    ]) };
  } } });
  assert.equal((await recovered.status()).status, 503);
  assert.equal((await recovered.submit(body)).data.finalAnswer, '2\n  done  ');
  assert.equal((await fixture(path).status()).data.finalAnswer, '2\n  done  ');
  assert.equal(recovered.messages.length, 0);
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
  const delegated = resume(plugin, 'bridge-resume');
  const submit = () => invoke(bridgeHandler, {
    method: 'POST', url: path, headers: { ...headers, 'content-type': 'application/json' }, body: delegated,
  });
  assert.equal((await submit()).status, 202);
  plugin.event(sessionId, 'user/message', messages.at(-1).message);
  plugin.event(sessionId, 'assistant/message', answer(2, '完整回答'));
  plugin.event(sessionId, 'turn/end', { turn: 2, reason: { kind: 'completed' } });
  const polled = await invoke(bridgeHandler, { url: `${path}?requestId=${delegated.requestId}`, headers });
  assert.equal(polled.data.finalAnswer, '完整回答\n  done  ');
  assert.deepEqual((await submit()).data, polled.data);
  assert.equal(messages.length, 2);
});
