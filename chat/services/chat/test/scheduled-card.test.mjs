import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { project } from '../dist/host/projection.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

const event = (seq, type, data) => ({ seq, time: seq, type, data });
const id = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
const task = { id, action: 'created', name: 'Briefing', prompt: 'Give me an update.', target: { kind: 'new_chat', title: 'Morning brief', organization: 'none', collectionId: null },
  schedule: { unit: 'day', startDate: '2026-11-26', timeZone: 'UTC', time: '10:01' }, nextRunAt: '2026-11-26T10:01:00.000Z', enabled: true };
const call = event(2, 'tool/call', { callId: 'card', name: 'create_scheduled_task', arguments: '{}' });
const result = (meta, isError = false, callId = 'card') =>
  event(3, 'tool/result', { meta, message: { source: { callId }, isError, content: [{ type: 'text', text: 'PRIVATE_OUTPUT' }] } });
const view = events => project([event(0, 'turn/start', { turn: 'turn' }),
  event(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Schedule a briefing' }] }),
  ...events, event(4, 'turn/end', { reason: { kind: 'completed' } })],
  { busy: false, canStop: false, draft: null, interactions: [] }).rows;

test('a scheduled task tool result becomes a card that keeps only its display fields', () => {
  const meta = { kind: 'chat-scheduled-task', task: { ...task, target: { ...task.target, secret: 'PRIVATE' },
    schedule: { ...task.schedule, internal: 'PRIVATE' } } };
  const expected = { id, action: 'created', name: 'Briefing', prompt: 'Give me an update.',
    target: task.target, schedule: { unit: 'day', interval: 1, startDate: '2026-11-26', time: '10:01', timeZone: 'UTC' },
    nextRunAt: '2026-11-26T10:01:00.000Z', enabled: true };
  const rows = view([call, result(meta)]);
  assert.deepEqual(rows.filter(row => row.role === 'scheduled'), [{ id: 3, role: 'scheduled', task: expected }]);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
  const ambient = { kind: 'chat-scheduled-task', task: { ...task, action: 'deleted', enabled: false, nextRunAt: null,
    target: { kind: 'ambient', assistantId: id } } };
  assert.deepEqual(view([call, result(ambient)]).find(row => row.role === 'scheduled').task,
    { ...expected, action: 'deleted', enabled: false, nextRunAt: null, target: { kind: 'ambient', assistantId: id } });
  const thread = { kind: 'chat-scheduled-task', task: { ...task, action: 'edited', target: { kind: 'thread', threadId: id } } };
  assert.deepEqual(view([call, result(thread)]).find(row => row.role === 'scheduled').task.target, { kind: 'thread', threadId: id });
  // The card names the project or group by its ID, which is kept; anything else in the target is left out.
  const filed = { kind: 'new_chat', title: 'Weekly', organization: 'project', collectionId: 'b1b1b1b1-2222-4333-8444-555566667777' };
  const targetOf = value => view([call, result({ kind: 'chat-scheduled-task', task: { ...task, target: value } })])
    .find(row => row.role === 'scheduled').task.target;
  assert.deepEqual(targetOf({ ...filed, secret: 'PRIVATE' }), filed);
  // A failed call, another tool, and a malformed card show none.
  for (const events of [[call, result(meta, true)], [call, result(meta, false, 'other')],
    [call, result({ kind: 'chat-scheduled-task', task: { ...task, id: 'not an id' } })],
    [call, result({ kind: 'chat-scheduled-task', task: { ...task, target: null } })],
    [call, result({ kind: 'chat-scheduled-task', task: { ...task, schedule: null } })],
    [call, result({ kind: 'chat-scheduled-task', task: { ...task, target: { ...filed, collectionId: 'not an id!' } } })],
    [call, result({ kind: 'chat-scheduled-task', task: { ...task, target: { kind: 'new_chat', title: 'Brief', organization: 'team' } } })],
    [event(2, 'tool/call', { callId: 'card', name: 'web_search', arguments: '{}' }), result(meta)]]) {
    assert.equal(view(events).some(row => row.role === 'scheduled'), false);
  }
});

test('the default branch is the one the user opened last, else the original', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-threads-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'threads.json');
  const store = new ThreadStore(path);
  const original = { id: 'original', sessionId: 's1', title: 'Original' };
  const edited = { id: 'edited', sessionId: 's2', title: 'Edited' };
  const regenerated = { id: 'regenerated', sessionId: 's3', title: 'Regenerate' };
  store.save({ id: 'thread-1', title: 'One', branches: [original, edited, regenerated], membership: { source: 'manual', collectionId: null } });
  assert.equal(store.defaultBranch(store.get('thread-1')).id, 'original', 'a chat without a recorded preference opens its original branch');
  store.updateThread('thread-1', { branchId: 'regenerated' });
  assert.equal(store.defaultBranch(store.get('thread-1')).id, 'regenerated');
  store.updateThread('thread-1', { branchId: 'edited' });
  assert.deepEqual(store.get('thread-1').visitedBranches, ['edited', 'regenerated']);
  assert.equal(store.defaultBranch(store.get('thread-1')).id, 'edited');
  // A preference that points at a branch that no longer exists falls back to the original branch.
  store.save({ ...store.get('thread-1'), branches: [original, regenerated] });
  assert.equal(store.defaultBranch(store.get('thread-1')).id, 'original');
  assert.throws(() => store.updateThread('thread-1', { branchId: 'missing' }), { status: 400 });
  assert.throws(() => store.updateThread('thread-1', { branchId: 7 }), { status: 400 });
  assert.throws(() => store.updateThread('missing', { branchId: 'original' }), { status: 404 });
  // The preference survives a restart.
  assert.deepEqual(new ThreadStore(path).get('thread-1').visitedBranches, ['edited', 'regenerated']);
});
