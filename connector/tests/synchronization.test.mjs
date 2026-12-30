import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createConnector } from '../src/connector.mjs';
import { googleScopes } from '../src/google.mjs';
import { ProviderError } from '../src/graph.mjs';
import { createConnectorServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-02T12:00:00Z');
const tokens = { access_token: 'test', refresh_token: 'test-refresh' };
const delta = (link, value = []) => ({ value, '@odata.deltaLink': link });
const inbox = id => ({ id, receivedDateTime: new Date(start + 1000).toISOString() });

function fixture(t, path = ':memory:') {
  let time = start;
  const key = randomBytes(32).toString('base64');
  const store = openStore(path, key);
  const calls = [];
  const graph = {
    authorize: ({ state }) => state, exchange: async () => tokens, continuation: link => link,
    async request(_token, path) {
      if (path.startsWith('me?')) return { id: 'person', mail: 'person@example.test' };
      const kind = path.includes('calendar') ? 'calendar' : 'mail';
      calls.push(kind);
      return graph.page(kind, path);
    },
    page: kind => delta(kind, kind === 'mail' ? [inbox('outlook')] : []),
  };
  const google = {
    profile: async () => ({ sub: 'person', email: 'person@example.test', email_verified: true }),
    async api(provider, _token, path, params) {
      calls.push(path);
      return google.page(path, params);
    },
    page(path) {
      if (path === 'profile' || path === 'history') return { historyId: '23' };
      if (path === 'messages') return { messages: [{ id: 'gmail' }] };
      if (path === 'messages/gmail') return { id: 'gmail', internalDate: String(start + 2000), labelIds: ['INBOX'] };
      if (path === 'spaces') return {};
      throw new Error('Unexpected Google request');
    },
  };
  const now = () => time;
  const connector = createConnector({ store, now, graph, google });
  t.after(async () => {
    await connector.stop();
    if (store.db.isOpen) store.db.close();
  });
  return {
    store, key, connector, graph, google, calls, now, advance(ms) { time += ms; },
    outlook: id => connector.finishConnect({ state: connector.startConnect(id), code: 'read' }),
    link: provider => connector.googleAccounts.saveAuthorization(provider, { ...tokens, scope: googleScopes[provider].join(' ') }),
  };
}

// Drive only provider timers, observing actual allocated deadlines (including the no-timer case).
function clock(t, f) {
  const pending = new Set();
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const timer = { fn, due: f.now() + delay };
    pending.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => pending.delete(timer));
  return {
    delays: () => [...pending].map(timer => timer.due - f.now()).sort((a, b) => a - b),
    async tick(ms = 0) {
      f.advance(ms);
      for (const timer of [...pending]) {
        if (timer.due <= f.now() && pending.delete(timer)) timer.fn();
      }
      await setImmediate();
    },
  };
}

