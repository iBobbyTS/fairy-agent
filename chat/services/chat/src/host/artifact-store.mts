import { mergeText } from '@agent/contracts/document-merge';
import { validDraftId } from './attached-artifacts.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileIdPattern } from './files.mjs';
import { HttpError, type RequestBody } from './http.mjs';

type Actor = 'user' | 'chat' | 'ambient';
export type ArtifactSource = { assistantId?: string; assistantName?: string; threadId?: string; branchId?: string; projectId?: string };
export type ArtifactDocument = {
  id: string; kind: 'document'; title: string; revisionId: string; versionId: string; markdown: string;
  createdAt: string; updatedAt: string; createdBy: Actor; source?: ArtifactSource;
};
export type DocumentSave = ArtifactDocument & { changed: boolean; replayed?: true; concurrentHuman?: true };
type SaveKind = 'auto' | 'explicit' | 'restore';
type SaveContext = { session: string | null; kind: SaveKind };
type WriteResult = { previous: string | null; document: DocumentSave };

function saveContext(input: RequestBody, actor: Actor): SaveContext {
  const session = input.editSessionId;
  if (session !== undefined && (typeof session !== 'string' || !session.trim() || session.length > 256 ||
      (actor === 'user' && !fileIdPattern.test(session)))) throw new HttpError(400, 'Invalid editor session.');
  const kind = actor === 'ambient' ? 'auto' : input.saveKind ?? 'auto';
  if (kind !== 'auto' && kind !== 'explicit') throw new HttpError(400, 'Invalid document save kind.');
  return { session: session ?? null, kind };
}

export type ArtifactEmailDraft = {
  id: string; kind: 'email_draft'; accountId: string; draftId: string; title: string; updatedAt: string; source?: ArtifactSource;
};

export const maxMarkdownBytes = 256 * 1024;
const titleLimit = 240;

export function titleOf(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > titleLimit || /[\u0000-\u001f\u007f\p{Cs}]/u.test(value)) {
    throw new HttpError(400, 'Enter a title of up to 240 characters.');
  }
  return value.trim();
}

export function markdownOf(value: unknown) {
  if (typeof value !== 'string' || !value.isWellFormed()) throw new HttpError(400, 'Enter valid Unicode Markdown text.');
  if (Buffer.byteLength(value) > maxMarkdownBytes) throw new HttpError(413, 'Markdown documents can be up to 256 KiB.');
  return value;
}

type Content = Pick<ArtifactDocument, 'title' | 'markdown'>;

