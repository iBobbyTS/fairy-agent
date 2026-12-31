import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startExecutorServer } from './broker.mjs';
import { documentReady } from './document-relay.mjs';
import { pooledDocuments } from './vmm-pool.mjs';
import { createScheduler } from './scheduler.mjs';
import { createExecutorStorage } from './storage.mjs';

test('the broker invokes its entry point through a release symlink', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'executor-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const link = join(dir, 'broker.mjs');
  await symlink(fileURLToPath(new URL('./broker.mjs', import.meta.url)), link);
  assert.throws(() => execFileSync(process.execPath, [link, join(dir, 'missing.json')], { stdio: 'pipe' }),
    error => error.status === 1 && /Could not start the broker/.test(error.stderr.toString()));
});

async function certificateFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'executor-broker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', timeout: 5000 });
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl('req', '-x509', ...key, '-sha256', '-days', '2', '-subj', '/CN=executor-broker-test-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem');
  for (const [name, usage] of [['server', 'serverAuth'], ['chat', 'clientAuth'], ['another-client', 'clientAuth']]) {
    await writeFile(join(dir, `${name}.ext`), `extendedKeyUsage=${usage}\nsubjectAltName=IP:127.0.0.1\n`);
    openssl('req', '-new', ...key, '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('x509', '-req', '-in', `${name}.csr`, '-days', '2', '-sha256', '-CA', 'ca.pem',
      '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', `${name}.ext`, '-out', `${name}.pem`);
  }
  const read = (name, ext) => readFile(join(dir, `${name}.${ext}`));
  const auth = async name => ({ ca: await read('ca', 'pem'), cert: await read(name, 'pem'), key: await read(name, 'key') });
  return { dir, auth, pin: new X509Certificate(await read('chat', 'pem')).fingerprint256 };
}

async function privatePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

