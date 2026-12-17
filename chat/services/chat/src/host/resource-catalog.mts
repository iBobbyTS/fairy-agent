import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileIdPattern, type ChatFile } from './files.mjs';

// Who made a version of a file: the user through the app, a Chat turn, or an Ambient run.
export type RevisionActor = 'user' | 'chat' | 'ambient';

export type Producer = 'run_python' | 'run_container' | 'imagegen';
export interface ResourceRevision {
  producer?: Producer;
  resourceId: string;
  revisionId: string;
  parentRevisionId: string | null;
  name: string;
  bytes: number;
  mediaType: string;
  createdBy?: RevisionActor;
  createdAt?: number;
}

// The actor of a file revision, for a ledger that predates the column. Existing versions were all made by the
// user (uploads and project sources) or by a Chat turn (sandbox and container deliverables); which one is read
// from the message that carries the file when it is known, and is otherwise left unstated.
const actorColumn = `ALTER TABLE resource_revisions ADD COLUMN created_by TEXT`;
const atColumn = `ALTER TABLE resource_revisions ADD COLUMN created_at INTEGER`;

export function createResourceCatalog(path: string) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      BEGIN;
      CREATE TABLE IF NOT EXISTS resources (
        resource_id TEXT NOT NULL PRIMARY KEY
      ) STRICT;
      CREATE TABLE IF NOT EXISTS resource_revisions (
        ordinal INTEGER PRIMARY KEY,
        revision_id TEXT NOT NULL UNIQUE,
        resource_id TEXT NOT NULL REFERENCES resources(resource_id),
        parent_revision_id TEXT,
        name TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        media_type TEXT NOT NULL,
        UNIQUE(resource_id, revision_id),
        FOREIGN KEY(resource_id, parent_revision_id) REFERENCES resource_revisions(resource_id, revision_id),
        CHECK (parent_revision_id IS NULL OR parent_revision_id <> revision_id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS resource_initial_revision
        ON resource_revisions(resource_id) WHERE parent_revision_id IS NULL;
      CREATE INDEX IF NOT EXISTS resource_revision_order ON resource_revisions(resource_id, ordinal);
      CREATE TABLE IF NOT EXISTS resource_management (
        resource_id TEXT PRIMARY KEY REFERENCES resources(resource_id),
        display_name TEXT,
        removed INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS resource_origin (
        revision_id TEXT PRIMARY KEY REFERENCES resource_revisions(revision_id),
        project_id TEXT
      ) STRICT;
      COMMIT;
    `);
    // A ledger made before versions recorded their maker gains the columns in place; its rows stay valid.
    const columns = db.prepare("SELECT name FROM pragma_table_info('resource_revisions')").all() as { name: string }[];
    if (!columns.some(column => column.name === 'created_by')) db.exec(actorColumn);
    if (!columns.some(column => column.name === 'created_at')) db.exec(atColumn);
    if (!columns.some(column => column.name === 'producer')) db.exec('ALTER TABLE resource_revisions ADD COLUMN producer TEXT');
  } catch (error) {
    db.close();
    throw error;
  }

  const columns = `resource_id AS resourceId, revision_id AS revisionId, parent_revision_id AS parentRevisionId,
    name, bytes, media_type AS mediaType, created_by AS createdBy, created_at AS createdAt, producer`;
  const findRevision = db.prepare(`SELECT ${columns} FROM resource_revisions WHERE revision_id = ?`);
  const listRevisions = db.prepare(`SELECT ${columns} FROM resource_revisions WHERE resource_id = ? ORDER BY ordinal`);
  const recentRevisions = db.prepare(`SELECT ${columns} FROM resource_revisions ORDER BY ordinal DESC`);
  const insertResource = db.prepare('INSERT INTO resources (resource_id) VALUES (?)');
  const managed = db.prepare('SELECT display_name AS name, removed FROM resource_management WHERE resource_id = ?');
  const origin = db.prepare('SELECT project_id AS projectId FROM resource_origin WHERE revision_id = ?');
  const setOrigin = db.prepare('INSERT OR IGNORE INTO resource_origin VALUES (?, ?)');
  const insertRevision = db.prepare(`
    INSERT INTO resource_revisions (revision_id, resource_id, parent_revision_id, name, bytes, media_type, created_by, created_at, producer)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // A version that records no maker or no time reads back without them, as one never states them. The value
  // is read from the ledger each time, so a version reads the same before a reopen as after it.
  // A version that records no maker or no time reads back without them, as one never states them. Every read
  // goes through here, so a version reads the same from lookup and from a history list, before a reopen as after.
  function normalize(row: Omit<ResourceRevision, 'createdBy' | 'createdAt'> &
    { createdBy?: string | null; createdAt?: number | null }): ResourceRevision {
    const { createdBy, createdAt, producer, ...rest } = row;
    return { ...rest, ...(producer && { producer }),
      ...(createdBy && { createdBy: createdBy as RevisionActor }),
      ...(createdAt !== null && createdAt !== undefined && { createdAt }) };
  }
  function readRevision(revisionId: string): ResourceRevision | undefined {
    const row = findRevision.get(revisionId) as unknown as (Omit<ResourceRevision, 'createdBy' | 'createdAt'> &
      { createdBy?: string | null; createdAt?: number | null }) | undefined;
    return row && normalize(row);
  }

  function register(file: ChatFile, { replaces, createdBy, producer, createdAt = Date.now() }: {
    replaces?: string; producer?: Producer; createdBy?: RevisionActor; createdAt?: number;
  } = {}): ResourceRevision {
    const { id: revisionId, name, bytes, mediaType } = file;
    if (!fileIdPattern.test(revisionId) || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error('Invalid file metadata for a resource revision.');
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = readRevision(revisionId);
      if (existing) {
        if (existing.name !== name || existing.bytes !== bytes || existing.mediaType !== mediaType ||
            (replaces !== undefined && existing.parentRevisionId !== replaces)) {
          throw new Error('File revision already registered with different metadata or parent.');
        }
        db.exec('COMMIT');
        return existing;
      }

      const parent = replaces === undefined ? undefined : readRevision(replaces);
      if (replaces !== undefined && !parent) throw new Error('Base file revision not found.');
      const resourceId = parent?.resourceId ?? randomUUID();
      const parentRevisionId = parent?.revisionId ?? null;
      if (!parent) insertResource.run(resourceId);
      insertRevision.run(revisionId, resourceId, parentRevisionId, name, bytes, mediaType, createdBy ?? null, createdAt, producer ?? null);
      db.exec('COMMIT');
      return { resourceId, revisionId, parentRevisionId, name, bytes, mediaType,
        ...(createdBy && { createdBy }), ...(producer && { producer }), createdAt };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    register,
    lookup: readRevision,
    origin(revisionId: string) {
      return origin.get(revisionId) as { projectId: string | null } | undefined;
    },
    recordOrigin(revisionId: string, projectId: string | null) {
      setOrigin.run(revisionId, projectId);
    },
    management(resourceId: string) {
      return managed.get(resourceId) as { name: string | null; removed: number } | undefined;
    },
    removed(revisionId: string) {
      const revision = readRevision(revisionId);
      return Boolean(revision && managed.get(revision.resourceId)?.removed);
    },
    rename(resourceId: string, name: string) {
      db.prepare(`INSERT INTO resource_management(resource_id,display_name) VALUES(?,?)
        ON CONFLICT(resource_id) DO UPDATE SET display_name=excluded.display_name`).run(resourceId, name);
    },
    remove(resourceId: string) {
      db.prepare(`INSERT INTO resource_management(resource_id,removed) VALUES(?,1)
        ON CONFLICT(resource_id) DO UPDATE SET removed=1`).run(resourceId);
    },
    revisions(resourceId: string): ResourceRevision[] {
      const rows = listRevisions.all(resourceId) as unknown as (Omit<ResourceRevision, 'createdBy' | 'createdAt'> &
        { createdBy?: string | null; createdAt?: number | null })[];
      return rows.map(normalize);
    },
    allRevisions(): ResourceRevision[] {
      return (recentRevisions.all() as unknown as (Omit<ResourceRevision, 'createdBy' | 'createdAt'> &
        { createdBy?: string | null; createdAt?: number | null })[]).map(normalize);
    },
    close() { db.close(); },
  };
}
