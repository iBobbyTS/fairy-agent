import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAICodexReauthRequiredError } from 'dsh-codex';
import { codexMonitor, codexMonitorDefaults } from '../src/codex.mjs';
import { modelServer } from '../src/http.mjs';

const adminToken = 'fake-admin-' + 'a'.repeat(40);
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

function serverHarness({ checkCodex, watchCodex, providers, publish, retryMs, maxRetryMs } = {}) {
  const events = { publishes: [], errors: [], invalidations: 0 };
  let document = Symbol('initial');
  const { server, initialize } = modelServer({
    providers: {
      async current() { return { entries: [], unavailable: new Set() }; },
      async list() { return []; },
      async project() { return {}; },
      invalidate() { events.invalidations++; },
      updateCodex(next) {
        if (next === document) return false;
        document = next;
        return true;
      },
      ...providers,
    },
    assignments: { order: () => [] },
    searchState: { current: () => ({}) },
    publish: publish ?? (async () => { events.publishes.push(Date.now()); }),
    checkCodex,
    watchCodex,
    adminToken,
    panelPath: '/nonexistent-panel.js',
    reportError: () => { events.errors.push(Date.now()); },
    retryMs,
    maxRetryMs,
  });
  return { server, initialize, events };
}

function credentialService({ expires, access, usage }) {
  const credential = { type: 'oauth', access, refresh: 'private-refresh', accountId: 'account', expires };
  return {
    credential,
    service: {
      authStatus: async () => ({ authenticated: true, expiresAt: new Date(credential.expires) }),
      credentials: { read: async () => credential },
      usage: async () => usage(credential),
    },
  };
}

test('Codex monitor reports probe, refresh and expiry wake deadlines', async t => {
  t.mock.method(console, 'error', () => {});
  let clock = 10_000_000;
  let expires = clock + 3_600_000;
  let access = 'first-access';
  let probes = 0;
  let refreshed = 0;
  const { credential, service } = credentialService({ expires, access, usage: async () => { probes++; } });
  service.authStatus = async () => ({ authenticated: true, expiresAt: new Date(credential.expires) });
  const check = codexMonitor(service, {
    now: () => clock,
    refresh: async () => {
      refreshed++;
      credential.expires = clock + 3_600_000;
      credential.access = 'refreshed-access-' + refreshed;
    },
    probeMs: 30_000,
    authCheckMs: 10_000_000,
    refreshWindowMs: 120_000,
    retryBaseMs: 1_000,
    retryMaxMs: 60_000,
  });

  let result = await check();
  assert.equal(result.credential.access, 'first-access');
  assert.equal(probes, 1);
  assert.equal(refreshed, 0);
  assert.equal(check.nextCheckAt, clock + 30_000, 'the usage probe deadline is the next wake');

  clock += 29_999;
  await check();
  assert.equal(probes, 1, 'the probe deadline is not early');
  assert.equal(check.nextCheckAt, clock + 1);
  clock += 1;
  await check();
  assert.equal(probes, 2, 'the probe runs when its deadline arrives');
  assert.equal(check.nextCheckAt, clock + 30_000);

  credential.access = 'external-login-access';
  result = await check();
  assert.equal(result.credential.access, 'external-login-access');
  assert.equal(probes, 3, 'a changed access token is probed without waiting for its interval');

  // A far probe and safety check let the refresh window be the earliest deadline.
  const refreshClock = clock;
  const refreshService = credentialService({ expires: refreshClock + 50_000, access: 'near-expiry',
    usage: async () => {} });
  let refreshCalls = 0;
  const refreshCheck = codexMonitor(refreshService.service, {
    now: () => refreshClock,
    refresh: async () => { refreshCalls++; refreshService.credential.expires = refreshClock + 3_600_000; },
    probeMs: 10_000_000,
    authCheckMs: 10_000_000,
    refreshWindowMs: 120_000,
  });
  await refreshCheck();
  assert.equal(refreshCalls, 1);
  assert.equal(refreshCheck.nextCheckAt, refreshClock + 3_600_000);

  const nearClock = 20_000_000;
  const near = credentialService({ expires: nearClock + 120_000 + 50_000, access: 'refresh-me',
    usage: async () => {} });
  let dueRefresh = 0;
  const nearCheck = codexMonitor(near.service, {
    now: () => nearClock,
    refresh: async () => { dueRefresh++; },
    probeMs: 10_000_000,
    authCheckMs: 10_000_000,
    refreshWindowMs: 120_000,
  });
  await nearCheck();
  assert.equal(dueRefresh, 0);
  assert.equal(nearCheck.nextCheckAt, nearClock + 50_000, 'the refresh window wakes before expiry');
  // Check the expiry boundary with a refresh that fails and a retry later than expiry.
  const expiryClock = 30_000_000;
  const expiring = credentialService({ expires: expiryClock + 30_000, access: 'expiring',
    usage: async () => {} });
  const expiryCheck = codexMonitor(expiring.service, {
    now: () => expiryClock,
    refresh: async () => { throw new Error('temporarily unavailable'); },
    probeMs: 10_000_000,
    authCheckMs: 600_000,
    refreshWindowMs: 120_000,
    retryBaseMs: 1_000_000,
    retryMaxMs: 1_000_000,
  });
  assert.ok(await expiryCheck());
  assert.equal(expiryCheck.nextCheckAt, expiryClock + 30_000, 'expiry itself bounds a credential wake');
});