test('provider deadlines follow live permissions, independent source settings and disconnects', async t => {
  const f = fixture(t);
  const { delays, tick } = clock(t, f);
  const { connector, calls } = f;
  connector.startPolling();
  assert.deepEqual(delays(), []);
  const account = await f.outlook();
  assert.equal(account.pollIntervalMinutes, 1);
  assert.equal(account.calendarPollIntervalMinutes, 5);
  assert.deepEqual(delays(), [0]);
  await tick();
  assert.deepEqual(calls.splice(0), ['mail', 'calendar']);
  assert.deepEqual(delays(), [minute]);
  const gmail = await f.link('gmail');
  const chat = await f.link('google-chat');
  assert.equal(gmail.pollIntervalMinutes, 1);
  assert.equal(chat.pollIntervalMinutes, 1);
  assert.deepEqual(delays(), [0, minute]);
  await tick();
  assert.deepEqual(delays(), [0, minute]);
  await tick();
  await tick();
  assert.deepEqual(calls.splice(0).sort(), ['history', 'messages', 'messages/gmail', 'profile', 'spaces']);
  connector.patchAccount(chat.id, { consumer: 'ambient', permissions: { chatRead: false } });
  connector.patchAccount(gmail.id, { pollIntervalMinutes: 3 });
  assert.deepEqual(delays(), [minute, 3 * minute]);
  await tick(minute);
  assert.deepEqual(calls.splice(0), ['mail']);
  const patch = input => connector.patchAccount(account.id, input);
  assert.throws(() => patch({ calendarPollIntervalMinutes: 0 }), { status: 400 });
  assert.throws(() => patch({ calendarPollIntervalMinutes: 1.5 }), { status: 400 });
  assert.throws(() => patch({ pollIntervalMinutes: 1441 }), { status: 400 });
  assert.equal(patch({ pollIntervalMinutes: 10 }).calendarPollIntervalMinutes, 5);
  assert.deepEqual(delays(), [2 * minute, 4 * minute]);
  assert.equal(patch({ calendarPollIntervalMinutes: 2 }).pollIntervalMinutes, 10);
  assert.deepEqual(delays(), [minute, 2 * minute]);
  await tick(minute);
  assert.deepEqual(calls.splice(0), ['calendar']);
  patch({ consumer: 'ambient', permissions: { mailRead: false, calendarRead: false } });
  patch({ consumer: 'chat', permissions: { mailRead: true } });
  assert.deepEqual(delays(), [minute]);
  connector.disconnect(gmail.id);
  assert.deepEqual(delays(), []);
  patch({ consumer: 'ambient', permissions: { calendarRead: true } });
  connector.patchAccount(chat.id, { consumer: 'ambient', permissions: { chatRead: true } });
  assert.deepEqual(delays(), [0, 0]);
  await tick();
  assert.deepEqual(calls.splice(0).sort(), ['calendar', 'spaces']);
  connector.disconnect(chat.id);
  connector.disconnect(account.id);
  assert.deepEqual(delays(), []);
});

test('cyclic continuations are paced, and revocation removes both timers until reauthorization', async t => {
  const f = fixture(t);
  const { delays, tick } = clock(t, f);
  const { connector } = f;
  const { id } = await f.outlook();
  await f.link('gmail');
  connector.patchAccount(id, { consumer: 'ambient', permissions: { calendarRead: false } });
  f.graph.page = (_, path) => ({ value: [], '@odata.nextLink': path === 'next' ? 'other' : 'next' });
  connector.startPolling();
  for (let i = 0; i < 8; i++) await tick();
  assert.deepEqual(delays(), [1000, minute]);
  await tick(999);
  assert.equal(f.calls.filter(call => call === 'mail').length, 8);
  const revoke = async () => { throw new ProviderError(400, 'invalid_grant'); };
  f.graph.refresh = revoke;
  f.google.refresh = revoke;
  await tick(60 * minute);
  assert.ok(connector.listAccounts().every(account => account.status === 'reauthorize'));
  assert.deepEqual(delays(), []);
  await f.outlook(id);
  await f.link('gmail');
  assert.deepEqual(delays(), [0, 0]);
});

test('startup drains pages immediately and preserves independent provider Retry-After deadlines', async t => {
  const f = fixture(t);
  const { delays, tick } = clock(t, f);
  const { connector, calls } = f;
  const { id } = await f.outlook();
  const gmail = await f.link('gmail');
  f.graph.page = (kind, path) => {
    if (kind === 'calendar') throw new ProviderError(503, 'unavailable');
    if (path !== 'more') return { value: [], '@odata.nextLink': 'more' };
    throw new ProviderError(429, 'throttled', 7 * minute);
  };
  f.google.page = () => { throw new ProviderError(429, 'throttled', 4 * minute); };
  assert.deepEqual(delays(), []);
  connector.startPolling();
  await tick();
  assert.deepEqual(delays(), [0, 4 * minute]);
  await tick();
  assert.deepEqual(delays(), [4 * minute, 5 * minute]);
  assert.equal(calls.filter(call => call === 'mail').length, 2);
  calls.length = 0;
  connector.patchAccount(id, { pollIntervalMinutes: 2 });
  connector.patchAccount(gmail.id, { pollIntervalMinutes: 2 });
  await tick(4 * minute);
  assert.deepEqual(calls.splice(0), ['profile']);
  await tick(minute);
  assert.deepEqual(calls.splice(0), ['calendar']);
  await tick(2 * minute);
  assert.deepEqual(calls.splice(0), ['mail']);
  assert.deepEqual(delays(), [minute, 3 * minute]);
  await connector.stop();
  assert.deepEqual(delays(), []);
});