export function mergeDocument(base: Content, current: Content, proposal: Content, preferProposal = false): Content {
  const { title, markdown } = proposal;
  const merged = mergeText(base.markdown, current.markdown, markdown, preferProposal);
  const renamed = title !== base.title && current.title !== base.title && title !== current.title;
  if (merged === undefined || (renamed && !preferProposal)) {
    throw new HttpError(409, 'The same text or title changed. Nothing was saved. Read the latest document and preserve the user’s changes.');
  }
  return { title: title === base.title ? current.title : title, markdown: markdownOf(merged) };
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

export function createArtifactStore(path: string, now = Date.now) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      BEGIN IMMEDIATE;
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
      CREATE TABLE IF NOT EXISTS artifact_document_operations (
        actor TEXT NOT NULL, operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        revision_id TEXT NOT NULL REFERENCES artifact_document_revisions(id), changed INTEGER NOT NULL, concurrent_human INTEGER NOT NULL,
        PRIMARY KEY(actor, operation_id)
      ) STRICT;
    `);
    // Old revisions have no session evidence. Each remains an independent, addressable version.
    const existing = db.prepare("PRAGMA table_info(artifact_document_revisions)").all();
    for (const name of ['version_id', 'edit_session_id', 'save_kind', 'restored_from']) {
      if (!existing.some(column => column.name === name)) {
        db.exec(`ALTER TABLE artifact_document_revisions ADD COLUMN ${name} TEXT`);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS artifact_version_history ON artifact_document_revisions(artifact_id, coalesce(version_id, id), ordinal); COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }

  const columns = `d.id, 'document' AS kind, r.title, r.id AS revisionId, coalesce(r.version_id, r.id) AS versionId, r.markdown,
    d.created_at AS createdAt, r.created_at AS updatedAt, r.created_by AS createdBy`;
  const summaryColumns = `d.id, 'document' AS kind, r.title, r.id AS revisionId, coalesce(r.version_id, r.id) AS versionId,
    d.created_at AS createdAt, r.created_at AS updatedAt, r.created_by AS createdBy,
    length(cast(r.markdown AS BLOB)) AS bytes`;
  const head = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.id=d.head WHERE d.id=?`);
  const revision = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.artifact_id=d.id WHERE d.id=? AND r.id=?`);
  const byRevision = db.prepare(`SELECT ${columns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.artifact_id=d.id WHERE r.id=?`);
  const since = db.prepare(`SELECT title, markdown, created_by AS createdBy FROM artifact_document_revisions
    WHERE artifact_id=? AND ordinal > (SELECT ordinal FROM artifact_document_revisions WHERE id=?) ORDER BY ordinal`);
  const currentHead = db.prepare('SELECT head FROM artifact_documents WHERE id=?');
  function currentRevision(id: string) {
    const revisionId = currentHead.get(id)?.head;
    if (typeof revisionId !== 'string') throw new HttpError(404, 'Document not found.');
    return revisionId;
  }
  const list = db.prepare(`SELECT ${summaryColumns} FROM artifact_documents d JOIN artifact_document_revisions r ON r.id=d.head ORDER BY d.updated_at DESC, d.id`);
  const historyFields = `r.id AS revisionId, coalesce(r.version_id, r.id) AS versionId, r.title,
    r.created_at AS createdAt, r.created_by AS createdBy, r.restored_from AS restoredFrom`;
  const history = db.prepare(`SELECT ${historyFields}, first.created_at AS startedAt, groups.saves AS saveCount
    FROM (SELECT max(ordinal) AS last, count(*) AS saves FROM artifact_document_revisions
          WHERE artifact_id=? GROUP BY coalesce(version_id, id)) AS groups
    JOIN artifact_document_revisions r ON r.ordinal=groups.last
    JOIN artifact_document_revisions first ON first.id=coalesce(r.version_id, r.id)
    ORDER BY r.ordinal DESC`);
  const checkpoints = db.prepare(`SELECT ${historyFields}, r.created_at AS startedAt, 1 AS saveCount
    FROM artifact_document_revisions r WHERE r.artifact_id=? AND coalesce(r.version_id, r.id)=? ORDER BY r.ordinal DESC`);
  const membership = db.prepare(`SELECT r.edit_session_id AS session, r.save_kind AS kind, first.created_at AS startedAt
    FROM artifact_document_revisions r JOIN artifact_document_revisions first ON first.id=r.version_id WHERE r.id=?`);
  const receipt = db.prepare(`SELECT o.fingerprint, o.changed, o.concurrent_human, r.artifact_id AS id, r.id AS revisionId, r.parent_id AS parent
    FROM artifact_document_operations o JOIN artifact_document_revisions r ON r.id=o.revision_id
    WHERE o.actor=? AND o.operation_id=?`);
  const acknowledge = db.prepare('INSERT INTO artifact_document_operations(actor, operation_id, fingerprint, revision_id, changed, concurrent_human) VALUES (?,?,?,?,?,?)');
  const insertDoc = db.prepare('INSERT INTO artifact_documents VALUES (?, ?, ?, ?)');
  const insertRevision = db.prepare(`INSERT INTO artifact_document_revisions (id,artifact_id,parent_id,title,markdown,created_at,created_by,
    version_id,edit_session_id,save_kind,restored_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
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

  // Receipts reference immutable snapshots, so a retry cannot restore an obsolete head or duplicate the body.
  function write(actor: Actor, action: 'create' | 'edit' | 'restore', id: string | null, input: RequestBody,
    work: () => WriteResult): WriteResult {
    const op = input.operationId;
    if (op === undefined) return atomic(work);
    if (typeof op !== 'string' || !(fileIdPattern.test(op) || (actor === 'ambient' && /^[a-f0-9]{64}$/.test(op)))) {
      throw new HttpError(400, 'Invalid document operation.');
    }
    const { editSessionId, saveKind, baseRevisionId, revisionId, title, markdown } = input;
    const fingerprint = createHash('sha256').update(JSON.stringify({ action, id, editSessionId, saveKind,
      baseRevisionId, revisionId, title, markdown, source: action === 'create' ? originOf(input.source) : undefined })).digest('hex');
    return atomic(() => {
      const prior = receipt.get(actor, op);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new HttpError(409, 'This operation already saved a different request.');
        const doc = requireDocument(String(prior.id), String(prior.revisionId));
        const previous = prior.changed ? prior.parent as string | null : doc.revisionId;
        return { previous, document: { ...doc, changed: Boolean(prior.changed), replayed: true,
          ...(prior.concurrent_human ? { concurrentHuman: true } : {}) } };
      }
      const result = work();
      acknowledge.run(actor, op, fingerprint, result.document.revisionId, Number(result.document.changed),
        Number(Boolean(result.document.concurrentHuman)));
      return result;
    });
  }

  function save(doc: ArtifactDocument, parent: string | null, context: SaveContext, restoredFrom?: string): DocumentSave {
    insertRevision.run(doc.revisionId, doc.id, parent, doc.title, doc.markdown, doc.updatedAt, doc.createdBy,
      doc.versionId, context.session, context.kind, restoredFrom ?? null);
    return { ...doc, changed: true };
  }

  function continues(doc: ArtifactDocument, actor: Actor, context: SaveContext, at: number) {
    if (!context.session || context.kind === 'restore' || actor !== doc.createdBy || actor === 'chat') return false;
    const prior = membership.get(doc.revisionId);
    if (!prior || prior.session !== context.session || prior.kind !== 'auto') return false;
    return actor === 'ambient' || (at - Date.parse(doc.updatedAt) < 10 * 60_000 && at - Date.parse(String(prior.startedAt)) < 60 * 60_000);
  }

  function advance(doc: ArtifactDocument, title: string, markdown: string, createdBy: Actor, context: SaveContext, restoredFrom?: string): WriteResult {
    const previous = doc.revisionId;
    if (doc.title === title && doc.markdown === markdown) return { previous, document: { ...doc, changed: false } };
    const at = now();
    const revisionId = randomUUID();
    const versionId = continues(doc, createdBy, context, at) ? doc.versionId : revisionId;
    const next = { ...doc, revisionId, versionId, updatedAt: new Date(at).toISOString(), title, markdown, createdBy };
    const document = save(next, previous, context, restoredFrom);
    updateDoc.run(revisionId, next.updatedAt, doc.id);
    return { previous, document };
  }

  return {
    read, requireDocument, currentRevision,
    byRevision(id: string) { return byRevision.get(id) as ArtifactDocument | undefined; },
    isCurrentDocument(id: string, revisionId: string) { return currentHead.get(id)?.head === revisionId; },
    documents() { return (list.all() as unknown as (Omit<ArtifactDocument, 'markdown'> & { bytes: number })[]).map(item => withOrigin(item)); },
    emailDrafts() { return (drafts.all() as unknown as ArtifactEmailDraft[]).map(item => withOrigin(item)); },
    emailDraft(id: string) { return withOrigin(draftById.get(id) as ArtifactEmailDraft | undefined); },
    revisions(id: string, versionId?: string) {
      currentRevision(id);
      if (versionId === undefined) return { items: history.all(id) };
      const items = checkpoints.all(id, identifier(versionId, 'version ID'));
      if (!items.length) throw new HttpError(404, 'Document version not found.');
      return { items };
    },
    create(input: RequestBody, createdBy: Actor) {
      const title = titleOf(input.title);
      const markdown = markdownOf(input.markdown);
      const context = saveContext(input, createdBy);
      const source = originOf(input.source);
      return write(createdBy, 'create', null, input, () => {
        const id = randomUUID();
        const revisionId = randomUUID();
        const at = new Date(now()).toISOString();
        insertDoc.run(id, revisionId, at, at);
        if (source) saveOrigin.run(id, JSON.stringify(source));
        const document = save({ id, kind: 'document', title, revisionId, versionId: revisionId, markdown,
          createdAt: at, updatedAt: at, createdBy, source }, null, context);
        return { previous: null, document };
      }).document;
    },
    edit(id: string, input: RequestBody, actor: Actor) {
      const context = saveContext(input, actor);
      return write(actor, 'edit', id, input, () => {
        const baseId = identifier(input.baseRevisionId, 'document version');
        const doc = requireDocument(id);
        const base = doc.revisionId === baseId ? doc : requireDocument(id, baseId);
        if (input.title === undefined && input.markdown === undefined) throw new HttpError(400, 'Supply a title or document text.');
        let proposal = {
          title: input.title === undefined ? base.title : titleOf(input.title),
          markdown: input.markdown === undefined ? base.markdown : markdownOf(input.markdown),
        };
        let concurrentHuman = false;
        if (base !== doc && actor === 'user') {
          // A later model version must neither hide an earlier human conflict nor block an unrelated manual change.
          let previous: Content = base;
          for (const version of since.iterate(id, baseId) as Iterable<Content & { createdBy: Actor }>) {
            concurrentHuman ||= version.createdBy === 'user';
            proposal = mergeDocument(previous, version, proposal, version.createdBy !== 'user');
            previous = version;
          }
        } else if (base !== doc) proposal = mergeDocument(base, doc, proposal);
        const result = advance(doc, proposal.title, proposal.markdown, actor, context);
        // The editor must not treat another person’s changes as AI text when merging in-flight typing.
        if (concurrentHuman) result.document.concurrentHuman = true;
        return result;
      });
    },
    restore(id: string, input: RequestBody, actor: Actor) {
      return write(actor, 'restore', id, input, () => {
        const doc = current(id, input);
        const picked = requireDocument(id, identifier(input.revisionId, 'revision ID'));
        return advance(doc, picked.title, picked.markdown, actor, { session: null, kind: 'restore' }, picked.revisionId);
      }).document;
    },
    recordEmailDraft(input: RequestBody) {
      const accountId = identifier(input.accountId, 'connector account');
      const draftId = input.draftId;
      if (!validDraftId(draftId)) {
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
