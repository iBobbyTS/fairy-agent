import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import type { SessionId } from '../../../../packages/runtime/session.mjs';
import type { VisibleMessage } from './chat-search.mjs';
import { isAnswerSummary } from './answer-summary.mjs';
import { HttpError } from './http.mjs';
import { isSafeAnswer, isSummaryResult, safeProse } from './memory-turn.mjs';
import {
  embeddingBatch, enableVectors, maxCosineDistance, queryVector, retryable, retryDelays, splitText,
  vectorBlob, vectorBytes, type Embed, type VectorOptions,
} from './semantic-search.mjs';
import { threadTitle, type Branch, type Thread, type ThreadStore } from './store.mjs';

type MessagesFor = (sessionId: SessionId) => Promise<VisibleMessage[]>;
type SummaryFor = (answerHash: string) => string | undefined;
type Snapshot = {
  generation: number;
  threadId: string;
  sessionId: SessionId;
  title: string;
  ready: boolean;
  failures: number;
  missing?: Map<string, string>;
  controller: AbortController;
  retry?: NodeJS.Timeout;
};
type Match = Omit<VisibleMessage, 'text'> & { body: string; excerpt: string; distance: number };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const key = (thread: Thread, branch: Branch) => `${thread.id}/${branch.id}`;

export function createChatSemanticIndex(options: VectorOptions & { path: string; summaryFor?: SummaryFor },
  store: ThreadStore, messagesFor: MessagesFor) {
  if (!options.embed || !options.loadVectorExtension) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.path, { allowExtension: true });
    if (enableVectors(db, options.loadVectorExtension)) {
      return start(db, options.embed, options.embeddingVersion ?? 'default-256', store, messagesFor, options.summaryFor);
    }
  } catch {
    console.warn('[agent-chat] Could not open the chat semantic index.');
  }
  db?.close();
}