function send(port, auth, method, path, body, suppliedBytes, signal, extraHeaders = {}) {
  if (body && !Buffer.isBuffer(body)) body = Buffer.from(JSON.stringify(body));
  const headers = suppliedBytes === null ? { 'Transfer-Encoding': 'chunked' }
    : body || suppliedBytes !== undefined ? { 'Content-Length': suppliedBytes ?? body.length } : undefined;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, ...auth, headers: { ...headers, ...extraHeaders },
      agent: false, signal: signal ?? AbortSignal.timeout(4000) }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => {
        const data = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers,
          body: res.headers['content-type']?.includes('json') ? JSON.parse(data) : data });
      });
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('private broker requires the pinned Chat identity and serves the bounded task protocol', async t => {
  const { dir, auth, pin } = await certificateFixture(t);
  const port = await privatePort();
  const scope = 'a'.repeat(64);
  const generation = '56babff8-f753-41c5-a06e-06d3a001bfe9';
  const operationId = 'operation-1';
  const bytes = Buffer.from('an authorized input');
  const stdout = 'ok';
  const calls = [];
  const result = { generation, status: 'exited', exitCode: 0, stdout, stderr: '',
    outputs: [{ name: 'out.txt', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] };
  const scheduler = {
    scope(id, filesGeneration) {
      assert.equal(id, scope);
      return { generation, state: 'active', inputs: [], ...(filesGeneration === generation && { files: ['draft.txt'] }) };
    },
    prepare(input) { calls.push(input); return { operationId, generation, missing: ['in.txt'] }; },
    renew(id) { assert.equal(id, operationId); calls.push('renew'); return { ok: true }; },
    async putInput(id, alias, length, source) {
      calls.push([id, alias, length]);
      const digest = createHash('sha256');
      for await (const piece of source) digest.update(piece);
      return { bytes: length, sha256: digest.digest('hex') };
    },
    run(id) { assert.equal(id, operationId); return result; },
    cancel(id) { assert.equal(id, operationId); calls.push('cancel'); },
    revoke(id, expected, reason) { calls.push([id, expected, reason]); },
    openOutput(id, name) { assert.equal(id, operationId); assert.equal(name, 'out.txt');
      return { bytes: bytes.length, stream: Readable.from([bytes]) }; },
  };
  let ready = true;
  const server = await startExecutorServer({ listen: {
    host: '127.0.0.1', port, clientFingerprint256: pin,
    caFile: join(dir, 'ca.pem'), certFile: join(dir, 'server.pem'), keyFile: join(dir, 'server.key'),
  }, scheduler, checkReady: () => ready });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));

  const chat = await auth('chat');
  const bearer = (...args) => send(port, chat, ...args);
  assert.deepEqual((await bearer('GET', '/readyz')).body, { ready: true, protocol: 1, backend: 'vmm' });
  assert.equal((await bearer('GET', '/v1/documents/readyz')).status, 503);
  assert.equal((await bearer('POST', '/v1/document')).status, 503);
  ready = false;
  assert.equal((await bearer('GET', '/readyz')).status, 503);
  await assert.rejects(() => send(port, { ca: chat.ca }, 'GET', '/readyz'));
  assert.equal((await send(port, await auth('another-client'), 'GET', '/readyz')).status, 403);

  assert.equal((await bearer('GET', `/v1/scopes/${scope}`)).body.generation, generation);
  const files = `/v1/scopes/${scope}/files/${generation}`;
  assert.deepEqual((await bearer('GET', files)).body.files, ['draft.txt']);
  assert.equal((await send(port, await auth('another-client'), 'GET', files)).status, 403);
  scheduler.finish = () => {};
  assert.equal((await bearer('GET', files)).status, 404);
  delete scheduler.finish;
  assert.equal((await bearer('POST', '/v1/prepare', { unexpected: 1 })).status, 400);
  assert.equal((await bearer('POST', '/v1/prepare', undefined, 512 * 1024 + 1)).status, 413);
  assert.equal((await bearer('POST', '/v1/prepare', { operationId })).body.operationId, operationId);

  const url = `/v1/operations/${operationId}`;
  assert.equal((await bearer('PUT', `${url}/inputs/in.txt`, undefined, 10 * 1024 ** 3 + 1)).status, 413);
  assert.equal((await bearer('PUT', `${url}/inputs/in.txt`, undefined, null)).status, 411);
  assert.deepEqual((await bearer('PUT', `${url}/inputs/in.txt`, bytes)).body,
    { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  assert.deepEqual((await bearer('POST', `${url}/renew`, {})).body, { ok: true });
  assert.equal((await bearer('POST', `${url}/renew`, { extra: 1 })).status, 400);
  assert.equal((await send(port, await auth('another-client'), 'POST', `${url}/renew`, {})).status, 403);
  assert.deepEqual((await bearer('POST', `${url}/run`)).body, result);
  const output = await bearer('GET', `${url}/outputs/out.txt`);
  assert.equal(output.headers['content-length'], String(bytes.length));
  assert.deepEqual(output.body, bytes);
  assert.equal((await bearer('GET', `${url}/outputs/%2e%2e`)).status, 404);
  assert.equal((await bearer('DELETE', url)).status, 200);
  assert.equal((await bearer('POST', `/v1/scopes/${scope}/revoke`, { generation, reason: 'revoked' })).status, 200);
  assert.deepEqual(calls, [{ operationId }, [operationId, 'in.txt', bytes.length], 'renew', 'cancel',
    [scope, generation, 'revoked']]);
});

test('disconnecting from a running broker command without renewal stops it and retires its workspace', async t => {
  const { dir, auth, pin } = await certificateFixture(t);
  const port = await privatePort();
  const slot = { id: 'slot-1' };
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const scheduler = await createScheduler({
    dbPath: join(dir, 'ledger.sqlite'), slots: [slot], leaseMs: 500,
    storage: {
      async provision() {},
      async prepareRun() { return {}; },
      async teardown() {},
    },
    backend: {
      async run({ signal }) {
        started.resolve();
        if (!signal.aborted) await once(signal, 'abort');
        stopped.resolve(signal.reason?.code);
        return { status: 'exited', exitCode: 0, stdout: 'stale result', started: true, cleanupConfirmed: true };
      },
    },
  });
  t.after(() => scheduler.close());
  const server = await startExecutorServer({ listen: {
    host: '127.0.0.1', port, clientFingerprint256: pin,
    caFile: join(dir, 'ca.pem'), certFile: join(dir, 'server.pem'), keyFile: join(dir, 'server.key'),
  }, scheduler, checkReady: () => true });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const chat = await auth('chat');
  const scope = 'b'.repeat(64);
  const operationId = 'disconnected';
  const prepared = await send(port, chat, 'POST', '/v1/prepare', { scope, operationId, command: 'printf success' });
  assert.equal(prepared.status, 200);
  const url = `/v1/operations/${operationId}`;
  assert.equal((await send(port, chat, 'POST', `${url}/renew`, {})).status, 200);
  const controller = new AbortController();
  const disconnected = assert.rejects(send(port, chat, 'POST', `${url}/run`, undefined, undefined, controller.signal),
    { code: 'ABORT_ERR' });
  await started.promise;
  controller.abort();
  await disconnected;
  assert.equal(await stopped.promise, 'authorization_expired');
  assert.equal((await send(port, chat, 'POST', `${url}/renew`, {})).status, 409);
  const result = await send(port, chat, 'POST', `${url}/run`);
  assert.equal(result.body.status, 'cancelled');
  assert.equal(result.body.stdout, '');
  const scopeStatus = await send(port, chat, 'GET', `/v1/scopes/${scope}`);
  assert.equal(scopeStatus.body.reason, 'authorization_expired');
});

test('the broker rejects an external bind address and the storage rejects noncanonical roots', async () => {
  await assert.rejects(() => startExecutorServer({ listen: { host: '0.0.0.0', port: 8443 } }), /private address/);
  assert.throws(() => createExecutorStorage({ inputRoot: '/var/lib/../files' }), { code: 'storage_unavailable' });
  assert.throws(() => createExecutorStorage({ inputRoot: '/var/lib/files', slots: [
    { id: 'slot-0', root: '/var/lib/slots/zero', uid: 0 },
  ], recover: async () => true }), { code: 'storage_unavailable' });
});

test('VMM mTLS forwards only bounded document operations to the isolated parser socket', async t => {
  const { dir, auth, pin } = await certificateFixture(t);
  const port = await privatePort();
  const documents = join(dir, 'doc.sock');
  const hits = [];
  let response = 'json';
  const fake = createHttpServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    hits.push({ path: req.url, headers: req.headers, data: Buffer.concat(body) });
    if (response === 'conflict') return res.writeHead(409).end();
    if (response === 'oversize') return res.writeHead(200, { 'Content-Type': 'application/json',
      'Content-Length': 14 * 1024 * 1024 }).end();
    if (response === 'pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"items":[]}');
  });
  fake.listen(documents);
  await once(fake, 'listening');
  t.after(() => new Promise(resolve => fake.close(resolve)));
  const server = await startExecutorServer({ listen: { host: '127.0.0.1', port, clientFingerprint256: pin,
    caFile: join(dir, 'ca.pem'), certFile: join(dir, 'server.pem'), keyFile: join(dir, 'server.key') },
    scheduler: {}, checkReady: () => false, documents });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const chat = await auth('chat');
  const file = Buffer.from('test file');
  const key = '12345678-1234-1234-1234-1234567890ab:' + file.length;
  const options = action => Buffer.from(JSON.stringify({ action })).toString('base64url');
  const headers = { 'x-document-options': options('index'), 'x-document-source': key, 'x-secret': 'ignore' };
  const invoke = (body = file, h = headers, suppliedBytes, id = chat) =>
    send(port, id, 'POST', '/v1/document', body, suppliedBytes, undefined, h);
  assert.equal((await send(port, chat, 'GET', '/readyz')).status, 503);
  assert.deepEqual((await send(port, chat, 'GET', '/v1/documents/readyz')).body, { ready: true, protocol: 1 });
  assert.equal((await invoke(file, headers, undefined, await auth('another-client'))).status, 403);
  assert.equal((await send(port, chat, 'POST', '/v1/document?path=other', file)).status, 404);
  assert.equal((await invoke(Buffer.alloc(0), headers, 64 * 1024 * 1024 + 1)).status, 413);
  assert.equal((await invoke(file, {}, null)).status, 411);
  assert.equal((await invoke(file, { 'x-document-options': options('unexpected') })).status, 400);
  assert.equal(hits.length, 0);
  assert.deepEqual((await invoke()).body, { items: [] });
  assert.equal(hits[0].path, '/document');
  assert.equal(hits[0].headers['x-document-source'], key);
  assert.equal(hits[0].headers['x-secret'], undefined);
  assert.deepEqual(hits[0].data, file);
  assert.deepEqual((await invoke(file, { 'x-document-options': options('media') })).body, { items: [] });
  assert.deepEqual((await invoke(file, { 'x-document-options': options('verify') })).body, { items: [] });
  response = 'conflict';
  assert.equal((await invoke(Buffer.alloc(0), { ...headers, 'x-document-reuse': '1' })).status, 409);
  response = 'oversize';
  assert.equal((await invoke()).status, 502);
  response = 'pdf';
  assert.deepEqual((await invoke(file, { 'x-document-options': options('preview') })).body, Buffer.from('%PDF-'));
});