test('restoring Ambient read permissions respects provider backoff across restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'connector-backoff-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'accounts.sqlite');
  const f = fixture(t, path);
  const { delays, tick } = clock(t, f);
  const outlook = await f.outlook();
  const gmail = await f.link('gmail');
  const chat = await f.link('google-chat');
  const throttle = () => { throw new ProviderError(429, 'throttled', 7 * minute); };
  f.graph.page = f.google.page = throttle;
  f.connector.startPolling();
  await tick();
  const requests = ['calendar', 'mail', 'profile', 'spaces'];
  assert.deepEqual(f.calls.splice(0).sort(), requests);
  await tick(minute);
  for (const enabled of [false, true]) {
    f.connector.patchAccount(outlook.id, { consumer: 'ambient', permissions: { mailRead: enabled, calendarRead: enabled } });
    f.connector.patchAccount(gmail.id, { consumer: 'ambient', permissions: { mailRead: enabled } });
    f.connector.patchAccount(chat.id, { consumer: 'ambient', permissions: { chatRead: enabled } });
    assert.deepEqual(delays(), enabled ? [6 * minute, 6 * minute] : []);
  }
  await f.connector.stop();
  f.store.db.close();
  const store = openStore(path, f.key);
  const restarted = createConnector({ store, now: f.now, graph: f.graph, google: f.google });
  try {
    restarted.startPolling();
    await tick(6 * minute - 1);
    assert.deepEqual(f.calls, []);
    await tick(1);
    assert.deepEqual(f.calls.sort(), requests);
  } finally {
    await restarted.stop();
    store.db.close();
  }
});

test('in-flight refresh of the schedule cannot overlap or lose a reauthorization, and stop drains without another pass', async t => {
  const f = fixture(t);
  const { delays, tick } = clock(t, f);
  const { connector } = f;
  const { id } = await f.outlook();
  const gate = Promise.withResolvers();
  f.graph.page = () => gate.promise;
  connector.startPolling();
  await tick();
  const current = connector.poll();
  assert.equal(connector.poll(), current);
  connector.patchAccount(id, { consumer: 'ambient', permissions: { calendarRead: false } });
  await f.outlook(id);
  assert.deepEqual(delays(), []);
  gate.resolve(delta('mail', [inbox('stale')]));
  await current;
  assert.equal(connector.head(), 0);
  assert.deepEqual(delays(), [0]);
  const last = Promise.withResolvers();
  f.graph.page = () => last.promise;
  await tick();
  let stopped = false;
  const drained = connector.stop().then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  last.resolve({ value: [], '@odata.nextLink': 'more' });
  await drained;
  assert.deepEqual(delays(), []);
  assert.deepEqual(f.calls, ['mail', 'mail']);
});

