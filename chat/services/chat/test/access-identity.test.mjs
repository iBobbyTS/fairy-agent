import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { createAccessIdentity } from '../dist/host/access-identity.mjs';

const issuer = 'https://team.cloudflareaccess.com';
const audience = 'chat-application';
const subject = 'chat-user';
const first = signingKey('first');
const second = signingKey('second');

function signingKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

function assertion(key = first, claims = {}, headers = {}) {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', kid: key.jwk.kid, ...headers });
  const payload = encode({ iss: issuer, aud: [audience], sub: subject, iat: now, exp: now + 60, ...claims });
  const input = header + '.' + payload;
  return input + '.' + sign('RSA-SHA256', Buffer.from(input), key.privateKey).toString('base64url');
}

function keySet(...keys) {
  return Response.json({ keys: keys.map(key => key.jwk) });
}

test('verifies an application identity with the configured team signing keys', async () => {
  let calls = 0;
  const access = createAccessIdentity({
    issuer: issuer + '/',
    audience,
    async fetch(url, options) {
      calls++;
      assert.equal(String(url), issuer + '/cdn-cgi/access/certs');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return keySet(first);
    },
  });
  const expected = { issuer, subject };
  assert.deepEqual(await access.verify(assertion()), expected);
  assert.deepEqual(await access.verify(assertion(first, { aud: audience }, { jku: 'https://ignored.example' })), expected);
  assert.equal(calls, 1);
});

test('rejects malformed assertions and invalid claims before fetching keys', async () => {
  let calls = 0;
  const access = createAccessIdentity({
    issuer, audience,
    async fetch() { calls++; return keySet(first); },
  });
  const now = Math.floor(Date.now() / 1000);
  const malformed = [
    undefined, '', 'abc', 'x'.repeat(16 * 1024 + 1), assertion() + '=',
    assertion(first, {}, { alg: 'none' }),
    assertion(first, {}, { alg: 'HS256' }),
    assertion(first, {}, { kid: undefined }),
    assertion(first, {}, { crit: ['extension'] }),
    assertion(first, {}, { b64: false }),
    assertion(first, { iss: 'https://different.example' }),
    assertion(first, { aud: ['other-application'] }),
    assertion(first, { aud: [audience, 123] }),
    assertion(first, { sub: undefined }),
    assertion(first, { sub: 'chat\u0000user' }),
    assertion(first, { exp: undefined }),
    assertion(first, { exp: now }),
    assertion(first, { exp: String(now + 60) }),
    assertion(first, { nbf: now + 60 }),
    assertion(first, { iat: now + 60 }),
  ];
  for (const value of malformed) assert.equal(await access.verify(value), undefined);
  assert.equal(calls, 0);
});

test('rejects a well-formed token with a signature from a different key', async () => {
  const access = createAccessIdentity({ issuer, audience, fetch: async () => keySet(first) });
  const wrongSignature = assertion(second, {}, { kid: first.jwk.kid, jwk: second.jwk });
  assert.equal(await access.verify(wrongSignature), undefined);
  assert.deepEqual(await access.verify(assertion()), { issuer, subject });
});

test('deduplicates concurrent refreshes and rotates when a new key ID appears', async () => {
  let calls = 0;
  let response = first;
  const access = createAccessIdentity({
    issuer, audience,
    async fetch() { calls++; return keySet(response); },
  });
  assert.deepEqual(await access.verify(assertion()), { issuer, subject });
  response = second;
  const next = assertion(second);
  const results = await Promise.all(Array.from({ length: 20 }, () => access.verify(next)));
  assert.deepEqual(results, Array.from({ length: 20 }, () => ({ issuer, subject })));
  assert.equal(await access.verify(assertion()), undefined);
  assert.equal(calls, 2);
});

test('bounds refresh attempts and fails closed after the key cache expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  let online = true;
  const access = createAccessIdentity({
    issuer, audience,
    async fetch() {
      calls++;
      if (!online) throw new Error('Network unavailable');
      return keySet(first);
    },
  });
  assert.equal(await access.verify(assertion(first, {}, { kid: 'missing' })), undefined);
  assert.equal(await access.verify(assertion(first, {}, { kid: 'another-missing' })), undefined);
  assert.deepEqual(await access.verify(assertion()), { issuer, subject });
  assert.equal(calls, 1);
  now += 5 * 60_000 + 1;
  online = false;
  assert.equal(await access.verify(assertion()), undefined);
  assert.equal(await access.verify(assertion()), undefined);
  assert.equal(calls, 2);
});

test('checks expiration again after a key fetch and rejects unusable key sets', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expiredWhileFetching = createAccessIdentity({
    issuer, audience,
    async fetch() { now += 61_000; return keySet(first); },
  });
  assert.equal(await expiredWhileFetching.verify(assertion()), undefined);
  for (const fetch of [
    async () => new Response('x'.repeat(128 * 1024 + 1)),
    async () => keySet(first, { jwk: { ...second.jwk, kid: first.jwk.kid } }),
    async () => keySet({ jwk: { ...first.jwk, use: 'enc' } }),
  ]) {
    const access = createAccessIdentity({ issuer, audience, fetch });
    assert.equal(await access.verify(assertion()), undefined);
  }
});

test('requires a configured HTTPS issuer origin and nonempty audience', () => {
  for (const untrusted of ['http://example.com', 'https://example.com/path', 'https://a:b@example.com', 'https://example.com/?a']) {
    assert.throws(() => createAccessIdentity({ issuer: untrusted, audience }), /Access issuer/);
  }
  assert.throws(() => createAccessIdentity({ issuer, audience: '' }), /application audience/);
});
