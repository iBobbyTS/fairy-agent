import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { createDocumentRelay } from '../runtime/documents-relay.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

const options = Buffer.from('{"action":"index","cursor":2}').toString('base64url');
const source = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:10';

test('only document requests wait for VM startup, including backpressure on the incoming upload', async t => {
  const guest = await listen(t, http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ready":true}');
  }));
  const deadline = t.mock.method(AbortSignal, 'timeout');
  const server = createDocumentRelay(opts => http.request(guest, opts));
  const relay = await listen(t, server);
  assert.equal(server.headersTimeout, 5000);
  assert.equal(server.requestTimeout, 298_000);
  assert.equal((await fetch(new URL('/document', relay), {
    method: 'POST', body: 'file', headers: { 'x-document-options': options },
  })).status, 200);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [297_000]);
  assert.equal((await fetch(new URL('/readyz', relay))).status, 200);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [297_000, 3000]);
});

test('the relay forwards the byte stream and PDF cache headers only, preserving reuse misses and binary results', async t => {
  const seen = [];
  const guest = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
    if (req.url === '/v1/documents/readyz') res.writeHead(200).end('{"ready":true,"protocol":1}');
    else if (req.headers['x-document-reuse']) res.writeHead(409).end();
    else res.writeHead(200, { 'content-type': 'application/pdf' }).end(Buffer.from('%PDF-1.7\xff', 'latin1'));
  }));
  const relay = await listen(t, createDocumentRelay(opts => http.request(guest, opts)));
  const post = (body, extra = {}) => fetch(new URL('/document', relay), {
    method: 'POST', body, headers: { 'x-document-options': options, 'x-document-source': source, ...extra },
  });
  assert.equal((await post(Buffer.alloc(0), { 'x-document-reuse': '1' })).status, 409);
  assert.equal(seen[0].headers['x-document-reuse'], '1');
  const data = Buffer.from('0000fffeed', 'hex');
  const reply = await post(data, { authorization: 'untrusted', cookie: 'private' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()), Buffer.from('%PDF-1.7\xff', 'latin1'));
  assert.deepEqual(seen[1].bytes, data);
  assert.equal(seen[1].path, '/v1/document');
  assert.equal(seen[1].headers['x-document-source'], source);
  assert.equal(seen[1].headers['x-document-options'], options);
  assert.equal(seen[1].headers.authorization, undefined);
  assert.equal(seen[1].headers.cookie, undefined);
  assert.deepEqual(await (await fetch(new URL('/readyz', relay))).json(), { ready: true });
  assert.equal(seen[2].path, '/v1/documents/readyz');
});

test('the relay has no parser fallback and only admits document operations', async t => {
  let calls = 0;
  const relay = await listen(t, createDocumentRelay(() => { calls++; throw new Error('VMM unavailable'); }));
  assert.equal((await fetch(new URL('/v1/run', relay), { method: 'POST' })).status, 404);
  assert.equal((await fetch(new URL('/document', relay), { method: 'POST' })).status, 400);
  assert.equal(calls, 0);
  assert.equal((await fetch(new URL('/document', relay), {
    method: 'POST', body: 'data', headers: { 'x-document-options': options },
  })).status, 503);
  assert.equal((await fetch(new URL('/readyz', relay))).status, 503);
  assert.equal(calls, 2);
});

test('cancelling a local request closes the guest parser connection', { timeout: 5000 }, async t => {
  let admit, closed;
  const started = new Promise(resolve => { admit = resolve; });
  const stopped = new Promise(resolve => { closed = resolve; });
  const guest = await listen(t, http.createServer((req, res) => {
    req.resume();
    res.once('close', closed);
    admit();
  }));
  const relay = await listen(t, createDocumentRelay(opts => http.request(guest, opts)));
  const abort = new AbortController();
  const pending = fetch(new URL('/document', relay), {
    method: 'POST', body: 'data', headers: { 'x-document-options': options }, signal: abort.signal,
  });
  await started;
  abort.abort();
  await assert.rejects(pending);
  await stopped;
});

test('the relay rejects unexpected content types and oversized upstream lengths before returning any bytes', async t => {
  let calls = 0;
  const guest = await listen(t, http.createServer((req, res) => {
    req.resume();
    if (++calls === 1) res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
    else res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': 32 * 1024 * 1024 + 1 }).end('x');
  }));
  const relay = await listen(t, createDocumentRelay(opts => http.request(guest, opts)));
  for (let i = 0; i < 2; i++) {
    const reply = await fetch(new URL('/document', relay), {
      method: 'POST', body: 'data', headers: { 'x-document-options': options },
    });
    assert.equal(reply.status, 502);
    assert.equal(await reply.text(), '');
  }
});