test('Codex monitor backs off after refresh and probe failures without revoking on transport errors', async t => {
  t.mock.method(console, 'error', () => {});
  {
    let clock = 5_000_000;
    const { credential, service } = credentialService({ expires: clock + 9_000_000, access: 'access',
      usage: async () => {} });
    let refreshCalls = 0;
    let refreshFails = true;
    const check = codexMonitor(service, {
      now: () => clock,
      refresh: async () => {
        refreshCalls++;
        if (refreshFails) throw new Error('refresh unavailable');
        credential.expires = clock + 9_000_000;
      },
      probeMs: 10_000_000,
      authCheckMs: 10_000_000,
      refreshWindowMs: 10_000_000,
      retryBaseMs: 1_000,
      retryMaxMs: 10_000,
    });
    let result = await check();
    assert.equal(result.credential.access, 'access');
    assert.equal(check.nextCheckAt, clock + 1_000, 'the first refresh retry waits retryBaseMs');
    clock += 1_000;
    await check();
    assert.equal(check.nextCheckAt, clock + 2_000, 'repeated refresh failures back off');
    clock += 2_000;
    await check();
    assert.equal(check.nextCheckAt, clock + 4_000);
    clock += 4_000;
    await check();
    assert.equal(check.nextCheckAt, clock + 8_000);
    clock += 8_000;
    await check();
    assert.equal(check.nextCheckAt, clock + 10_000, 'the backoff is bounded by retryMaxMs');
    assert.equal(refreshCalls, 5);
    refreshFails = false;
    clock += 10_000;
    await check();
    assert.equal(refreshCalls, 6);
    assert.equal(check.nextCheckAt, credential.expires, 'a successful refresh resets the retry schedule');

    let probeClock = 60_000_000;
    let probes = 0;
    let usageError = new Error('network unavailable');
    const probeService = credentialService({ expires: probeClock + 5_000_000, access: 'probe-access',
      usage: async () => { probes++; if (usageError) throw usageError; } });
    const probeCheck = codexMonitor(probeService.service, {
      now: () => probeClock,
      probeMs: 100_000,
      authCheckMs: 1_000_000,
      refreshWindowMs: 1_000_000,
      retryBaseMs: 1_000,
      retryMaxMs: 60_000,
    });
    result = await probeCheck();
    assert.equal(result.credential.access, 'probe-access', 'a transport failure does not revoke');
    assert.equal(probeCheck.nextCheckAt, probeClock + 1_000);
    probeClock += 1_000;
    await probeCheck();
    assert.equal(probeCheck.nextCheckAt, probeClock + 2_000, 'probe failures back off');
    probeClock += 2_000;
    usageError = new OpenAICodexReauthRequiredError();
    assert.equal(await probeCheck(), undefined, 'a reauth rejection removes the credential');
    assert.equal(probeCheck.nextCheckAt, probeClock + 100_000,
      'a definitive rejection waits for the normal probe interval');
    // A transiently missing credential document must not clear a previous rejection of the same
    // access token; transport errors after it must not republish that rejected token.
    probeService.service.credentials.read = async () => undefined;
    assert.equal(await probeCheck(), undefined);
    probeService.service.credentials.read = async () => probeService.credential;
    usageError = new Error('network unavailable');
    assert.equal(await probeCheck(), undefined, 'a rejected token stays revoked after a transport failure');
    assert.equal(probes, 4);
    usageError = undefined;
    probeService.credential.access = 'new-login-access';
    result = await probeCheck();
    assert.equal(result.credential.access, 'new-login-access', 'a new login is probed immediately');
    assert.equal(probes, 5);
    assert.equal(probeCheck.nextCheckAt, probeClock + 100_000);
  }
});

