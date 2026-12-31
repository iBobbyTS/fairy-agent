import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAmbientDriver } from '../src/driver.mjs';
import { createAmbientExecution } from '../src/execution.mjs';

const inputRevision = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
const outputRevision = 'be29efd4-4579-4958-9bd8-a48d64bcc23e';
const outputResource = 'd34a115a-1d9b-4c43-8eea-65188c684efc';

// A stand-in for Chat: it answers the three internal routes Ambient uses for native execution.
function chatStub() {
  const calls = [];
  const files = new Map([[inputRevision, Buffer.from('library bytes')]]);
  const server = createServer(async (req, res) => {
    calls.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.url.startsWith('/internal/v1/execution/input/')) {
      const input = files.get(req.url.split('/').at(-1));
      if (!input) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(input.length) });
      return res.end(input);
    }
    if (req.url === '/internal/v1/execution/batch') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const delivered = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/json');
      const manifest = JSON.parse(Buffer.from(req.headers['x-fairy-outputs'], 'base64url'));
      if (manifest.some(item => item.declaration.name === 'stale.txt')) { res.writeHead(409); return res.end('{}'); }
      if (manifest.some(item => item.declaration.name === 'invalid.json')) {
        res.writeHead(400); return res.end(JSON.stringify({ error: 'Invalid JSON. No files published.' }));
      }
      let offset = 0;
      const saved = manifest.map(({ declaration, bytes, sha256 }, index) => {
        const data = delivered.subarray(offset, offset + bytes);
        offset += bytes;
        assert.equal(createHash('sha256').update(data).digest('hex'), sha256);
        const revisionId = index ? inputRevision : outputRevision;
        files.set(revisionId, data);
        return { id: revisionId, revisionId, version: 2, resourceId: outputResource, name: declaration.title ?? declaration.name, bytes };
      });
      assert.equal(delivered.length, offset);
      return res.end(JSON.stringify({ saved, checks: saved.map(item => 'Checked ' + item.name) }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    calls, files,
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(done); }),
  })));
}

// A stand-in for the execution broker: it answers the protocol the client speaks.
function brokerStub({ output = Buffer.from('made in workspace'), turnWorkspace = false, onPrepare, rejectFinish } = {}) {
  const scopes = new Map();
  const operations = new Map();
  const finishes = [];
  const cancelled = [];
  const uploads = [];
  const sha256 = createHash('sha256').update(output).digest('hex');
  const server = createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.url === '/readyz') return json(200, { ready: true, protocol: 1, backend: 'container', network: 'public-ipv4',
      ...(turnWorkspace && { workspaceLifetime: 'turn' }) });
    if (req.url === '/v1/prepare') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const before = scopes.get(body.scope);
      const generation = body.recreate ? 'gen-2' : before?.generation ?? 'gen-1';
      scopes.set(body.scope, { generation, state: 'active', inputs: body.inputs });
      operations.set(body.operationId, body);
      onPrepare?.(body);
      // Every input is asked for, so the upload from the library is exercised on each run.
      return json(200, { operationId: body.operationId, generation, missing: body.inputs.map(item => item.alias) });
    }
    const input = /^\/v1\/operations\/([a-z0-9]+)\/inputs\/(.+)$/.exec(req.url);
    if (input) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      uploads.push({ alias: input[2], bytes });
      return json(200, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    const op = /^\/v1\/operations\/([a-z0-9]+)(?:\/(renew|run))?$/.exec(req.url);
    if (op && req.method === 'DELETE') {
      cancelled.push(op[1]);
      return json(200, { cancelled: true });
    }
    if (op?.[2] === 'renew') return json(200, { ok: true });
    if (op?.[2] === 'run') {
      const body = operations.get(op[1]);
      return json(200, { generation: scopes.get(body.scope).generation, status: 'exited', exitCode: 0, stdout: 'Task stdout', stderr: '',
        outputs: body.outputs.filter(item => item.name !== 'missing.txt').map(item => ({ ...item, bytes: output.length, sha256 })) });
    }
    const out = /^\/v1\/operations\/([a-z0-9]+)\/outputs\/(.+)$/.exec(req.url);
    if (out) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(output.length) });
      return res.end(output);
    }
    if (req.method === 'POST' && req.url.endsWith('/finish')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const scope = req.url.split('/')[3];
      finishes.push({ scope, ...JSON.parse(Buffer.concat(chunks)) });
      if (rejectFinish?.()) return json(200, { ok: false });
      scopes.set(scope, { generation: scopes.get(scope).generation, state: 'destroyed', reason: 'turn_finished', inputs: [] });
      return json(200, { ok: true });
    }
    if (req.url.startsWith('/v1/scopes/')) {
      const scope = scopes.get(req.url.slice('/v1/scopes/'.length));
      return json(200, scope ?? { generation: null, state: 'none', inputs: [] });
    }
    res.statusCode = 404;
    res.end('{}');
  });
  // The client of a container deployment reaches the broker through a Unix socket.
  // Unix socket paths are short even when the test runner uses a nested TMPDIR.
  const directory = mkdtempSync(join(tmpdir(), 'exec-'));
  const socket = join(directory, 's');
  return new Promise(resolve => server.listen(socket, () => resolve({
    socket, scopes, uploads, operations, finishes, cancelled,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => { rmSync(directory, { recursive: true, force: true }); done(); }); }),
  })));
}

