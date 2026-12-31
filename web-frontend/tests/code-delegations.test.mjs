import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../services/gateway/src/index.ts';

const portal = 'https://fairy.example';
const code = 'https://code.fairy.example';
const forward = 'https://forward.fairy.example';
const token = 'private-service-token';
const path = '/internal/v1/delegations';
const access = { access: { aud: 'fixture' } };
const request = {
  requestId: 'request-1', source: { module: 'ambient', assistantId: 'work' },
  target: { module: 'code', deviceId: 'mac1', workspaceId: 'work' }, instruction: 'Run the project tests.',
};

function fixture(fetch, pc) {
  const calls = [];
  const env = {
    APP_HOST: new URL(portal).host,
    DSH_DEVICE_HOST: new URL(code).host,
    DSH_FORWARD_HOST: new URL(forward).host,
    FAIRY_CODE_TOKEN: token,
    MAC1: { fetch(url, init) { calls.push({ url: new URL(url), init }); return fetch(url, init); } },
    BRIDGE_KEY_MAC1: 'private-mac-key',
    ...(pc && { PC1: { fetch: pc }, BRIDGE_KEY_PC1: 'private-pc-key' }),
  };
  return {
    calls,
    call(relative, { origin = portal, headers, body, context = access, ...options } = {}) {
      const incoming = new Headers({ authorization: `Bearer ${token}`, ...headers });
      if (body !== undefined && !incoming.has('content-type')) incoming.set('content-type', 'application/json');
      return worker.fetch(new Request(origin + relative, { ...options, headers: incoming,
        ...(body !== undefined && { body: JSON.stringify(body) }) }), env, context);
    },
  };
}

test('delegation is restricted to the Portal origin, Access and service authentication', async () => {
  const f = fixture(() => { throw Error('An unauthorized request reached the bridge'); });
  const input = { method: 'POST', body: request };
  assert.equal((await f.call(path, { ...input, context: {} })).status, 403);
  assert.equal((await f.call(path, { ...input, headers: { authorization: 'Bearer bad' } })).status, 403);
  assert.equal((await f.call(path, { ...input, headers: { origin: portal } })).status, 403);
  assert.equal((await f.call(path, { ...input, headers: { origin: code } })).status, 403);
  assert.equal((await f.call(path, { ...input, origin: code })).status, 404);
  assert.equal((await f.call(path, { ...input, origin: forward })).status, 404);
  assert.equal((await f.call('/devices/mac1/bridge/delegations', { ...input, origin: code })).status, 404);
  assert.equal(f.calls.length, 0);
});

