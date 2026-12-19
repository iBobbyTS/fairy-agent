import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScheduledTasks, nextScheduledTime, ScheduledTaskError } from '../dist/host/scheduled-tasks.mjs';
import { scheduledTaskTools } from '../dist/host/scheduled-task-tools.mjs';

const UTC = 'UTC';
const start = Date.parse('2026-11-26T10:00:00Z');
const weekdays = [1, 3, 5];
const daily = { frequency: 'daily', timeZone: UTC, time: '10:01' };
const once = { ...daily, frequency: 'once', date: '2026-11-26' };
const input = { name: 'Briefing', prompt: 'Give me an update.', schedule: daily };
const fresh = { kind: 'new_chat', title: 'Morning brief', organization: 'none' };

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-tasks-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'tasks.json');
}

test('daily and weekly schedules follow wall time across DST and avoid double runs', () => {
  const zone = { frequency: 'daily', timeZone: 'America/New_York', time: '02:30' };
  assert.equal(nextScheduledTime(zone, Date.parse('2026-03-08T06:45:00Z')), Date.parse('2026-03-08T07:30:00Z'));
  const repeated = { ...zone, time: '01:30' };
  const first = nextScheduledTime(repeated, Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(first, Date.parse('2026-11-01T05:30:00Z'));
  assert.equal(nextScheduledTime(repeated, first), Date.parse('2026-11-02T06:30:00Z'));
  assert.equal(nextScheduledTime({ ...daily, frequency: 'weekly', weekdays }, start), Date.parse('2026-11-27T10:01:00Z'));
  assert.equal(nextScheduledTime(once, Date.parse('2026-11-26T10:01:00Z')), null);
});

test('a task saved from a conversation takes effect at once, and a retried creation returns the same task', async t => {
  let now = start;
  let runs = 0;
  const tasks = createScheduledTasks(workspace(t), async (task, report) => {
    runs++;
    report('result-thread');
    return { status: 'completed' };
  }, () => now);
  const tools = scheduledTaskTools(tasks, id => id === 'interactive' ? 'source-thread' : undefined);
  const exec = { agent: { id: 'interactive' }, signal: new AbortController().signal };
  const create = tools.find(tool => tool.name === 'create_scheduled_task');
  assert.deepEqual(tools.map(tool => tool.name), ['list_scheduled_tasks', 'view_scheduled_task', 'create_scheduled_task',
    'edit_scheduled_task', 'delete_scheduled_task']);
  assert.ok(tools.every(tool => !/propose|approve/.test(tool.name)));
  await assert.rejects(create.execute({ ...input, target: fresh }, { ...exec, agent: { id: 'background' } }), /only available/);
  const created = await create.execute({ ...input, target: fresh }, exec);
  assert.equal(created.card.action, 'created');
  assert.equal(created.card.schedule.frequency, 'daily');
  assert.equal(created.card.nextRunAt, new Date(start + 60_000).toISOString());
  assert.equal(JSON.parse(created.text).target.title, 'Morning brief');
  const first = tasks.get(created.card.id);
  assert.equal(first.pending, false);
  assert.equal(first.enabled, true);
  assert.equal(first.nextRunAt, start + 60_000);
  assert.deepEqual(first.target, { ...fresh, collectionId: null });
  assert.equal((await create.execute({ ...input, target: fresh }, exec)).card.id, first.id, 'a retry does not duplicate the task');
  const listed = JSON.parse((await tools.find(tool => tool.name === 'list_scheduled_tasks').execute({}, exec)).text);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].nextRunAt, new Date(start + 60_000).toISOString());
  now += 120_000;
  await tasks.runDue();
  assert.equal(runs, 1);
  assert.equal(tasks.get(first.id).runs[0].threadId, 'result-thread');
  assert.equal(tasks.get(first.id).runs[0].status, 'completed');
  // A retry after the first run is a new task, because the earlier one is no longer an unclaimed duplicate.
  const again = await create.execute({ ...input, target: fresh }, exec);
  assert.notEqual(again.card.id, first.id);
});