test('run_container keeps a workspace per Assistant, reads a library input, and delivers into the library', async t => {
  const chat = await chatStub();
  t.after(() => chat.close());
  const output = Buffer.from('LIBRARY BYTES');
  const broker = await brokerStub({ output });
  t.after(() => broker.close());
  const execution = createAmbientExecution({
    env: { FAIRY_INTEROP_TOKEN: 'x'.repeat(32), CHAT_EXEC_BACKEND: 'container', CHAT_EXEC_SOCKET: broker.socket },
    chat: path => chat.url + path,
  });
  const turn = { assistantId: 'assistant-1', live: () => true,
    artifactAction: async (_action, { id }) => ({ kind: 'file', bytes: chat.files.get(id).length }) };
  const declared = { name: 'result.txt', title: '结果.txt', base_revision_id: inputRevision };
  const result = await execution.tool.execute({ command: 'tr a-z A-Z < /input/source.bin > /out/result.txt',
    inputs: [{ revision_id: inputRevision, alias: 'source.bin' }], outputs: [declared] },
  { signal: new AbortController().signal, callId: 'call-1' }, turn);

  // The command's output reaches the model, with the delivered file named by its library ID.
  assert.match(result.text, /Task stdout/);
  assert.ok(result.text.includes(`Delivered 结果.txt (revision ${outputRevision}).`));
  assert.deepEqual(result.fileIds, [outputRevision]);
  assert.deepEqual(result.artifacts, [{ resource_id: outputResource, revision_id: outputRevision,
    version: 2, title: '结果.txt', bytes: output.length }]);
  // The input was read from the library and uploaded to the workspace under its alias, whole.
  assert.deepEqual(broker.uploads.map(item => item.alias), ['source.bin']);
  assert.equal(broker.uploads[0].bytes.toString(), 'library bytes');
  assert.ok(chat.calls.some(call => call.url === '/internal/v1/execution/input/' + inputRevision));
  // Chat receives the exact output declaration and its producing tool.
  const delivered = chat.calls.find(call => call.url === '/internal/v1/execution/batch');
  assert.match(result.text, /Checked 结果.txt/);
  assert.equal(delivered.headers['x-fairy-file-producer'], 'run_container');
  assert.equal(delivered.headers['x-fairy-file-source'], undefined);
  const manifest = call => JSON.parse(Buffer.from(call.headers['x-fairy-outputs'], 'base64url'));
  assert.deepEqual(manifest(delivered)[0].declaration, declared);
  const deliver = (callId, outputs) => execution.tool.execute({ command: 'true', outputs },
    { signal: new AbortController().signal, callId }, turn);
  const count = chat.calls.length;
  await assert.rejects(deliver('missing', [declared, { name: 'missing.txt' }]), /Missing declared output/);
  assert.equal(chat.calls.length, count);
  await assert.rejects(deliver('json', [declared, { name: 'invalid.json' }]), /Invalid JSON.*No files published/);
  const batch = [declared, { name: 'report.pdf', min_pages: 2, max_pages: 2 }];
  const many = await deliver('batch', batch);
  assert.deepEqual(manifest(chat.calls.at(-1)).map(item => item.declaration), batch);
  assert.deepEqual(many.fileIds, [outputRevision, inputRevision]);
  assert.equal(chat.calls.length, count + 2);
  await assert.rejects(execution.tool.execute({ command: 'true', outputs: [{ name: 'stale.txt', base_revision_id: inputRevision }] },
    { signal: new AbortController().signal, callId: 'stale' }, turn), /base_revision_id/);
  assert.equal(delivered.headers.authorization, 'Bearer ' + 'x'.repeat(32));
  // The workspace is keyed by the Assistant alone, so another Assistant has a workspace of its own.
  const [scope] = broker.scopes.keys();
  assert.match(scope, /^[a-f0-9]{64}$/);
  await execution.tool.execute({ command: 'true' }, { signal: new AbortController().signal, callId: 'call-2' },
    { ...turn, assistantId: 'assistant-2' });
  // The second Assistant has a workspace of its own, and the first keeps its workspace across calls.
  assert.equal(broker.scopes.size, 2);
  assert.ok(broker.scopes.has(scope));
  // Reopen the published revision in the same workspace, not the file it replaced.
  await execution.tool.execute({ command: 'cat /input/result.txt', inputs: [{ revision_id: result.fileIds[0], alias: 'result.txt' }] },
    { signal: new AbortController().signal, callId: 'call-3' }, turn);
  assert.equal(chat.calls.at(-1).url, '/internal/v1/execution/input/' + outputRevision);
  assert.deepEqual(broker.uploads.at(-1), { alias: 'result.txt', bytes: output });
  assert.equal(broker.scopes.size, 2);
  assert.ok(broker.scopes.has(scope));
});

