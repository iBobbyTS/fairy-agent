import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHttp as startAmbient } from '../../../../ambient/src/http.mjs';
import { createAmbient } from '../../../../ambient/src/service.mjs';
import { createStore } from '../../../../ambient/src/store.mjs';
import { peerClient } from '../../../../ambient/src/interop.mjs';
import { createScheduledTasks } from '../dist/host/scheduled-tasks.mjs';
import { scheduledTaskTools } from '../dist/host/scheduled-task-tools.mjs';

test('both HTTP services manage the owning scheduler without mirroring it or granting event writes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'schedule-management-'));
  const prior = process.env;
  const token = randomUUID();
  const store = createStore(':memory:');
  t.after(async () => {
    process.env = prior;
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  const host = '127.0.0.1';
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const port = probe.address().port;
  await probe[Symbol.asyncDispose]();
  process.env = { CHAT_HTTP_PORT: String(port), FAIRY_INTEROP_TOKEN: token };
  const chatBase = 'http://' + host + ':' + port;
  let now = Date.parse('2098-01-01T09:00Z');
  let attempts = 0;
  const ambient = createAmbient({ store, now: () => now, peers: { chat: peerClient(chatBase, token) },
    async connector() { return { sources: [{ id: 'mail', kind: 'mail', provider: 'gmail', readEnabled: true }] }; },
    logger: { warn() {} }, driver: { async run() { attempts++; throw new Error('private diagnostic'); } },
  });
  const server = startAmbient(ambient, { token, host, port: 0, now: () => now });
  await once(server, 'listening');
  const ambientBase = 'http://' + host + ':' + server.address().port;
  const { startHttp } = await import('../dist/host/http.mjs');
  const { createDelegations } = await import('../dist/host/delegations.mjs');
  const { loadPersonalization } = await import('../dist/host/personalization.mjs');
  const delegations = createDelegations(home, {}, { FAIRY_INTEROP_TOKEN: token, FAIRY_AMBIENT_URL: ambientBase });
  const tasks = createScheduledTasks(join(home, 'tasks.json'), async () => ({ status: 'delivered' }), () => now);
  let stop;
  t.after(async () => { stop?.(); await server[Symbol.asyncDispose](); await ambient.stop(); });
  startHttp({ effect(fn) { stop = fn(); } }, { scheduledTasks: tasks, delegations, personalization: loadPersonalization(join(home, 'preferences.json')) });
  const auth = { authorization: 'Bearer ' + token };
  async function call(url, method = 'GET', body, status = 200, headers = url.startsWith(ambientBase) ? auth : {}) {
    const response = await fetch(url, { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${url}: ${JSON.stringify(result)}`);
    return result;
  }
  const chat = chatBase + '/api/chat/tasks/';
  const assistant = ambientBase + '/api/ambient/schedules/';
  const owner = ambient.createAssistant({ name: 'Owner' }).id;
  const executor = ambient.createAssistant({ name: 'Executor' }).id;
  const rule = await ambient.createRule(owner, { type: 'connector', sourceId: 'mail', ignoreWhen: 'automated' });
  const schedule = { unit: 'once', time: '09:01', startDate: '2098-01-01', timeZone: 'UTC' };
  const task = { name: 'Review', prompt: 'Prepare a report', target: { kind: 'ambient', assistant_id: executor }, schedule };
  const route = '/internal/v1/scheduled-tasks';
  await call(chatBase + route, 'POST', { action: 'list', owner: 'chat' }, 403);
  await call(ambientBase + route, 'POST', { action: 'list', owner: 'ambient' }, 401, {});
  for (const base of [chatBase, ambientBase]) {
    await call(base + route, 'POST', { action: 'list' }, 403, { ...auth, origin: base });
    await call(base + route, 'POST', { action: 'list', owner: base === chatBase ? 'ambient' : 'chat' }, 400, auth);
  }
  await call(chat + 'ambient', 'POST', task, 403, { origin: 'https://foreign.invalid' });
  assert.deepEqual(await call(chat + 'preview', 'POST', { schedule }), { occurrences: ['2098-01-01T09:01:00.000Z'] });
  assert.deepEqual(await call(assistant + 'preview', 'POST', { schedule }), await call(chat + 'preview', 'POST', { schedule }));
  const a = await call(chat + 'ambient', 'POST', { ...task, assistantId: owner });
  const b = await call(assistant + 'chat', 'POST', task);
  assert.equal((await call(chat + 'ambient', 'POST', { ...task, assistantId: owner })).id, a.id);
  assert.equal((await call(assistant + 'chat', 'POST', task)).id, b.id);
  assert.equal(tasks.list().length, 1);
  assert.equal(ambient.schedules().length, 1);
  assert.equal(a.assistantId, owner);
  assert.equal(a.target.assistantId, executor);
  assert.equal(a.schedule.interval, 1);
  assert.equal(a.nextRunAt, b.nextRunAt);
  const independent = await call(chat + 'ambient', 'POST', { ...task, assistantId: executor, enabled: false });
  assert.notEqual(independent.id, a.id);
  assert.equal(independent.nextRunAt, null);
  await call(chat + 'ambient/' + independent.id, 'DELETE');
  for (const base of [chat, assistant]) {
    const { tasks, events } = await call(base + 'all');
    assert.deepEqual(tasks.map(item => item.owner).sort(), ['ambient', 'chat']);
    assert.equal(events[0].readOnly, true);
    assert.equal((await call(base + 'ambient/' + rule.id)).ignoreWhen, 'automated');
    await call(base + 'ambient/' + rule.id, 'PATCH', { enabled: false }, 403);
    await call(base + 'ambient/' + rule.id, 'DELETE', undefined, 403);
  }
  for (const [base, item] of [[chat, a], [assistant, b]]) {
    const url = base + item.owner + '/' + item.id;
    assert.equal((await call(url, 'PATCH', { enabled: false })).nextRunAt, null);
    assert.equal((await call(url, 'PATCH', { enabled: true, name: 'Updated' })).nextRunAt, now + 60_000);
    await call(url, 'PATCH', { owner: 'ambient', enabled: false }, 400);
  }
  now += 60_000;
  ambient.processDue();
  await tasks.runDue();
  await t.waitFor(() => assert.equal(ambient.runs(owner, a.id)[0]?.status, 'failed'));
  ambient.processDue();
  await tasks.runDue();
  assert.equal(attempts, 1);
  assert.equal((await call(assistant + 'chat/' + b.id)).runs[0].status, 'delivered');
  const tools = scheduledTaskTools(tasks, () => 'interactive', (...args) => delegations.remote('ambient', ...args));
  const invoke = async (name, args) => JSON.parse((await tools.find(tool => tool.name === name).execute(args,
    { agent: { id: 'user' }, signal: AbortSignal.timeout(3000) })).text);
  const failed = await invoke('view_scheduled_task', { owner: 'ambient', task_id: a.id });
  assert.equal(failed.runs[0].status, 'failed');
  assert.match(failed.runs[0].detail, /failed/);
  assert.doesNotMatch(JSON.stringify(failed), /private diagnostic/);
  assert.equal(failed.nextRunAt, null);
  assert.equal((await invoke('view_scheduled_task', { owner: 'ambient', task_id: rule.id })).readOnly, true);
  const remote = await invoke('create_scheduled_task', { owner: 'ambient', assistantId: owner, ...task,
    schedule: { ...schedule, unit: 'month', monthMode: 'last' } });
  assert.equal(remote.schedule.interval, 1);
  assert.equal((await invoke('edit_scheduled_task', { owner: 'ambient', task_id: remote.id, enabled: false })).nextRunAt, null);
  await invoke('delete_scheduled_task', { owner: 'ambient', task_id: remote.id });
  assert.deepEqual((await invoke('list_scheduled_tasks', {})).tasks.map(task => task.lastRun.status).sort(), ['delivered', 'failed']);
  await call(assistant + 'chat/' + b.id, 'DELETE');
  await invoke('delete_scheduled_task', { owner: 'ambient', task_id: a.id });
  assert.deepEqual((await call(chat + 'all')).tasks, []);
  assert.equal(ambient.rules(owner)[0].enabled, true);
});
