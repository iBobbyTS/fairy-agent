import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNativeExecution, leaseLostTracking, NATIVE_DELIVERY } from '../dist/host/native-execution.mjs';
import { project } from '../dist/host/projection.mjs';

const revision = '345de8d4-93d9-45e7-b634-1ce4f4643a83';
const fixture = Buffer.from('authorized source bytes');
const outcome = Buffer.from('executed data');
const outcomeSha256 = createHash('sha256').update(outcome).digest('hex');
const originalGeneration = 'd34a115a-1d9b-4c43-8eea-65188c684efc';
const newGeneration = '4d05b617-3ee8-45e0-8c64-8e8bce5200c3';

async function harness(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'chat-native-'));
  const socket = join(directory, 'test.sock');
  const content = name => options.emptyOutputs?.includes(name) ? Buffer.alloc(0) : outcome;
  const applied = { scopes: new Map(), operations: new Map(), requests: [], ran: 0, uploads: 0,
    deliveries: 0, authorized: true, renewals: 0, deliveryRenewals: 0 };
  const server = createServer((req, res) => {
    const json = reply => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(reply)); };
    const body = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    const run = async () => {
      applied.requests.push([req.method, req.url]);
      if (req.url === '/document' && options.document) {
        const payload = JSON.parse(Buffer.from(req.headers['x-document-options'], 'base64url'));
        applied.check = { payload, data: await body() };
        return json(options.document);
      }
      if (req.url === '/readyz') return json({ ready: true, protocol: 1, backend: 'container',
        ...(options.turnWorkspace && { workspaceLifetime: 'turn' }) });
      if (req.url === '/v1/prepare') {
        const request = JSON.parse(await body());
        let operation = applied.operations.get(request.operationId);
        if (operation) {
          assert.deepEqual(request, operation.request);
          return json({ operationId: request.operationId, generation: operation.generation, missing: [] });
        }
        const previous = applied.scopes.get(request.scope);
        assert.equal(request.expectedGeneration, previous?.generation ?? null);
        const generation = request.recreate ? newGeneration : previous?.generation ?? originalGeneration;
        applied.scopes.set(request.scope, { generation, state: 'active', inputs: previous?.state === 'active' ? previous.inputs : [] });
        operation = { request, generation };
        applied.operations.set(request.operationId, operation);
        return json({ operationId: request.operationId, generation, missing: request.inputs
          .filter(input => !applied.scopes.get(request.scope).inputs.some(item => item.alias === input.alias)).map(item => item.alias) });
      }
      const listing = /^\/v1\/scopes\/([a-z0-9]+)\/files\/([a-z0-9-]+)$/.exec(req.url);
      if (listing) {
        const snapshot = { ...applied.scopes.get(listing[1]) };
        await applied.onListing?.();
        return json(snapshot);
      }
      const scope = /^\/v1\/scopes\/([a-z0-9]+)(?:\/(revoke|finish))?$/.exec(req.url);
      if (scope) {
        if (scope[2]) {
          const request = JSON.parse(await body());
          if (scope[2] === 'finish') {
            const operation = applied.operations.get(request.operationId);
            assert.equal(operation.request.scope, scope[1]);
            assert.equal(operation.generation, request.generation);
            applied.scopes.set(scope[1], { generation: request.generation, state: 'destroyed', reason: 'turn_finished', inputs: [] });
          } else {
            applied.scopes.set(scope[1], { generation: request.generation, state: 'destroyed', reason: request.reason, inputs: [] });
          }
          return json({ ok: true });
        }
        return json(applied.scopes.get(scope[1]) ?? { generation: null, state: 'none', inputs: [] });
      }
      const op = /^\/v1\/operations\/([a-z0-9]+)(?:\/(inputs|outputs|run|renew)(?:\/([^/]+))?)?$/.exec(req.url);
      if (op) {
        const operation = applied.operations.get(op[1]);
        if (req.method === 'DELETE') {
          if (applied.waiting) applied.waiting();
          return json({ ok: true });
        }
        if (op[2] === 'renew') {
          assert.equal(req.method, 'POST');
          assert.deepEqual(JSON.parse(await body()), {});
          applied.renewals++;
          res.statusCode = options.renewStatus?.(applied) ?? 200;
          json({ ok: res.statusCode === 200 });
          if (res.statusCode === 200 && applied.releaseDelivery) {
            applied.deliveryRenewals++;
            applied.releaseDelivery();
          }
          return;
        }
        if (op[2] === 'inputs') {
          const bytes = await body();
          assert.equal(req.headers['content-length'], String(fixture.length));
          assert.deepEqual(bytes, fixture);
          assert.equal(op[3], 'source.bin');
          applied.uploads++;
          applied.scopes.get(operation.request.scope).inputs.push(operation.request.inputs[0]);
          return json({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
        }
        if (op[2] === 'run') {
          if (!operation.finished) {
            applied.ran++;
            operation.finished = true;
          }
          if (options.blockRun) await new Promise(resolve => { applied.waiting = resolve; options.blockRun(); });
          return json({ generation: operation.generation, status: options.status ?? 'exited',
            exitCode: typeof options.exitCode === 'function' ? options.exitCode(applied) : options.exitCode ?? 0,
            stdout: options.stdout ?? 'Task stdout', stderr: '',
            outputs: options.declaredOutputs?.(applied, operation) ?? operation.request.outputs.map(item => ({
              ...item, bytes: content(item.name).length,
              sha256: options.outputSha256 ?? createHash('sha256').update(content(item.name)).digest('hex'),
            })) });
        }
        applied.deliveries++;
        if (options.waitForDeliveryRenewal) {
          await new Promise(resolve => { applied.releaseDelivery = resolve; });
          applied.releaseDelivery = undefined;
        }
        const data = content(op[3]);
        res.setHeader('Content-Length', String(data.length));
        res.end(options.outputBytes ?? data);
        return;
      }
      res.statusCode = 404;
      json({});
    };
    run().catch(error => {
      res.statusCode = 500;
      res.end();
      options.onError?.(error);
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  const published = new Map();
  function execution() {
    const native = createNativeExecution({
      directory: join(directory, 'data'),
      env: { CHAT_EXEC_BACKEND: 'container', CHAT_EXEC_SOCKET: socket, CHAT_DOCUMENT_SOCKET: options.document && socket },
      outputTitle: options.outputTitle,
      leaseRenewMs: options.leaseRenewMs,
      liveSession: () => true,
      authorize: async (_session, id) => applied.authorized && id === revision ? {
        file: { id, name: 'fixture.bin', bytes: fixture.length, mediaType: 'application/octet-stream' },
        open: async () => (async function* () { yield fixture.subarray(0, 4); yield fixture.subarray(4); })(),
      } : undefined,
      async publish(_session, files, authorize) {
        const verified = [];
        for (const file of files) {
          await authorize();
          if (published.has(file.id)) {
            verified.push(published.get(file.id));
            continue;
          }
          const received = [];
          for await (const chunk of await file.open()) received.push(chunk);
          assert.deepEqual(Buffer.concat(received), content(file.name));
          verified.push({ id: file.id, name: file.declaration.title ?? file.name, bytes: file.bytes, mediaType: 'application/octet-stream',
            resourceId: originalGeneration, version: file.declaration.base_revision_id === revision ? 2 : 1 });
        }
        await authorize();
        for (const file of verified) published.set(file.id, file);
        return verified;
      },
    });
    t.after(() => native.close());
    return native;
  }
  t.after(async () => {
    if (applied.waiting) applied.waiting();
    if (applied.releaseDelivery) applied.releaseDelivery();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  function run(native, args = {}, session = 'first-session', callId = 'test-call', signal = AbortSignal.timeout(5000)) {
    return native.tool.execute({ command: 'echo ok', ...args }, { agent: { id: session }, callId, signal });
  }
  return { ...applied, applied, execution, run, published };
}

test('a malformed local output blocks a preceding document before requesting any render', async t => {
  const document = { kind: 'pdf', pageCount: 1, renderedPages: [1], structure: {}, errors: [] };
  const { execution, run, published, applied } = await harness(t, { document });
  const native = execution();
  const outputs = [{ name: 'print.pdf' }, { name: 'metadata.bin', title: 'data.JSON' }];
  await assert.rejects(run(native, { outputs }), /Invalid JSON.*No files published/);
  assert.equal(applied.requests.some(([, path]) => path === '/document'), false);
  assert.equal(published.size, 0);
  const result = await run(native, { outputs: [outputs[0], { name: 'notes.txt' }] }, 'first-session', 'fixed');
  assert.match(result.text, /Document check print.pdf:.*\nNonempty file: notes.txt/);
  assert.deepEqual(result.artifacts.map(a => a.title), ['print.pdf', 'notes.txt']);
});

test('rendered page constraints gate the whole batch before publication and allow a corrected retry', async t => {
  const document = { kind: 'docx', pageCount: 2, renderedPages: [1, 2], structure: { paragraphs: 9 }, errors: [] };
  const { execution, run, published, applied } = await harness(t, { document });
  const native = execution();
  const args = { outputs: [{ name: 'notes.txt' }, { name: 'report.bin', title: '报告.DOCX', min_pages: 1, max_pages: 1 }] };
  await assert.rejects(run(native, args), /Rendered page count: 2; expected 1–1.*No files published/);
  assert.deepEqual(applied.check, { payload: { action: 'verify' }, data: outcome });
  assert.equal(published.size, 0);
  document.pageCount = 1;
  document.renderedPages = [1];
  const result = await run(native, args, 'first-session', 'revised');
  assert.equal(published.size, 2);
  assert.match(result.text, /Document check report.bin: .*"pageCount":1.*"paragraphs":9/);
  assert.equal(result.artifacts[1].title, '报告.DOCX');
});

test('a revision inherits its document check; spreadsheet errors and non-verification replies fail closed', async t => {
  const document = { kind: 'xlsx', pageCount: 1, renderedPages: [1], structure: { sheetCount: 2 }, errors: ['Cell error at Sheet1!A2'] };
  const { execution, run, published } = await harness(t, { document, outputTitle: () => '表.xlsx' });
  const native = execution();
  const args = { outputs: [{ name: 'result.bin', base_revision_id: revision }] };
  await assert.rejects(run(native, args), /Cell error at Sheet1!A2/);
  delete document.renderedPages;
  document.errors = [];
  await assert.rejects(run(native, args, 'first-session', 'old-service'), /Expected a XLSX verification report/);
  assert.equal(published.size, 0);
});

test('malformed limits fail before execution and non-document checks need no document service', async t => {
  const { applied, execution, run, published } = await harness(t);
  const native = execution();
  const output = (id, declaration) => run(native, { outputs: [declaration] }, 'first-session', id);
  await assert.rejects(output('bad-range', { name: 'report.pdf', min_pages: 2, max_pages: 1 }), /ordered page limits/);
  await assert.rejects(output('fraction', { name: 'report.pdf', max_pages: 1.5 }), /max_pages.*integer/);
  assert.equal(applied.ran, 0);
  await assert.rejects(output('no-service', { name: 'report.pdf' }), /verification is unavailable/);
  await assert.rejects(output('bad-json', { name: 'report.json' }), /Invalid JSON/);
  assert.equal(published.size, 0);
  await output('ordinary', { name: 'video.mp4' });
  assert.equal(published.size, 1);
});

test('a missing or empty output is not reported as a successful delivery', async t => {
  const { execution, run, published } = await harness(t, { declaredOutputs: state => state.ran === 1 ? [] :
    [{ name: 'empty.txt', bytes: 0, sha256: createHash('sha256').digest('hex') }] });
  const native = execution();
  const args = { outputs: [{ name: 'empty.txt' }] };
  await assert.rejects(run(native, args), /Missing declared output/);
  await assert.rejects(run(native, args, 'first-session', 'empty'), /Empty file/);
  assert.equal(published.size, 0);
});

test('explicit empty text outputs are delivered and verified alongside ordinary files', async t => {
  const errors = { name: 'errors.log', title: '错误清单.TXT', allow_empty: true };
  const options = { emptyOutputs: [errors.name] };
  const { execution, run, published } = await harness(t, options);
  const native = execution();
  const result = await run(native, { outputs: [{ name: 'report.txt' }, errors] });
  assert.deepEqual(result.artifacts.map(a => [a.title, a.bytes]), [['report.txt', outcome.length], [errors.title, 0]]);
  assert.match(result.text, /Empty text file: errors.log/);
  options.outputSha256 = outcomeSha256;
  await assert.rejects(run(native, { outputs: [errors] }, 'first-session', 'corrupt'), /failed SHA-256 verification/);
  assert.equal(published.size, 2);
});

test('an empty output needs its own opt-in and plain text names on both sides', async t => {
  const { execution, run, published } = await harness(t, {
    emptyOutputs: ['empty.txt', 'a.pdf', 'a.bin', 'a.json', 'a.jsonl'],
    outputTitle: item => item.base_revision_id ? 'current.xlsx' : item.title ?? item.name,
  });
  const native = execution();
  const errors = { name: 'a.jsonl', allow_empty: true };
  for (const [index, item] of [
    { name: 'empty.txt', allow_empty: false }, { name: 'empty.txt', title: 'a.docx' },
    { name: 'empty.txt', base_revision_id: revision }, { name: 'a.pdf', title: 'empty.txt' },
    { name: 'a.bin' }, { name: 'a.json' }, { name: 'empty.txt', min_pages: 1 },
  ].entries()) {
    const outputs = [errors, { allow_empty: true, ...item }];
    await assert.rejects(run(native, { outputs }, 'first-session', 'empty-' + index), error =>
      error.message.startsWith(`Output check failed for ${item.name}: Empty file. No files published.`));
  }
  assert.equal(published.size, 0);
});

test('only distinct silent unknown operations suspend native execution until the next turn', async t => {
  const options = { status: 'unknown', exitCode: () => null, stdout: '' };
  const { applied, execution, run } = await harness(t, options);
  const native = execution();
  const call = id => run(native, {}, 'one', id);
  await assert.rejects(call('a'), /unconfirmed/);
  await assert.rejects(call('a'), /unconfirmed/);
  assert.equal(native.suspended('one'), false);
  options.status = 'exited'; options.exitCode = () => 1;
  await assert.rejects(call('b'), /exit code 1/);
  options.status = 'unknown'; options.exitCode = () => null;
  await assert.rejects(call('c'), /unconfirmed/);
  assert.equal(native.suspended('one'), false);
  await assert.rejects(call('d'), /paused for this turn/);
  assert.equal(native.suspended('one'), true);
  const count = applied.ran;
  await assert.rejects(call('e'), /paused for this turn/);
  assert.equal(applied.ran, count);
  options.status = 'exited'; options.exitCode = () => 0;
  await run(native, {}, 'other', 'f');
  await native.finishTurn('one');
  await call('g');
  assert.equal(applied.ran, count + 2);
});

test('native tool stages only an authorized revision, replays delivery after restart and isolates a new branch', async t => {
  const { applied, execution, run } = await harness(t);
  let native = execution();
  assert.match(native.tool.description, /\/out starts empty on every call/);
  assert.match(native.tool.description, /drafts and verification files in \/work/);
  await assert.rejects(() => run(native, { backend: 'vmm' }));
  await assert.rejects(() => run(native, { inputs: [{ revision_id: '00000000-0000-4000-8000-000000000000', alias: 'source.bin' }] }),
    /Choose file revisions/);
  assert.equal(applied.operations.size, 0);

  const args = { inputs: [{ revision_id: revision, alias: 'source.bin' }], outputs: [{ name: 'output.txt' }] };
  const first = await run(native, args);
  assert.match(first.text, /Delivered output.txt/);
  assert.equal(applied.uploads, 1);
  assert.equal(applied.ran, 1);
  assert.equal(applied.deliveries, 1);
  assert.equal(applied.renewals, 1);

  native.close();
  native = execution();
  assert.deepEqual(await run(native, args), first);
  assert.equal(applied.ran, 1);
  assert.equal(applied.deliveries, 1);
  const [previousScope] = applied.scopes.keys();
  await run(native, {}, 'forked-session', 'fork-call');
  const forkScope = [...applied.scopes.keys()].find(scope => scope !== previousScope);
  assert.ok(forkScope);
  assert.deepEqual(applied.scopes.get(forkScope).inputs, []);
});

test('only an authorized persistent branch can request its generation’s workspace hints', async t => {
  const { applied, execution, run } = await harness(t);
  const session = 'first-session';
  const signal = AbortSignal.timeout(5000);
  let native = execution();
  await run(native, { inputs: [{ revision_id: revision, alias: 'source.bin' }] });
  const [scope] = applied.scopes.keys();
  const current = applied.scopes.get(scope);
  current.files = ['draft.txt'];
  native.close();
  native = execution();
  assert.equal(native.currentGeneration(session), undefined);
  await native.observe(session, signal);
  assert.equal(native.currentGeneration(session), originalGeneration);
  assert.equal(await native.workspaceFiles('another-session', signal), undefined);
  assert.ok(!applied.requests.some(([, path]) => path.includes('/files/')));
  const before = applied.requests.length;
  assert.deepEqual(await native.workspaceFiles(session, signal), { generation: originalGeneration, names: current.files });
  assert.deepEqual(applied.requests.slice(before), [['GET', `/v1/scopes/${scope}/files/${originalGeneration}`]]);
  assert.equal(native.currentGeneration(session), originalGeneration);
  for (const files of [undefined, ['../file'], ['a\nb'], Array(17).fill('name')]) {
    current.files = files;
    assert.equal(await native.workspaceFiles(session, signal), undefined);
    assert.equal(native.currentGeneration(session), undefined);
  }
  current.files = ['draft.txt'];
  current.generation = newGeneration;
  assert.equal(await native.workspaceFiles(session, signal), undefined);
  assert.equal(native.currentGeneration(session), undefined);
  current.generation = originalGeneration;
  await native.observe(session, signal);
  const count = applied.requests.length;
  applied.authorized = false;
  assert.equal(await native.workspaceFiles(session, signal), undefined);
  assert.equal(native.currentGeneration(session), undefined);
  assert.equal(applied.requests.length, count);
});

test('a failed lookup, destroyed scope or authorization lost while listing invalidates workspace hints', async t => {
  const { applied, execution, run } = await harness(t);
  const native = execution();
  const session = 'first-session';
  const signal = AbortSignal.timeout(5000);
  await run(native, { inputs: [{ revision_id: revision, alias: 'source.bin' }] });
  const [current] = applied.scopes.values();
  current.files = ['draft.txt'];
  assert.equal(native.currentGeneration(session), originalGeneration);
  await native.observe(session, AbortSignal.abort());
  assert.equal(native.currentGeneration(session), undefined);
  await native.observe(session, signal);
  current.state = 'destroyed';
  await native.observe(session, signal);
  assert.equal(native.currentGeneration(session), undefined);
  current.state = 'active';
  applied.onListing = () => { applied.authorized = false; };
  assert.equal(await native.workspaceFiles(session, signal), undefined);
  assert.equal(applied.authorized, false);
  assert.equal(native.currentGeneration(session), undefined);
});

test('a late workspace listing cannot restore a generation after a newer observation', async t => {
  const { applied, execution, run } = await harness(t);
  const native = execution();
  const session = 'first-session';
  const signal = AbortSignal.timeout(5000);
  await run(native);
  const [current] = applied.scopes.values();
  current.files = ['draft.txt'];
  const listing = Promise.withResolvers();
  const release = Promise.withResolvers();
  applied.onListing = () => { listing.resolve(); return release.promise; };
  const pending = native.workspaceFiles(session, signal);
  await listing.promise;
  current.state = 'destroyed';
  await native.observe(session, signal);
  release.resolve();
  assert.equal(await pending, undefined);
  assert.equal(native.currentGeneration(session), undefined);
});

test('turn-scoped VMs retain work across calls, finish after delivery and recreate automatically', async t => {
  const { applied, execution, run } = await harness(t, { turnWorkspace: true });
  const native = execution();
  await run(native);
  const delivered = await run(native, { outputs: [{ name: 'output.txt', title: '报告.txt', base_revision_id: revision }] },
    'first-session', 'second-call');
  assert.deepEqual(delivered.artifacts, [{ resource_id: originalGeneration, revision_id: delivered.fileIds[0],
    version: 2, title: '报告.txt', bytes: outcome.length }]);
  assert.deepEqual(native.tool.output.presentationMeta({}, delivered), {
    kind: NATIVE_DELIVERY, fileIds: delivered.fileIds, resourceByRevision: { [delivered.fileIds[0]]: originalGeneration },
  });
  const [scope] = applied.scopes.keys();
  assert.equal(applied.scopes.get(scope).generation, originalGeneration);
  assert.equal(delivered.fileIds.length, 1);
  assert.equal(applied.deliveries, 1);
  const count = applied.requests.length;
  assert.equal(await native.workspaceFiles('first-session', AbortSignal.timeout(5000)), undefined);
  assert.equal(native.currentGeneration('first-session'), undefined);
  assert.equal(applied.requests.length, count);
  assert.match(native.networkContext(), /within this turn/);
  assert.ok(!applied.requests.some(([, path]) => path.endsWith('/finish')));
  await native.finishTurn('first-session');
  assert.equal(applied.scopes.get(scope).reason, 'turn_finished');
  const notice = await native.observe('first-session', AbortSignal.timeout(5000));
  assert.match(notice.text, /first run_container call starts a clean VM automatically/);
  await run(native, {}, 'first-session', 'third-call');
  assert.equal(applied.scopes.get(scope).generation, newGeneration);
});

test('an explicit cancel stops the broker operation and a revoked file requires a fresh workspace', async t => {
  let running;
  const started = new Promise(resolve => { running = resolve; });
  const { applied, execution, run } = await harness(t, { blockRun: () => running() });
  const native = execution();
  const controller = new AbortController();
  const result = run(native, { inputs: [{ revision_id: revision, alias: 'source.bin' }] },
    'first-session', 'blocked-call', controller.signal);
  const rejected = assert.rejects(result);
  await started;
  controller.abort();
  await rejected;
  assert.ok(applied.requests.some(([method, path]) => method === 'DELETE' && path.startsWith('/v1/operations/')));

  applied.authorized = false;
  const notice = await native.observe('first-session', AbortSignal.timeout(5000));
  assert.equal(notice.generation, originalGeneration);
  assert.match(notice.text, /recreate=true/);
  await assert.rejects(() => run(native, {}, 'first-session', 'second-call'), /workspace.*destroyed/);
});

test('revocation during execution cancels the command before a file can be published', async t => {
  let running;
  const started = new Promise(resolve => { running = resolve; });
  const { applied, execution, run } = await harness(t, { blockRun: () => running() });
  const native = execution();
  const result = run(native, { inputs: [{ revision_id: revision, alias: 'source.bin' }], outputs: [{ name: 'output.txt' }] });
  const rejected = assert.rejects(result, /cancelled/);
  await started;
  applied.authorized = false;
  native.audit();
  await rejected;
  assert.equal(applied.deliveries, 0);
  assert.equal([...applied.scopes.values()][0].state, 'destroyed');
});

test('a broker without a confirmed lease cannot admit uploads or run a command', async t => {
  const { applied, execution, run } = await harness(t, { renewStatus: () => 404 });
  await assert.rejects(() => run(execution(), { inputs: [{ revision_id: revision, alias: 'source.bin' }] }),
    /authorization lease could not be confirmed/);
  assert.equal(applied.renewals, 1);
  assert.equal(applied.uploads, 0);
  assert.equal(applied.ran, 0);
  assert.equal([...applied.scopes.values()][0].state, 'destroyed');
});

test('losing a lease renewal during execution aborts and revokes the operation', async t => {
  const { applied, execution, run } = await harness(t, {
    leaseRenewMs: 15,
    blockRun: () => {},
    renewStatus: state => state.waiting ? 503 : 200,
  });
  await assert.rejects(() => run(execution(), { outputs: [{ name: 'output.txt' }] }),
    /authorization lease could not be confirmed/);
  assert.equal(applied.ran, 1);
  assert.ok(applied.renewals >= 2);
  assert.equal(applied.deliveries, 0);
  assert.ok(applied.requests.some(([method, path]) => method === 'DELETE' && path.startsWith('/v1/operations/')));
  assert.equal([...applied.scopes.values()][0].state, 'destroyed');
});

test('a lease stays active after the command exits until the output has been verified', async t => {
  const { applied, execution, run } = await harness(t, {
    leaseRenewMs: 15,
    waitForDeliveryRenewal: true,
  });
  const result = await run(execution(), { outputs: [{ name: 'output.txt' }] });
  assert.match(result.text, /Delivered output.txt/);
  assert.equal(applied.deliveryRenewals, 1);
});

test('a failed command ends its lease instead of renewing it after the result', async t => {
  const { applied, execution, run } = await harness(t, { leaseRenewMs: 10, exitCode: state => state.ran === 1 ? 2 : 0 });
  const native = execution();
  await assert.rejects(() => run(native, { outputs: [{ name: 'output.txt' }] }, 'first-session', 'failed-call'),
    /exit code 2/);
  // A failed command publishes nothing, and its lease must end with the result rather than keep renewing.
  assert.equal(applied.deliveries, 0);
  const renewals = applied.renewals;
  // Several renewal periods pass; a lease left renewing would show up here.
  await delay(200);
  assert.equal(applied.renewals, renewals);
  // The workspace is not held: the next command in it runs normally.
  await run(native, {}, 'first-session', 'next-call');
  assert.equal(applied.ran, 2);
});

test('a result the broker cannot describe ends its lease instead of renewing it', async t => {
  const { applied, execution, run } = await harness(t, { leaseRenewMs: 10,
    declaredOutputs: state => state.ran === 1
      ? [{ name: 'other.txt', bytes: outcome.length, sha256: outcomeSha256 }] : undefined });
  const native = execution();
  await assert.rejects(() => run(native, { outputs: [{ name: 'output.txt' }] }, 'first-session', 'bad-result'),
    /unexpected output/);
  // Nothing was published, and the lease must end where the result was rejected rather than keep renewing.
  assert.equal(applied.deliveries, 0);
  const renewals = applied.renewals;
  await delay(200);
  assert.equal(applied.renewals, renewals);
  // The workspace is not held: the next command in it runs normally.
  await run(native, {}, 'first-session', 'after-bad-result');
  assert.equal(applied.ran, 2);
});

test('a lease lost while publishing retires the workspace that held it', async t => {
  const { applied, execution, run } = await harness(t, {
    leaseRenewMs: 10, waitForDeliveryRenewal: true, renewStatus: state => state.releaseDelivery ? 503 : 200,
  });
  const native = execution();
  await assert.rejects(() => run(native, { outputs: [{ name: 'output.txt' }] }, 'first-session', 'lost-lease'),
    /lease could not be confirmed/);
  assert.equal(applied.deliveries, 1);
  // The operation that held the lost lease is the one whose workspace is retired.
  assert.ok(applied.requests.some(([method, path]) => method === 'POST' && path.endsWith('/revoke')));
  assert.equal([...applied.scopes.values()][0].state, 'destroyed');
});

test('a lost lease marks only the operation that held it', () => {
  const operation = { id: 'operation-1', expectedGeneration: null };
  assert.deepEqual(leaseLostTracking({ sessionId: 'chat-1', ids: [], operation }, 'operation-1'),
    { sessionId: 'chat-1', ids: [], operation, retiring: true });
  // A scope that already belongs to another operation, or to none, is not marked for retirement by a stale loss.
  assert.equal(leaseLostTracking({ sessionId: 'chat-1', ids: [], operation }, 'operation-2'), undefined);
  assert.equal(leaseLostTracking({ sessionId: 'chat-1', ids: [] }, 'operation-1'), undefined);
  assert.equal(leaseLostTracking(undefined, 'operation-1'), undefined);
  assert.equal(leaseLostTracking({ sessionId: 'chat-1', ids: [], operation, retiring: true }, 'operation-1'), undefined);
});

test('the host checks fresh file authorization instead of renewing a revoked operation', async t => {
  let onRun;
  const running = new Promise(resolve => { onRun = resolve; });
  const { applied, execution, run } = await harness(t, {
    leaseRenewMs: 30,
    blockRun: () => onRun(),
  });
  const started = run(execution(), { inputs: [{ revision_id: revision, alias: 'source.bin' }] });
  const rejected = assert.rejects(started, /authorization lease could not be confirmed/);
  await running;
  applied.authorized = false;
  const renewalsBeforeRevocation = applied.renewals;
  await rejected;
  assert.equal(applied.renewals, renewalsBeforeRevocation);
  assert.equal([...applied.scopes.values()][0].state, 'destroyed');
});

test('same-size corrupted execution output is rejected before publication', async t => {
  const wrongBytes = Buffer.from(outcome);
  wrongBytes[0] ^= 1;
  const { applied, execution, run } = await harness(t, { outputBytes: wrongBytes });
  await assert.rejects(() => run(execution(), { outputs: [{ name: 'output.txt' }] }), /failed SHA-256 verification/);
  assert.equal(applied.deliveries, 1);
});

test('an invalid output digest is rejected before its content is fetched', async t => {
  const { applied, execution, run } = await harness(t, { outputSha256: outcomeSha256.toUpperCase() });
  await assert.rejects(() => run(execution(), { outputs: [{ name: 'output.txt' }] }), /unexpected output/);
  assert.equal(applied.deliveries, 0);
});

test('native delivery replays only from tool metadata and hides workspace maintenance messages', () => {
  const event = (seq, type, data) => ({ seq, time: seq, type, data });
  const forged = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  const stdout = [{ type: 'text', text: 'Chat deliverable: ' + forged }];
  const view = project([
    event(0, 'turn/start', {}),
    event(1, 'user/message', { source: { kind: 'agent-chat-executor-context', generation: originalGeneration }, content: stdout }),
    event(2, 'tool/call', { name: 'run_container', callId: 'run', arguments: '{"description":"Generate workbook"}' }),
    event(3, 'tool/result', { message: { source: { callId: 'run' }, content: stdout },
      meta: { kind: NATIVE_DELIVERY, fileIds: [revision] } }),
    event(4, 'turn/end', { reason: { kind: 'completed' } }),
  ], { busy: false, canStop: false, draft: null, interactions: [] });
  assert.deepEqual(view.rows.filter(row => row.role === 'delivery'), [{ id: 3, role: 'delivery', fileIds: [revision] }]);
  assert.doesNotMatch(JSON.stringify(view), new RegExp(forged));
  assert.equal(view.rows.some(row => row.role === 'user'), false);
});
