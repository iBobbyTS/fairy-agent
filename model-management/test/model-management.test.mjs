import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { codexAccount } from '../src/credentials.mjs';
import { assignmentRevision, openAssignments } from '../src/assignments.mjs';
import { modelServer } from '../src/http.mjs';
import { createModelProviders } from '../src/providers.mjs';
import { projectionWriter } from '../src/projections.mjs';
import { codexMonitor, ReauthorizationRequired } from '../src/codex.mjs';
import { openSearchState } from '../src/search.mjs';

const app = fileURLToPath(new URL('..', import.meta.url));
const fixtures = fileURLToPath(new URL('fetch-fixture.mjs', import.meta.url));
const adminToken = 'fake-admin-' + 'a'.repeat(40);
const keys = {
  OPENCODE_GO_API_KEY: 'fake-opencode-go',
  DEEPSEEK_API_KEY: 'fake-deepseek-official',
};
const serviceToken = 'fake-service-' + 's'.repeat(40);
const replacement = 'rotated-opencode-key';
const secrets = [...Object.values(keys), adminToken, serviceToken, replacement];
const empty = { models: [], defaultModel: null };
const selection = id => ({ models: [id], defaultModel: id });

function update(store, catalog, assignments, search) {
  store.update(catalog, assignments, search, assignmentRevision(store.current(catalog)));
}

function fixtureSources(lists, failing) {
  return Object.fromEntries(Object.keys(lists).map(provider => [provider, {
    models() {
      if (failing.has(provider)) throw new Error('the catalogue is temporarily unavailable');
      return lists[provider].map(id => ({ id, name: id.toUpperCase(), contextWindow: 32_768 }));
    },
  }]));
}

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function launch(env) {
  const child = spawn(process.execPath, ['src/main.mjs'], { cwd: app, env });
  let logs = '';
  for (const stream of [child.stderr, child.stdout]) {
    stream.on('data', chunk => { logs += chunk.toString(); });
  }
  const stopped = once(child, 'exit');
  return {
    child,
    logs: () => logs,
    stop: async () => {
      if (child.exitCode === null) child.kill('SIGTERM');
      await stopped;
    },
  };
}

test('invalid assignments stop startup before credentials or projections are written', async t => {
  const home = await mkdtemp(join(tmpdir(), 'fairy-invalid-settings-'));
  const path = join(home, 'model-assignments.json');
  const before = JSON.stringify({ chat: selection('previous'), ambient: empty });
  await writeFile(path, before);
  const run = await launch({ ...keys, FAIRY_HOME: home, MODEL_BIND: '127.0.0.1', MODEL_PORT: '0',
    MODEL_ADMIN_TOKEN: adminToken, MODEL_CHAT_OUTPUT_DIR: home, MODEL_AMBIENT_OUTPUT_DIR: home,
    MODEL_MEMORY_OUTPUT_DIR: home, NODE_OPTIONS: '--import=' + fixtures });
  t.after(async () => { await run.stop(); await rm(home, { recursive: true, force: true }); });
  const [code] = await once(run.child, 'exit', { signal: AbortSignal.timeout(5000) });
  assert.equal(code, 1);
  assert.match(run.logs(), /startup failed/);
  assert.equal(await readFile(path, 'utf8'), before);
  for (const name of ['.credentials.yaml', 'models.json']) await assert.rejects(stat(join(home, name)), { code: 'ENOENT' });
});

