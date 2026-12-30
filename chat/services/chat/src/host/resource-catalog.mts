import { initializeSchema } from './sqlite-schema.mjs';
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
  createdBy: RevisionActor;
  createdAt: number;
}

type RevisionRow = Omit<ResourceRevision, 'producer'> & { producer: Producer | null };

export function createResourceCatalog(path: string) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    initializeSchema(db, `
      CREATE TABLE resources (
        resource_id TEXT NOT NULL PRIMARY KEY
      ) STRICT;
      CREATE TABLE resource_revisions (
        ordinal INTEGER PRIMARY KEY,
        revision_id TEXT NOT NULL UNIQUE,
        resource_id TEXT NOT NULL REFERENCES resources(resource_id),
        parent_revision_id TEXT,
        name TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK (bytes >= 0),
        media_type TEXT NOT NULL,
        created_by TEXT NOT NULL CHECK (created_by IN ('user', 'chat', 'ambient')),
        created_at INTEGER NOT NULL,
        producer TEXT CHECK (producer IN ('run_python', 'run_container', 'imagegen')),
        UNIQUE(resource_id, revision_id),
        FOREIGN KEY(resource_id, parent_revision_id) REFERENCES resource_revisions(resource_id, revision_id),
        CHECK (parent_revision_id IS NULL OR parent_revision_id <> revision_id)
      ) STRICT;
      CREATE UNIQUE INDEX resource_initial_revision
        ON resource_revisions(resource_id) WHERE parent_revision_id IS NULL;
      CREATE INDEX resource_revision_order ON resource_revisions(resource_id, ordinal);
      CREATE TABLE resource_management (
        resource_id TEXT PRIMARY KEY REFERENCES resources(resource_id),
        display_name TEXT,
        removed INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE resource_origin (
        revision_id TEXT PRIMARY KEY REFERENCES resource_revisions(revision_id),
        project_id TEXT
      ) STRICT;
    `);
    db.exec('PRAGMA synchronous = FULL');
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

  function normalize({ producer, ...row }: RevisionRow): ResourceRevision {
    return producer ? { ...row, producer } : row;
  }
  function readRevision(revisionId: string): ResourceRevision | undefined {
    const row = findRevision.get(revisionId) as RevisionRow | undefined;
    return row && normalize(row);
  }

  function register(file: Omit<ChatFile, 'resourceId' | 'revisionId'>, { replaces, createdBy, producer, createdAt = Date.now() }: {
    replaces?: string; producer?: Producer; createdBy: RevisionActor; createdAt?: number;
  }): ResourceRevision {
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
      insertRevision.run(revisionId, resourceId, parentRevisionId, name, bytes, mediaType, createdBy, createdAt, producer ?? null);
      db.exec('COMMIT');
      return { resourceId, revisionId, parentRevisionId, name, bytes, mediaType,
        createdBy, ...(producer && { producer }), createdAt };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    register,
    lookup: readRevision,
    available(revisionId: string) {
      const revision = readRevision(revisionId);
      return revision && !managed.get(revision.resourceId)?.removed ? revision : undefined;
    },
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
      return (listRevisions.all(resourceId) as unknown as RevisionRow[]).map(normalize);
    },
    allRevisions(): ResourceRevision[] {
      return (recentRevisions.all() as unknown as RevisionRow[]).map(normalize);
    },
    close() { db.close(); },
  };
}
