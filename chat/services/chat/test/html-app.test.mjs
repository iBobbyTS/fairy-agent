import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { createSandboxServer } from '../runtime/html-sandbox.mjs';
import { sandboxOrigin } from '../dist/host/html-app.mjs';

test('a sandbox origin is explicit, canonical and not a sibling of the chat origin', () => {
  const parent = 'https://chat.example.org';
  for (const candidate of [undefined, null, '', 'null', 'file:///', 'data:,x', 'https://user@other.test',
    'http://example.test', 'https://other.test/', 'https://other.test?x', 'https://other.test#fragment',
    'https://runner.example.org', parent, parent + ':8000', 'http://localhost:18782', 'https://chat.example.org.']) {
    assert.equal(sandboxOrigin(candidate, parent), null, String(candidate));
  }
  assert.equal(sandboxOrigin('https://apps.example.net', parent), 'https://apps.example.net');
  assert.equal(sandboxOrigin('http://127.0.0.1:18782', 'http://localhost:18781'), 'http://127.0.0.1:18782');
  assert.throws(() => createSandboxServer('http://chat.example.org'));
  assert.throws(() => createSandboxServer('https://chat.example.org/path'));
});

test('static runner serves only the versioned shell, not credentialed or user-provided content', async t => {
  const server = createSandboxServer('https://chat.example.org');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(base + '/v1/');
  assert.equal(r.status, 200);
  const policy = r.headers.get('content-security-policy').split('; ');
  for (const directive of ['frame-ancestors https://chat.example.org', 'sandbox allow-scripts', "default-src 'none'",
    "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'", "worker-src 'none'"]) assert.ok(policy.includes(directive));
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.match(await r.text(), /MessageChannel/);
  for (const [route, init] of [['/v1/?html=private'], ['/v1/', { method: 'POST' }], ['/'],
    ['/v1/', { headers: { Cookie: 'auth=secret' } }], ['/v1/', { headers: { Authorization: 'secret' } }]]) {
    assert.equal((await fetch(base + route, init)).status, 404);
  }
});

test('actual Chat HTTP configuration and prompt are disabled together unless an origin is configured', async t => {
  const probe = createServer();
  await once(probe.listen(0, '127.0.0.1'), 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const old = process.env;
  process.env = { CHAT_HTTP_PORT: String(port) };
  t.after(() => { process.env = old; });
  const { startHttp } = await import('../dist/host/http.mjs');
  const sections = [];
  let dispose;
  const ctx = { effect: fn => { dispose = fn(); }, systemPrompt: { section: s => sections.push(s) } };
  const origin = 'https://sandbox.example.net';
  process.env.CHAT_HTML_SANDBOX_ORIGIN = origin + '/path';
  assert.throws(() => startHttp(ctx, {}), /Invalid Chat HTML/);
  for (const enabled of [false, true]) {
    process.env.CHAT_HTML_SANDBOX_ORIGIN = enabled ? origin : '';
    startHttp(ctx, {});
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/chat/html-sandbox`, {headers: {connection:'close'}});
      assert.deepEqual(await response.json(), { origin: enabled ? origin : null });
      assert.equal(response.headers.get('content-security-policy').includes(origin), enabled);
      assert.equal(sections.length, enabled ? 1 : 0);
      if (enabled) assert.match(sections[0].text, /fairy-app-v1/);
    } finally { dispose(); }
  }
});