test('native Fairy manager authenticates writes, distributes scoped files, and restores state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-management-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chat = join(root, 'chat');
  const ambient = join(root, 'ambient');
  const memory = join(root, 'memory');
  const home = join(root, 'private');
  const panelPath = join(root, 'panel.js');
  await Promise.all([mkdir(chat), mkdir(ambient), mkdir(memory), mkdir(home),
    writeFile(panelPath, 'export function mountModelSettings() {}')]);
  const port = await availablePort();
  const env = {
    ...process.env, FAIRY_HOME: home,
    MODEL_BIND: '127.0.0.1', MODEL_PORT: String(port), MODEL_ADMIN_TOKEN: adminToken,
    MODEL_CHAT_OUTPUT_DIR: chat, MODEL_AMBIENT_OUTPUT_DIR: ambient, MODEL_PANEL: panelPath,
    MODEL_DEFAULT_PROVIDER: 'opencode-go', MODEL_DEFAULT_MODEL: 'deepseek-v4.1-flash',
    MODEL_SERVICE_TOKEN: serviceToken, MODEL_MEMORY_OUTPUT_DIR: memory, MODEL_DEFAULT_MEMORY_MODEL: '',
    NODE_OPTIONS: '--import=' + fixtures,
  };
  let run = await launch({ ...env, ...keys });
  t.after(() => run.stop());
  async function request(path, { method = 'GET', token = adminToken, body, status = 200 } = {}) {
    const headers = token ? { authorization: 'Bearer ' + token } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const output = await response.text();
    for (const secret of secrets) assert.equal(output.includes(secret), false, 'API response exposed a key');
    assert.equal(response.status, status, output);
    return { headers: response.headers, output };
  }

  async function waitForLaunch() {
    for (let tries = 0; tries < 100; tries++) {
      if (run.child.exitCode !== null) break;
      try {
        await request('/health', { token: null });
        await Promise.all([readFile(join(chat, 'models.json')), readFile(join(ambient, 'models.json'))]);
        return;
      } catch {
        await delay(50);
      }
    }
    assert.fail('Service did not publish its projection. ' + run.logs());
  }

  await waitForLaunch();
  async function projection(directory) {
    const path = join(directory, 'models.json');
    assert.equal((await stat(path)).mode & 0o777, directory === memory ? 0o640 : 0o600);
    return JSON.parse(await readFile(path, 'utf8'));
  }

  await request('/v1/settings', { token: null, status: 403 });
  await request('/v1/providers', { method: 'POST', body: {}, status: 404 });
  await request('/internal/v1/runtime', { status: 404 });
  await request('/panel.js', { token: null, status: 403 });
  const bundle = await request('/panel.js');
  assert.match(bundle.headers.get('content-type'), /text\/javascript/);
  assert.match(bundle.output, /mountModelSettings/);
  assert.equal((await request('/panel.js', { method: 'HEAD' })).output, '');

  const settings = async () => JSON.parse((await request('/v1/settings')).output);
  const configured = await settings();
  assert.ok(configured.providers.some(({ id }) => id === 'openai-codex'));
  for (const item of configured.providers) assert.deepEqual(Object.keys(item).sort(), ['id', 'name']);
  assert.ok(!configured.catalog.some(({ provider }) => provider === 'openai-codex'));
  assert.deepEqual(configured.assignments.memory, empty);
  assert.deepEqual(configured.searchProviders, { order: ['codex', 'deepseek'], items: [
    { id: 'deepseek', name: 'DeepSeek Search', available: true, unavailableUntil: null },
  ] });
  const deepseek = configured.catalog.find(({ provider }) => provider === 'deepseek-official');
  assert.ok(deepseek, run.logs());
  const seededChat = await projection(chat);
  assert.equal(seededChat.catalog.defaultModel, 'deepseek-v4.1-flash');
  assert.deepEqual(seededChat.providers['opencode-go'].profile.models.map(({ id }) => id),
    ['deepseek-v4.1-flash', 'deepseek-v4-pro']);
  assert.equal(seededChat.providers['opencode-go'].apiKey, keys.OPENCODE_GO_API_KEY);
  const official = { credentialRef: 'DEEPSEEK_API_KEY', apiKey: keys.DEEPSEEK_API_KEY };
  assert.deepEqual(seededChat.search, { order: ['codex', 'deepseek'], cooldownMs: 3_600_000, providers: {
    codex: { available: false, unavailableUntil: null }, deepseek: { available: true, unavailableUntil: null },
  } });
  assert.deepEqual(seededChat.providers['deepseek-official'], official);
  const seededAmbient = await projection(ambient);
  assert.deepEqual(seededAmbient.providers, { 'deepseek-official': official });
  assert.deepEqual(seededAmbient.search, seededChat.search);
  assert.deepEqual(await projection(memory), { revision: '', url: '', model: '', apiKey: '' });
  for (const dir of [chat, ambient, memory]) await assert.rejects(stat(join(dir, 'codex-auth.json')), { code: 'ENOENT' });

  const go = seededChat.catalog.defaultModel;
  const assignments = { chat: selection(deepseek.id), ambient: selection(go),
    memory: { ...selection(go), reasoningEffort: 'low' } };
  const order = ['deepseek', 'codex'];
  const patch = async (assignments, order, status = 200) => request('/v1/settings', { method: 'PATCH', status,
    body: { assignments, assignmentRevision: (await settings()).assignmentRevision, searchProviders: { order } } });
  assert.match((await patch(assignments, ['unknown'], 400)).output, /Keep known search providers in the order/);
  assert.match((await patch({ ...assignments, memory: selection('fake') }, order, 400)).output, /Choose an available model for Memory/);
  await patch({ ...assignments, memory: { models: [go], defaultModel: null } }, order, 400);
  await patch({ ...assignments, chat: empty }, order, 400);
  const goModel = configured.catalog.find(entry => entry.id === go);
  assert.equal(goModel.memorySupported, true);
  assert.equal(goModel.contextWindow, 1_000_000);
  assert.deepEqual(goModel.inputModalities, ['text', 'image']);
  assert.equal(deepseek.id, 'deepseek-official:deepseek-flash');
  assert.ok(deepseek.efforts.some(({ id, name }) => id === 'high' && name === 'High'));
  assert.equal(deepseek.contextWindow, 1_048_576);
  assert.equal(goModel.memoryDefaultEffort, 'high');
  assert.ok(goModel.efforts.some(({ id }) => id === 'low'));
  await patch({ ...assignments, memory: { ...selection(go), reasoningEffort: 'xhigh' } }, order, 400);
  await patch({ ...assignments, memory: selection(deepseek.id) }, ['deepseek']);
  const first = await projection(memory);
  assert.deepEqual(first, { revision: first.revision, url: 'https://api.deepseek.com/v1/chat/completions',
    modelId: deepseek.id, model: deepseek.model, contextWindow: deepseek.contextWindow, apiKey: keys.DEEPSEEK_API_KEY, reasoningEffort: 'high' });
  const saved = JSON.parse((await patch(assignments, [...order, 'deepseek'])).output);
  assert.deepEqual(saved.assignments, assignments);
  assert.deepEqual(saved.searchProviders.order, order);
  const finalMemory = await projection(memory);
  assert.notEqual(finalMemory.revision, first.revision);
  assert.deepEqual(finalMemory, { revision: finalMemory.revision, url: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
    modelId: go, model: go, contextWindow: goModel.contextWindow, apiKey: keys.OPENCODE_GO_API_KEY, reasoningEffort: 'low' });

  const mark = (token, until, status = 200, provider = 'deepseek') => request('/v1/search-providers/unavailable', {
    token, status, method: 'POST', body: { provider, until },
  });
  const until = Date.now() + 3_600_000;
  await mark(null, until, 401);
  await mark(adminToken, until, 401);
  await mark(serviceToken, until, 400, 'invalid');
  await mark(serviceToken, 'later', 400);
  await mark(serviceToken, until - 120_000);
  await mark(serviceToken, until);
  const { search } = JSON.parse((await mark(serviceToken, until - 60_000)).output);
  assert.equal(search.providers.deepseek.unavailableUntil, until);
  assert.deepEqual(search.order, order);
  const finalChat = await projection(chat);
  const finalAmbient = await projection(ambient);
  assert.deepEqual(finalChat.search, search);
  assert.deepEqual(finalAmbient.search, search);
  assert.deepEqual(finalChat.providers, { 'deepseek-official': official });
  assert.deepEqual(finalAmbient.providers['deepseek-official'], official);
  assert.equal(finalAmbient.providers['opencode-go'].apiKey, keys.OPENCODE_GO_API_KEY);
  assert.deepEqual(await projection(memory), finalMemory);
  const disabled = JSON.parse((await request('/v1/settings', { method: 'PATCH',
    body: { searchProviders: { order: [] } } })).output);
  assert.deepEqual(disabled.assignments, assignments);
  assert.deepEqual(disabled.searchProviders.order, []);
  assert.deepEqual(disabled.searchProviders.items.map(item => item.id), ['deepseek']);
  assert.deepEqual((await projection(chat)).search.order, []);
  assert.deepEqual((await projection(ambient)).search.order, []);
  assert.deepEqual(await projection(memory), finalMemory);
  await request('/v1/settings', { method: 'PATCH', body: { searchProviders: { order } } });
  assert.equal((await stat(join(home, 'search-provider-state.json'))).mode & 0o777, 0o600);
  for (const secret of secrets) assert.equal(run.logs().includes(secret), false, 'logs exposed a key');
  await run.stop();
  run = await launch({ ...env, OPENCODE_GO_API_KEY: '', DEEPSEEK_API_KEY: '', MODEL_SERVICE_TOKEN: '' });
  await waitForLaunch();
  await mark(serviceToken, until, 503);
  const persisted = await settings();
  assert.deepEqual(persisted.assignments, assignments);
  assert.deepEqual(persisted.searchProviders.order, order);
  assert.equal(persisted.searchProviders.items[0].unavailableUntil, until);
  assert.deepEqual(await projection(chat), finalChat);
  assert.deepEqual(await projection(ambient), finalAmbient);
  assert.deepEqual(await projection(memory), finalMemory);
  await run.stop();
  run = await launch({ ...env, OPENCODE_GO_API_KEY: replacement, DEEPSEEK_API_KEY: '' });
  await waitForLaunch();
  assert.equal((await projection(memory)).apiKey, replacement);
  for (const secret of secrets) assert.equal(run.logs().includes(secret), false, 'logs exposed a key');
});