async function workspaceHarness(t, options) {
  const broker = await brokerStub({ turnWorkspace: true, ...options });
  t.after(() => broker.close());
  const execution = createAmbientExecution({
    env: { CHAT_EXEC_BACKEND: 'container', CHAT_EXEC_SOCKET: broker.socket, CHAT_EXEC_POOL_URL: 'https://broker.invalid' },
  });
  t.after(() => execution.close());
  const run = (workspace, callId, signal = new AbortController().signal) => execution.tool.execute(
    { command: 'true' }, { callId, signal }, { workspace, assistantId: 'assistant-1', live: () => true });
  return { broker, execution, run };
}

test('turn workspaces allow a cold clone, survive multiple calls and start clean next turn', async t => {
  const { broker, execution, run } = await workspaceHarness(t);
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  const first = {};
  await run(first, 'one');
  assert.ok(timeouts.mock.calls.some(({ arguments: [ms] }) => ms === 360_000));
  await run(first, 'two');
  const [one, two] = broker.operations.values();
  assert.equal(one.scope, two.scope);
  assert.equal(two.expectedGeneration, 'gen-1');
  assert.equal(two.recreate, false);
  assert.deepEqual(broker.finishes, []);
  await Promise.all([execution.finishTurn(first), execution.finishTurn(first)]);
  assert.deepEqual(broker.finishes, [{ scope: two.scope, operationId: two.operationId, generation: 'gen-1' }]);
  const next = {};
  await run(next, 'three');
  const three = [...broker.operations.values()].at(-1);
  assert.equal(three.scope, two.scope);
  assert.equal(three.expectedGeneration, 'gen-1');
  assert.equal(three.recreate, true);
  await execution.finishTurn(first);
  await execution.finishTurn({});
  assert.equal(broker.finishes.length, 1);
  await execution.finishTurn(next);
  assert.deepEqual(broker.finishes.at(-1), { scope: three.scope, operationId: three.operationId, generation: 'gen-2' });
});

test('cancel during prepare finishes the submitted operation even without its admission reply', async t => {
  const controller = new AbortController();
  const { broker, execution, run } = await workspaceHarness(t, { onPrepare: () => controller.abort() });
  const workspace = {};
  await assert.rejects(run(workspace, 'cancel', controller.signal), /cancelled/);
  const [{ scope, operationId }] = broker.operations.values();
  assert.deepEqual(broker.cancelled, [operationId]);
  await execution.finishTurn(workspace);
  assert.deepEqual(broker.finishes, [{ scope, operationId, generation: null }]);
});

test('a rejected finish must be retried before using the same Assistant workspace again', async t => {
  let reject = true;
  const { broker, execution, run } = await workspaceHarness(t, { rejectFinish: () => reject });
  const first = {};
  await run(first, 'one');
  await execution.finishTurn(first);
  reject = false;
  const next = {};
  await run(next, 'two');
  assert.equal(broker.finishes.length, 2);
  assert.deepEqual(broker.finishes[1], broker.finishes[0]);
  assert.equal([...broker.operations.values()].at(-1).recreate, true);
  await execution.finishTurn(next);
});

