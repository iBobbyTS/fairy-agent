import test from 'node:test';
import assert from 'node:assert/strict';
import {createCodeClient, readConnectionMode, saveConnectionMode} from '../apps/web/src/direct-client.ts';
import {createActivityReader} from '../apps/web/src/activity.ts';

const direct = 'https://pc1.example.test';
const cloud = 'https://code.example.test';
const status = '/api/devices/pc1/status';
const ticket = '/api/direct/ticket';
const pc = {id: 'pc1', label: 'PC', state: 'connecting', lanOrigin: direct, ui: cloud + '/devices/pc1/'};
const mac = {id: 'mac1', label: 'Mac', state: 'ready', ui: cloud + '/devices/mac1/'};

function browser(t, overrides = {}, portal = 'https://portal.example.test', origin = direct) {
  const store = new Map();
  const localStorage = {getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value)};
  for (const [key, value] of Object.entries({location: new URL(portal), localStorage})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable: true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const calls = [];
  const routes = {
    [origin + '/direct/challenge']: {nonce: 'n'},
    [ticket]: {ticket: 't'},
    [origin + '/direct/session']: () => ({expiresAt: Date.now() + 900_000}),
    [origin + status]: {...pc, state: 'ready', ui: origin + '/devices/pc1/', lanOrigin: 'https://unexpected.test'},
    [status]: {...pc, state: 'ready'},
    '/api/devices/mac1/status': mac,
    ...overrides,
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url, options});
    const reply = routes[url];
    if (!reply) throw Error('Unexpected URL: ' + url);
    const result = typeof reply === 'function' ? await reply() : reply;
    return result instanceof Response ? result : Response.json(result);
  });
  return {calls, routes, urls: () => calls.map(call => call.url)};
}

test('LAN-only uses the Portal solely for a target-bound ticket and authenticates status, activity and start', async t => {
  const list = '/api/devices/pc1/activity/list';
  const events = '/api/devices/pc1/activity/events?sessionId=abc';
  const start = '/api/devices/pc1/start';
  const {calls, urls} = browser(t, {
    [direct + list]: {result: {ok: true, value: {items: [{sessionId: 'abc', running: true}]}}},
    [direct + events]: {result: {ok: true, value: {records: []}}},
    [direct + start]: {ok: true},
  });
  const client = createCodeClient([{...pc, ui: null}, mac], 'lan');
  const device = await client.status('pc1');
  assert.equal(device.route, 'lan');
  assert.equal(device.ui, direct + '/devices/pc1/');
  assert.equal(device.lanOrigin, direct);
  await createActivityReader(client.request).read(device, () => true);
  assert.equal(device.runningTasks, 1);
  await client.request(device, start, {method: 'POST', body: '{}'});
  assert.equal((await client.status('mac1')).state, 'not_configured');
  await assert.rejects(client.request({...mac, route: 'cloud'}, '/api/devices/mac1/start', {}));
  assert.deepEqual(urls(), [direct + '/direct/challenge', ticket, direct + '/direct/session', direct + status,
    direct + list, direct + events, direct + start]);
  assert.deepEqual(JSON.parse(calls[1].options.body), {target: 'code:pc1:lan', nonce: 'n'});
  assert.deepEqual(JSON.parse(calls[2].options.body), {ticket: 't'});
  assert.equal(calls.at(-1).options.method, 'POST');
  for (const {url, options} of calls) {
    assert.equal(options.credentials, url === ticket ? 'same-origin' : 'include');
    assert.equal(options.redirect, 'error');
  }
});

test('auto chooses a route per target; cloud-only never probes and direct-only never falls back', async t => {
  const {calls, urls} = browser(t, {[direct + '/direct/challenge']: () => { throw new TypeError('network'); }});
  const auto = createCodeClient([pc, mac], 'auto');
  assert.equal((await auto.status('pc1')).route, 'cloud');
  assert.equal((await auto.status('mac1')).route, 'cloud');
  assert.deepEqual(urls(), [direct + '/direct/challenge', status, '/api/devices/mac1/status']);
  calls.length = 0;
  const cloudOnly = createCodeClient([pc], 'cloud');
  assert.equal((await cloudOnly.status('pc1')).ui, pc.ui);
  assert.deepEqual(urls(), [status]);
  calls.length = 0;
  for (const mode of ['auto', 'lan']) {
    const client = createCodeClient([pc], mode);
    const value = await client.status('pc1', mode === 'auto' ? 'lan' : undefined);
    assert.equal(value.route, 'lan');
    assert.equal(value.ui, null);
  }
  assert.deepEqual(urls(), [direct + '/direct/challenge', direct + '/direct/challenge']);
});

