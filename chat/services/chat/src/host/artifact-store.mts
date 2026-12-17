import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileIdPattern } from './files.mjs';
import { HttpError, type RequestBody } from './http.mjs';

type Actor = 'user' | 'chat' | 'ambient';
export type ArtifactSource = { assistantId?: string; assistantName?: string; threadId?: string; branchId?: string; projectId?: string };
export type ArtifactDocument = {
  id: string; kind: 'document'; title: string; revisionId: string; markdown: string;
  createdAt: string; updatedAt: string; createdBy: Actor; source?: ArtifactSource;
};
export type ArtifactEmailDraft = {
  id: string; kind: 'email_draft'; accountId: string; draftId: string; title: string; updatedAt: string; source?: ArtifactSource;
};

export const maxMarkdownBytes = 256 * 1024;
const titleLimit = 240;

function titleOf(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > titleLimit || /[\u0000-\u001f\u007f\p{Cs}]/u.test(value)) {
    throw new HttpError(400, 'Enter a title of up to 240 characters.');
  }
  return value.trim();
}

function markdownOf(value: unknown) {
  if (typeof value !== 'string') throw new HttpError(400, 'Enter Markdown text.');
  if (Buffer.byteLength(value) > maxMarkdownBytes) throw new HttpError(413, 'Markdown documents can be up to 256 KiB.');
  return value;
}

function identifier(value: unknown, label: string) {
  if (typeof value !== 'string' || !fileIdPattern.test(value)) throw new HttpError(400, 'Invalid ' + label + '.');
  return value;
}

function label(value: unknown) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, titleLimit) || undefined : undefined;
}

function originOf(value: unknown): ArtifactSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const input = value as RequestBody;
  const source: ArtifactSource = {};
  for (const field of ['assistantId', 'threadId', 'branchId', 'projectId'] as const) {
    if (typeof input[field] === 'string' && fileIdPattern.test(input[field])) source[field] = input[field];
  }
  if (!Object.keys(source).length) return;
  if (source.assistantId) source.assistantName = label(input.assistantName);
  return source;
}

