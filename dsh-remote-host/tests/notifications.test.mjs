import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { installNotifications } from '../integrations/dsh/plugin/notifications.js';
import { timers } from './plugin-timers.mjs';

test('incomplete persisted notifications are not silently rewritten', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'notification-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.json');
  const previous = JSON.stringify([{id:'old', kind:'completed', sessionId:'s', time:Date.now()}]);
  await writeFile(file, previous);
  const listeners = new Map();
  const { flush } = installNotifications({
    agents: new Map(), on(name, fn) { listeners.set(name, fn); }, effect(fn) { fn(); },
  }, file);
  listeners.get('session/event')({id:'s',header:{cwd:dir}}, {
    type:'turn/end',seq:1,data:{reason:{kind:'completed'}},
  });
  await flush();
  assert.equal(await readFile(file,'utf8'),previous);
});

test('view reports renew a single nearest expiry and stop suppressing completions at expiry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'notification-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.json'), views = join(dir, 'views.json');
  const wakes = timers(t), listeners = new Map(), disposers = [];
  let route, now = 100_000;
  t.mock.method(Date, 'now', () => now);
  await writeFile(views, JSON.stringify({ stale: now }));
  const { flush } = installNotifications({
    agents: new Map(),
    webServer: { register(value) { route = value; } },
    on(name, fn) { listeners.set(name, fn); },
    effect(fn) { disposers.push(fn()); },
  }, file, views);
  const read = async path => JSON.parse(await readFile(path, 'utf8'));
  const report = async (client, sessionId) => {
    const req = Object.assign(Readable.from([JSON.stringify({ client, sessionId })]), {
      method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost', 'content-type': 'application/json' },
    });
    await route.handler(req, { writeHead(status) { assert.equal(status, 200); }, end() {} });
    await flush();
  };
  const complete = (id, seq) => listeners.get('session/event')({ id, header: { cwd: dir } }, {
    type: 'turn/end', seq, data: { reason: { kind: 'completed' } },
  });
  await flush();
  assert.deepEqual(await read(views), {});
  assert.deepEqual(wakes.delays, []);
  await report('desktop', 'a');
  now += 5_000;
  await report('mobile', 'b');
  assert.deepEqual(wakes.delays, [25_000]);
  now += 5_000;
  await report('desktop', 'a');
  complete('b', 1);
  now += 25_000;
  wakes.fire(25_000);
  complete('b', 2);
  complete('a', 3);
  await flush();
  assert.deepEqual(await read(views), { a: 110_000 });
  assert.deepEqual((await read(file)).map(e => e.id), ['b:end:2']);
  now += 5_000;
  wakes.fire(5_000);
  await flush();
  assert.deepEqual(await read(views), {});
  assert.deepEqual(wakes.delays, []);
  await report('desktop', 'a');
  await report('desktop', null);
  assert.deepEqual(wakes.delays, []);
  await report('desktop', 'a');
  assert.deepEqual(wakes.delays, [30_000]);
  for (const dispose of disposers.reverse()) await dispose?.();
  assert.deepEqual(wakes.delays, []);
});

test('client renews only a visible session and resumes after page restoration', async t => {
  const wakes = timers(t), reports = [], disposers = [];
  let plugin, refresh, current;
  const window = Object.assign(new EventTarget(), {
    __ModuleLoader__: { load(module) { plugin = module.factory(); } },
    matchMedia: () => ({ matches: false }),
  });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const source = await readFile(new URL('../integrations/dsh/plugin/client.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    window, document, setTimeout, clearTimeout, setInterval, clearInterval,
    async fetch(_, { body }) { reports.push(JSON.parse(body).sessionId); },
  });
  plugin.apply({
    sessions: { list: { getSnapshot: () => ({ current }), subscribe(fn) { refresh = fn; } } },
    effect(fn) { disposers.push(fn()); },
  });
  await nextTurn();
  assert.deepEqual(wakes.delays, []);
  current = 'main';
  refresh();
  await nextTurn();
  wakes.fire(10_000);
  await nextTurn();
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  await nextTurn();
  assert.deepEqual(wakes.delays, []);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await nextTurn();
  window.dispatchEvent(new Event('pagehide'));
  refresh();
  await nextTurn();
  assert.deepEqual(wakes.delays, []);
  window.dispatchEvent(new Event('pageshow'));
  await nextTurn();
  assert.deepEqual(reports, [null, 'main', 'main', null, 'main', null, 'main']);
  assert.deepEqual(wakes.delays, [10_000]);
  for (const dispose of disposers.reverse()) dispose();
  assert.deepEqual(wakes.delays, []);
});