test('a signed-out Codex credential keeps the one-minute local authentication safety check', async () => {
  let clock = 1_000_000;
  const check = codexMonitor({
    authStatus: async () => ({ authenticated: false }),
    credentials: { read: async () => undefined },
    usage: async () => {},
  }, { now: () => clock });
  assert.equal(await check(), undefined);
  assert.equal(codexMonitorDefaults.authCheckMs, 60_000);
  assert.equal(check.nextCheckAt, clock + 60_000);
  clock += 60_000;
  assert.equal(await check(), undefined);
  assert.equal(check.nextCheckAt, clock + 60_000);
});

test('Codex monitor backs off with a bound when reading local credentials fails', async t => {
  const log = t.mock.method(console, 'error', () => {});
  let clock = 70_000_000;
  let readable = false;
  const check = codexMonitor({
    authStatus: async () => {
      if (!readable) throw new Error('credential document unreadable');
      return { authenticated: false };
    },
    credentials: { read: async () => undefined },
    usage: async () => {},
  }, { now: () => clock, retryBaseMs: 1_000, retryMaxMs: 4_000 });
  assert.equal(await check(), undefined);
  assert.equal(check.nextCheckAt, clock + 1_000);
  clock += 1_000;
  await check();
  assert.equal(check.nextCheckAt, clock + 2_000);
  clock += 2_000;
  await check();
  assert.equal(check.nextCheckAt, clock + 4_000);
  clock += 4_000;
  await check();
  assert.equal(check.nextCheckAt, clock + 4_000, 'local read failures stop growing at retryMaxMs');
  assert.equal(log.mock.callCount(), 4);
  for (const call of log.mock.calls) assert.deepEqual(call.arguments, ['Could not read Codex credentials.']);
  readable = true;
  clock += 4_000;
  await check();
  assert.equal(check.nextCheckAt, clock + 60_000, 'a readable signed-out state returns to the auth safety check');
});

test('the model server wakes Codex checks at their deadline, on change notifications, and stops on close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const calls = [];
  let wake;
  let unsubscribed = 0;
  function checkCodex() {
    calls.push(Date.now());
    checkCodex.nextCheckAt = Date.now() + 120_000;
    return Promise.resolve(undefined);
  }
  const h = serverHarness({
    checkCodex,
    watchCodex(listener) { wake = listener; return () => { unsubscribed++; }; },
  });
  await h.initialize();
  assert.deepEqual(calls, [1_000_000]);
  t.mock.timers.tick(119_999);
  await flush();
  assert.equal(calls.length, 1, 'the monitor does not wake before its computed deadline');
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, [1_000_000, 1_120_000]);
  wake();
  await flush();
  assert.deepEqual(calls, [1_000_000, 1_120_000, 1_120_000], 'a change notification wakes immediately');
  h.server.close();
  await flush();
  assert.equal(unsubscribed, 1);
  t.mock.timers.tick(10_000_000);
  await flush();
  assert.equal(calls.length, 3, 'closing removes the subscription and pending deadline');
});