test('a persistent pool keeps its workspace and still requires explicit recreation', async t => {
  const { broker, execution, run } = await workspaceHarness(t, { turnWorkspace: false });
  const timeouts = t.mock.method(AbortSignal, 'timeout');
  const workspace = {};
  await run(workspace, 'one');
  assert.ok(timeouts.mock.calls.some(({ arguments: [ms] }) => ms === 180_000));
  await execution.finishTurn(workspace);
  assert.deepEqual(broker.finishes, []);
  const [scope] = broker.scopes.values();
  scope.state = 'destroyed';
  await assert.rejects(run({}, 'two'), /recreate=true/);
  assert.equal(broker.operations.size, 1);
});

test('the tool rejects what it will not pass to the broker before any request is made', async t => {
  const chat = await chatStub();
  t.after(() => chat.close());
  const execution = createAmbientExecution({
    env: { FAIRY_INTEROP_TOKEN: 'x'.repeat(32), CHAT_EXEC_BACKEND: 'vmm', CHAT_EXEC_POOL_URL: 'https://broker.invalid',
      CHAT_EXEC_VMM_CA_FILE: '', CHAT_EXEC_VMM_CERT_FILE: '', CHAT_EXEC_VMM_KEY_FILE: '' },
    chat: path => chat.url + path,
  });
  const turn = { assistantId: 'assistant-1', live: () => true };
  const exec = { signal: new AbortController().signal, callId: 'call-1' };
  // Unknown arguments, a bad command, a bad time limit, a bad file ID, and a bad output name are all refused at once.
  for (const [args, pattern] of [
    [{ command: 'ls', outputs: [{ name: 'r.pdf', min_pages: 5, max_pages: 1 }] }, /ordered page limits/],
    [{ command: 'ls', outputs: [{ name: 'a.txt', allow_empty: 1 }] }, /boolean/],
    [{ command: 'ls', surprise: true }, /arguments declared by run_container/],
    [{ command: '   ' }, /command up to 64 KiB/],
    [{ command: 'ls', timeout_seconds: 0 }, /time limit/],
    [{ command: 'ls', inputs: [{ id: 'not-a-file', alias: 'a.txt' }] }, /library files as inputs/],
    [{ command: 'ls', outputs: [{ name: '../escape' }] }, /library files as inputs/],
  ]) await assert.rejects(execution.tool.execute(args, exec, turn), pattern);
  const id = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  for (const args of [
    { inputs: [{ id, name: 'a.txt' }] }, { inputs: [{ revision_id: id, name: 'a.txt' }] },
    { inputs: [{ revision_id: id, alias: 'a.txt', id }] }, { inputs: null }, { outputs: ['a.txt'] },
    { outputs: [{ name: 'a.txt', id }] }, { outputs: [{ name: 'a.txt', base_revision_id: [id] }] },
  ]) {
    await assert.rejects(execution.tool.execute({ command: 'true', ...args }, exec, turn), /library files as inputs/);
    await assert.rejects(execution.python.run({ code: 'pass', ...args }, exec.signal), /library files as inputs/);
  }
  await assert.rejects(execution.python.run({ code: 'print(1)', surprise: true }, exec.signal),
    /arguments declared by run_python/);
  assert.equal(chat.calls.length, 0);
});

