import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { checkExecutorBroker, selectExecutorBackend } from './broker-target.mjs';

function readiness(backend) {
  return JSON.stringify({ ready: true, protocol: 1, backend });
}

async function listen(t, server, ...address) {
  server.listen(...address);
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return server.address();
}

async function temporaryDirectory(t) {
  const root = await mkdtemp('/tmp/chat-broker-test-');
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('VMM is the default and the direct container backend is an explicit choice', () => {
  assert.equal(selectExecutorBackend({}), 'vmm');
  assert.equal(selectExecutorBackend({ CHAT_EXEC_BACKEND: '' }), 'vmm');
  assert.equal(selectExecutorBackend({ CHAT_EXEC_BACKEND: 'vmm' }), 'vmm');
  assert.equal(selectExecutorBackend({ CHAT_EXEC_BACKEND: 'container' }), 'container');
  for (const value of ['docker', 'VMM', ' vmm ']) {
    assert.throws(() => selectExecutorBackend({ CHAT_EXEC_BACKEND: value }), /CHAT_EXEC_BACKEND/);
  }
});

test('explicit container selection uses Unix HTTP and verifies broker readiness', async t => {
  const socket = join(await temporaryDirectory(t), 'broker.sock');
  const requests = [];
  let status = 200;
  let response = readiness('container');
  await listen(t, createHttpServer((req, res) => {
    requests.push([req.method, req.url]);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(response);
  }), socket);

  const env = { CHAT_EXEC_BACKEND: 'container', CHAT_EXEC_SOCKET: socket,
    CHAT_EXEC_VMM_URL: 'invalid', CHAT_EXEC_VMM_CA_FILE: 'relative-ca' };
  assert.equal(await checkExecutorBroker(env), 'container');
  assert.deepEqual(requests, [['GET', '/readyz']]);
  await assert.rejects(() => checkExecutorBroker({ ...env, CHAT_EXEC_SOCKET: 'broker.sock' }), /CHAT_EXEC_SOCKET/);
  assert.equal(requests.length, 1);

  for (const body of ['not JSON', '{}', readiness('vmm'), readiness('container') + ' '.repeat(4096),
    '{"ready":false,"protocol":1,"backend":"container"}',
    '{"ready":true,"protocol":2,"backend":"container"}']) {
    response = body;
    await assert.rejects(() => checkExecutorBroker(env));
  }
  response = readiness('container');
  for (const unavailableStatus of [201, 302, 503]) {
    status = unavailableStatus;
    await assert.rejects(() => checkExecutorBroker(env));
  }
  await assert.rejects(() => checkExecutorBroker({ CHAT_EXEC_SOCKET: socket }), /CHAT_EXEC_VMM_URL/);
  assert.equal(requests.length, 10);
});

test('VMM origin rejects insecure schemes, custom paths, and credentials', async () => {
  for (const origin of ['http://localhost', 'https://localhost/readyz',
    'https://user:password@localhost', 'https://localhost/?query=1', 'https://localhost/#fragment']) {
    await assert.rejects(() => checkExecutorBroker({ CHAT_EXEC_VMM_URL: origin,
      CHAT_EXEC_VMM_CA_FILE: '/dev/null', CHAT_EXEC_VMM_CERT_FILE: '/dev/null',
      CHAT_EXEC_VMM_KEY_FILE: '/dev/null' }), /CHAT_EXEC_VMM_URL/);
  }
});

async function certificates(root) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe', timeout: 5000 });
  const newKey = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  openssl('req', '-x509', ...newKey, '-sha256', '-days', '2', '-subj', '/CN=executor-test-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-x509', ...newKey, '-sha256', '-days', '2', '-subj', '/CN=untrusted-test',
    '-keyout', 'untrusted.key', '-out', 'untrusted.pem');
  for (const [name, extensions] of [
    ['server', 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n'],
    ['chat-client', 'extendedKeyUsage=clientAuth\n'],
  ]) {
    await writeFile(join(root, `${name}.ext`), extensions);
    openssl('req', '-new', ...newKey, '-subj', `/CN=${name}`, '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('x509', '-req', '-in', `${name}.csr`, '-days', '2', '-sha256', '-CA', 'ca.pem',
      '-CAkey', 'ca.key', '-CAcreateserial', '-extfile', `${name}.ext`, '-out', `${name}.pem`);
  }
}

test('VMM uses authenticated TLS and never switches to the container socket', async t => {
  const root = await temporaryDirectory(t);
  await certificates(root);
  const socket = join(root, 'broker.sock');
  let unixRequests = 0;
  await listen(t, createHttpServer((_req, res) => {
    unixRequests++;
    res.end(readiness('container'));
  }), socket);

  const requests = [];
  const server = createHttpsServer({
    key: await readFile(join(root, 'server.key')),
    cert: await readFile(join(root, 'server.pem')),
    ca: await readFile(join(root, 'ca.pem')),
    requestCert: true,
    rejectUnauthorized: true,
  }, (req, res) => {
    requests.push([req.method, req.url, req.socket.authorized, req.socket.getPeerCertificate().subject.CN]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(readiness('vmm'));
  });
  const { port } = await listen(t, server, 0, '127.0.0.1');

  const env = {
    CHAT_EXEC_VMM_URL: `https://localhost:${port}`,
    CHAT_EXEC_VMM_CA_FILE: join(root, 'ca.pem'),
    CHAT_EXEC_VMM_CERT_FILE: join(root, 'chat-client.pem'),
    CHAT_EXEC_VMM_KEY_FILE: join(root, 'chat-client.key'),
    CHAT_EXEC_SOCKET: socket,
  };
  assert.equal(await checkExecutorBroker(env), 'vmm');
  assert.deepEqual(requests, [['GET', '/readyz', true, 'chat-client']]);
  for (const override of [
    { CHAT_EXEC_VMM_URL: `https://127.0.0.1:${port}` },
    { CHAT_EXEC_VMM_CA_FILE: join(root, 'untrusted.pem') },
    { CHAT_EXEC_VMM_CERT_FILE: '', CHAT_EXEC_VMM_KEY_FILE: '' },
    { CHAT_EXEC_VMM_CERT_FILE: 'chat-client.pem' },
    { CHAT_EXEC_VMM_CERT_FILE: join(root, 'untrusted.pem'), CHAT_EXEC_VMM_KEY_FILE: join(root, 'untrusted.key') },
  ]) {
    await assert.rejects(() => checkExecutorBroker({ ...env, ...override }));
  }
  assert.equal(requests.length, 1);
  assert.equal(unixRequests, 0);
});
