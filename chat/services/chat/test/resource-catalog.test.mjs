import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';

const file = (name = '分析报告.md', bytes = 42) => ({ id: randomUUID(), name, bytes, mediaType: 'text/markdown' });

test('registers original file identity once and reopens immutable revisions from disk', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-resource-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'resources.sqlite');
  const original = file();
  const catalog = createResourceCatalog(path);
  let initial;
  let revised;
  try {
    initial = catalog.register(original, { createdBy: 'user' });
    assert.equal(initial.revisionId, original.id);
    assert.notEqual(initial.resourceId, original.id);
    assert.equal(initial.parentRevisionId, null);
    assert.deepEqual(catalog.register({ ...original }, { createdBy: 'user' }), initial);
    const independent = catalog.register(file(), { createdBy: 'user' });
    assert.notEqual(independent.resourceId, initial.resourceId);
    const replacement = file('分析报告 · 更新.md', 73);
    revised = catalog.register(replacement, { replaces: original.id, createdBy: 'user' });
    assert.equal(revised.resourceId, initial.resourceId);
    assert.equal(revised.parentRevisionId, original.id);
    assert.deepEqual(catalog.register(replacement, { createdBy: 'user' }), revised);
    assert.deepEqual(catalog.register(replacement, { replaces: original.id, createdBy: 'user' }), revised);
    const sibling = catalog.register(file(), { replaces: original.id, createdBy: 'user' });
    assert.deepEqual(catalog.revisions(initial.resourceId), [initial, revised, sibling]);
  } finally {
    catalog.close();
  }

  const reopened = createResourceCatalog(path);
  try {
    assert.deepEqual(reopened.lookup(original.id), initial);
    assert.deepEqual(reopened.lookup(revised.revisionId), revised);
    assert.deepEqual(reopened.register(original, { createdBy: 'user' }), initial);
    assert.equal(reopened.revisions(initial.resourceId).length, 3);
  } finally {
    reopened.close();
  }
});

test('rejects conflicting metadata and parent assertions without changing the catalog', () => {
  const catalog = createResourceCatalog(':memory:');
  try {
    const original = file();
    const stable = catalog.register(original, { createdBy: 'user' });
    const other = catalog.register(file(), { createdBy: 'user' });
    const childFile = file();
    const child = catalog.register(childFile, { replaces: original.id, createdBy: 'user' });
    for (const changed of [{ name: 'different.md' }, { bytes: 51 }, { mediaType: 'text/plain' }]) {
      assert.throws(() => catalog.register({ ...original, ...changed }, { createdBy: 'user' }), /different metadata or parent/);
    }
    assert.throws(() => catalog.register(childFile, { replaces: other.revisionId, createdBy: 'user' }), /different metadata or parent/);
    const unregistered = file();
    assert.throws(() => catalog.register(unregistered, { replaces: randomUUID(), createdBy: 'user' }), /Base file revision not found/);
    assert.equal(catalog.lookup(unregistered.id), undefined);
    assert.deepEqual(catalog.revisions(stable.resourceId), [stable, child]);
    assert.deepEqual(catalog.revisions(other.resourceId), [other]);
    assert.equal(catalog.register(unregistered, { createdBy: 'user' }).parentRevisionId, null);
  } finally {
    catalog.close();
  }
});