test('valid requests use the configured bridge key, return the exact Code session, and strip upstream headers', async () => {
  const f = fixture((url, { method }) => {
    if (method === 'GET' && !new URL(url).search) return Response.json({ workspaces: [{ id: 'work', label: 'Work' }] });
    return Response.json({ requestId: request.requestId, state: method === 'POST' ? 'accepted' : 'completed', sessionId: 'sess-1' }, {
      status: method === 'POST' ? 202 : 200, headers: { 'set-cookie': 'dsh-auth=private' },
    });
  });
  assert.deepEqual(await (await f.call('/internal/v1/code-targets')).json(), { devices: [{ id: 'mac1', label: 'Mac 1' }] });
  assert.deepEqual(await (await f.call('/internal/v1/code-targets/mac1')).json(), { workspaces: [{ id: 'work', label: 'Work' }] });
  const posted = await f.call(path, { method: 'POST', body: request, headers: {
    'content-type': 'Application/JSON ; charset=utf-8',
    'x-dsh-bridge-key': 'forge', 'x-fairy-local-dispatch': 'forge', 'cf-access-client-secret': 'edge-secret', cookie: 'browser-secret',
  } });
  assert.equal(posted.status, 202);
  assert.equal(posted.headers.get('set-cookie'), null);
  assert.deepEqual(await posted.json(), { requestId: request.requestId, state: 'accepted', href: '#code/mac1/sess-1' });
  assert.equal(f.calls[1].url.href, 'http://127.0.0.1:39391/bridge/delegations');
  assert.deepEqual(f.calls[1].init.headers, { 'x-dsh-bridge-key': 'private-mac-key', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(f.calls[1].init.body), request);
  const receipt = await f.call(`${path}/${request.requestId}?deviceId=mac1`);
  assert.equal((await receipt.json()).state, 'completed');
  assert.equal(f.calls[2].url.searchParams.get('requestId'), request.requestId);
});

test('concurrent device receipts preserve exact links, complete resume answers and no other message data', async () => {
  const text = '  中文结果\n'.repeat(10000);
  const fixtureResponse = (device, init) => {
    assert.equal(init.headers['x-dsh-bridge-key'], device === 'mac1' ? 'private-mac-key' : 'private-pc-key');
    if (init.body) assert.equal(JSON.parse(init.body).replyMode, 'resume');
    return Response.json({ requestId: request.requestId, state: 'completed', sessionId: 'sess-' + device,
      replyMode: 'resume', finalAnswer: text + device, reasoning: 'private', stream: ['private'] });
  };
  const f = fixture((_url, init) => fixtureResponse('mac1', init), (_url, init) => fixtureResponse('pc1', init));
  await Promise.all(['mac1', 'pc1'].map(async deviceId => {
    const body = { ...request, target: { ...request.target, deviceId }, replyMode: 'resume' };
    const expected = { requestId: request.requestId, state: 'completed', href: `#code/${deviceId}/sess-${deviceId}`, finalAnswer: text + deviceId };
    assert.deepEqual(await (await f.call(path, { method: 'POST', body })).json(), expected);
    assert.deepEqual(await (await f.call(`${path}/${request.requestId}?deviceId=${deviceId}`)).json(), expected);
  }));
});

test('gateway forwards only safe discovery fields and suppresses unrequested, incomplete or invalid answers', async () => {
  const source = { module: 'chat', threadId: 'thread' };
  const receipt = { requestId: request.requestId, state: 'completed', sessionId: 's', replyMode: 'resume', finalAnswer: 'private' };
  const f = fixture(url => {
    if (!new URL(url).search) return Response.json({ ...receipt, workspaces: [{ id: 'work', label: 'Work', cwd: '/secret',
      sessions: [{ id: 's', label: 'Task', reasoning: 'private' }] }] });
    return Response.json(receipt);
  });
  assert.deepEqual(await (await f.call('/internal/v1/code-targets/mac1')).json(),
    { workspaces: [{ id: 'work', label: 'Work', sessions: [{ id: 's', label: 'Task' }] }] });
  const send = replyMode => f.call(path, { method: 'POST', body: { ...request, source, replyMode } });
  assert.equal((await send('resume')).status, 400);
  const mismatch = { ...request, target: { ...request.target, sessionId: 'different' }, replyMode: 'resume' };
  assert.equal((await f.call(path, { method: 'POST', body: mismatch })).status, 502);
  for (const mode of [undefined, 'none', 'status']) assert.equal('finalAnswer' in await (await send(mode)).json(), false);
  for (const [state, replyMode] of [['completed', 'none'], ['completed', 'status'], ['running', 'resume'], ['failed', 'resume']]) {
    Object.assign(receipt, { state, replyMode });
    const result = await (await f.call(`${path}/${request.requestId}?deviceId=mac1`)).json();
    assert.deepEqual(result, { requestId: request.requestId, state, href: '#code/mac1/s' });
  }
});

test('gateway reports offline and invalid replies without forwarding an unknown or invalid request', async () => {
  const f = fixture((_url, init) => {
    const { instruction } = JSON.parse(init.body);
    if (instruction === 'offline') throw Error('connector unreachable');
    if (instruction === 'bridge auth rejected') return new Response(null, { status: 403 });
    return Response.json({ requestId: 'wrong', state: 'accepted', sessionId: 'other' }, { status: 202 });
  });
  const send = (body) => f.call(path, { method: 'POST', body });
  assert.equal((await send({ ...request, target: { ...request.target, deviceId: 'missing-device' } })).status, 404);
  assert.equal((await send({ ...request, source: { module: 'unknown' } })).status, 400);
  assert.equal((await send({ ...request, requestId: 'bad id' })).status, 400);
  assert.equal((await f.call(path, { method: 'POST', body: request, headers: { 'content-type': 'text/json' } })).status, 400);
  assert.equal((await send({ ...request, instruction: 'x'.repeat(33_000) })).status, 400);
  assert.equal(f.calls.length, 0);
  const offline = await send({ ...request, instruction: 'offline' });
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { error: 'device_offline' });
  assert.equal((await send({ ...request, instruction: 'bridge auth rejected' })).status, 503);
  const mismatched = await send(request);
  assert.equal(mismatched.status, 502);
  assert.deepEqual(await mismatched.json(), { error: 'invalid_device_receipt' });
});