test('startup rejects incomplete schemas without changing their contents or journal mode', t => {
  const directory = mkdtempSync(join(tmpdir(), 'connector-schema-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32).toString('base64');
  function reject(path) {
    const before = readFileSync(path);
    assert.throws(() => openStore(path, key), /CONNECTOR_DB_PATH/);
    assert.deepEqual(readFileSync(path), before);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(check.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    } finally { check.close(); }
  }

  const partial = join(directory, 'partial.sqlite');
  const db = new DatabaseSync(partial);
  db.exec(`CREATE TABLE accounts (id TEXT PRIMARY KEY, poll_minutes INTEGER NOT NULL);
    INSERT INTO accounts VALUES ('example', 17);`);
  db.close();
  reject(partial);
  const original = readFileSync(partial);
  const startup = spawnSync(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { CONNECTOR_DB_PATH: partial, CONNECTOR_ENCRYPTION_KEY: key }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /CONNECTOR_DB_PATH must name/);
  assert.deepEqual(readFileSync(partial), original);
  assert.deepEqual(readdirSync(directory), ['partial.sqlite']);

  for (const [name, sql] of [
    ['missing-consumer', 'ALTER TABLE oauth_attempts DROP COLUMN consumer'],
    ['missing-ledger', 'DROP TABLE draft_sends'],
    ['missing-index', 'DROP INDEX events_lookup'],
    ['missing-constraints', 'DROP TABLE actions; CREATE TABLE actions (id TEXT, account_id TEXT, fingerprint TEXT, state TEXT, result TEXT)'],
  ]) {
    const path = join(directory, name + '.sqlite');
    const store = openStore(path, key);
    store.db.exec('PRAGMA journal_mode = DELETE; ' + sql);
    store.db.close();
    reject(path);
  }
});

test('new accounts persist independent permissions, intervals, events and checkpoints across restarts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'connector-intervals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'accounts.sqlite');
  const f = fixture(t, path);
  const { id } = await f.outlook();
  const gmail = await f.link('gmail');
  f.connector.patchAccount(id, { pollIntervalMinutes: 13, calendarPollIntervalMinutes: 7 });
  f.connector.patchAccount(id, { consumer: 'chat', permissions: { mailRead: true } });
  f.connector.patchAccount(id, { consumer: 'ambient', permissions: { mailSend: true } });
  f.connector.patchAccount(gmail.id, { pollIntervalMinutes: 19 });
  await f.connector.poll();
  await f.connector.googleAccounts.poll();
  const page = f.connector.eventsAfter(0);
  const schedule = db => db.prepare('SELECT * FROM source_sync ORDER BY kind').all();
  const baseline = schedule(f.store.db);
  f.store.db.close();
  const saved = openStore(path, f.key);
  try {
    const connector = createConnector({ store: saved, now: f.now, graph: f.graph, google: f.google });
    const [outlook, google] = connector.listAccounts();
    assert.equal(outlook.provider, 'outlook');
    assert.equal(outlook.pollIntervalMinutes, 13);
    assert.equal(outlook.calendarPollIntervalMinutes, 7);
    assert.equal(outlook.permissions.mailSend, true);
    assert.equal(outlook.chatPermissions.mailRead, true);
    assert.equal(outlook.chatPermissions.mailSend, false);
    assert.equal(google.pollIntervalMinutes, 19);
    assert.deepEqual(connector.eventsAfter(0), page);
    assert.deepEqual(schedule(saved.db), baseline);
    connector.patchAccount(id, { calendarPollIntervalMinutes: 2 });
  } finally { saved.db.close(); }
  const reopened = openStore(path, f.key);
  t.after(() => reopened.db.close());
  const connector = createConnector({ store: reopened, now: f.now, graph: f.graph, google: f.google });
  const { delays } = clock(t, f);
  connector.startPolling();
  assert.deepEqual(delays(), [2 * minute, 19 * minute]);
  assert.equal(connector.listAccounts()[0].pollIntervalMinutes, 13);
  await connector.stop();
});

async function httpFixture(t) {
  const f = fixture(t);
  const token = 'x'.repeat(32);
  const chatToken = 'y'.repeat(32);
  const server = createConnectorServer({ connector: f.connector, token, chatToken });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin + '/internal/v1/events';
  const get = (query, auth = token, signal) => fetch(url + query, { headers: { authorization: 'Bearer ' + auth }, signal });
  const waits = t.mock.method(f.connector, 'waitForEvents');
  async function subscribe(after) {
    const request = once(server, 'request');
    const controller = new AbortController();
    const page = get(`?after=${after}&wait=25`, token, controller.signal).then(res => res.json());
    const [, response] = await request; // The real handler registered its waiter before this listener ran.
    assert.equal(response.writableEnded, false);
    const signal = waits.mock.calls.at(-1).arguments[2];
    assert.equal(getEventListeners(signal, 'abort').length, 1);
    return { controller, page, response, signal };
  }
  const api = (path, options) => fetch(origin + '/api/connectors/' + path, { redirect: 'manual',
    headers: { authorization: 'Bearer ' + token }, ...options });
  return { ...f, get, subscribe, api, chatToken };
}

