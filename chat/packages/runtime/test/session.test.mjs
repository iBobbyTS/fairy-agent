import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildForkSeed, createSessions, SessionId, SessionLogOffset } from '../session.mjs';

function directory(t) {
  const home = mkdtempSync(join(tmpdir(), 'fairy-session-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function open(t, home, seen = []) {
  const store = createSessions(home, (session, event) => {
    assert.equal(session.eventAt(event.seq), event);
    seen.push([session.id, event.type]);
  });
  t.after(() => store.close());
  return store;
}

const text = text => [{ type: 'text', text }];
const user = value => ({ role: 'user', source: { kind: 'user' }, content: text(value) });
const replace = (...seqs) => ({ surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs.at(-1) }, sourceEventSeqs: seqs });
const values = session => session.deriveMessages().map(message => message.content[0].text);

test('surface replacements follow visible order, retain originals, and survive reopening', async t => {
  const home = directory(t);
  const seen = [];
  const store = open(t, home, seen);
  const s = store.create({ sessionId: SessionId('chat') });
  const message = user('first');
  s.append('user/message', message, { surfaceOp: { op: 'append' } });
  message.content[0].text = 'mutated after admission';
  s.append('fairy/delegation-notice', { requestId: 'a', text: 'not a prompt' });
  s.append('user/message', user('second'));
  s.append('user/message', user('third'));
  const snapshot = await store.observeSession(s.id);
  assert.equal(snapshot.cursor, 3);
  const nodes = s.surface.nodes;
  s.append('user/message', user('withdrawn'), replace(0));
  assert.deepEqual(nodes, [0, 2, 3]);
  assert.deepEqual(s.surface.nodes, [4, 2, 3]);
  assert.throws(() => s.append('user/message', user('stale'), replace(0)), /stale/);
  assert.throws(() => s.append('user/message', user('skip'), replace(4, 3)), /stale/);
  s.append('user/message', user('checkpoint'), replace(4, 2));
  assert.equal(s.seq, 6);
  assert.equal(snapshot.events.length, 4);
  assert.equal(snapshot.events[0].data.content[0].text, 'first');
  assert.throws(() => { snapshot.events[0].data.content[0].text = 'changed'; }, TypeError);
  snapshot[Symbol.dispose]();
  assert.equal(seen.length, 6);
  await store.flush(s);
  store.close();
  const next = open(t, home, seen);
  assert.deepEqual(values(next.resume(s.id)), ['checkpoint', 'third']);
  assert.deepEqual(next.get(s.id).snapshotEvents(), s.snapshotEvents());
  assert.equal(seen.length, 6);
});

function interrupted(s) {
  s.append('turn/start', { turn: 'turn' });
  s.append('step/start', { turn: 'turn', step: 'step', config: { provider: 'provider', model: 'model' } });
  s.append('user/message', user('request'));
  const content = ['done', 'in-flight', 'not-dispatched'].map(id => ({ type: 'tool-call', id, name: 'save', arguments: '{}' }));
  s.append('assistant/message', { turn: 'turn', step: 'step', message: { role: 'assistant', content } });
  s.append('tool/call', { callId: 'done', name: 'save', arguments: '{}' });
  s.append('tool/result', { message: { role: 'tool', source: { kind: 'tool', callId: 'done', name: 'save' },
    toolCallId: 'done', name: 'save', content: text('saved'), isError: false } });
  s.append('tool/call', { callId: 'in-flight', name: 'save', arguments: '{}' });
}

test('observation is read-only; recovery settles outstanding calls once without replaying handlers', async t => {
  const home = directory(t);
  const first = open(t, home);
  const s = first.create();
  interrupted(s);
  first.close();
  const seen = [];
  const next = open(t, home, seen);
  const snapshot = await next.observeSession(s.id);
  assert.deepEqual(snapshot.events, s.snapshotEvents());
  snapshot[Symbol.dispose]();
  assert.equal(next.get(s.id), undefined);
  const restored = next.resume(s.id);
  assert.equal(restored.requestHeader().config.model, 'model');
  assert.equal(restored.toolHistory().get('in-flight'), 'save');
  assert.deepEqual(restored.deriveMessages().filter(m => m.role === 'tool').map(m => [m.toolCallId, m.isError]),
    [['done', false], ['in-flight', true], ['not-dispatched', true]]);
  assert.equal(restored.snapshotEvents().at(-1).data.reason.kind, 'interrupted');
  assert.equal(next.resume(s.id), restored);
  next.release(restored);
  assert.throws(() => restored.append('user/message', user('expired')), /active/);
  const live = next.resume(s.id);
  assert.deepEqual(live.snapshotEvents(), restored.snapshotEvents());
  assert.deepEqual(seen, []);
  live.append('user/message', user('new'));
  assert.deepEqual(seen, [[s.id, 'user/message']]);
});

test('fork copies the exact prefix, not later replacements, and seals partial tool turns', t => {
  const seen = [];
  const store = open(t, undefined, seen);
  const s = store.create();
  interrupted(s);
  const boundary = s.seq - 1;
  s.append('user/message', user('later edit'), replace(2));
  const before = seen.length;
  const seed = buildForkSeed(s.snapshotEvents(), boundary);
  assert.deepEqual(seed.slice(0, boundary + 1), s.snapshotEvents().slice(0, boundary + 1));
  assert.equal(seed.at(-1).data.reason.kind, 'forked');
  const inheritedEventCount = SessionLogOffset(boundary + 1);
  const child = store.create({ meta: { parentSession: s.id, isSeeded: true }, seed, inheritedEventCount,
    parentSource: { sessionId: s.id, endSeq: inheritedEventCount } });
  assert.equal(child.header.parentSession, s.id);
  assert.equal(child.header.parentSource.endSeq, inheritedEventCount);
  assert.equal(child.deriveMessages()[0].content[0].text, 'request');
  assert.equal(child.deriveMessages().filter(m => m.isError).length, 2);
  assert.equal(seen.length, before);
  const complete = buildForkSeed(child.snapshotEvents(), child.seq - 1);
  assert.deepEqual(complete.slice(0, -1), child.snapshotEvents());
  assert.equal(complete.at(-1).type, 'session/fork');
  assert.throws(() => buildForkSeed(complete, complete.length), RangeError);
});

test('ephemeral runs never enter history, cannot shadow durable sessions or be resumed after release', async t => {
  const store = open(t, directory(t));
  const owner = store.create({ sessionId: 'owner' });
  const run = store.create({ sessionId: 'temporary', meta: { ephemeral: true } });
  run.append('user/message', user('private'));
  await store.flush(run);
  const snapshot = await store.observeSession(run.id);
  assert.equal(snapshot.cursor, 0);
  snapshot[Symbol.dispose]();
  assert.deepEqual((await store.listSessions()).map(item => item.header.id), ['owner']);
  store.release(run);
  store.release(owner);
  assert.throws(() => store.resume(run.id), /not found/);
  assert.throws(() => store.create({ sessionId: owner.id, meta: { ephemeral: true } }), /already exists/);
  assert.equal(store.resume(owner.id).seq, 0);
  await assert.rejects(store.listSessions(AbortSignal.abort()), { name: 'AbortError' });
});

test('a failed commit cannot publish a phantom event or overwrite another writer', t => {
  const home = directory(t);
  const first = open(t, home);
  const s = first.create();
  const seen = [];
  const second = open(t, home, seen);
  const stale = second.resume(s.id);
  s.append('user/message', user('committed'));
  assert.throws(() => stale.append('user/message', user('conflict')), /UNIQUE/);
  assert.equal(stale.seq, 0);
  assert.deepEqual(values(stale), []);
  assert.deepEqual(seen, []);
  second.release(stale);
  assert.deepEqual(values(second.resume(s.id)), ['committed']);
});

test('reopening an interrupted compaction closes its boundary without losing the checkpoint', t => {
  const store = open(t);
  const s = store.create();
  s.append('user/message', user('before'));
  s.append('compaction/start', { compactionId: 'summary' });
  s.append('user/message', { ...user('after'), source: { kind: 'compact-checkpoint', compactionId: 'summary' } }, replace(0));
  store.release(s);
  const restored = store.resume(s.id);
  assert.deepEqual(values(restored), ['after']);
  assert.equal(restored.eventAt(3).type, 'compaction/end');
  assert.equal(restored.eventAt(3).data.compactionId, 'summary');
});
