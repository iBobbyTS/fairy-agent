import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseSearchPolicy, searchProviders, selectSearch } from '../dist/host/search-providers.mjs';

const hour = 3_600_000;
const policy = () => ({ order: ['codex', 'deepseek'], cooldownMs: hour, providers: {
  codex: { available: true, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null },
} });

test('selection honors order, availability and the later local or projected deadline at each step', () => {
  const current = policy();
  assert.equal(selectSearch(current, {}, 1), 'codex');
  current.order.reverse();
  assert.equal(selectSearch(current, {}, 1), 'deepseek');
  current.providers.deepseek.available = false;
  assert.equal(selectSearch(current, {}, 1), 'codex');
  current.providers.codex.unavailableUntil = 100;
  assert.equal(selectSearch(current, { codex: 50 }, 99), undefined);
  assert.equal(selectSearch(current, { codex: 200 }, 100), undefined);
  assert.equal(selectSearch(current, { codex: 200 }, 200), 'codex');
  current.order = [];
  assert.equal(selectSearch(current, {}, 200), undefined);
});

test('the optional search policy accepts a valid value and fails closed otherwise', () => {
  const current = policy();
  assert.deepEqual(parseSearchPolicy(current), current);
  assert.equal(parseSearchPolicy(undefined), undefined);
  assert.equal(parseSearchPolicy(null), undefined);
  assert.equal(parseSearchPolicy([]), undefined);
  assert.equal(parseSearchPolicy({ ...current, cooldownMs: 1000 }), undefined);
  assert.equal(parseSearchPolicy({ ...current, order: ['codex', 'codex'] }), undefined);
  assert.equal(parseSearchPolicy({ ...current, order: ['unknown'] }), undefined);
  assert.equal(parseSearchPolicy({ ...current, providers: { codex: current.providers.codex } }), undefined);
  assert.equal(parseSearchPolicy({ ...current, providers: { ...current.providers, codex: { available: 'yes', unavailableUntil: null } } }), undefined);
  assert.equal(parseSearchPolicy({ ...current, providers: { ...current.providers, codex: { available: true, unavailableUntil: -1 } } }), undefined);
  assert.equal(parseSearchPolicy({ ...current, providers: { ...current.providers, codex: { available: true, unavailableUntil: 1.5 } } }), undefined);
});

test('an offline mark survives restart, retries unchanged, and a later shared deadline still wins', async t => {
  const home = await mkdtemp(join(tmpdir(), 'chat-search-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'chat-search-providers.json');
  let time = 100, online = false;
  const calls = [];
  const options = {
    url: 'http://model-management:8782', token: 'test-token', now: () => time,
    async request(url, init) {
      calls.push({ url: String(url), ...init });
      if (!online) throw new Error('offline');
      return new Response(null, { status: 204 });
    },
  };
  const current = policy();
  const first = searchProviders(home, options);
  assert.equal(first.failed('codex', current), 'deepseek');
  await first.retry();
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { codex: 100 + hour });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  online = true;
  const restarted = searchProviders(home, options);
  assert.equal(restarted.select(current), 'deepseek');
  await restarted.retry();
  await restarted.retry();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://model-management:8782/v1/search-providers/unavailable');
  assert.equal(calls[1].headers.Authorization, 'Bearer test-token');
  assert.equal(calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].body), { provider: 'codex', until: 100 + hour });
  time += 50;
  assert.equal(restarted.failed('codex', current), 'deepseek');
  await restarted.retry();
  assert.equal(JSON.parse(calls.at(-1).body).until, 150 + hour);
  time = 100 + hour;
  assert.equal(restarted.select(current), 'deepseek');
  current.providers.codex.unavailableUntil = 200 + hour;
  time = 150 + hour;
  assert.equal(restarted.select(current), 'deepseek');
  time += 50;
  assert.equal(restarted.select(current), 'codex');
  assert.equal(calls.length, 3);
});