test('LAN first, then VPN, then cloud, with independent tickets and pinned routes', async t => {
  const lan = 'https://lan.example.test';
  const both = {...pc, lanOrigin: lan, vpnOrigin: direct};
  const challenge = '/direct/challenge';
  const offline = () => { throw new TypeError('offline'); };
  const {calls, routes, urls} = browser(t, {[lan + challenge]: offline});
  const client = createCodeClient([both], 'auto');
  const vpn = await client.status('pc1');
  assert.equal(vpn.route, 'vpn');
  assert.deepEqual(urls().slice(0, 2), [lan + challenge, direct + challenge]);
  assert.equal(JSON.parse(calls[2].options.body).target, 'code:pc1:vpn');
  routes[lan + challenge] = {nonce: 'l'};
  routes[lan + '/direct/session'] = {expiresAt: Date.now() + 900_000};
  routes[lan + status] = {...pc, ui: lan + '/devices/pc1/', state: 'ready'};
  assert.equal((await client.status('pc1', 'vpn')).route, 'vpn');
  assert.equal((await client.status('pc1')).route, 'lan');
  assert.equal(JSON.parse(calls.filter(x => x.url === ticket).at(-1).options.body).target, 'code:pc1:lan');
  await client.request(vpn, status, {});
  assert.equal(urls().at(-1), direct + status);
  routes[lan + challenge] = routes[direct + challenge] = offline;
  calls.length = 0;
  assert.equal((await createCodeClient([both], 'auto').status('pc1')).route, 'cloud');
  assert.deepEqual(urls(), [lan + challenge, direct + challenge, status]);
  for (const mode of ['lan', 'vpn']) {
    calls.length = 0;
    saveConnectionMode(mode);
    assert.equal(readConnectionMode(), mode);
    assert.equal((await createCodeClient([both], mode).status('pc1')).ui, null);
    assert.deepEqual(urls(), [(mode === 'lan' ? lan : direct) + challenge]);
  }
  calls.length = 0;
  routes[lan + challenge] = new Response(null, {status:403});
  assert.equal((await createCodeClient([both], 'auto').status('pc1')).state, 'direct_error');
  assert.deepEqual(urls(), [lan + challenge]);
});

test('HTTP errors, invalid responses and network errors after the initial probe cannot downgrade to cloud', async t => {
  const {urls, routes} = browser(t);
  for (const [url, failure] of [
    [direct + '/direct/challenge', new Response(null, {status: 403})],
    [direct + '/direct/challenge', {nonce: ''}],
    [ticket, new Response(null, {status: 401})],
    [ticket, () => { throw new TypeError('network'); }],
    [direct + '/direct/session', {expiresAt: 0}],
    [direct + '/direct/session', () => { throw new TypeError('network'); }],
    [direct + status, {...pc, state: 'ready'}],
    [direct + status, () => { throw new TypeError('network'); }],
  ]) {
    const original = routes[url];
    routes[url] = failure;
    const value = await createCodeClient([pc], 'auto').status('pc1');
    assert.equal(value.state, 'direct_error', url);
    assert.equal(value.ui, null);
    routes[url] = original;
  }
  assert.ok(!urls().includes(status));
});

test('renewal is shared within the last minute and an expired cookie retries only once', async t => {
  const {urls, routes} = browser(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const client = createCodeClient([pc], 'auto');
  const device = await client.status('pc1');
  now += 839_999;
  await client.status('pc1');
  assert.equal(urls().filter(url => url === ticket).length, 1);
  now++;
  await Promise.all([client.status('pc1'), client.request(device, status, {})]);
  assert.equal(urls().filter(url => url === ticket).length, 2);
  const ready = routes[direct + status];
  let reads = 0;
  routes[direct + status] = () => ++reads === 1 ? new Response(null, {status: 401}) : ready;
  assert.equal((await client.status('pc1')).state, 'ready');
  assert.equal(reads, 2);
  routes[direct + status] = () => new Response(null, {status: 401});
  assert.equal((await client.status('pc1')).state, 'direct_error');
  assert.equal(urls().filter(url => url === ticket).length, 4);
  assert.ok(!urls().includes(status));
});

test('a dropped connection is re-probed on the next refresh without switching an open direct frame', async t => {
  const {urls, routes} = browser(t);
  const client = createCodeClient([pc], 'auto');
  assert.equal((await client.status('pc1')).route, 'lan');
  routes[direct + status] = routes[direct + '/direct/challenge'] = () => { throw new TypeError('network'); };
  assert.equal((await client.status('pc1', 'lan')).state, 'direct_error');
  assert.equal((await client.status('pc1', 'lan')).route, 'lan');
  assert.ok(!urls().includes(status));
  assert.equal((await client.status('pc1')).route, 'cloud');
  assert.deepEqual(urls().slice(-3), [direct + '/direct/challenge', direct + '/direct/challenge', status]);
});

test('a cancelled policy never turns a stale probe into a cloud request', async t => {
  const {urls} = browser(t, {[direct + '/direct/challenge']: async () => { throw new TypeError('network'); }});
  const client = createCodeClient([pc], 'auto');
  const pending = client.status('pc1');
  client.cancel();
  await pending;
  assert.deepEqual(urls(), [direct + '/direct/challenge']);
});

test('mode survives reloads; only same-host loopback development may use HTTP', async t => {
  const local = 'http://127.0.0.1:8791';
  const {calls} = browser(t, {}, 'http://127.0.0.1:8780', local);
  assert.equal(readConnectionMode(), 'auto');
  localStorage.setItem('fairy.code.connection', 'direct');
  assert.throws(readConnectionMode, /Select a connection mode/);
  assert.equal(localStorage.getItem('fairy.code.connection'), 'direct');
  assert.throws(() => createCodeClient([pc], 'direct'));
  saveConnectionMode('lan');
  assert.equal(readConnectionMode(), 'lan');
  const probe = lanOrigin => createCodeClient([{...pc, lanOrigin}], 'auto').status('pc1');
  for (const origin of ['http://pc1.example.test', 'http://localhost:8791', location.origin]) {
    assert.equal((await probe(origin)).state, 'direct_error');
  }
  assert.equal(calls.length, 0);
  assert.equal((await probe(local)).state, 'ready');
});