test('a target names where each run happens and is checked when the task is saved', t => {
  const collections = new Map([['project-1', 'project'], ['group-1', 'group']]);
  const threads = new Set(['chat-1']);
  const tasks = createScheduledTasks(workspace(t), async () => ({ status: 'completed' }), () => start, target => {
    if (target.kind === 'thread' && !threads.has(target.threadId)) throw new ScheduledTaskError(404, 'The chat of this task no longer exists.');
    if (target.kind === 'new_chat' && target.collectionId !== null && collections.get(target.collectionId) !== target.organization) {
      throw new ScheduledTaskError(400, 'File each new chat in a ' + target.organization + '.');
    }
    return target;
  });
  assert.throws(() => tasks.create({ ...input, target: { kind: 'thread', thread_id: 'missing' } }), { status: 404, message: /no longer exists/ });
  assert.throws(() => tasks.create({ ...input, target: { kind: 'new_chat', title: 'Brief', organization: 'project' } }), /Choose the project/);
  assert.throws(() => tasks.create({ ...input, target: { kind: 'new_chat', title: 'Brief', organization: 'project', collection_id: 'group-1' } }),
    /File each new chat in a project/);
  assert.throws(() => tasks.create({ ...input, target: { kind: 'new_chat', organization: 'none' } }), /chat title/);
  assert.throws(() => tasks.create({ ...input, target: { kind: 'new_chat', title: 'Brief' } }), /group, a project, or none/);
  assert.throws(() => tasks.create({ ...input, target: { kind: 'ambient' } }), /Choose the existing chat or the Ambient assistant/);
  assert.throws(() => tasks.create({ ...input, target: { kind: 'mail' } }), /Choose the existing chat or the Ambient assistant/);
  assert.throws(() => tasks.create({ ...input, target: 'ambient' }), /Choose where the task runs/);
  const filed = tasks.create({ ...input, target: { kind: 'new_chat', title: 'Brief', organization: 'group', collection_id: 'group-1' } });
  assert.deepEqual(filed.target, { kind: 'new_chat', title: 'Brief', organization: 'group', collectionId: 'group-1' });
  const existing = tasks.create({ ...input, target: { kind: 'thread', thread_id: 'chat-1' } });
  assert.deepEqual(existing.target, { kind: 'thread', threadId: 'chat-1' });
  const ambient = tasks.create({ ...input, target: { kind: 'ambient', assistant_id: 'ambient-1' } });
  assert.deepEqual(ambient.target, { kind: 'ambient', assistantId: 'ambient-1' });
  // The panel of an earlier version saves a task without a target. It keeps starting an unfiled chat.
  const legacy = tasks.create(input);
  assert.deepEqual(legacy.target, { kind: 'new_chat', title: 'Scheduled · Briefing', organization: 'none', collectionId: null });
  // An edit moves a task to another target at once, after the same checks.
  threads.delete('chat-1');
  assert.throws(() => tasks.update(existing.id, { target: { kind: 'thread', thread_id: 'chat-1' } }), /no longer exists/);
  assert.deepEqual(tasks.update(existing.id, { target: { kind: 'ambient', assistant_id: 'ambient-2' } }).target,
    { kind: 'ambient', assistantId: 'ambient-2' });
  assert.deepEqual(tasks.update(filed.id, { prompt: 'Shorter.' }).target, filed.target, 'an edit keeps the target it does not name');
});

test('an edit replaces a task at once and pauses or resumes it', async t => {
  let now = start;
  const tasks = createScheduledTasks(workspace(t), async () => ({ status: 'completed' }), () => now);
  const tools = scheduledTaskTools(tasks, id => id === 'interactive' ? 'source-thread' : undefined);
  const exec = { agent: { id: 'interactive' }, signal: new AbortController().signal };
  const edit = tools.find(tool => tool.name === 'edit_scheduled_task');
  const active = tasks.create(input, 'source-thread');
  const paused = await edit.execute({ taskId: active.id, enabled: false }, exec);
  assert.equal(tasks.get(active.id).nextRunAt, null);
  assert.equal(paused.card.enabled, false);
  const edited = tasks.update(active.id, { prompt: 'First version' });
  assert.equal(edited.prompt, 'First version');
  assert.equal(edited.enabled, false, 'an edit keeps a paused task paused');
  assert.equal(edited.pendingEdit, undefined);
  const resumed = tasks.update(active.id, { enabled: true });
  assert.equal(resumed.nextRunAt, start + 60_000);
  now += 120_000;
  assert.throws(() => tasks.update(active.id, { schedule: once }), /future/);
  const later = tasks.update(active.id, { schedule: { ...once, date: '2026-11-27' } });
  assert.equal(later.nextRunAt, Date.parse('2026-11-27T10:01:00Z'), 'a changed schedule is timed from now');
  const deleted = tools.find(tool => tool.name === 'delete_scheduled_task').execute({ taskId: active.id }, exec);
  assert.throws(() => tasks.get(active.id), /not found/);
});