test('pooled document health and invalid input never wake the guest; valid data holds a lease through mTLS', async t => {
  const { dir, auth, pin } = await certificateFixture(t);
  const tls = { host: '127.0.0.1', clientFingerprint256: pin, caFile: join(dir, 'ca.pem'),
    certFile: join(dir, 'server.pem'), keyFile: join(dir, 'server.key') };
  const socket = join(dir, 'doc.sock');
  let wakes = 0, leases = 0, reads = 0;
  const parser = createHttpServer(async (req, res) => {
    assert.equal(leases, 1);
    assert.equal(req.url, '/document');
    assert.equal(req.headers['x-private'], undefined);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), 'local fixture');
    reads++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"pageCount":1}');
  }).listen(socket);
  await once(parser, 'listening');
  t.after(() => new Promise(resolve => parser.close(resolve)));
  const guest = await startExecutorServer({ listen: { ...tls, port: await privatePort() }, scheduler: {}, documents: socket });
  t.after(() => new Promise(resolve => guest.close(resolve)));
  const guestConfig = { ...tls, port: guest.address().port, certFile: join(dir, 'chat.pem'), keyFile: join(dir, 'chat.key'),
    serverFingerprint256: new X509Certificate(await readFile(tls.certFile)).fingerprint256.replaceAll(':', '').toLowerCase() };
  const documents = await pooledDocuments(guestConfig, ({ probe }) => ({
    ready: async () => true,
    async acquire(signal) {
      wakes++;
      assert.ok(await probe(signal));
      leases++;
      return () => { leases--; };
    },
  }));
  const port = await privatePort();
  const pool = await startExecutorServer({ listen: { ...tls, port }, scheduler: {}, documents });
  t.after(() => new Promise(resolve => pool.close(resolve)));
  const chat = await auth('chat');
  const post = (action, credentials = chat) => send(port, credentials, 'POST', '/v1/document', Buffer.from('local fixture'),
    undefined, undefined, { 'x-private': 'ignore', 'x-document-options': Buffer.from(JSON.stringify({action})).toString('base64url') });
  assert.equal((await send(port, chat, 'GET', '/v1/documents/readyz')).status, 200);
  assert.equal((await post('unknown')).status, 400);
  assert.equal((await post('index', await auth('another-client'))).status, 403);
  assert.equal(wakes, 0);
  assert.deepEqual((await post('index')).body, {pageCount: 1});
  await t.waitFor(() => assert.equal(leases, 0));
  assert.equal(wakes, 1);
  assert.equal(reads, 1);
});