async function settingsFixture(t, beforePublish) {
  const root = await mkdtemp(join(tmpdir(), 'fairy-search-order-'));
  const directories = { chat: join(root, 'chat'), ambient: join(root, 'ambient'), memory: join(root, 'memory') };
  await Promise.all(Object.values(directories).map(dir => mkdir(dir)));
  const path = join(root, 'model-assignments.json');
  const failing = new Set();
  const sources = fixtureSources({ alpha: ['one'], 'deepseek-official': ['two'] }, failing);
  sources['deepseek-official'].credentialRef = 'DEEPSEEK_API_KEY';
  const providers = createModelProviders(keys, sources);
  const assignments = openAssignments(path, { provider: 'alpha' });
  const publish = projectionWriter({ providers, assignments, directories });
  let initialized = false;
  const { server, initialize } = modelServer({ providers, assignments, adminToken, serviceToken,
    searchState: openSearchState(join(root, 'search.json')), reportError() {},
    publish: async (...args) => {
      if (initialized) await beforePublish();
      await publish(...args);
      initialized = true;
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await initialize();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function settings(body, status = 200, token = adminToken, type = 'application/json') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/settings`, {
      signal: AbortSignal.timeout(5000),
      method: body ? 'PATCH' : 'GET', headers: { 'content-type': type,
        ...(token && { authorization: 'Bearer ' + token }) }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const projection = async name => JSON.parse(await readFile(join(directories[name], 'models.json'), 'utf8'));
  const order = (...order) => ({ searchProviders: { order } });
  return { path, failing, providers, settings, projection, order, server };
}

test('assignment edits require a revision and all three surfaces before saving or publishing', async t => {
  let publications = 0;
  const { path, settings, order } = await settingsFixture(t, () => { publications++; });
  const { assignments, assignmentRevision } = await settings();
  const edit = { assignments, assignmentRevision, ...order() };
  for (const invalid of [{ assignments }, { assignments, ...order() }, { ...edit, assignmentRevision: null },
    { ...edit, assignmentRevision: '' }, { ...edit, assignmentRevision: 1 }, { ...edit, memory: empty },
    { ...edit, searchProviders: { order: [], items: [] } }, { ...edit, assignments: { ...assignments, extra: empty } },
    ...Object.keys(assignments).map(key => ({ ...edit, assignments: { ...assignments, [key]: undefined } })),
  ]) await settings(invalid, 400);
  assert.equal(publications, 0);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  const saved = await settings({ ...edit, assignments: { ...assignments, ambient: assignments.chat } });
  const before = await readFile(path, 'utf8');
  await settings(edit, 409);
  await settings({ assignments }, 400);
  assert.equal(publications, 1);
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await settings(), saved);
});

test('saved settings remain pending for concurrent readers until publication completes', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { path, settings, projection, order, server } = await settingsFixture(t, async () => {
    entered.resolve();
    await release.promise;
  });
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/health`, { signal: AbortSignal.timeout(5000) });
    await response.body.cancel();
    return response.status;
  };
  await settings(order('unknown'), 400);
  await settings(order('go'), 400);
  await settings(order('go', 'other'), 400);
  const original = await settings();
  assert.equal(original.applied, true);
  assert.equal(await health(), 200);

  const saving = settings(order('deepseek'));
  try {
    await Promise.race([entered.promise, saving]);
    assert.deepEqual(openAssignments(path, {}).order(), ['deepseek']);
    const pending = await settings();
    assert.deepEqual(pending.searchProviders.order, ['deepseek']);
    assert.equal(pending.applied, false);
    assert.equal(await health(), 503);
    for (const app of ['chat', 'ambient']) {
      assert.deepEqual((await projection(app)).search.order, original.searchProviders.order);
    }
  } finally {
    release.resolve();
    await saving;
  }
  assert.equal((await settings()).applied, true);
  assert.equal(await health(), 200);
  for (const app of ['chat', 'ambient']) assert.deepEqual((await projection(app)).search.order, ['deepseek']);
});