test('a proposal that an earlier version left for the panel is not enabled by the upgrade', async t => {
  const path = workspace(t);
  const proposal = { id: 'legacy-1', name: 'Old', prompt: 'Earlier request', schedule: daily, pending: true,
    approvalId: 'approval-1', enabled: false, nextRunAt: null, sourceThreadId: 'chat-1', runs: [] };
  const other = { ...proposal, id: 'legacy-2', approvalId: 'approval-2', name: 'Other' };
  writeFileSync(path, JSON.stringify([proposal, other]));
  let now = start + 120_000;
  let runs = 0;
  const tasks = createScheduledTasks(path, async task => { runs++; return { status: 'completed', detail: task.name }; }, () => now);
  const tools = scheduledTaskTools(tasks, id => id === 'interactive' ? 'source-thread' : undefined);
  const exec = { agent: { id: 'interactive' }, signal: new AbortController().signal };
  await tasks.runDue();
  assert.equal(runs, 0);
  assert.throws(() => tasks.approve('legacy-1', 'wrong'), /review/);
  tasks.approve('legacy-1', 'approval-1');
  assert.equal(tasks.get('legacy-1').pending, false);
  assert.equal(tasks.get('legacy-1').nextRunAt, Date.parse('2026-11-27T10:01:00Z'), 'the approved cadence continues with its next occurrence');
  // A user who asks for a change in the conversation replaces the proposal, which then takes effect.
  const edited = await tools.find(tool => tool.name === 'edit_scheduled_task')
    .execute({ taskId: 'legacy-2', prompt: 'Changed in the conversation' }, exec);
  assert.equal(edited.card.action, 'edited');
  assert.equal(tasks.get('legacy-2').pending, false);
  assert.equal(tasks.get('legacy-2').prompt, 'Changed in the conversation');
  assert.equal(tasks.get('legacy-2').nextRunAt, Date.parse('2026-11-27T10:01:00Z'));
  now = Date.parse('2026-11-27T10:01:00Z');
  await tasks.runDue();
  await tasks.runDue();
  assert.equal(runs, 2);
});

test('a restart marks a claimed one-time run interrupted without dispatching it again', async t => {
  let now = start;
  const path = workspace(t);
  let release;
  const tasks = createScheduledTasks(path, (_task, report) => {
    report('existing-thread');
    return new Promise(resolve => { release = resolve; });
  }, () => now);
  const saved = tasks.create({ ...input, schedule: once });
  now = saved.nextRunAt;
  const activeRun = tasks.runDue();
  assert.equal(tasks.get(saved.id).runs[0].status, 'running');
  assert.throws(() => tasks.remove(saved.id), /current run/);
  assert.throws(() => tasks.update(saved.id, { prompt: 'Too late' }), /current run/);
  const persisted = createScheduledTasks(path, async () => {
    assert.fail('A one-time task can only be claimed once');
  }, () => now);
  await persisted.runDue();
  assert.equal(persisted.get(saved.id).runs[0].status, 'interrupted');
  assert.equal(persisted.get(saved.id).runs[0].threadId, 'existing-thread');
  release({ status: 'completed' });
  await activeRun;
});

test('a schedule that already passed is rejected when the task is saved', t => {
  const tasks = createScheduledTasks(workspace(t), async () => {
    assert.fail('An invalid task cannot run');
  }, () => start);
  assert.throws(() => tasks.create({ ...input, schedule: { ...once, date: '2026-02-30' } }), /valid date/);
  assert.throws(() => tasks.create({ ...input, schedule: { ...daily, timeZone: '+01:00' } }), /valid time zone/);
  assert.throws(() => tasks.create({ ...input, schedule: { ...once, date: '2026-11-25' } }), /future/);
  assert.throws(() => tasks.create({ ...input, name: ' ' }), /task name/);
  assert.equal(tasks.list().length, 0);
});