export function createArtifactStore(path: string) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS artifact_documents (
        id TEXT PRIMARY KEY, head TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_document_revisions (
        ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        artifact_id TEXT NOT NULL REFERENCES artifact_documents(id), parent_id TEXT,
        title TEXT NOT NULL, markdown TEXT NOT NULL, created_at TEXT NOT NULL,
        created_by TEXT NOT NULL CHECK (created_by IN ('user', 'chat', 'ambient'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS artifact_document_history ON artifact_document_revisions(artifact_id, ordinal);
      CREATE TABLE IF NOT EXISTS artifact_email_drafts (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, draft_id TEXT NOT NULL,
        title TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (account_id, draft_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_origins (artifact_id TEXT PRIMARY KEY, source TEXT NOT NULL) STRICT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const columns = `d.id, 'document' AS kind, r.title, r.id AS revisionId, r.markdown,
    d.created_at AS createdAt, r.created_at AS updatedAt, r.created_by AS createdBy`;
  const summaryColumns = `d.id, 'document' AS kind, r.title, r.id AS revisionId,
    d.created_at AS createdAt, r.created_at AS updatedAt, r.created_by AS createdBy,
    length(cast(r.markdown AS BLOB)) AS bytes`;
  const head = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.id=d.head WHERE d.id=?`);
  const revision = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.artifact_id=d.id WHERE d.id=? AND r.id=?`);
  const byRevision = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.artifact_id=d.id WHERE r.id=?`);
  const currentHead = db.prepare('SELECT 1 FROM artifact_documents WHERE id=? AND head=?');
  const list = db.prepare(`SELECT ${summaryColumns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.id=d.head ORDER BY d.updated_at DESC, d.id`);
  const history = db.prepare(`SELECT id AS revisionId, title, created_at AS createdAt, created_by AS createdBy
    FROM artifact_document_revisions WHERE artifact_id=? ORDER BY ordinal DESC`);
  const insertDoc = db.prepare('INSERT INTO artifact_documents VALUES (?, ?, ?, ?)');
  const insertRevision = db.prepare(`INSERT INTO artifact_document_revisions (id,artifact_id,parent_id,title,markdown,created_at,created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const updateDoc = db.prepare('UPDATE artifact_documents SET head=?, updated_at=? WHERE id=?');
  const draftColumns = `id, 'email_draft' AS kind, account_id AS accountId, draft_id AS draftId, title, updated_at AS updatedAt`;
  const draftById = db.prepare(`SELECT ${draftColumns} FROM artifact_email_drafts WHERE id=?`);
  const drafts = db.prepare(`SELECT ${draftColumns} FROM artifact_email_drafts ORDER BY updated_at DESC, id`);
  const saveDraft = db.prepare(`INSERT INTO artifact_email_drafts VALUES (?, ?, ?, coalesce(?, 'Email draft'), ?)
    ON CONFLICT (account_id,draft_id) DO UPDATE SET title=coalesce(?,title), updated_at=excluded.updated_at
    RETURNING ${draftColumns}`);
  const origin = db.prepare('SELECT source FROM artifact_origins WHERE artifact_id=?');
  const saveOrigin = db.prepare('INSERT OR IGNORE INTO artifact_origins VALUES (?, ?)');

  function withOrigin<T extends { id: string }>(item: T): T & { source?: ArtifactSource };
  function withOrigin<T extends { id: string }>(item: T | undefined): (T & { source?: ArtifactSource }) | undefined;
  function withOrigin<T extends { id: string }>(item: T | undefined) {
    if (!item) return;
    const row = origin.get(item.id);
    return row ? { ...item, source: JSON.parse(String(row.source)) as ArtifactSource } : item;
  }

  function atomic<T>(work: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function read(id: string, revisionId?: string) {
    return withOrigin((revisionId === undefined ? head.get(id) : revision.get(id, revisionId)) as ArtifactDocument | undefined);
  }

  function requireDocument(id: string, revisionId?: string) {
    const doc = read(id, revisionId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    return doc;
  }

  function current(id: string, input: RequestBody) {
    const base = identifier(input.baseRevisionId, 'document version');
    const doc = requireDocument(id);
    if (doc.revisionId !== base) throw new HttpError(409, 'The document changed. Open the latest version and try again.');
    return doc;
  }

  function save(doc: ArtifactDocument, parent: string | null) {
    insertRevision.run(doc.revisionId, doc.id, parent, doc.title, doc.markdown, doc.updatedAt, doc.createdBy);
    return doc;
  }

  function advance(doc: ArtifactDocument, title: string, markdown: string, createdBy: Actor) {
    if (doc.title === title && doc.markdown === markdown) return doc;
    const next = { ...doc, revisionId: randomUUID(), updatedAt: new Date().toISOString(), title, markdown, createdBy };
    save(next, doc.revisionId);
    updateDoc.run(next.revisionId, next.updatedAt, next.id);
    return next;
  }

  return {
    read, requireDocument,
    byRevision(id: string) { return byRevision.get(id) as ArtifactDocument | undefined; },
    isCurrentDocument(id: string, revisionId: string) { return Boolean(currentHead.get(id, revisionId)); },
    documents() { return (list.all() as unknown as (Omit<ArtifactDocument, 'markdown'> & { bytes: number })[]).map(item => withOrigin(item)); },
    emailDrafts() { return (drafts.all() as unknown as ArtifactEmailDraft[]).map(item => withOrigin(item)); },
    emailDraft(id: string) { return withOrigin(draftById.get(id) as ArtifactEmailDraft | undefined); },
    revisions(id: string) {
      requireDocument(id);
      return { items: history.all(id) };
    },
    create(input: RequestBody, createdBy: Actor) {
      const title = titleOf(input.title);
      const markdown = markdownOf(input.markdown);
      const id = randomUUID();
      const revisionId = randomUUID();
      const at = new Date().toISOString();
      const source = originOf(input.source);
      return atomic(() => {
        insertDoc.run(id, revisionId, at, at);
        if (source) saveOrigin.run(id, JSON.stringify(source));
        return save({ id, kind: 'document', title, revisionId, markdown, createdAt: at, updatedAt: at, createdBy, source }, null);
      });
    },
    edit(id: string, input: RequestBody, actor: Actor) {
      return atomic(() => {
        const doc = current(id, input);
        let markdown = input.markdown === undefined ? doc.markdown : markdownOf(input.markdown);
        if (input.find !== undefined || input.replace !== undefined) {
          if (input.markdown !== undefined || typeof input.find !== 'string' || !input.find.length || typeof input.replace !== 'string') {
            throw new HttpError(400, 'Supply one exact text selection and its replacement.');
          }
          const first = markdown.indexOf(input.find);
          if (first < 0 || markdown.indexOf(input.find, first + 1) >= 0) {
            throw new HttpError(409, 'The selection is missing or occurs more than once. Read the document and select a unique passage.');
          }
          markdown = markdownOf(markdown.slice(0, first) + input.replace + markdown.slice(first + input.find.length));
        }
        return advance(doc, input.title === undefined ? doc.title : titleOf(input.title), markdown, actor);
      });
    },
    restore(id: string, input: RequestBody, actor: Actor) {
      return atomic(() => {
        const doc = current(id, input);
        const picked = requireDocument(id, identifier(input.revisionId, 'revision ID'));
        return advance(doc, picked.title, picked.markdown, actor);
      });
    },
    recordEmailDraft(input: RequestBody) {
      const accountId = identifier(input.accountId, 'connector account');
      const draftId = input.draftId;
      if (typeof draftId !== 'string' || !draftId.trim() || draftId.length > 2048 || /[\u0000-\u001f\u007f]/.test(draftId)) {
        throw new HttpError(400, 'Invalid mailbox draft ID.');
      }
      const title = label(input.title) ?? null;
      const source = originOf(input.source);
      return atomic(() => {
        const draft = saveDraft.get(randomUUID(), accountId, draftId, title, new Date().toISOString(), title) as unknown as ArtifactEmailDraft | undefined;
        if (!draft) throw new Error('The artifact draft reference was not saved.');
        if (source) saveOrigin.run(draft.id, JSON.stringify(source));
        return withOrigin(draft);
      });
    },
    close() { db.close(); },
  };
}
