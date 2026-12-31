import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createArtifactEdits } from '../dist/host/artifact-edits.mjs';
import { createArtifactStore } from '../dist/host/artifact-store.mjs';
import { artifactTools, createArtifacts } from '../dist/host/artifacts.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'archived-documents-'));
  const path = join(dir, 'artifacts.sqlite');
  let time = Date.parse('2026-06-01T12:00:00Z');
  const open = () => createArtifactStore(path, () => time);
  let store = open();
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function archive() {
    time += 24 * 60 * 60_000;
    await store.archiveHistory();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare(`SELECT r.id, r.pack_id FROM artifact_document_revisions r
        JOIN artifact_revision_packs p ON p.id=r.pack_id`).all();
      return new Map(rows.map(row => [row.id, row.pack_id]));
    } finally { db.close(); }
  }
  return { get store() { return store; }, archive, async restart() { await store.close(); store = open(); } };
}

test('Ambient and Chat can read and edit an archived save inside a version', async t => {
  const { store, archive } = await fixture(t);
  const artifacts = createArtifacts(store, {}, { queue() {}, remove() {} }, false);
  const edits = createArtifactEdits(store, (id, input) => artifacts.edit(id, input, 'chat'));
  const tools = artifactTools(artifacts, { edits });
  const context = { agent: { id: 'chat' }, signal: new AbortController().signal };
  const editSessionId = randomUUID();
  const first = artifacts.create({ editSessionId, title: 'Plan', markdown: '初稿' }, 'user');
  const { id, versionId } = first;
  const pinned = artifacts.edit(id, { editSessionId, baseRevisionId: first.revisionId, markdown: 'draft\nalpha\nbeta' }, 'user');
  const baseRevisionId = pinned.revisionId;
  const head = artifacts.edit(id, { editSessionId, baseRevisionId, markdown: 'mine\nalpha\nbeta' }, 'user');
  const packs = await archive();
  assert.ok(packs.has(baseRevisionId));
  assert.ok(!packs.has(head.revisionId));
  assert.equal(store.read(id, baseRevisionId).markdown, pinned.markdown);
  assert.deepEqual(store.byRevision(baseRevisionId), store.read(id, baseRevisionId));

  const read = async args => JSON.parse((await tools.read.execute({ id, ...args }, context)).text);
  const page = await read({ revision_id: baseRevisionId });
  assert.equal(page.markdown, pinned.markdown);
  const group = await read({ list_revisions: true, version_id: versionId });
  assert.equal(group.current_revision_id, head.revisionId);
  assert.deepEqual(group.revisions.map(row => row.id), [head.revisionId, baseRevisionId, first.revisionId]);

  const ambient = await artifacts.action({ action: 'edit', id, baseRevisionId, old_string: 'alpha', new_string: 'A' },
    'ambient', context.signal);
  assert.equal(ambient.markdown, 'mine\nA\nbeta');
  const saved = await tools.edit.execute({ id, base_revision_id: page.revisionId, old_string: 'beta', new_string: 'B',
    create_revision: true }, context);
  assert.equal(saved.revisionId, store.currentRevision(id));
  assert.equal(store.read(id).markdown, 'mine\nA\nB');
  assert.equal(artifacts.get(id, baseRevisionId).markdown, pinned.markdown);
  assert.doesNotMatch(JSON.stringify([page, group, ambient, saved]),
    /"(?:pack_?id|pack_?offset|inline_?body|body_?bytes|codec|checksum|compressed_?data|raw_?bytes)":/i);
});

test('a delayed human save merges across packs and archived receipts survive restore and restart', async t => {
  const db = await fixture(t);
  const { store } = db;
  const { id, revisionId: baseRevisionId } = store.create({ title: 'Plan', markdown: 'owner\nbudget\nnotes\ndraft' }, 'user');
  const save = (actor, markdown) => store.edit(id, { baseRevisionId: store.currentRevision(id), markdown }, actor).document;
  const owner = save('user', 'Alice\nfixed\nnotes\ndraft');
  for (let i = 1; i <= 15; i++) save('ambient', `Alice\nfixed\nmodel\nround ${i}`);
  const approved = save('user', 'Alice\nfixed\nmodel\napproved');
  const latest = save('chat', 'Alice\nbudget\nmodel\ndraft');
  const packs = await db.archive();
  assert.ok(packs.has(owner.revisionId) && packs.has(approved.revisionId));
  assert.notEqual(packs.get(owner.revisionId), packs.get(approved.revisionId));

  // Chat reverted both human edits. Comparing only the base and head would miss both conflicts.
  for (const markdown of ['owner\nmine\nnotes\ndraft', 'owner\nbudget\nnotes\nmine']) {
    assert.throws(() => store.edit(id, { baseRevisionId, markdown }, 'user'), { status: 409 });
  }
  assert.equal(store.currentRevision(id), latest.revisionId);
  const request = { baseRevisionId, operationId: randomUUID(), markdown: 'owner\nbudget\nmanual\ndraft' };
  const merged = store.edit(id, request, 'user').document;
  assert.equal(merged.markdown, 'Alice\nbudget\nmanual\ndraft');
  assert.equal(merged.concurrentHuman, true);
  const restore = { baseRevisionId: merged.revisionId, revisionId: approved.revisionId, operationId: randomUUID() };
  const restored = store.restore(id, restore, 'user');
  assert.equal(restored.markdown, approved.markdown);
  assert.equal(store.revisions(id).items[0].restoredFrom, approved.revisionId);
  const head = save('user', 'published');
  const history = store.revisions(id);
  const receipts = await db.archive();
  assert.ok(receipts.has(merged.revisionId) && receipts.has(restored.revisionId));
  await db.restart();
  assert.deepEqual(db.store.edit(id, request, 'user').document, { ...merged, replayed: true });
  assert.deepEqual(db.store.restore(id, restore, 'user'), { ...restored, replayed: true });
  assert.deepEqual(db.store.revisions(id), history);
  assert.equal(db.store.read(id, owner.revisionId).markdown, owner.markdown);
  assert.equal(db.store.read(id, approved.revisionId).markdown, approved.markdown);
  assert.equal(db.store.currentRevision(id), head.revisionId);
  assert.equal(db.store.read(id).markdown, head.markdown);
});