test('search order and access edits preserve or revoke Memory through a catalogue outage', async t => {
  let broken = false;
  const { path, failing, providers, settings, projection, order } = await settingsFixture(t, () => {
    if (broken) throw Error('publication failed');
  });
  const stale = await settings();
  const latest = { chat: selection('deepseek-official:two'), ambient: selection('alpha:one'), memory: selection('deepseek-official:two') };
  const saved = await settings({ assignments: latest, assignmentRevision: stale.assignmentRevision });
  assert.equal(typeof saved.assignmentRevision, 'string');
  assert.notEqual(saved.assignmentRevision, stale.assignmentRevision);
  const memory = await projection('memory');
  assert.match(memory.revision, /\S/);
  assert.deepEqual(memory, { revision: memory.revision, url: 'https://api.deepseek.com/v1/chat/completions',
    modelId: latest.memory.defaultModel, model: 'two', contextWindow: 32_768, apiKey: keys.DEEPSEEK_API_KEY });
  await settings({ assignments: stale.assignments, assignmentRevision: stale.assignmentRevision, ...order() }, 409);
  failing.add('deepseek-official');
  providers.invalidate();
  await settings(order(), 403, null);
  await settings(order(), 403, serviceToken);
  for (const invalid of [{}, { searchProviders: {} }, { searchProviders: { order: null } }, order('unknown'),
    { searchProviders: { order: [], items: [] } }, { ...order(), assignments: null }, { ...order(), assignments: {} },
    { ...order(), memory: empty }, { ...order(), retryPublish: true }, { ...order(), assignments: latest },
    { ...order(), assignments: { ...latest, memory: empty } },
    { ...order(), assignments: { ...stale.assignments, memory: selection('alpha:one') } },
  ]) await settings(Object.hasOwn(invalid, 'assignments') ? { ...invalid, assignmentRevision: saved.assignmentRevision } : invalid, 400);
  assert.deepEqual((await settings()).searchProviders.order, saved.searchProviders.order);
  const subset = await settings(order('codex', 'codex'));
  assert.deepEqual(subset.searchProviders.order, ['codex']);
  assert.deepEqual(subset.assignments, latest);
  assert.equal(subset.assignmentRevision, saved.assignmentRevision);
  assert.deepEqual(subset.catalog.map(item => item.id), ['alpha:one']);
  assert.deepEqual((await projection('chat')).search.order, ['codex']);
  assert.deepEqual(await projection('memory'), memory);
  broken = true;
  await settings(order(), 500);
  const pending = await settings();
  assert.equal(pending.applied, false);
  assert.deepEqual(pending.searchProviders.order, []);
  assert.deepEqual((await projection('ambient')).search.order, ['codex']);
  broken = false;
  const retried = await settings({ retryPublish: true });
  assert.equal(retried.applied, true);
  assert.deepEqual(retried.assignments, latest);
  for (const app of ['chat', 'ambient']) {
    const { catalog, search } = await projection(app);
    assert.deepEqual(search.order, []);
    assert.equal(catalog.defaultModel, latest[app].defaultModel);
  }
  assert.deepEqual(await projection('memory'), memory);
  const reopened = openAssignments(path, {});
  assert.deepEqual(reopened.order(), []);
  assert.deepEqual(reopened.current([]), latest);
  const edited = { ...latest, chat: selection('alpha:one'), ambient: empty };
  await settings({ assignments: edited }, 415, adminToken, 'application/jsonp');
  const changed = await settings({ assignments: edited, assignmentRevision: saved.assignmentRevision },
    200, adminToken, 'Application/JSON ; charset=UTF-8');
  assert.deepEqual(changed.assignments, edited);
  assert.deepEqual(await projection('memory'), memory);
  assert.deepEqual(openAssignments(path, {}).current([]), edited);
  await settings({ assignments: latest, assignmentRevision: saved.assignmentRevision }, 409);
  const revoked = await settings({ assignments: { ...edited, memory: empty }, assignmentRevision: changed.assignmentRevision });
  assert.deepEqual(await projection('memory'), { revision: '', url: '', model: '', apiKey: '' });
  await settings({ assignments: edited, assignmentRevision: revoked.assignmentRevision }, 400);
  failing.clear();
  providers.invalidate();
  const recovered = await settings({ assignments: stale.assignments, assignmentRevision: revoked.assignmentRevision });
  assert.deepEqual(recovered.assignments, stale.assignments);
  assert.deepEqual(recovered.searchProviders.order, []);
});

test('first order save requires a complete catalogue; incomplete files are rejected unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-search-defaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'model-assignments.json');
  const initial = { provider: 'deepseek-official', memoryModel: 'deepseek-official:flash' };
  const catalog = [{ id: initial.memoryModel, provider: initial.provider, model: 'flash', contextWindow: 32_768 }];
  const expected = selection(catalog[0].id);
  const assignments = { chat: expected, ambient: empty, memory: expected };
  const settings = openAssignments(path, initial);
  assert.throws(() => settings.updateOrder({ entries: [], unavailable: new Set([initial.provider]) }, []), /before the first save/);
  assert.throws(() => settings.update(catalog, assignments), /assignmentRevision/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  settings.updateOrder({ entries: catalog, unavailable: new Set() }, []);
  const complete = { ...assignments, search: { order: [] } };
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), complete);
  const reopened = openAssignments(path, initial);
  assert.deepEqual(reopened.order(), []);
  assert.deepEqual(reopened.current([]), assignments);
  for (const invalid of [{ chat: expected, ambient: empty }, ...Object.keys(complete).map(key => ({ ...complete, [key]: undefined })),
    { ...complete, search: {} }, { ...complete, search: { order: null } }, { ...complete, memory: null },
    { ...complete, chat: { ...expected, extra: 1 } }, { ...complete, extra: 1 }]) {
    const before = JSON.stringify(invalid);
    await writeFile(path, before);
    assert.throws(() => openAssignments(path, initial));
    assert.equal(await readFile(path, 'utf8'), before);
    await assert.rejects(stat(path + '.new'), { code: 'ENOENT' });
  }
});

test('Memory uses only exact catalogue IDs and rejects unsupported protocols', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-protocols-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'model-assignments.json');
  const choices = { chat: selection('go'), ambient: selection('codex') };
  const catalog = [
    { id: 'codex', provider: 'openai-codex', model: 'deepseek-v4.1-flash', contextWindow: 32_768 },
    { id: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', contextWindow: 65_536 },
    { id: 'other', provider: 'unknown', model: 'test', contextWindow: 32_768 },
    { id: 'custom', provider: 'custom', model: 'chat' },
  ];
  const piProfiles = { custom: { api: 'openai-completions', baseURL: 'https://example.invalid/v1/' } };
  const assignments = openAssignments(path, { memoryModel: 'go', piProfiles });
  assert.deepEqual(assignments.current(catalog).memory, selection('go'));
  assert.deepEqual(assignments.order(), ['codex', 'deepseek']);
  assert.equal(assignments.memoryUrl(catalog[3]), 'https://example.invalid/v1/chat/completions');
  assert.deepEqual(openAssignments(path, { memoryModel: 'deepseek-v4.1-flash' }).current(catalog).memory, empty);
  assert.deepEqual(openAssignments(path, {}).current(catalog).memory, empty);
  assert.throws(() => update(assignments, catalog, { ...choices, memory: selection('other') }), /Choose an available model for Memory/);
  update(assignments, catalog, { ...choices, memory: selection('codex') });
  assert.deepEqual(assignments.current(catalog).memory, selection('codex'));
  update(assignments, catalog, { ...choices, memory: empty }, { order: ['deepseek'] });
  const saved = openAssignments(path, { memoryModel: 'go' });
  assert.deepEqual(saved.current(catalog), { ...choices, memory: empty });
  assert.deepEqual(saved.order(), ['deepseek']);
});

test('expired marks drop out on read and cannot displace a newer deadline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'search-provider-state.json');
  await writeFile(path, JSON.stringify({ codex: 1 }));
  const state = openSearchState(path);
  const read = () => state.current(['codex'], { codex: true }).providers.codex.unavailableUntil;
  assert.equal(read(), null);
  const until = Date.now() + 600_000;
  assert.equal(state.mark({ provider: 'codex', until }), true);
  assert.equal(state.mark({ provider: 'codex', until }), false);
  assert.equal(state.mark({ provider: 'codex', until: 1 }), false);
  assert.equal(read(), until);
});