test('a file version records who made it and when, so the history is one timeline across its makers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-resource-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'resources.sqlite');
  const original = file();
  const catalog = createResourceCatalog(path);
  let initial;
  let byChat;
  let byAmbient;
  try {
    initial = catalog.register(original, { createdBy: 'user' });
    assert.equal(initial.createdBy, 'user');
    assert.ok(Number.isSafeInteger(initial.createdAt));

    // The user, a Chat turn and an Ambient run each replace the file; all belong to the one resource, and each
    // version keeps the time it gives, so the history is one ordered timeline across all three.
    const userFile = file('draft-user.md', 10);
    const byUser = catalog.register(userFile, { replaces: original.id, createdBy: 'user', createdAt: 1_700_000_000_000 });
    const chatFile = file('draft-chat.md', 20);
    byChat = catalog.register(chatFile, { replaces: byUser.revisionId, createdBy: 'chat', createdAt: 1_700_000_000_001 });
    byAmbient = catalog.register(file('draft-ambient.md', 30),
      { replaces: byChat.revisionId, createdBy: 'ambient', createdAt: 1_700_000_000_002 });
    assert.equal(byUser.createdBy, 'user');
    assert.equal(byChat.createdBy, 'chat');
    assert.equal(byAmbient.createdBy, 'ambient');
    const history = catalog.revisions(initial.resourceId);
    assert.deepEqual(history.map(revision => revision.createdBy), ['user', 'user', 'chat', 'ambient']);
    // The first version carries the moment of the test; the rest keep the times they were given.
    assert.deepEqual(history.map(revision => revision.createdAt?.toString().slice(0, 5)),
      [initial.createdAt.toString().slice(0, 5), '17000', '17000', '17000']);
    assert.deepEqual(history.map(revision => revision.createdAt).slice(1), [1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002]);

    // Naming the same file again, even under another maker, does not rewrite who made it or when.
    assert.deepEqual(catalog.register(chatFile, { replaces: byUser.revisionId, createdBy: 'user' }), byChat);
    assert.equal(catalog.lookup(byChat.revisionId).createdBy, 'chat');
    // What lookup returns and what the history lists are the same version.
    assert.deepEqual(catalog.lookup(byChat.revisionId), catalog.revisions(initial.resourceId)[2]);
  } finally {
    catalog.close();
  }

  // The maker and the time survive a reopen, and the default time is a real one.
  const reopened = createResourceCatalog(path);
  try {
    assert.equal(reopened.lookup(byAmbient.revisionId).createdBy, 'ambient');
    assert.equal(reopened.lookup(byChat.revisionId).createdAt, 1_700_000_000_001);
    const timed = reopened.register(file('timed.md', 1), { createdBy: 'user' });
    assert.ok(Number.isSafeInteger(timed.createdAt) && timed.createdAt > 1_600_000_000_000);
  } finally {
    reopened.close();
  }
});

test('an incomplete revision ledger fails closed without changing schema or data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-resource-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'resources.sqlite');
  const legacyId = 'a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5';
  // Write the ledger as it was before this change: no maker and no time on a revision.
  const legacy = new DatabaseSync(path);
  legacy.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE resources (resource_id TEXT NOT NULL PRIMARY KEY) STRICT;
    CREATE TABLE resource_revisions (ordinal INTEGER PRIMARY KEY, revision_id TEXT NOT NULL UNIQUE,
      resource_id TEXT NOT NULL REFERENCES resources(resource_id), parent_revision_id TEXT, name TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0), media_type TEXT NOT NULL, UNIQUE(resource_id, revision_id),
      FOREIGN KEY(resource_id, parent_revision_id) REFERENCES resource_revisions(resource_id, revision_id),
      CHECK (parent_revision_id IS NULL OR parent_revision_id <> revision_id)) STRICT;
    CREATE UNIQUE INDEX resource_initial_revision ON resource_revisions(resource_id) WHERE parent_revision_id IS NULL;
    CREATE INDEX resource_revision_order ON resource_revisions(resource_id, ordinal);
    CREATE TABLE resource_management (resource_id TEXT PRIMARY KEY REFERENCES resources(resource_id),
      display_name TEXT, removed INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE resource_origin (revision_id TEXT PRIMARY KEY REFERENCES resource_revisions(revision_id),
      project_id TEXT) STRICT;
    INSERT INTO resources VALUES ('legacy');`);
  legacy.prepare(`INSERT INTO resource_revisions (revision_id,resource_id,parent_revision_id,name,bytes,media_type)
    VALUES (?,?,?,?,?,?)`).run(legacyId, 'legacy', null, 'old.md', 1, 'text/markdown');
  legacy.close();

  const before = await readFile(path);
  assert.throws(() => createResourceCatalog(path), /Invalid Chat database schema/);
  assert.deepEqual(await readFile(path), before);
});

test('automatic statistics are harmless, but a missing uniqueness index blocks reopening without changes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-resource-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'resources.sqlite');
  const catalog = createResourceCatalog(path);
  const original = catalog.register(file(), { createdBy: 'user' });
  catalog.close();
  const stats = new DatabaseSync(path);
  stats.exec('ANALYZE');
  stats.close();
  const current = createResourceCatalog(path);
  assert.deepEqual(current.lookup(original.revisionId), original);
  current.close();
  const broken = new DatabaseSync(path);
  broken.exec('DROP INDEX resource_initial_revision');
  broken.close();
  const before = await readFile(path);
  assert.throws(() => createResourceCatalog(path), /Invalid Chat database schema/);
  assert.deepEqual(await readFile(path), before);
});