test('one parser serializes cold requests, drops cancelled waiters and releases after failure', async t => {
  const { dir } = await certificateFixture(t);
  let active = 0;
  const docs = await pooledDocuments({caFile: join(dir, 'ca.pem'), certFile: join(dir, 'chat.pem'), keyFile: join(dir, 'chat.key')}, () => ({
    acquire: async () => { active++; return () => { active--; }; },
  }));
  const call = (fn, signal = AbortSignal.timeout(4000)) => docs.withRequest(signal, fn);
  const first = Promise.withResolvers();
  const running = call(() => first.promise);
  const abort = new AbortController();
  const cancelled = call(() => assert.fail('cancelled request reached parser'), abort.signal);
  const handled = assert.rejects(cancelled, {name: 'AbortError'});
  abort.abort();
  await handled;
  const calls = [];
  const pending = Array.from({length: 8}, (_, i) => call(async () => {
    assert.equal(active, 1);
    calls.push(i);
  }));
  await assert.rejects(call(() => assert.fail('unbounded queue')), {status: 503});
  assert.deepEqual(calls, []);
  const failure = assert.rejects(running, /request failed/);
  first.reject(new Error('request failed'));
  await failure;
  await Promise.all(pending);
  assert.deepEqual(calls, [0,1,2,3,4,5,6,7]);
  assert.equal(active, 0);
});

test('Linux document IPC pins the socket inode and rejects a linked socket', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'document-ipc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'test.sock');
  const server = createServer(peer => peer.end());
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const link = join(dir, 'link.sock');
  await symlink(socket, link);
  assert.equal(await documentReady(socket), true);
  assert.equal(await documentReady(link), false);
});