test('Codex rotates access on all assigned surfaces, never exports refresh, and revokes on reauth', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-codex-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = { chat: join(root, 'chat'), ambient: join(root, 'ambient'), memory: join(root, 'memory') };
  await Promise.all(Object.values(directories).map(dir => mkdir(dir)));
  const sources = fixtureSources({ 'openai-codex': ['gpt-6.3-astra'] }, new Set());
  sources['openai-codex'].models = () => [{ id: 'gpt-6.3-astra', contextWindow: 192_000, levels: ['medium', 'high'] }];
  const providers = createModelProviders({}, sources);
  const assignments = openAssignments(join(root, 'model-assignments.json'), { provider: 'openai-codex' });
  const publish = projectionWriter({ providers, assignments, directories });
  const state = openSearchState(join(root, 'search-provider-state.json'));
  const credential = { type: 'oauth', access: 'temporary-access', expires: Date.now() + 3600_000,
    refresh: 'never-distribute', accountId: 'fake-account', email: 'not-distributed@example.invalid', idToken: 'fake-id' };
  let authenticated = true;
  let probes = 0;
  let refreshed = 0;
  const account = { read: async () => authenticated ? credential : undefined };
  let probeError = new Error('network unavailable');
  const check = codexMonitor(account, {
    async probe() { probes++; throw probeError; },
    async refresh(current) {
      assert.equal(current, credential);
      refreshed++;
      credential.expires = Date.now() + 3600_000;
      credential.access = 'rotated-access';
    },
  });
  const sync = async () => {
    providers.updateCodex(await check());
    const snapshot = await providers.current();
    const search = state.current(assignments.order(), snapshot);
    await publish(snapshot.entries, { ...snapshot, search });
    return JSON.parse(await readFile(join(directories.chat, 'models.json'), 'utf8'));
  };
  const first = await sync();
  assert.equal(first.search.providers.codex.available, true);
  assert.deepEqual(first.providers, { 'openai-codex': {} });
  assert.equal(first.catalog.defaultModel, 'openai-codex:gpt-6.3-astra');
  // A pre-upgrade projection with unchanged contents must still acquire the new mode.
  const memoryPath = join(directories.memory, 'models.json');
  const memory = async () => JSON.parse(await readFile(memoryPath, 'utf8'));
  const initial = await memory();
  assert.deepEqual(initial, { revision: initial.revision, provider: 'openai-codex', model: 'gpt-6.3-astra', contextWindow: 192_000,
    reasoningEffort: 'high', credential: { type: 'oauth', access: credential.access, expires: credential.expires,
      accountId: credential.accountId } });
  await chmod(memoryPath, 0o600);
  assert.deepEqual(await sync(), first);
  assert.equal((await stat(memoryPath)).mode & 0o777, 0o640);
  assert.equal(probes, 1);
  assert.equal(refreshed, 0);
  credential.expires = Date.now() + 19 * 60_000;
  const rotated = await sync();
  assert.notEqual(first.revision, rotated.revision);
  const next = await memory();
  assert.notEqual(initial.revision, next.revision);
  assert.equal(next.credential.access, credential.access);
  assert.equal(refreshed, 1);
  assert.equal(JSON.stringify(rotated).includes(credential.access), false);
  const auth = dir => join(dir, 'codex-auth.json');
  for (const dir of [directories.chat, directories.ambient]) {
    assert.equal((await stat(auth(dir))).mode & 0o777, 0o600);
    const raw = await readFile(auth(dir), 'utf8');
    assert.deepEqual(JSON.parse(raw), { version: 1, credential: { type: 'oauth', access: credential.access,
      accountId: credential.accountId, expires: credential.expires } });
    assert.doesNotMatch(raw, /never-distribute|fake-id|not-distributed/);
  }
  await assert.rejects(stat(auth(directories.memory)), { code: 'ENOENT' });
  credential.access = 'revoked';
  probeError = new ReauthorizationRequired();
  const revoked = await sync();
  assert.deepEqual(revoked.catalog.models, []);
  assert.equal(revoked.search.providers.codex.available, false);
  assert.deepEqual(await memory(), { revision: '', url: '', model: '', apiKey: '' });
  for (const dir of [directories.chat, directories.ambient]) await assert.rejects(stat(auth(dir)), { code: 'ENOENT' });
  authenticated = false;
  assert.deepEqual(await sync(), revoked);
});

test('Memory never reuses a stale subscription or mixes credentials when namesake providers switch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-memory-credential-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = { chat: join(root, 'chat'), ambient: join(root, 'ambient'), memory: join(root, 'memory') };
  await Promise.all(Object.values(directories).map(dir => mkdir(dir)));
  const model = 'gpt-6.3-astra';
  const subscription = { id: 'openai-codex:' + model, provider: 'openai-codex', model, contextWindow: 100_000,
    efforts: [{ id: 'high' }, { id: 'low' }] };
  const other = { id: 'deepseek-official:' + model, provider: 'deepseek-official', model, contextWindow: 32_768 };
  const catalog = [other, subscription];
  const assignments = openAssignments(join(root, 'assignments.json'), {});
  const select = memory => update(assignments, catalog, { chat: selection(other.id), ambient: empty, memory });
  const providers = { project: async () => ({ [other.provider]: { apiKey: keys.DEEPSEEK_API_KEY } }) };
  const publish = projectionWriter({ providers, assignments, directories });
  const read = async () => JSON.parse(await readFile(join(directories.memory, 'models.json'), 'utf8'));
  const credential = { type: 'oauth', access: 'temporary', expires: Date.now() + 60_000, accountId: 'account' };
  const codex = { version: 1, credential };
  const cleared = { revision: '', url: '', model: '', apiKey: '' };
  const memory = { models: [subscription.id, other.id], defaultModel: subscription.id };
  select(memory);
  await publish(catalog, { codex });
  const initial = await read();
  assert.deepEqual(initial, { revision: initial.revision, provider: subscription.provider, model,
    contextWindow: subscription.contextWindow, reasoningEffort: 'high', credential });
  select({ ...memory, reasoningEffort: 'low' });
  await publish(catalog, { codex });
  const changed = await read();
  assert.notEqual(changed.revision, initial.revision);
  assert.equal(changed.reasoningEffort, 'low');
  const unavailable = new Set([subscription.provider]);
  const offline = [other];
  const edited = { ...assignments.current(offline), ambient: selection(other.id) };
  update(assignments, offline, edited);
  assert.throws(() => update(assignments, offline, { chat: edited.chat, ambient: empty }), /Memory/);
  assert.deepEqual(assignments.current(offline).memory, { ...memory, reasoningEffort: 'low' });
  for (const invalid of [memory, { ...memory, reasoningEffort: 'high' },
    { ...edited.memory, models: [...memory.models, 'unknown'] }]) {
    assert.throws(() => update(assignments, offline, { ...edited, memory: invalid }), /Memory/);
  }
  await publish([other], { unavailable, codex: { credential: { ...credential, access: 'rotated' } } });
  const retained = await read();
  assert.equal(retained.credential.access, 'rotated');
  assert.equal(retained.contextWindow, subscription.contextWindow);
  await publish([other], { unavailable });
  assert.deepEqual(await read(), cleared);
  for (const override of [{ expires: Date.now() - 1 }, { accountId: '' }, { access: '' }, { type: 'apikey' }]) {
    await publish(catalog, { codex: { credential: { ...credential, ...override } } });
    assert.deepEqual(await read(), cleared);
  }
  await publish([other], { codex });
  assert.deepEqual(await read(), cleared);
  update(assignments, offline, { ...edited, memory: { ...memory, defaultModel: other.id } });
  assert.throws(() => update(assignments, offline, edited), /Memory/);
  select(selection(other.id));
  await publish(catalog, { codex });
  const api = await read();
  assert.deepEqual(api, { revision: api.revision, url: 'https://api.deepseek.com/v1/chat/completions',
    modelId: other.id, model, contextWindow: other.contextWindow, apiKey: keys.DEEPSEEK_API_KEY });
  select(empty);
  await publish(catalog, { codex });
  assert.deepEqual(await read(), cleared);
});