test('a Codex deadline beyond the largest timeout is re-armed without waking early', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const calls = [];
  function checkCodex() {
    calls.push(Date.now());
    checkCodex.nextCheckAt = calls.length === 1 ? 1_000_000 + 2_147_483_647 + 1_000 : Date.now() + 60_000;
    return Promise.resolve(undefined);
  }
  const h = serverHarness({ checkCodex });
  await h.initialize();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(2_147_483_647);
  await flush();
  assert.equal(calls.length, 1, 'a clamped timer must not wake before its deadline');
  t.mock.timers.tick(999);
  await flush();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, [1_000_000, 2_148_484_647]);
  h.server.close();
  await flush();
});

test('overlapping Codex notifications during a check collapse into one follow-up check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 });
  const calls = [];
  const pending = [];
  let wake;
  let running = 0;
  let maxRunning = 0;
  function checkCodex() {
    calls.push(Date.now());
    running++;
    maxRunning = Math.max(maxRunning, running);
    checkCodex.nextCheckAt = Date.now() + 100_000;
    return new Promise(resolve => {
      pending.push(value => { running--; resolve(value); });
    });
  }
  const h = serverHarness({ checkCodex, watchCodex(listener) { wake = listener; return () => {}; } });
  const initialized = h.initialize();
  await flush();
  assert.equal(calls.length, 1);
  wake();
  wake();
  wake();
  assert.equal(calls.length, 1, 'notifications do not start overlapping checks');
  pending.shift()(undefined);
  await flush();
  assert.equal(calls.length, 2, 'the notifications coalesce into a single follow-up check');
  pending.shift()(undefined);
  await initialized;
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(maxRunning, 1);
  h.server.close();
  await flush();
});

test('catalogue recovery retries back off, cap, and stop after a complete publication', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  let unavailable = true;
  const published = [];
  const h = serverHarness({
    retryMs: 1_000,
    maxRetryMs: 3_000,
    providers: {
      async current() { return { entries: [], unavailable: new Set(unavailable ? ['alpha'] : []) }; },
    },
    publish: async () => { published.push(Date.now()); },
  });
  await h.initialize();
  assert.deepEqual(published, [2_000_000]);
  for (const [advance, expected] of [[999, 1], [1, 2], [1_999, 2], [1, 3], [2_999, 3], [1, 4], [3_000, 5]]) {
    t.mock.timers.tick(advance);
    await flush();
    assert.equal(published.length, expected);
  }
  assert.deepEqual(published, [2_000_000, 2_001_000, 2_003_000, 2_006_000, 2_009_000],
    'retries wait 1s, 2s, then the 3s cap while the provider stays unavailable');
  unavailable = false;
  t.mock.timers.tick(2_999);
  await flush();
  assert.equal(published.length, 5);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(published.at(-1), 2_012_000);
  assert.equal(published.length, 6, 'the recovered provider is republished on retry');
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(published.length, 6, 'a complete publication cancels the retry timer');
  h.server.close();
  await flush();
});

test('a failed publication retries with bounded backoff and stops once it succeeds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 });
  let broken = true;
  const calls = [];
  const h = serverHarness({
    retryMs: 1_000,
    maxRetryMs: 3_000,
    publish: async () => { calls.push(Date.now()); if (broken) throw new Error('temporarily unavailable'); },
  });
  await assert.rejects(h.initialize());
  assert.deepEqual(calls, [4_000_000]);
  assert.equal(h.events.errors.length, 0, 'the rejected settings request reports its own error');
  for (const [advance, expected] of [[999, 1], [1, 2], [1_999, 2], [1, 3], [2_999, 3], [1, 4]]) {
    t.mock.timers.tick(advance);
    await flush();
    assert.equal(calls.length, expected);
  }
  assert.deepEqual(calls, [4_000_000, 4_001_000, 4_003_000, 4_006_000]);
  assert.equal(h.events.errors.length, 3, 'each failed retry reports its failure');
  broken = false;
  t.mock.timers.tick(3_000);
  await flush();
  assert.deepEqual(calls, [4_000_000, 4_001_000, 4_003_000, 4_006_000, 4_009_000]);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls.length, 5, 'the pending retry was cancelled on success');
  h.server.close();
  await flush();
});
