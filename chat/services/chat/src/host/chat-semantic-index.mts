import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { VisibleMessage } from './chat-search.mjs';
import { HttpError } from './http.mjs';
import {
  embeddingBatch, enableVectors, maxCosineDistance, queryVector, retryable, retryDelays, splitText,
  vectorBlob, vectorBytes, type Embed, type VectorOptions,
} from './semantic-search.mjs';
import { threadTitle, type Branch, type Thread, type ThreadStore } from './store.mjs';

type MessagesFor = (sessionId: SessionId) => Promise<VisibleMessage[]>;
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

export function createChatSemanticIndex(options: VectorOptions & { path: string }, store: ThreadStore, messagesFor: MessagesFor) {
  if (!options.embed || !options.loadVectorExtension) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.path, { allowExtension: true });
    if (enableVectors(db, options.loadVectorExtension)) {
      return start(db, options.embed, options.embeddingVersion ?? 'default-256', store, messagesFor);
    }
  } catch {
    console.warn('[agent-chat] Could not open the chat semantic index.');
  }
  db?.close();
}

function start(db: DatabaseSync, embed: Embed, version: string, store: ThreadStore, messagesFor: MessagesFor) {
  // Only content-addressed vectors persist. A restart must re-establish visibility from
  // messagesFor before even a cache hit can become searchable in a particular branch.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS model(version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS vectors(hash TEXT PRIMARY KEY, vector BLOB NOT NULL CHECK(length(vector) = ${vectorBytes}));
    CREATE TEMP TABLE chunks(
      generation INTEGER NOT NULL, hash TEXT NOT NULL, id INTEGER, time INTEGER, role TEXT, body TEXT, excerpt TEXT
    );
    CREATE INDEX temp.by_generation ON chunks(generation, id);
    CREATE INDEX temp.by_hash ON chunks(hash);
    CREATE TEMP TABLE discarded(hash TEXT PRIMARY KEY);
    CREATE TEMP TRIGGER track_discarded AFTER DELETE ON chunks BEGIN
      INSERT OR IGNORE INTO discarded VALUES (OLD.hash);
    END;
  `);
  if (db.prepare('SELECT version FROM model').get()?.version !== version) {
    db.exec('BEGIN; DELETE FROM vectors; DELETE FROM model;');
    db.prepare('INSERT INTO model VALUES (?)').run(version);
    db.exec('COMMIT');
  }
  const cached = db.prepare('SELECT 1 FROM vectors WHERE hash = ?');
  const save = db.prepare('INSERT INTO vectors VALUES (?, ?)');
  const add = db.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?)');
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
  const retired = new Set<number>();
  const pending = new Set<Snapshot>();
  const recent = new Set<Snapshot>();
  let generation = 0;
  let running = false;
  let backfill = true;

  async function prepare(snapshot: Snapshot) {
    const { signal } = snapshot.controller;
    const rows = await messagesFor(snapshot.sessionId);
    signal.throwIfAborted();
    const missing = new Map<string, string>();
    function append(text: string, row?: VisibleMessage) {
      const body = row ? hash(text.replace(/[\r\n\t]+/g, ' ')) : null;
      for (const chunk of splitText(text)) {
        const digest = hash(chunk);
        const excerpt = chunk.replace(/[\r\n\t]+/g, ' ').trim();
        add.run(snapshot.generation, digest, row?.id ?? null, row?.time ?? null, row?.role ?? null, body,
          excerpt.length > 400 ? excerpt.slice(0, 400) + '…' : excerpt);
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
      DELETE FROM discarded;`);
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

  return {
    markSessionDirty(sessionId: SessionId) {
      const keys = bySession.get(sessionId);
      if (!keys) return;
      for (const id of [...keys]) {
        const old = snapshots.get(id)!;
        retire(id, old);
        enqueue(id, old.threadId, old.sessionId, old.title, false);
      }
      schedule();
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
        for (const row of nearest.iterate({ generation: snapshot.generation, query: vector, threshold: maxCosineDistance,
          through: Math.min(through, Number.MAX_SAFE_INTEGER), after: after ?? -Infinity, before: before ?? Infinity })) {
          const match = row as unknown as Match;
          if (!matches.has(match.body)) matches.set(match.body, match);
          if (matches.size >= limit) break;
        }
      } catch {
        throw new HttpError(503, 'Chat semantic search is temporarily unavailable.');
      }
      return { matches, incomplete: !snapshot.ready };
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      for (const [id, snapshot] of snapshots) retire(id, snapshot);
      db.close();
    },
  };
}