test('Memory follows the resolved window and never borrows it across identical completions endpoints', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-memory-window-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = { chat: join(root, 'chat'), ambient: join(root, 'ambient'), memory: join(root, 'memory') };
  await Promise.all(Object.values(directories).map(dir => mkdir(dir)));
  const profile = { api: 'openai-completions', baseURL: 'https://example.invalid/v1' };
  const assignments = openAssignments(join(root, 'assignments.json'), { piProfiles: { alpha: profile, beta: profile } });
  const failing = new Set();
  const sources = fixtureSources({ alpha: ['chat'], beta: ['chat'] }, failing);
  const windows = { alpha: 8192, beta: 16_384 };
  for (const [provider, source] of Object.entries(sources)) {
    source.models = () => failing.has(provider) ? Promise.reject(new Error('unavailable')) :
      [{ id: 'chat', contextWindow: windows[provider] }];
  }
  const providers = createModelProviders({}, sources);
  const publish = projectionWriter({ providers, assignments, directories });
  const { entries } = await providers.current();
  const select = id => update(assignments, entries, { chat: selection('alpha:chat'), ambient: empty, memory: selection(id) });
  const sync = async () => {
    providers.invalidate();
    const snapshot = await providers.current();
    await publish(snapshot.entries, snapshot);
    return JSON.parse(await readFile(join(directories.memory, 'models.json'), 'utf8'));
  };
  select('alpha:chat');
  const first = await sync();
  assert.equal(first.contextWindow, 8192);
  windows.alpha = 12_288;
  const resized = await sync();
  assert.notEqual(resized.revision, first.revision);
  assert.deepEqual(resized, { ...first, contextWindow: 12_288, revision: resized.revision });
  select('beta:chat');
  failing.add('beta');
  const cleared = { revision: '', url: '', model: '', apiKey: '' };
  assert.deepEqual(await sync(), cleared);
  failing.clear();
  const switched = await sync();
  assert.equal(switched.modelId, 'beta:chat');
  assert.equal(switched.contextWindow, 16_384);
  delete windows.beta;
  assert.deepEqual(await sync(), cleared);
});

test('a failed refresh logs no credential and drops an expired access token', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const credential = { access: 'temporary-access', refresh: 'private-refresh', expires: Date.now() + 60_000, accountId: 'fake' };
  const check = codexMonitor({ read: async () => credential }, {
    refresh: async () => { throw new Error(credential.refresh); }, probe: async () => {},
  });
  assert.equal((await check()).credential.access, credential.access);
  credential.expires = Date.now() - 1;
  assert.equal(await check(), undefined);
  assert.equal(log.mock.callCount(), 2);
  for (const call of log.mock.calls) assert.deepEqual(call.arguments, ['Could not refresh Codex credentials.']);
});