test('run_python sends one step to Chat and returns its text and delivered files', async t => {
  const calls = [];
  const created = { resource_id: outputResource, revision_id: outputRevision, title: 'out.txt', version: 1, bytes: 2 };
  const updated = { ...created, revision_id: '51c9ad41-dfd8-457c-a44a-289e4b1a6a08', title: '结果.txt', version: 2, bytes: 3 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, token: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const file = calls.length === 1 ? created : updated;
    res.end(JSON.stringify({ text: `${file === created ? '42\n' : ''}Delivered ${file.title} (ID ${file.revision_id}).`,
      artifacts: [file], fileIds: [file.revision_id] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const execution = createAmbientExecution({
    env: { FAIRY_INTEROP_TOKEN: 't'.repeat(32) }, chat: path => 'http://127.0.0.1:' + server.address().port + path,
  });
  const result = await execution.python.run(
    { code: "print(6 * 7); open('out.txt', 'w').write(str(6 * 7))", inputs: [{ revision_id: inputRevision, alias: 'data.csv' }], outputs: [{ name: 'out.txt' }] },
    new AbortController().signal);
  assert.equal(result.text, `42\nDelivered out.txt (ID ${outputRevision}).`);
  assert.deepEqual(result.fileIds, [outputRevision]);
  assert.deepEqual(result.artifacts, [created]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/internal/v1/python');
  assert.equal(calls[0].token, 'Bearer ' + 't'.repeat(32));
  assert.deepEqual(calls[0].body.inputs, [{ id: inputRevision, name: 'data.csv' }]);
  assert.deepEqual(calls[0].body.outputs, [{ name: 'out.txt' }]);
  assert.equal(calls[0].body.source, undefined);
  const out = { name: 'out.txt', title: '结果.txt', base_revision_id: result.artifacts[0].revision_id };
  const next = await execution.python.run({ code: "open('out.txt', 'w').write(open('previous.txt').read() + '!')",
    inputs: [{ revision_id: result.fileIds[0], alias: 'previous.txt' }], outputs: [out] }, new AbortController().signal);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.inputs, [{ id: outputRevision, name: 'previous.txt' }]);
  assert.deepEqual(calls[1].body.outputs, [{ name: 'out.txt', title: '结果.txt', base_revision_id: outputRevision }]);
  assert.deepEqual(next.fileIds, [updated.revision_id]);
  assert.deepEqual(next.artifacts, [updated]);
  // A failure of the sandbox reaches the model as the reason Chat gives.
  const failing = createServer(async (req, res) => { req.resume(); res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Python inputs can total up to 2 MiB.' })); });
  await new Promise(resolve => failing.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(done => { failing.closeAllConnections(); failing.close(done); }));
  const broken = createAmbientExecution({ env: { FAIRY_INTEROP_TOKEN: 't'.repeat(32) }, chat: path => 'http://127.0.0.1:' + failing.address().port + path });
  await assert.rejects(broken.python.run({ code: 'x', inputs: [], outputs: [] }, new AbortController().signal),
    /2 MiB/);
});

// The variables that decide whether the native tools exist, and where the driver would reach them. A driver is
// constructed once per process, so a test sets them before construction and restores them after.
const environment = ['AMBIENT_EXEC_ENABLED', 'AMBIENT_MODEL_PROVIDER', 'AMBIENT_MODEL', 'AMBIENT_MODEL_PROJECTION',
  'CHAT_EXEC_BACKEND', 'CHAT_EXEC_SOCKET', 'CHAT_EXEC_POOL_URL', 'CHAT_EXEC_VMM_URL', 'CHAT_EXEC_VMM_CA_FILE',
  'CHAT_EXEC_VMM_CERT_FILE', 'CHAT_EXEC_VMM_KEY_FILE', 'FAIRY_CHAT_URL'];

function setExecutionEnvironment(t, enabled) {
  const saved = new Map(environment.map(key => [key, process.env[key]]));
  Object.assign(process.env, { AMBIENT_EXEC_ENABLED: enabled, AMBIENT_MODEL_PROVIDER: 'test', AMBIENT_MODEL: 'test-model' });
  for (const key of environment) if (!['AMBIENT_EXEC_ENABLED', 'AMBIENT_MODEL_PROVIDER', 'AMBIENT_MODEL'].includes(key)) delete process.env[key];
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// A runtime fixture that records the definitions that registration receives,
// so a test sees what the real defineTool produced.
function driverHarness(script) {
  const registered = [];
  const agent = {
    id: 'ambient-run-agent', session: { seq: 0 },
    model: { current: () => ({ provider: 'test', model: 'test-model' }), select() {} },
    followup() {}, whenIdle: async () => {}, cancel() {}, status: 'running', steer() {},
  };
  let work;
  agent.followup = () => { work = Promise.resolve().then(() => script({ agent, registered })); };
  agent.whenIdle = () => work;
  const ctx = {
    llm: {},
    agents: {
      async create({ setup }) {
        setup({ on() {}, systemPrompt: { section() {}, context() {} },
          tools: { restrict() {}, include(registry) { for (const name of registry.names()) registered.push(registry.get(name)); }, guard() {} } }, agent);
        return { agent, dispose: async () => {} };
      },
    },
    sessions: {
      async flush() {},
      async listSessions() { return []; },
      async observeSession() {
        return { events: [
          { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done' }] } } },
          { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ], [Symbol.dispose]() {} };
      },
    },
  };
  return { driver: createAmbientDriver(ctx), agent, registered };
}

function runNativeTurn(driver, signal) {
  return driver.run({
    assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message', assistantId: 'assistant-1' },
    instruction: 'Run the task', availableSources: [], signal,
  });
}

test('both native tools register through defineTool with a callable callback when execution is enabled', async t => {
  setExecutionEnvironment(t, '1');
  const signal = new AbortController().signal;
  const { driver, registered } = driverHarness(async ({ agent }) => {
    const names = registered.map(definition => definition.name);
    assert.ok(names.includes('run_container'), 'run_container is registered');
    assert.ok(names.includes('run_python'), 'run_python is registered');
    for (const name of ['run_container', 'run_python']) {
      const definition = registered.find(item => item.name === name);
      if (name === 'run_container') {
        for (const text of ['python3', 'python-docx', 'python-pptx', 'openpyxl', 'Pillow', 'ffmpeg/ffprobe',
          '/opt/chat-executor/file-guide.md', 'base_revision_id', 'plain text', 'WASI']) {
          assert.ok(definition.description.includes(text), 'run_container describes ' + text);
        }
      } else {
        assert.match(definition.description, /WASI sandbox/);
        assert.match(definition.description, /python-docx/);
      }
      // defineTool takes the parameters as a property map: a top-level additionalProperties is not a parameter.
      assert.equal(definition.parameters.type, 'object');
      assert.equal(Object.hasOwn(definition.parameters.properties, 'additionalProperties'), false);
      assert.equal(definition.parameters.properties.inputs.items.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.parameters.properties.inputs.items.properties), ['revision_id', 'alias']);
      assert.deepEqual(Object.keys(definition.parameters.properties.outputs.items.properties), ['name', 'title', 'base_revision_id', 'allow_empty', 'min_pages', 'max_pages']);
      const parts = definition.output.render({}, { text: 'done', artifacts: [{ revision_id: 'pin' }] });
      assert.match(parts[0].text, /revision_id.*pin/);
      // The callback is top-level, so invocation reaches the product wrapper rather than failing on undefined.
      assert.equal(typeof definition.execute, 'function');
      const declared = name === 'run_container' ? { command: 'true' } : { code: 'print(1)' };
      await assert.rejects(definition.execute({ ...declared, unexpected: true }, { agent, signal }),
        { code: 'INVALID_ARGS', message: /unexpected property "unexpected"/ });
    }
    // A declared command reaches the executor, which refuses it only because this test configures no broker.
    const container = registered.find(item => item.name === 'run_container');
    await assert.rejects(container.execute({ command: 'true' }, { agent, signal, callId: 'call-1' }),
      /Native execution is unavailable for this request/);
    // The Python step reaches Chat, which is refused here because this test configures no Chat address.
    const python = registered.find(item => item.name === 'run_python');
    await assert.rejects(python.execute({ code: 'print(1)' }, { agent, signal, callId: 'call-2' }),
      /The Chat service is not configured/);
  });
  t.after(() => driver.close());
  assert.equal(await runNativeTurn(driver, signal), 'Done');
  assert.equal(registered.length > 0, true);
});

test('driver finishes the admitted turn workspace even when a tool or the turn fails', async t => {
  setExecutionEnvironment(t, '1');
  const broker = await brokerStub({ turnWorkspace: true });
  t.after(() => broker.close());
  process.env.CHAT_EXEC_BACKEND = 'container';
  process.env.CHAT_EXEC_SOCKET = broker.socket;
  const signal = new AbortController().signal;
  const { driver, registered } = driverHarness(async ({ agent }) => {
    const tool = registered.find(definition => definition.name === 'run_container');
    await assert.rejects(tool.execute({ command: 'true', outputs: [{ name: 'missing.txt' }] },
      { agent, signal, callId: 'failed-output' }), /Missing declared output/);
    assert.deepEqual(broker.finishes, []);
    throw new Error('Turn failed');
  });
  t.after(() => driver.close());
  await assert.rejects(runNativeTurn(driver, signal), /Turn failed/);
  const [{ scope, operationId }] = broker.operations.values();
  assert.deepEqual(broker.finishes, [{ scope, operationId, generation: 'gen-1' }]);
});

test('the native tools stay out of reach when native execution is disabled', async t => {
  setExecutionEnvironment(t, '0');
  const { driver, registered } = driverHarness(async () => {
    const names = registered.map(definition => definition.name);
    assert.equal(names.includes('run_container'), false);
    assert.equal(names.includes('run_python'), false);
    assert.ok(names.includes('artifact_search'), 'the rest of the tool set is still registered');
  });
  t.after(() => driver.close());
  await runNativeTurn(driver, new AbortController().signal);
  assert.ok(registered.length > 20);
});
