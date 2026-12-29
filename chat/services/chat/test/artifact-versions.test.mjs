import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createArtifactStore } from '../dist/host/artifact-store.mjs';

function fixture(t) {
  let time = Date.parse('2026-12-31T23:45:00Z');
  const store = createArtifactStore(':memory:', () => time);
  t.after(() => store.close());
  const editor = randomUUID();
  const doc = store.create({ title: 'Report', markdown: 'a', editSessionId: editor }, 'user');
  let seq = 0;
  const change = (ms, extra = {}, actor = 'user') => {
    time += ms;
    return store.edit(doc.id, { editSessionId: editor, baseRevisionId: store.read(doc.id).revisionId, markdown: `text-${++seq}`, ...extra }, actor).document;
  };
  return { store, doc, editor, change, history: versionId => store.revisions(doc.id, versionId).items };
}

test('human saves group until 10 minutes idle; identical saves do not postpone the boundary', t => {
  const { store, doc, change, history } = fixture(t);
  const second = change(599_999);
  const same = change(300_000, { markdown: second.markdown });
  assert.equal(same.changed, false);
  assert.equal(same.revisionId, second.revisionId);
  const third = change(300_000);
  assert.equal(doc.versionId, second.versionId);
  assert.notEqual(third.versionId, second.versionId);
  assert.deepEqual(history().map(v => [v.revisionId, v.saveCount, v.startedAt, v.createdAt]), [
    [third.revisionId, 1, third.updatedAt, third.updatedAt], [second.revisionId, 2, doc.updatedAt, second.updatedAt],
  ]);
  assert.deepEqual(history(doc.versionId).map(v => v.revisionId), [second.revisionId, doc.revisionId]);
  assert.equal(store.read(doc.id, doc.revisionId).markdown, 'a');
  assert.equal(store.byRevision(second.revisionId).versionId, doc.versionId);
});

test('the maximum editing span is one hour even across midnight; explicit save closes the current group', t => {
  const { doc, change, history } = fixture(t);
  for (let i = 0; i < 11; i++) assert.equal(change(300_000).versionId, doc.versionId);
  assert.equal(change(299_999).versionId, doc.versionId);
  const next = change(1);
  assert.notEqual(next.versionId, doc.versionId);
  assert.equal(change(0, { saveKind: 'explicit', title: 'Revised' }).versionId, next.versionId);
  const after = change(0);
  assert.notEqual(after.versionId, next.versionId);
  assert.notEqual(change(0, { editSessionId: randomUUID() }).versionId, after.versionId);
  assert.deepEqual(history().map(v => v.saveCount), [1, 1, 2, 13]);
});

test('only adjacent saves by the same editor can join; model runs and explicit commits are distinct', t => {
  const { change, editor, history } = fixture(t);
  change(0, {}, 'ambient');
  change(7_200_000, {}, 'ambient');
  change(0, { editSessionId: 'different-run' }, 'ambient');
  change(0, {}, 'ambient');
  change(0);
  change(0, { editSessionId: editor }, 'ambient');
  change(0, { saveKind: 'explicit' }, 'chat');
  change(0, { saveKind: 'explicit' }, 'chat');
  change(0, {}, 'chat');
  assert.deepEqual(history().map(v => [v.createdBy, v.saveCount]), [
    ['chat', 1], ['chat', 1], ['chat', 1], ['ambient', 1], ['user', 1],
    ['ambient', 1], ['ambient', 1], ['ambient', 2], ['user', 1],
  ]);
});

test('conflict detection uses the exact intermediate base and restore is a separate, pinned version', t => {
  const { store, doc, editor, change, history } = fixture(t);
  const middle = change(1000, { markdown: 'A\nB' });
  const newest = change(1000, { markdown: 'C\nB' });
  const proposal = { baseRevisionId: middle.revisionId, markdown: 'D\nB' };
  assert.throws(() => store.edit(doc.id, proposal, 'chat'), { status: 409 });
  const merged = store.edit(doc.id, { ...proposal, markdown: 'A\nD' }, 'chat').document;
  assert.equal(merged.markdown, 'C\nD');
  assert.throws(() => store.restore(doc.id, { baseRevisionId: newest.revisionId, revisionId: middle.revisionId }, 'user'), { status: 409 });
  const restore = { baseRevisionId: merged.revisionId, revisionId: middle.revisionId, operationId: randomUUID() };
  const restored = store.restore(doc.id, restore, 'user');
  assert.equal(restored.markdown, middle.markdown);
  assert.equal(history()[0].restoredFrom, middle.revisionId);
  assert.notEqual(restored.versionId, middle.versionId);
  const after = change(1000, { editSessionId: editor });
  assert.notEqual(after.versionId, restored.versionId);
  const replay = store.restore(doc.id, restore, 'user');
  assert.equal(replay.replayed, true);
  assert.equal(replay.revisionId, restored.revisionId);
  assert.equal(store.read(doc.id).revisionId, after.revisionId);
  assert.equal(store.read(doc.id, middle.revisionId).markdown, middle.markdown);
  assert.deepEqual(history().map(v => v.saveCount), [1, 1, 1, 3]);
});

