import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessions } from '../../../packages/runtime/session.mjs';
import { queueSettlement } from '../dist/host/queue-settlement.mjs';

const item = id => ({ message: { id }, files: [] });
const ids = queue => queue.map(({ message }) => message.id);
const owner = { threadId: 'thread', branchId: 'branch' };

function fixture(t, initial = ['a', 'b']) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const errors = t.mock.method(console, 'error', () => {});
  const sessions = createSessions();
  t.after(sessions.close);
  let session = sessions.create();
  const submitted = [];
  let disk = initial.map(item);
  let failures = 0;
  function save(queue) {
    if (failures) {
      failures--;
      throw new Error('checkpoint unavailable');
    }
    disk = structuredClone(queue);
  }
  function start() {
    const state = { queue: structuredClone(disk), promoted: new Set(),
      agent: { id: session.id, session } };
    const control = queueSettlement({
      queues: { write: (_, queue) => save(queue), remove: () => save([]) },
      externalModels: false, busy: () => false, notify: () => {},
      submit: (_, next) => submitted.push(next.message.id),
    });
    t.after(control.close);
    control.recover(state, owner);
    return { state, control };
  }
  return { ...start(), submitted, disk: () => ids(disk), errors,
    restart() {
      this.control.close();
      sessions.release(session);
      session = sessions.resume(session.id);
      return start();
    },
    fail(count = 1) { failures = count; },
    admit(id) { session.append('user/message', { id, role: 'user', source: { kind: 'user' }, content: [] }); },
    retry() { t.mock.timers.tick(5000); },
  };
}

test('a failed dequeue retries the checkpoint, not the completed turn', t => {
  const f = fixture(t);
  const { state, control } = f;
  f.admit('a');
  f.fail();
  const first = state.queue[0];
  control.finish(state, first);
  assert.ok(control.pending(state));
  assert.equal(state.queueActive, undefined);
  assert.deepEqual(ids(state.queue), ['b']);
  assert.deepEqual(f.disk(), ['a', 'b']);
  control.runQueue(state);
  control.changed();
  assert.deepEqual(f.submitted, ['a']);
  f.retry();
  assert.deepEqual(f.disk(), ['b']);
  assert.equal(control.pending(state), false);
  control.finish(state, first); // A stale completion cannot release the next turn.
  control.runQueue(state);
  f.admit('b');
  f.fail(); // Removing the last item can also fail.
  control.finish(state, state.queue[0]);
  assert.equal(state.queueActive, undefined);
  assert.deepEqual(f.disk(), ['b']);
  f.retry();
  assert.deepEqual(f.disk(), []);
  assert.deepEqual(f.submitted, ['a', 'b']);
  assert.equal(f.errors.mock.callCount(), 2);
});

test('restart reconciles the stale queue against the session even if recovery cannot write immediately', t => {
  const f = fixture(t);
  f.admit('a');
  f.fail(3);
  f.control.finish(f.state, f.state.queue[0]);
  const { state, control } = f.restart();
  assert.deepEqual(ids(state.queue), ['b']);
  f.retry();
  assert.deepEqual(f.disk(), ['a', 'b']);
  assert.deepEqual(f.submitted, ['a']);
  f.retry();
  assert.deepEqual(f.disk(), ['b']);
  f.admit('b');
  control.finish(state, state.queue[0]);
  assert.deepEqual(f.disk(), []);
  assert.deepEqual(f.submitted, ['a', 'b']);
});

test('logged steering stays removed and a later successful edit supersedes the retry', t => {
  const f = fixture(t, ['a', 'b', 'c']);
  const { state, control } = f;
  state.promoted.add('b');
  f.admit('b');
  f.fail(2);
  control.admitted(state, 'b');
  assert.equal(state.promoted.has('b'), false);
  assert.deepEqual(ids(state.queue), ['a', 'c']);
  f.admit('a');
  control.finish(state, state.queue[0]);
  assert.deepEqual(f.submitted, ['a']);
  control.replaceQueue(state, [...state.queue, item('d')]);
  assert.deepEqual(f.disk(), ['c', 'd']);
  assert.deepEqual(f.submitted, ['a', 'c']);
  f.retry();
  assert.deepEqual(f.disk(), ['c', 'd']);
  assert.deepEqual(f.submitted, ['a', 'c']);
});

test('a failed user mutation is not published and deleting the branch cancels checkpoint retries', t => {
  const f = fixture(t);
  const { state, control } = f;
  f.fail(2);
  assert.throws(() => control.replaceQueue(state, [item('new')]), /checkpoint unavailable/);
  assert.deepEqual(ids(state.queue), ['a', 'b']);
  f.admit('a');
  control.finish(state, state.queue[0]);
  control.forget(state);
  f.retry();
  assert.deepEqual(f.disk(), ['a', 'b']);
  assert.deepEqual(f.submitted, ['a']);
});

test('an unsent message held for a model change is not checkpointed as submitted', t => {
  const f = fixture(t);
  const { state, control } = f;
  control.finish(state, state.queue[0], control.revision);
  f.retry();
  assert.deepEqual(f.disk(), ['a', 'b']);
  assert.deepEqual(f.submitted, ['a']);
  control.changed();
  assert.deepEqual(f.submitted, ['a', 'a']);
});
