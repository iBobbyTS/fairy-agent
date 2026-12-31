import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import zlib from 'node:zlib';
import { createArtifactStore } from '../dist/host/artifact-store.mjs';

const hour = 3_600_000;
const MiB = 1024 * 1024;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-packs-'));
  const path = join(dir, 'documents.sqlite');
  let time = Date.parse('2026-01-02T12:00:00Z');
  const now = () => time;
  const db = new DatabaseSync(path);
  const store = createArtifactStore(path, now);
  let closing;
  const close = () => closing ??= Promise.resolve(store.close());
  t.after(async () => {
    await close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const editSessionId = randomUUID();
  const create = markdown => store.create({ title: '手稿', markdown, editSessionId }, 'user');
  const edit = (doc, markdown) => store.edit(doc.id, { baseRevisionId: doc.revisionId, markdown, editSessionId }, 'user').document;
  const packs = () => db.prepare(`SELECT p.id, p.artifact_id, p.raw_bytes, p.codec, p.checksum, length(p.compressed_data) AS size,
    (SELECT count(*) FROM artifact_document_revisions WHERE pack_id=p.id) AS saves FROM artifact_revision_packs p ORDER BY p.id`).all();
  const inline = doc => db.prepare(`SELECT id, inline_body FROM artifact_document_revisions
    WHERE artifact_id=? AND pack_id IS NULL ORDER BY ordinal`).all(doc.id);
  return { path, now, db, store, close, advance: ms => time += ms, create, edit, packs, inline };
}

test('cold history packs full UTF-8 saves once, independently of version groups, without touching the head', async t => {
  const { store, db, create, edit, advance, packs, inline } = await fixture(t);
  const first = create('');
  const revisions = [first];
  for (let n = 1; n < 18; n++) revisions.push(edit(revisions.at(-1), '甲\0🌍\n' + n + '\r\n' + '节'.repeat(1000)));
  advance(12 * hour);
  const current = edit(revisions.at(-1), 'current');
  const blank = create('');
  edit(blank, 'nonempty');
  const history = store.revisions(first.id);
  advance(12 * hour - 1);
  await store.archiveHistory();
  assert.deepEqual(packs(), []);
  advance(1);
  await Promise.all([store.archiveHistory(), store.archiveHistory()]);
  const initial = packs();
  assert.deepEqual(initial.map(p => p.saves), [16, 2]);
  assert.ok(initial.every(p => p.codec === 'zstd' && p.size < p.raw_bytes));
  assert.deepEqual(inline(first).map(row => row.id), [current.revisionId]);
  assert.equal(db.prepare('SELECT sum(length(cast(inline_body AS BLOB))) AS size FROM artifact_document_revisions WHERE pack_id IS NOT NULL').get().size, 0);
  assert.deepEqual(store.revisions(first.id), history);
  for (const save of revisions) {
    const value = store.requireDocument(first.id, save.revisionId);
    assert.equal(value.markdown, save.markdown);
    assert.equal(value.versionId, save.versionId);
    assert.ok(!('packId' in value) && !('inlineBody' in value));
  }
  advance(12 * hour);
  await store.archiveHistory();
  assert.deepEqual(packs().slice(0, 2), initial);
  assert.equal(packs().length, 3);
  assert.equal(store.read(blank.id, blank.revisionId).markdown, '');
  assert.equal(store.documents().find(v => v.id === first.id).bytes, Buffer.byteLength(current.markdown));
  assert.equal(store.read(first.id).revisionId, current.revisionId);
  edit(current, 'new head');
  await store.archiveHistory();
  assert.deepEqual(packs().slice(0, 2), initial);
  assert.equal(packs().length, 4);
  assert.equal(store.byRevision(current.revisionId).markdown, current.markdown);
});

test('16 MiB excludes the head; crossing it drains to 4 MiB in independent packs of at most 2 MiB', async t => {
  const { store, create, edit, packs, inline } = await fixture(t);
  const text = i => String(i).padStart(256 * 1024, 'x');
  const first = create(text(0));
  let head = first;
  for (let n = 1; n <= 64; n++) head = edit(head, text(n));
  await store.archiveHistory();
  assert.deepEqual(packs(), []);
  store.startArchiving();
  await store.archiveHistory();
  head = edit(head, text(65));
  await t.waitFor(() => assert.equal(packs().length, 7), { timeout: 10_000 });
  const sealed = packs();
  assert.deepEqual(sealed.map(p => p.saves), [8, 8, 8, 8, 8, 8, 1]);
  assert.ok(sealed.every(p => p.raw_bytes <= 2 * MiB && p.saves <= 16));
  const keep = inline(head);
  assert.equal(keep.length, 17);
  assert.equal(keep.at(-1).id, head.revisionId);
  assert.equal(keep.slice(0, -1).reduce((n, row) => n + Buffer.byteLength(row.inline_body), 0), 4 * MiB);
  assert.equal(store.read(first.id, first.revisionId).markdown, first.markdown);
  await store.archiveHistory();
  assert.deepEqual(packs(), sealed);
});

test('a failed pointer swap rolls back every member and its pack without blocking another document', async t => {
  const { store, db, create, edit, advance, packs, inline } = await fixture(t);
  const one = create('first'), two = edit(one, 'second'), current = edit(two, 'head');
  const other = create('other data');
  edit(other, 'other head');
  advance(25 * hour);
  db.exec(`CREATE TRIGGER interrupt_pack BEFORE UPDATE OF pack_id ON artifact_document_revisions
    WHEN OLD.id='${two.revisionId}' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  await assert.rejects(store.archiveHistory(), /interrupted/);
  assert.deepEqual(packs().map(p => p.artifact_id), [other.id]);
  assert.deepEqual(inline(current).map(row => row.inline_body), [one.markdown, two.markdown, current.markdown]);
  db.exec('DROP TRIGGER interrupt_pack');
  await store.archiveHistory();
  assert.equal(packs().length, 2);
  assert.equal(store.read(one.id, two.revisionId).markdown, two.markdown);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a body changed during asynchronous compression is never discarded; the write lock is free', async t => {
  const { store, db, create, edit, advance, packs, inline } = await fixture(t);
  const first = create('A'.repeat(256 * 1024));
  const latest = edit(first, 'current');
  advance(25 * hour);
  const pending = store.archiveHistory();
  await yieldToIO();
  db.prepare('UPDATE artifact_document_revisions SET inline_body=? WHERE id=?').run('different', first.revisionId);
  await assert.rejects(pending, /candidates changed/);
  assert.deepEqual(packs(), []);
  assert.deepEqual(inline(first).map(r => r.inline_body), ['different', latest.markdown]);
});

test('broken frames and misdirected offsets fail closed, without poisoning the head or history metadata', async t => {
  const { store, db, create, edit, advance, packs } = await fixture(t);
  const first = create('one'), second = edit(first, 'two'), head = edit(second, 'three');
  advance(25 * hour);
  await store.archiveHistory();
  const history = store.revisions(first.id);
  const damage = db.prepare('UPDATE artifact_document_revisions SET pack_offset=? WHERE id=?');
  damage.run(0, second.revisionId);
  assert.throws(() => store.read(first.id, second.revisionId), /archive/);
  damage.run(3, second.revisionId);
  assert.equal(store.read(first.id, first.revisionId).markdown, first.markdown);
  db.prepare('UPDATE artifact_revision_packs SET compressed_data=? WHERE id=?').run(Buffer.from('bad'), packs()[0].id);
  assert.throws(() => store.byRevision(first.revisionId), /archive/);
  assert.throws(() => store.restore(first.id, { baseRevisionId: head.revisionId, revisionId: first.revisionId }, 'user'), /archive/);
  assert.equal(store.read(first.id).markdown, head.markdown);
  assert.deepEqual(store.revisions(first.id), history);
});

test('a single merge only inflates each sequential pack once, with no plaintext cache across reads', async t => {
  const { store, create, edit, advance, packs } = await fixture(t);
  const first = create('start');
  let head = first;
  for (let i = 0; i < 34; i++) head = edit(head, String(i));
  advance(25 * hour);
  await store.archiveHistory();
  assert.equal(packs().length, 3);
  const calls = t.mock.method(zlib, 'zstdDecompressSync');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const label = store.revisionLabel(first.revisionId);
  assert.equal(label.id, first.id);
  assert.equal(label.title, first.title);
  assert.equal(store.revisions(first.id).items[0].saveCount, 35);
  assert.equal(calls.mock.callCount(), 0);
  const result = store.edit(first.id, { baseRevisionId: first.revisionId, title: 'Renamed' }, 'user');
  assert.equal(result.document.markdown, head.markdown);
  assert.equal(calls.mock.callCount(), 3);
  store.requireDocument(first.id, first.revisionId);
  assert.equal(calls.mock.callCount(), 4);
});

test('startup and hourly scans cover idle documents; disposal cancels an in-flight pack', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { create, edit, store, close, advance, packs, db, inline } = await fixture(t);
  const first = create('one');
  edit(first, 'new');
  advance(24 * hour);
  const later = create('later');
  edit(later, 'latest');
  store.startArchiving();
  await t.waitFor(() => assert.equal(packs().length, 1));
  await store.archiveHistory();
  advance(24 * hour);
  t.mock.timers.tick(hour);
  await t.waitFor(() => assert.equal(packs().length, 2));
  const last = create('last');
  edit(last, 'unswapped');
  advance(24 * hour);
  await yieldToIO();
  await close();
  assert.equal(packs().length, 2);
  assert.equal(inline(last).length, 2);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('a pre-archive database is rejected without changing its bodies, schema or receipts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-packs-'));
  const path = join(dir, 'documents.sqlite');
  const id = randomUUID(), v1 = randomUUID(), v2 = randomUUID(), editSessionId = randomUUID();
  const at = '2025-04-01T00:00:00.000Z';
  const connection = new DatabaseSync(path);
  try {
    connection.exec(`CREATE TABLE artifact_documents (id TEXT PRIMARY KEY, head TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE artifact_document_revisions (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, artifact_id TEXT NOT NULL REFERENCES artifact_documents(id),
        parent_id TEXT, title TEXT NOT NULL, markdown TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
        version_id TEXT, edit_session_id TEXT, save_kind TEXT, restored_from TEXT) STRICT;
      CREATE TABLE artifact_document_operations (actor TEXT NOT NULL, operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        revision_id TEXT NOT NULL REFERENCES artifact_document_revisions(id), changed INTEGER NOT NULL, concurrent_human INTEGER NOT NULL,
        PRIMARY KEY(actor, operation_id)) STRICT;`);
    connection.prepare('INSERT INTO artifact_documents VALUES (?,?,?,?)').run(id, v2, at, at);
    const add = connection.prepare(`INSERT INTO artifact_document_revisions VALUES
      (?,?,?,?,'Old',?,?,'user',?,?,'auto',NULL)`);
    add.run(41, v1, id, null, '固定原稿', at, v1, editSessionId);
    add.run(43, v2, id, v1, 'current', at, v1, editSessionId);
    connection.prepare("INSERT INTO artifact_document_operations VALUES ('user',?,'existing',?,1,0)").run(randomUUID(), v1);
  } finally { connection.close(); }
  const before = await readFile(path);
  assert.throws(() => createArtifactStore(path), /Invalid Chat database schema/);
  assert.deepEqual(await readFile(path), before);
  await rm(dir, { recursive: true, force: true });
});

test('a restart between pressure batches resumes toward the low watermark without rewriting earlier packs', async t => {
  const { store, path, now, db, create, edit, close, packs, inline } = await fixture(t);
  let head = create('initial');
  const body = 'q'.repeat(256 * 1024 - 2);
  for (let i = 0; i <= 64; i++) head = edit(head, body + String(i).padStart(2, '0'));
  db.exec(`CREATE TRIGGER interrupt_next BEFORE INSERT ON artifact_revision_packs
    WHEN EXISTS (SELECT 1 FROM artifact_revision_packs) BEGIN SELECT RAISE(ABORT,'second pack interrupted'); END`);
  await assert.rejects(store.archiveHistory(), /second pack interrupted/);
  const first = packs();
  assert.equal(first.length, 1);
  assert.ok(inline(head).length < 64);
  await close();
  db.exec('DROP TRIGGER interrupt_next');
  const reopened = createArtifactStore(path, now);
  try {
    await reopened.archiveHistory();
    assert.deepEqual(packs()[0], first[0]);
    assert.equal(inline(head).length, 17);
    assert.equal(reopened.read(head.id).markdown, head.markdown);
  } finally { await reopened.close(); }
});