test('old databases keep every save separate; new receipts and active groups survive a process restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'documents.sqlite');
  const legacy = new DatabaseSync(path);
  const id = randomUUID(), v1 = randomUUID(), v2 = randomUUID();
  const at = '2026-05-01T00:00:00Z';
  legacy.exec(`CREATE TABLE artifact_documents (id TEXT PRIMARY KEY, head TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
    CREATE TABLE artifact_document_revisions (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, artifact_id TEXT NOT NULL REFERENCES artifact_documents(id),
      parent_id TEXT, title TEXT NOT NULL, markdown TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL) STRICT;`);
  legacy.prepare('INSERT INTO artifact_documents VALUES (?,?,?,?)').run(id, v2, at, at);
  const put = legacy.prepare(`INSERT INTO artifact_document_revisions VALUES (NULL,?,?,?,'Title',?,?,'user')`);
  put.run(v1, id, null, 'old', at);
  put.run(v2, id, v1, 'new', at);
  legacy.close();
  let store = createArtifactStore(path);
  t.after(() => store.close());
  assert.deepEqual(store.revisions(id).items.map(row => row.versionId), [v2, v1]);
  assert.equal(store.read(id, v1).markdown, 'old');
  const input = { editSessionId: randomUUID(), operationId: randomUUID(), title: 'Once', markdown: '1' };
  const created = store.create(input, 'user');
  const save = { editSessionId: input.editSessionId, operationId: randomUUID(), baseRevisionId: created.revisionId, markdown: '2' };
  const edited = store.edit(created.id, save, 'user').document;
  store.close();
  store = createArtifactStore(path);
  const last = store.edit(created.id, { ...save, operationId: randomUUID(), baseRevisionId: edited.revisionId, markdown: '3' }, 'user').document;
  assert.equal(store.create(input, 'user').id, created.id);
  assert.equal(store.edit(created.id, save, 'user').document.revisionId, edited.revisionId);
  assert.equal(store.read(created.id).revisionId, last.revisionId);
  assert.equal(store.revisions(created.id).items[0].saveCount, 3);
  assert.equal(store.documents().length, 2);
  assert.throws(() => store.create({ ...input, title: 'Not the same' }, 'user'), { status: 409 });
  assert.throws(() => store.edit(id, { ...save, baseRevisionId: v2 }, 'user'), { status: 409 });
  assert.throws(() => store.revisions(id, created.versionId), { status: 404 });
  assert.throws(() => store.edit(created.id, { ...save, operationId: 'bad' }, 'user'), { status: 400 });
  assert.throws(() => store.edit(created.id, { ...save, editSessionId: 'bad' }, 'user'), { status: 400 });
});

test('eleven saves in a mixed editing session produce seven new versions without changing a pinned draft', t => {
  const { store, doc, change, history } = fixture(t);
  const manual = randomUUID();
  const minute = 60_000;
  change(0, { editSessionId: manual, markdown: 'A\nb' });
  const pinned = change(2 * minute, { editSessionId: manual, markdown: 'A\nB' });
  const user = change(3 * minute, { editSessionId: manual, markdown: 'mine\nB' });
  const model = change(minute, { baseRevisionId: pinned.revisionId, markdown: 'A\nmodel' }, 'chat');
  assert.equal(model.markdown, 'mine\nmodel');
  const override = change(minute, { editSessionId: manual, baseRevisionId: user.revisionId, markdown: 'mine\nmanual' });
  assert.equal(override.concurrentHuman, undefined);
  assert.equal(override.markdown, 'mine\nmanual');
  const afterSave = randomUUID();
  change(2 * minute, { editSessionId: afterSave });
  change(11 * minute, { editSessionId: afterSave });
  for (let i = 0; i < 3; i++) change(40_000, { editSessionId: 'run' }, 'ambient');
  const restored = store.restore(doc.id, { baseRevisionId: store.read(doc.id).revisionId, revisionId: pinned.revisionId }, 'user');
  assert.deepEqual(history().slice(0, -1).map(v => v.saveCount), [1, 3, 1, 1, 1, 1, 3]);
  assert.equal(restored.markdown, pinned.markdown);
  assert.notEqual(restored.revisionId, pinned.revisionId);
});

test('a delayed manual receipt remembers other human edits, including after a no-op retry', t => {
  const { store, doc, change, history } = fixture(t);
  const another = change(10, { editSessionId: randomUUID(), title: 'Manual title', markdown: doc.markdown });
  const edit = { operationId: randomUUID(), baseRevisionId: doc.revisionId, markdown: doc.markdown };
  const same = store.edit(doc.id, edit, 'user').document;
  assert.equal(same.changed, false);
  assert.equal(same.concurrentHuman, true);
  assert.equal(same.revisionId, another.revisionId);
  const next = change(20, {}, 'chat');
  const retry = store.edit(doc.id, edit, 'user').document;
  assert.deepEqual(retry, { ...same, replayed: true });
  assert.equal(store.read(doc.id).revisionId, next.revisionId);
  assert.equal(history().length, 3);
});