test('an unavailable provider keeps its published models while another provider is edited', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-catalog-'));
  const chat = join(root, 'chat');
  const ambient = join(root, 'ambient');
  const memory = join(root, 'memory');
  await Promise.all([mkdir(chat), mkdir(ambient), mkdir(memory)]);
  const lists = { alpha: ['one', 'two'], beta: ['one'] };
  const failing = new Set();
  const providers = createModelProviders({}, fixtureSources(lists, failing));
  const assignments = openAssignments(join(root, 'assignments.json'), { provider: 'alpha', model: 'one' });
  const published = [];
  const publish = projectionWriter({ providers, assignments, directories: { chat, ambient, memory } });
  const failures = [];
  const retryMs = 80;
  const { server, initialize } = modelServer({ searchState: openSearchState(join(root, 'search.json')),
    providers,
    assignments,
    publish: async (...args) => { published.push(Date.now()); await publish(...args); },
    adminToken,
    panelPath: join(root, 'panel.js'),
    reportError: () => { failures.push(Date.now()); },
    retryMs,
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await initialize();
  const port = await availablePort();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  async function request(path, { method = 'GET', body } = {}) {
    const headers = { authorization: 'Bearer ' + adminToken };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const output = await response.text();
    assert.equal(response.status, 200, output);
    return JSON.parse(output);
  }
  const read = async directory => JSON.parse(await readFile(join(directory, 'models.json'), 'utf8'));
  const ids = catalog => (Array.isArray(catalog) ? catalog : catalog.models).map(({ id }) => id);

  const save = async assignments => request('/v1/settings', { method: 'PATCH',
    body: { assignments, assignmentRevision: (await request('/v1/settings')).assignmentRevision } });
  const selection = {
    memory: empty,
    chat: { models: ['alpha:one', 'alpha:two', 'beta:one'], defaultModel: 'alpha:one' },
    ambient: { models: ['beta:one'], defaultModel: 'beta:one' },
  };
  const saved = await save(selection);
  assert.deepEqual(ids(saved.catalog), ['alpha:one', 'alpha:two', 'beta:one']);
  const healthyChat = await read(chat);
  const healthyAmbient = await read(ambient);
  assert.deepEqual(ids(healthyChat.catalog), ['alpha:one', 'alpha:two', 'beta:one']);
  assert.deepEqual(ids(healthyAmbient.catalog), ['beta:one']);
  assert.deepEqual(Object.keys(healthyChat.providers), ['alpha', 'beta']);

  failing.add('alpha');
  providers.invalidate();
  const before = published.length;
  const savedWhileFailing = await save(selection);
  assert.deepEqual(ids(savedWhileFailing.catalog), ['beta:one'], 'the live catalogue reports the outage');
  assert.equal(published.length, before + 1);
  assert.deepEqual(await read(chat), healthyChat, 'an unrelated save must not publish away Alpha models');
  assert.deepEqual(await read(ambient), healthyAmbient);

  failing.delete('alpha');
  for (let tries = 0; tries < 120 && published.length === before + 1; tries++) await delay(25);
  assert.equal(published.length, before + 2, 'the service retried the catalogue on its own');
  assert.deepEqual(await read(chat), healthyChat, 'recovery needs no further save');
  assert.deepEqual(await read(ambient), healthyAmbient);

  lists.alpha = ['one'];
  providers.invalidate();
  const afterRemoval = await save(selection);
  assert.deepEqual(ids(afterRemoval.catalog), ['alpha:one', 'beta:one']);
  assert.deepEqual(ids((await read(chat)).catalog), ['alpha:one', 'beta:one'],
    'a reachable provider that drops a model still removes it');

  // A provider that is still reachable keeps publishing during another provider's outage.
  failing.add('alpha');
  providers.invalidate();
  lists.beta = ['one', 'two'];
  const withBeta = {
    memory: empty,
    chat: { models: ['alpha:one', 'beta:one', 'beta:two'], defaultModel: 'alpha:one' },
    ambient: { models: ['beta:one', 'beta:two'], defaultModel: 'beta:one' },
  };
  const republished = await save(withBeta);
  assert.deepEqual(ids(republished.catalog), ['beta:one', 'beta:two']);
  const whileFailing = await read(chat);
  assert.deepEqual(ids(whileFailing.catalog), ['alpha:one', 'beta:one', 'beta:two'],
    'the retained provider and the edited one are published together');
  assert.deepEqual(Object.keys(whileFailing.providers), ['alpha', 'beta']);
  assert.deepEqual(ids((await read(ambient)).catalog), ['beta:one', 'beta:two']);

  // Dropping an unavailable provider from the assignment also drops its credentials.
  const withoutAlpha = {
    memory: empty,
    chat: { models: ['beta:one', 'beta:two'], defaultModel: 'beta:one' },
    ambient: { models: ['beta:one', 'beta:two'], defaultModel: 'beta:one' },
  };
  await save(withoutAlpha);
  const dropped = await read(chat);
  assert.deepEqual(ids(dropped.catalog), ['beta:one', 'beta:two']);
  assert.deepEqual(Object.keys(dropped.providers), ['beta'],
    'an unavailable provider that is no longer selected receives no profile');
  assert.deepEqual(failures, []);
});

test('the automatic Chat assignment survives an unavailable initial provider', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-default-'));
  const chat = join(root, 'chat');
  const ambient = join(root, 'ambient');
  const memory = join(root, 'memory');
  await Promise.all([mkdir(chat), mkdir(ambient), mkdir(memory)]);
  const failing = new Set();
  const lists = { alpha: ['one', 'two'], beta: ['one'] };
  const sources = fixtureSources(lists, failing);
  const providers = createModelProviders({}, sources);
  const assignments = openAssignments(join(root, 'assignments.json'), { provider: 'alpha', model: 'one' });
  const publish = projectionWriter({ providers, assignments, directories: { chat, ambient, memory } });
  t.after(() => rm(root, { recursive: true, force: true }));
  const read = async directory => JSON.parse(await readFile(join(directory, 'models.json'), 'utf8'));
  const ids = catalog => catalog.models.map(({ id }) => id);

  const initial = await providers.current();
  await publish(initial.entries, { unavailable: initial.unavailable });
  assert.deepEqual(ids((await read(chat)).catalog), ['alpha:one', 'alpha:two']);

  failing.add('alpha');
  providers.invalidate();
  const outage = await providers.current();
  assert.deepEqual(outage.entries.map(({ provider }) => provider), ['beta']);
  await publish(outage.entries, { unavailable: outage.unavailable });
  const during = await read(chat);
  assert.deepEqual(ids(during.catalog), ['alpha:one', 'alpha:two'],
    'the automatic assignment keeps the last published directory');
  assert.deepEqual(Object.keys(during.providers), ['alpha']);

  // Metadata resolution can fail even after the catalogue list succeeds.
  failing.clear();
  sources.alpha.models = () => [{ id: 'one', contextWindow: 32_768 }, { id: 'two', get contextWindow() { throw new Error('temporary metadata failure'); } }];
  providers.invalidate();
  const partial = await providers.current();
  assert.ok(partial.unavailable.has('alpha'));
  await publish(partial.entries, { unavailable: partial.unavailable });
  assert.deepEqual(ids((await read(chat)).catalog), ['alpha:one', 'alpha:two']);
});

test('cold startup removes delisted models from existing projections using saved assignments', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directories = { chat: join(root, 'chat'), ambient: join(root, 'ambient'), memory: join(root, 'memory') };
  await Promise.all(Object.values(directories).map(dir => mkdir(dir)));
  const path = join(root, 'assignments.json');
  const catalog = async surface => {
    const { catalog } = JSON.parse(await readFile(join(directories[surface], 'models.json'), 'utf8'));
    return { defaultModel: catalog.defaultModel, models: catalog.models.map(entry => entry.id) };
  };
  const providers = createModelProviders({}, fixtureSources({ alpha: ['one', 'two'] }, new Set()));
  const assignments = openAssignments(path, {});
  const { entries } = await providers.current();
  const saved = { chat: { models: ['alpha:one', 'alpha:two'], defaultModel: 'alpha:one' },
    ambient: selection('alpha:one'), memory: empty };
  update(assignments, entries, saved);
  await projectionWriter({ providers, assignments, directories })(entries);
  assert.deepEqual(await catalog('chat'), saved.chat);
  assert.deepEqual(await catalog('ambient'), saved.ambient);

  // Only the assignments and projections survive restart. The new catalogue is healthy.
  const reopened = openAssignments(path, {});
  const current = createModelProviders({}, fixtureSources({ alpha: ['two', 'three'] }, new Set()));
  const { server, initialize } = modelServer({ providers: current, assignments: reopened, adminToken,
    searchState: openSearchState(join(root, 'search.json')), checkCodex: async () => undefined,
    publish: projectionWriter({ providers: current, assignments: reopened, directories }),
  });
  t.after(() => server.close());
  await initialize();
  assert.deepEqual(await catalog('chat'), selection('alpha:two'));
  assert.deepEqual(await catalog('ambient'), { models: [], defaultModel: '' });
});