test('an HTTP callback wakes an idle Connector and delivers without manual polling', { timeout: 4000 }, async t => {
  const { connector, api, subscribe } = await httpFixture(t);
  connector.startPolling();
  const waiting = await subscribe(0);
  const state = connector.startConnect();
  const callback = await api(`outlook/callback?state=${state}&code=read`);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), '/#connectors/microsoft');
  assert.equal((await waiting.page).events[0].resourceId, 'outlook');
  const { accounts: [account] } = await (await api('accounts')).json();
  assert.equal(account.calendarPollIntervalMinutes, 5);
  const response = await api(`accounts/${account.id}`, { method: 'PATCH',
    body: JSON.stringify({ calendarPollIntervalMinutes: 9 }) });
  const { account: updated } = await response.json();
  assert.equal(updated.calendarPollIntervalMinutes, 9);
  assert.equal(updated.pollIntervalMinutes, 1);
});

test('HTTP long poll wakes every eligible reader only after a durable insert, preserving cursors and auth', { timeout: 8000 }, async t => {
  const f = await httpFixture(t);
  const { connector, get, subscribe } = f;
  const { id } = await f.outlook();
  await f.link('gmail');
  assert.equal((await get('?wait=25', f.chatToken)).status, 401);
  assert.equal((await get('?after=-1&wait=25')).status, 400);
  assert.equal((await get('?wait=26')).status, 400);
  assert.equal((await get('?wait=bad')).status, 400);
  assert.deepEqual(await (await get('')).json(), { events: [], cursor: 0 });
  const first = await subscribe(0);
  const second = await subscribe(0);
  const later = await subscribe(1);
  f.store.db.exec(`CREATE TEMP TRIGGER fail_page BEFORE UPDATE ON source_sync
    WHEN NEW.kind = 'mail' AND NEW.error IS NULL BEGIN SELECT RAISE(ABORT, 'rollback fixture'); END`);
  await connector.poll();
  assert.equal(connector.head(), 0);
  assert.equal(first.response.writableEnded, false);
  f.store.db.exec('DROP TRIGGER fail_page');
  f.advance(minute);
  await connector.poll();
  const page = await first.page;
  assert.deepEqual(await second.page, page);
  assert.equal(page.cursor, 1);
  assert.equal(page.events[0].resourceId, 'outlook');
  assert.deepEqual(await (await get('?wait=25&after=0')).json(), page);
  assert.equal(getEventListeners(first.signal, 'abort').length, 0);
  assert.equal(later.response.writableEnded, false);
  f.advance(minute);
  await connector.poll(); // Duplicate: sequence gaps are not new events.
  assert.equal(later.response.writableEnded, false);
  connector.patchAccount(id, { consumer: 'ambient', permissions: { mailRead: false } });
  assert.deepEqual(await (await get('?wait=25')).json(), { events: [], cursor: 1 });
  await connector.googleAccounts.poll();
  assert.equal(connector.eventsAfter(1).events[0]?.resourceId, 'gmail');
  const googlePage = await later.page;
  assert.equal(googlePage.events[0].resourceId, 'gmail');
  assert.deepEqual(googlePage, await (await get('?after=1')).json());
});

test('HTTP wait timeout, client abort, resume and shutdown release outstanding readers', { timeout: 8000 }, async t => {
  const { connector, get, subscribe, outlook } = await httpFixture(t);
  const started = performance.now();
  assert.deepEqual(await (await get('?wait=1')).json(), { events: [], cursor: 0 });
  assert.ok(performance.now() - started >= 900);
  const lost = await subscribe(0);
  const closed = once(lost.response, 'close');
  lost.controller.abort();
  await assert.rejects(lost.page, { name: 'AbortError' });
  await closed;
  assert.equal(lost.signal.aborted, true);
  assert.equal(getEventListeners(lost.signal, 'abort').length, 0);
  await outlook();
  await connector.poll();
  const replay = await (await get('?after=0&wait=25')).json();
  assert.equal(replay.events[0].resourceId, 'outlook');
  const pending = await subscribe(replay.cursor);
  await connector.stop();
  assert.deepEqual(await pending.page, { events: [], cursor: replay.cursor });
  assert.equal(getEventListeners(pending.signal, 'abort').length, 0);
});
