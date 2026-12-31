import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { localCodeServer } from '../services/gateway/local-code.mjs';

const secret = 'f'.repeat(64);
const token = 'a'.repeat(64);
const targets = '/internal/v1/code-targets';
const dispatch = '/internal/v1/delegations';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-code-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'devices.json');
  const keyFile = join(dir, 'bridge.key');
  writeFileSync(keyFile, secret + '\n', {mode: 0o600});
  const device = { id: 'office-mac', label: 'Office Mac', port: 39391, keyFile };
  const set = rows => writeFileSync(file, JSON.stringify(rows), {mode: 0o600});
  set([device]);
  const env = { FAIRY_CODE_DEVICES_FILE: file, FAIRY_CODE_TOKEN: token };
  return { device, file, set, env };
}

async function serve(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('offline check requires explicit private bindings and never echoes malformed credentials', t => {
  const { device, file, set, env } = fixture(t);
  const cli = fileURLToPath(new URL('../services/gateway/local-code.mjs', import.meta.url));
  const check = () => spawnSync(process.execPath, [cli, '--check'], { env, encoding: 'utf8' });
  assert.equal(check().status, 0);
  assert.throws(() => localCodeServer({}));
  assert.throws(() => localCodeServer({ ...env, FAIRY_CODE_TOKEN: 'weak' }));
  assert.throws(() => localCodeServer({ ...env, FAIRY_CODE_TOKEN: secret }));
  for (const rows of [[], [device, device], [device, { ...device, id: 'other' }],
    [{ ...device, host: 'example.invalid' }], [{ ...device, port: 8790 }],
    [{ ...device, keyFile: 'relative' }], [{ ...device, id: '../mac' }]]) {
    set(rows);
    assert.throws(() => localCodeServer(env));
  }
  set([device]);
  chmodSync(file, 0o644);
  assert.throws(() => localCodeServer(env));
  chmodSync(file, 0o600);
  chmodSync(device.keyFile, 0o644);
  assert.throws(() => localCodeServer(env));
  chmodSync(device.keyFile, 0o600);
  symlinkSync(device.keyFile, file + '.link');
  set([{ ...device, keyFile: file + '.link' }]);
  assert.throws(() => localCodeServer(env));
  writeFileSync(file, secret);
  const failed = check();
  assert.equal(failed.status, 1);
  assert.ok(![secret, token, file].some(value => (failed.stdout + failed.stderr).includes(value)));
});

test('local bridge accepts complete UTF-8 resume receipts beyond one MiB', async t => {
  const { device, set, env } = fixture(t);
  const finalAnswer = '完整答案\n'.repeat(90000);
  device.port = await serve(t, createServer((_req, res) => {
    res.end(JSON.stringify({ requestId: 'long', state: 'completed', sessionId: 's', replyMode: 'resume', finalAnswer }));
  }));
  set([device]);
  const base = 'http://127.0.0.1:' + await serve(t, localCodeServer(env));
  const response = await fetch(`${base}${dispatch}/long?deviceId=${device.id}`, {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).finalAnswer, finalAnswer);
});

test('private gateway routes only to selected bridges and leaves workspace authority with DSH', async t => {
  const { device, set, env } = fixture(t);
  const calls = [];
  const key2 = 'b'.repeat(64);
  const bridge = async online => serve(t, createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = data && JSON.parse(data);
    calls.push({ online, path: req.url, headers: req.headers, body });
    if (!online) return res.writeHead(302, { location: 'http://127.0.0.1:' + device.port + '/untrusted' }).end();
    if (body && body.target.workspaceId !== 'project') return res.writeHead(404).end(secret);
    res.writeHead(body ? 202 : 200, { 'content-type': 'application/json', 'set-cookie': secret });
    res.end(JSON.stringify(req.url === '/bridge/delegations' && !body
      ? { workspaces: [{ id: 'project', label: 'Project' }, { id: 'docs', label: 'Docs' }] }
      : { requestId: 'task', sessionId: 'session', state: body ? 'accepted' : 'completed' }));
  }));
  device.port = await bridge(true);
  const second = { id: 'home-pc', label: 'Home PC', port: await bridge(false), keyFile: device.keyFile + '.pc' };
  writeFileSync(second.keyFile, key2, {mode: 0o600});
  set([device, second]);
  const base = 'http://127.0.0.1:' + await serve(t, localCodeServer(env));
  const call = (path, body, headers) => fetch(base + path, {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const target = { module: 'code', deviceId: device.id, workspaceId: 'project' };
  const task = { requestId: 'task', source: { module: 'chat', threadId: 'topic' }, target, instruction: 'Test' };
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { ok: true });
  assert.equal((await fetch(base + targets)).status, 403);
  assert.equal((await call(dispatch, task, { authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await call(dispatch, task, { origin: base })).status, 403);
  assert.equal((await call('/bridge/start', task)).status, 404);
  assert.equal((await call(dispatch, { ...task, target: { ...target, deviceId: 'missing' } })).status, 404);
  assert.equal((await call(dispatch, { ...task, instruction: 'x'.repeat(33000) })).status, 400);
  assert.deepEqual(await (await call(targets)).json(), { devices: [device, second].map(({id, label}) => ({id, label})) });
  assert.equal(calls.length, 0);
  assert.equal((await call(targets + '/' + second.id)).status, 502);
  assert.equal(calls[0].headers['x-dsh-bridge-key'], key2);
  assert.equal(calls.length, 1);
  assert.deepEqual(await (await call(targets + '/' + device.id)).json(),
    { workspaces: [{ id: 'project', label: 'Project' }, { id: 'docs', label: 'Docs' }] });
  const bad = await call(dispatch, { ...task, target: { ...target, workspaceId: 'unregistered' } });
  assert.equal(bad.status, 404);
  assert.deepEqual(await bad.json(), { error: 'device_dispatch_unavailable' });
  for (const source of [task.source, { module: 'ambient', assistantId: 'assistant' }]) {
    const posted = await call(dispatch, { ...task, source }, { 'x-dsh-bridge-key': 'forged', cookie: 'browser' });
    assert.equal(posted.status, 202);
    assert.equal(posted.headers.get('set-cookie'), null);
    assert.deepEqual(await posted.json(), { requestId: 'task', state: 'accepted', href: '#code/office-mac/session' });
    const { path, headers, body } = calls.at(-1);
    assert.equal(path, '/bridge/delegations');
    assert.deepEqual(body, { ...task, source });
    assert.equal(headers['x-dsh-bridge-key'], secret);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
  }
  const receipt = await call(dispatch + '/task?deviceId=' + device.id);
  assert.equal((await receipt.json()).state, 'completed');
  assert.equal(calls.at(-1).path, '/bridge/delegations?requestId=task');
});