function start(db: DatabaseSync, embed: Embed, version: string, store: ThreadStore, messagesFor: MessagesFor,
  summaryFor?: SummaryFor) {
  // Keep generated summaries keyed by the entire safe answer, independently of the model and
  // recent window. Re-establish visibility through messagesFor before using any cache hit.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS model(version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS vectors(hash TEXT PRIMARY KEY, vector BLOB NOT NULL CHECK(length(vector) = ${vectorBytes}));
    DROP TABLE IF EXISTS selections;
    CREATE TABLE IF NOT EXISTS summaries(answer TEXT PRIMARY KEY, summary TEXT NOT NULL);
    CREATE TEMP TABLE chunks(
      generation INTEGER NOT NULL, hash TEXT, id INTEGER, time INTEGER, role TEXT, body TEXT, excerpt TEXT, answer TEXT
    );
    CREATE INDEX temp.by_answer ON chunks(answer) WHERE answer IS NOT NULL;
    CREATE INDEX temp.by_generation ON chunks(generation, id);
    CREATE INDEX temp.by_hash ON chunks(hash);
    CREATE INDEX temp.by_missing ON chunks(generation, id) WHERE hash IS NULL AND answer IS NOT NULL;
    CREATE TEMP TABLE discarded(hash TEXT PRIMARY KEY);
    CREATE TEMP TRIGGER track_discarded AFTER DELETE ON chunks BEGIN
      INSERT OR IGNORE INTO discarded SELECT OLD.hash WHERE OLD.hash IS NOT NULL;
      INSERT OR IGNORE INTO discarded SELECT OLD.answer WHERE OLD.answer IS NOT NULL;
    END;
  `);
  // Persist a positive fallback decision, not another copy of the long answer. A
  // missing or old invalid summary must never authorize embedding historical prose.
  if (!db.prepare('PRAGMA table_info(summaries)').all().some(column => column.name === 'original')) {
    db.exec('ALTER TABLE summaries ADD COLUMN original INTEGER NOT NULL DEFAULT 0');
  }
  // Legacy caches include assistant full-text vectors, even under the same embedding model.
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
      db.prepare('SELECT version FROM model').get()?.version !== version) {
    db.exec('BEGIN; DELETE FROM vectors; DELETE FROM model; PRAGMA user_version = 1;');
    db.prepare('INSERT INTO model VALUES (?)').run(version);
    db.exec('COMMIT');
  }
  const cached = db.prepare('SELECT 1 FROM vectors WHERE hash = ?');
  const save = db.prepare('INSERT INTO vectors VALUES (?, ?)');
  const lookup = db.prepare('SELECT summary, original FROM summaries WHERE answer = ?');
  const forget = db.prepare('DELETE FROM summaries WHERE answer = ?');
  const remember = db.prepare('INSERT OR REPLACE INTO summaries(answer, summary, original) VALUES (?, ?, ?)');
  const gaps = db.prepare(`SELECT 1 FROM chunks WHERE hash IS NULL AND answer IS NOT NULL
    AND generation = $generation AND id <= $through AND time >= $after AND time < $before LIMIT 1`);
  const holders = db.prepare('SELECT DISTINCT generation FROM chunks WHERE answer = ?');
  const add = db.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const erase = db.prepare('DELETE FROM chunks WHERE generation = ?');
  // A title is evidence only when attached to the latest visible message inside the
  // very same date and reference bounds. Its score competes with body scores as-is.
  const nearest = db.prepare(`
    WITH visible AS MATERIALIZED (
      SELECT rowid AS anchor, hash, id FROM chunks
      WHERE generation = $generation AND id <= $through AND time >= $after AND time < $before
    ), distances AS MATERIALIZED (
      SELECT anchor, vec_distance_cosine(vector, $query) AS distance FROM visible JOIN vectors USING(hash)
      UNION ALL
      SELECT (SELECT anchor FROM visible ORDER BY id DESC, anchor LIMIT 1), vec_distance_cosine(vector, $query)
      FROM chunks JOIN vectors USING(hash) WHERE generation = $generation AND id IS NULL
    )
    SELECT c.id, c.time, c.role, c.body, c.excerpt, d.distance FROM distances d JOIN chunks c ON c.rowid = d.anchor
    WHERE d.distance <= $threshold ORDER BY d.distance, c.time DESC, c.id DESC, d.anchor
  `);

  const lifetime = new AbortController();
  const snapshots = new Map<string, Snapshot>();
  const bySession = new Map<SessionId, Set<string>>();
  const proposed = new Map<SessionId, Map<string, string>>();
  const retired = new Set<number>();
  const pending = new Set<Snapshot>();
  const recent = new Set<Snapshot>();
  let generation = 0;
  let running = false;
  let backfill = true;

  function acceptSummary(sessionId: SessionId, answer: string, summary: string, original: boolean) {
    remember.run(answer, original ? '' : summary, Number(original));
    // A fork may have indexed this answer before its summary arrived.
    const affected = new Set(holders.all(answer).map(row => row.generation));
    if (!affected.size) return;
    const sessions = new Set<SessionId>();
    for (const other of snapshots.values()) {
      if (other.sessionId !== sessionId && affected.has(other.generation)) sessions.add(other.sessionId);
    }
    for (const session of sessions) markSessionDirty(session);
  }

  async function prepare(snapshot: Snapshot) {
    const { signal } = snapshot.controller;
    const rows = await messagesFor(snapshot.sessionId);
    signal.throwIfAborted();
    const missing = new Map<string, string>();
    const incoming = proposed.get(snapshot.sessionId);
    function append(text: string, row?: VisibleMessage) {
      // De-duplicate by the entire visible message, never by a possibly shared summary.
      const body = row ? hash(text.replace(/[\r\n\t]+/g, ' ')) : null;
      let answer: string | null = null;
      let original: string | undefined;
      if (row?.role === 'assistant') {
        const prose = safeProse(text);
        // A generated summary is a search key, never an excerpt. Only show a contiguous
        // locator from the original; cleaning may have removed code or private spans.
        const prefix = prose.slice(0, 400).replace(/[\uD800-\uDBFF]$/, '');
        original = text.includes(prefix) ? prefix + (prefix.length < prose.length ? '…' : '') : '';
        if (isAnswerSummary(prose)) {
          text = text.includes(prose) ? prose : '';
        } else if (prose && !prose.includes('\0') && prose.isWellFormed()) {
          // Only a matching visible answer in the originating session may promote a late
          // callback. When embedding was disabled the journal may hold the only copy.
          answer = hash(prose);
          const update = incoming?.get(answer);
          incoming?.delete(answer);
          const saved = lookup.get(answer);
          if (!update && saved?.original === 1 && isSafeAnswer(prose)) text = prose;
          else if (!update && typeof saved?.summary === 'string' && isAnswerSummary(saved.summary)) text = saved.summary;
          else {
            const candidate = update ?? summaryFor?.(answer);
            text = isSummaryResult(candidate, prose) ? candidate : '';
            if (text) acceptSummary(snapshot.sessionId, answer, text, text === prose);
            else if (saved !== undefined) forget.run(answer);
          }
        } else text = '';
        // Missing summaries never trigger LLM requests or full-text embeddings. An anchor
        // still supports title hits and reports gaps only within the requested bounds.
        if (!text) add.run(snapshot.generation, null, row.id, row.time, row.role, body, '', answer);
      }
      for (const chunk of splitText(text)) {
        const digest = hash(chunk);
        const excerpt = original ?? chunk.replace(/[\r\n\t]+/g, ' ').trim();
        add.run(snapshot.generation, digest, row?.id ?? null, row?.time ?? null, row?.role ?? null, body,
          excerpt.length > 400 ? excerpt.slice(0, 400) + '…' : excerpt, answer);
        missing.set(digest, chunk);
      }
    }
    erase.run(snapshot.generation);
    let count = 0;
    // New turns should be in the first batch, even during the initial backfill.
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!Number.isSafeInteger(row.id) || !Number.isFinite(row.time) || !row.text.trim()) continue;
      append(row.text.trim(), row);
      if (++count % 100 === 0) {
        await yieldToIo();
        signal.throwIfAborted();
      }
    }
    if (count) append(snapshot.title);
    proposed.delete(snapshot.sessionId);
    snapshot.missing = missing;
  }

  async function indexBatch(snapshot: Snapshot) {
    const { signal } = snapshot.controller;
    if (!snapshot.missing) await prepare(snapshot);
    signal.throwIfAborted();
    const missing = snapshot.missing!;
    const batch: [string, string][] = [];
    // A higher-priority branch may have cached a shared prefix since the last batch.
    for (const [digest, text] of missing) {
      if (cached.get(digest)) missing.delete(digest);
      else batch.push([digest, text]);
      if (batch.length === embeddingBatch) break;
    }
    if (batch.length) {
      const vectors = await embed(batch.map(([, text]) => text), signal, 'index');
      signal.throwIfAborted();
      if (vectors.length !== batch.length) throw new Error('Invalid embedding count.');
      const blobs = vectors.map(vectorBlob);
      db.exec('BEGIN');
      try {
        batch.forEach(([digest], j) => save.run(digest, blobs[j]));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      for (const [digest] of batch) missing.delete(digest);
    }
    snapshot.ready = !missing.size;
    if (snapshot.ready) snapshot.missing = undefined;
  }

  function schedule() {
    if (running || lifetime.signal.aborted) return;
    running = true;
    void drain().then(() => {
      running = false;
      // An update can arrive after the last iteration but before this continuation.
      if (recent.size || pending.size || retired.size) schedule();
    }, () => {
      running = false;
      console.warn('[agent-chat] Chat semantic indexing is incomplete.');
    });
  }

  async function drain() {
    do {
      await yieldToIo();
      if (lifetime.signal.aborted) return;
      for (const old of retired) erase.run(old);
      retired.clear();
      // Reconsider priority at every provider batch, not only after a whole history.
      const queue = recent.size ? recent : pending;
      const snapshot = queue.values().next().value;
      if (!snapshot) break;
      try {
        await indexBatch(snapshot);
        if (snapshot.controller.signal.aborted) continue;
        if (snapshot.ready) queue.delete(snapshot);
        else if (queue === recent) {
          recent.delete(snapshot);
          recent.add(snapshot);
        }
      } catch (error) {
        queue.delete(snapshot);
        if (snapshot.controller.signal.aborted) continue;
        const wait = retryable(error) ? retryDelays[snapshot.failures++] : undefined;
        if (wait !== undefined) {
          snapshot.retry = setTimeout(() => { pending.add(snapshot); schedule(); }, wait).unref();
        } else {
          snapshot.missing = undefined;
        }
      }
    } while (recent.size || pending.size || retired.size);
    if (lifetime.signal.aborted) return;
    // Only the startup sweep needs to inspect the full cache. Subsequently, an edit or
    // deletion can orphan only the hashes of the branches we just replaced.
    const scope = backfill ? '' : 'hash IN (SELECT hash FROM discarded) AND';
    db.exec(`DELETE FROM vectors WHERE ${scope} NOT EXISTS (SELECT 1 FROM chunks WHERE chunks.hash = vectors.hash);
      DELETE FROM summaries WHERE ${backfill ? '' : 'answer IN (SELECT hash FROM discarded) AND'}
        NOT EXISTS (SELECT 1 FROM chunks WHERE chunks.answer = summaries.answer);
      DELETE FROM discarded;`);
    for (const id of proposed.keys()) if (!bySession.has(id)) proposed.delete(id);
    backfill = false;
  }

  function retire(id: string, snapshot: Snapshot) {
    snapshots.delete(id);
    pending.delete(snapshot);
    recent.delete(snapshot);
    const keys = bySession.get(snapshot.sessionId);
    keys?.delete(id);
    if (!keys?.size) bySession.delete(snapshot.sessionId);
    clearTimeout(snapshot.retry);
    snapshot.controller.abort();
    retired.add(snapshot.generation);
  }

  function enqueue(id: string, threadId: string, sessionId: SessionId, title: string, history: boolean) {
    const snapshot = { generation: ++generation, threadId, sessionId, title,
      ready: false, failures: 0, controller: new AbortController() };
    snapshots.set(id, snapshot);
    const keys = bySession.get(sessionId) ?? new Set<string>();
    keys.add(id);
    bySession.set(sessionId, keys);
    (history ? pending : recent).add(snapshot);
  }

  function reconcile(history = false) {
    if (lifetime.signal.aborted) return;
    const obsolete = new Set(snapshots.keys());
    for (const thread of store.threads) {
      const title = threadTitle(thread);
      for (const branch of thread.branches) {
        const id = key(thread, branch);
        obsolete.delete(id);
        const old = snapshots.get(id);
        if (old && old.sessionId === branch.sessionId && old.title === title) continue;
        if (old) retire(id, old);
        enqueue(id, thread.id, branch.sessionId, title, history);
      }
    }
    for (const id of obsolete) retire(id, snapshots.get(id)!);
    if (recent.size || pending.size || retired.size) schedule();
  }
  reconcile(true);
  if (!store.threads.length) schedule();

  function markSessionDirty(sessionId: SessionId) {
    const keys = bySession.get(sessionId);
    if (!keys) return;
    for (const id of [...keys]) {
      const old = snapshots.get(id)!;
      retire(id, old);
      enqueue(id, old.threadId, old.sessionId, old.title, false);
    }
    schedule();
  }

  return {
    markSessionDirty,
    recordSummary(sessionId: SessionId, answer: string, summary: string) {
      if (!bySession.has(sessionId)) return;
      if (isAnswerSummary(answer) || !isSafeAnswer(answer) || !isSummaryResult(summary, answer)) return;
      const digest = hash(answer);
      const saved = lookup.get(digest);
      if (saved?.original === 1 ? answer === summary : saved?.summary === summary) return;
      const updates = proposed.get(sessionId) ?? new Map<string, string>();
      updates.set(digest, summary);
      proposed.set(sessionId, updates);
      markSessionDirty(sessionId);
    },
    markStoreDirty: () => reconcile(),
    removeThread(threadId: string) {
      for (const [id, snapshot] of snapshots) if (snapshot.threadId === threadId) retire(id, snapshot);
      if (retired.size) schedule();
    },
    query(query: string, signal: AbortSignal) {
      return queryVector(embed, query, AbortSignal.any([signal, lifetime.signal]));
    },
    rank(thread: Thread, branch: Branch, vector: Uint8Array, through: number, after: number | undefined,
      before: number | undefined, limit: number) {
      const snapshot = snapshots.get(key(thread, branch));
      const matches = new Map<string, Match>();
      if (!snapshot || snapshot.sessionId !== branch.sessionId || snapshot.title !== threadTitle(thread)) {
        return { matches, incomplete: true };
      }
      try {
        const bounds = { generation: snapshot.generation, through: Math.min(through, Number.MAX_SAFE_INTEGER),
          after: after ?? -Infinity, before: before ?? Infinity };
        for (const row of nearest.iterate({ ...bounds, query: vector, threshold: maxCosineDistance })) {
          const match = row as unknown as Match;
          if (!matches.has(match.body)) matches.set(match.body, match);
          if (matches.size >= limit) break;
        }
        return { matches, incomplete: !snapshot.ready || !!gaps.get(bounds) };
      } catch {
        throw new HttpError(503, 'Chat semantic search is temporarily unavailable.');
      }
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      for (const [id, snapshot] of snapshots) retire(id, snapshot);
      db.close();
    },
  };
}