test('a selection that was saved but not published is published on its own and said to be pending meanwhile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-model-publish-'));
  const chat = join(root, 'chat');
  const ambient = join(root, 'ambient');
  const memory = join(root, 'memory');
  await Promise.all([mkdir(chat), mkdir(ambient), mkdir(memory)]);
  const entries = ['a', 'b'].map(id => ({ id, model: id, provider: 'p' }));
  let broken = false;
  const providers = { async current() { return { entries, unavailable: new Set() }; }, async list() { return []; },
    async project(ids) { if (broken) throw new Error('The projection could not be prepared.'); return ids.size ? { p: { profile: {} } } : {}; },
    invalidate() {} };
  const assignments = openAssignments(join(root, 'assignments.json'), {});
  const publish = projectionWriter({ providers, assignments, directories: { chat, ambient, memory } });
  const failures = [];
  const { server, initialize } = modelServer({ searchState: openSearchState(join(root, 'search.json')), providers, assignments, publish, adminToken,
    panelPath: join(root, 'panel.js'), reportError: () => { failures.push(Date.now()); }, retryMs: 40 });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await initialize();
  const port = await availablePort();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const request = async (path, { method = 'GET', body, token = adminToken } = {}) => {
    const headers = token ? { authorization: 'Bearer ' + token } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const view = async () => ({
    chat: (JSON.parse(await readFile(join(chat, 'models.json'), 'utf8')).catalog.models).map(({ id }) => id),
    ambient: (JSON.parse(await readFile(join(ambient, 'models.json'), 'utf8')).catalog.models).map(({ id }) => id),
  });
  const selection = (...ids) => ({ models: ids, defaultModel: ids[0] ?? null });
  const first = await request('/v1/settings', { method: 'PATCH',
    body: { assignmentRevision: (await request('/v1/settings')).body.assignmentRevision,
      assignments: { chat: selection('a', 'b'), ambient: selection('a'), memory: empty } } });
  assert.equal(first.status, 200);
  assert.equal(first.body.applied, true);
  assert.deepEqual(await view(), { chat: ['a', 'b'], ambient: ['a'] });

  // The selection is saved, and then the files cannot be written.
  broken = true;
  const revoked = { memory: empty, chat: selection('b'), ambient: selection() };
  assert.equal((await request('/v1/settings', { method: 'PATCH',
    body: { assignments: revoked, assignmentRevision: first.body.assignmentRevision } })).status, 500);
  const pending = await request('/v1/settings');
  assert.equal(pending.body.applied, false, 'the settings say that the files are not in effect');
  assert.deepEqual(pending.body.assignments, revoked, 'the saved selection is what was asked for');
  assert.equal((await request('/health', { token: null })).status, 503);
  assert.deepEqual(await view(), { chat: ['a', 'b'], ambient: ['a'] }, 'the files still hold what was published');
  // While it cannot publish, the service keeps trying and reports each failure.
  for (let tries = 0; tries < 30 && !failures.length; tries++) await delay(25);
  assert.ok(failures.length >= 1);
  assert.equal((await request('/health', { token: null })).status, 503);
  // Once it can, the saved selection reaches the files without another settings write.
  broken = false;
  for (let tries = 0; tries < 100 && (await request('/health', { token: null })).status !== 200; tries++) await delay(25);
  assert.equal((await request('/health', { token: null })).status, 200);
  assert.equal((await request('/v1/settings')).body.applied, true);
  assert.deepEqual(await view(), { chat: ['b'], ambient: [] });
});

test('live native service notices private account imports and withdraws revoked Codex projections', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fairy-accounts-'));
  const [chat, ambient, memory, home] = ['chat', 'ambient', 'memory', 'home'].map(dir => join(root, dir));
  await Promise.all([chat, ambient, memory, home].map(dir => mkdir(dir)));
  const port = await availablePort();
  const run = await launch({ FAIRY_HOME: home, MODEL_BIND: '127.0.0.1', MODEL_PORT: String(port),
    MODEL_ADMIN_TOKEN: adminToken, MODEL_CHAT_OUTPUT_DIR: chat, MODEL_AMBIENT_OUTPUT_DIR: ambient,
    MODEL_MEMORY_OUTPUT_DIR: memory, MODEL_DEFAULT_PROVIDER: 'openai-codex', NODE_OPTIONS: '--import=' + fixtures });
  t.after(async () => { await run.stop(); await rm(root, { recursive: true }); });
  const account = codexAccount(home);
  const save = access => account.import({ version: 1, credential: { type: 'oauth', access, refresh: 'private-refresh',
    accountId: 'fixture', expires: Date.now() + 3_600_000 } });
  async function published(model) {
    for (let i = 0; i < 150; i++) {
      const raw = await readFile(join(memory, 'models.json'), 'utf8').catch(() => undefined);
      if (raw && JSON.parse(raw).model === model) {
        assert.doesNotMatch(raw, /private-refresh/);
        return JSON.parse(raw);
      }
      await delay(20);
    }
    assert.fail('Expected Memory model ' + model + ': ' + run.logs());
  }
  await published('');
  await save('fixture-access');
  const active = await published('gpt-6.3-astra');
  assert.equal(active.contextWindow, 872_000);
  assert.equal(active.reasoningEffort, 'high');
  assert.equal(active.credential.access, 'fixture-access');
  const { catalog } = JSON.parse(await readFile(join(chat, 'models.json')));
  assert.deepEqual(catalog.models.map(entry => entry.id), ['openai-codex:gpt-6.3-astra']);
  assert.deepEqual(catalog.models[0].inputModalities, ['text', 'image']);
  assert.equal(catalog.models[0].defaultEffort, 'medium');
  await save('revoked');
  await published('');
  for (const dir of [chat, ambient]) await assert.rejects(stat(join(dir, 'codex-auth.json')), { code: 'ENOENT' });
  assert.doesNotMatch(run.logs(), /private-refresh|fixture-access|revoked/);
});
