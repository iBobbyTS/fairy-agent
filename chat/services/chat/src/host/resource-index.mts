import { randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { clipExcerpt } from './chat-references.mjs';
import type { ChatFile } from './files.mjs';
import { HttpError } from './http.mjs';
import { embeddingBatch, enableVectors, maxCosineDistance, queryVector, retryable, retryDelays, searchType,
  splitText, vectorBlob, vectorBytes, type SearchType, type VectorOptions } from './semantic-search.mjs';

export type IndexCoverage = { through: number; total: number; unit: string };
export type ResourceIndexBatch = {
  items: { text: string; location: string }[];
  next: number | null;
  partial?: boolean;
  coverage?: IndexCoverage;
  pages?: { page: number; status: 'text' | 'ocr' | 'empty' | 'ocr_failed' | 'truncated' }[];
};

type Options = VectorOptions & {
  load(file: ChatFile, cursor: number, signal: AbortSignal): Promise<ResourceIndexBatch>;
  canEmbed?: (file: ChatFile) => boolean;
};

type Entry = {
  id: string;
  generation: string;
  file: string;
  semantic: number;
  cursor: number;
  chunk_count: number;
  done: number;
  partial: number;
  extract_error: string | null;
  embed_error: string | null;
  extract_failures: number;
  embed_failures: number;
  extract_retry_at: number | null;
  embed_retry_at: number | null;
  coverage: string | null;
};
type Chunk = { id: number; file_id: string; location: string; text: string };
type Match = Chunk & { score: number };
type State = 'processing' | 'ready' | 'partial' | 'failed';
type VectorState = 'disabled' | 'processing' | 'ready' | 'partial';
type Stage = 'extract' | 'embed';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
const termsOf = (query: string) => [...new Set(query.match(/[\p{Script=Han}]+|[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu) ?? [])].slice(0, 16);
const textError = 'Some document content could not be indexed.';
const vectorError = 'Semantic indexing was incomplete. Exact text search is available.';

function split(items: ResourceIndexBatch['items']) {
  return items.flatMap(item => splitText(item.text).map((text, part) => ({
    text, normalized: normalize(text), location: part ? item.location + ' · part ' + (part + 1) : item.location,
  })));
}

function excerpt(text: string, query: string, terms: string[]) {
  const normalized = normalize(text);
  const exact = normalized.indexOf(query);
  const found = exact < 0 ? terms.map(term => normalized.indexOf(term)).find(at => at >= 0) : exact;
  const start = Math.max(0, (found ?? 0) - 120);
  return (start > 0 ? '…' : '') + clipExcerpt(text.slice(start), 650);
}

function row(statement: StatementSync, ...params: (string | number)[]) {
  return statement.get(...params) as Entry | undefined;
}

function rankMatches(scored: string, distinctFiles: boolean) {
  return scored + (distinctFiles ? `, ranked AS (
    SELECT scored.*, row_number() OVER (PARTITION BY file_id ORDER BY score DESC, id) AS rank
    FROM scored WHERE score > 0
  )
  SELECT c.id, c.file_id, c.location, c.text, r.score FROM ranked r
  JOIN resource_index_chunks c ON c.id = r.id WHERE r.rank = 1
  ORDER BY r.score DESC, c.id LIMIT ?` : `
  SELECT c.id, c.file_id, c.location, c.text, s.score FROM scored s
  JOIN resource_index_chunks c ON c.id = s.id WHERE s.score > 0
  ORDER BY s.score DESC, c.id LIMIT ?`);
}

export function createResourceIndex(path: string, options: Options) {
  const db = new DatabaseSync(path, {
    enableForeignKeyConstraints: true, timeout: 5000, allowExtension: Boolean(options.loadVectorExtension),
  });
  const vectorsAvailable = enableVectors(db, options.loadVectorExtension);
  try {
    db.exec(`PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS resource_index_files (
        id TEXT PRIMARY KEY, generation TEXT NOT NULL, file TEXT NOT NULL,
        semantic INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0,
        extract_error TEXT, embed_error TEXT, coverage TEXT,
        extract_failures INTEGER NOT NULL DEFAULT 0, embed_failures INTEGER NOT NULL DEFAULT 0,
        extract_retry_at INTEGER DEFAULT 0, embed_retry_at INTEGER DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS resource_index_chunks (
        id INTEGER PRIMARY KEY, file_id TEXT NOT NULL REFERENCES resource_index_files(id) ON DELETE CASCADE,
        location TEXT NOT NULL, text TEXT NOT NULL, normalized TEXT NOT NULL,
        is_title INTEGER NOT NULL DEFAULT 0,
        vector BLOB CHECK (length(vector) = ${vectorBytes})
      ) STRICT;
      CREATE INDEX IF NOT EXISTS resource_chunks_by_file ON resource_index_chunks(file_id);
      CREATE INDEX IF NOT EXISTS resource_chunks_waiting_for_vector ON resource_index_chunks(file_id, id) WHERE vector IS NULL;
      CREATE TABLE IF NOT EXISTS resource_index_pages (
        file_id TEXT NOT NULL REFERENCES resource_index_files(id) ON DELETE CASCADE,
        page INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(file_id, page)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS resource_index_config (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      ) STRICT;
    `);
    if (!db.prepare('PRAGMA table_info(resource_index_chunks)').all().some(column => column.name === 'is_title')) {
      db.exec('ALTER TABLE resource_index_chunks ADD COLUMN is_title INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS resource_title_by_file ON resource_index_chunks(file_id) WHERE is_title = 1');
    const columns = new Set(db.prepare('PRAGMA table_info(resource_index_files)').all().map(column => column.name));
    // Previously failed revisions receive a new bounded attempt when retry state is first installed.
    for (const stage of ['extract', 'embed']) {
      if (!columns.has(stage + '_failures')) {
        db.exec(`ALTER TABLE resource_index_files ADD COLUMN ${stage}_failures INTEGER NOT NULL DEFAULT 0`);
      }
      if (!columns.has(stage + '_retry_at')) {
        db.exec(`ALTER TABLE resource_index_files ADD COLUMN ${stage}_retry_at INTEGER DEFAULT 0`);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const embed = vectorsAvailable ? options.embed : undefined;
  const find = db.prepare('SELECT * FROM resource_index_files WHERE id = ?');
  const extractFilter = 'done = 0';
  const embedFilter = `semantic = 1 AND EXISTS (
      SELECT 1 FROM resource_index_chunks c WHERE c.file_id = f.id AND c.vector IS NULL
    )`;
  // A zero deadline is immediately eligible. NULL leaves a terminal failure until an explicit retry.
  const nextExtract = db.prepare(`SELECT * FROM resource_index_files WHERE ${extractFilter}
    AND extract_retry_at <= ? ORDER BY cursor, id LIMIT 1`);
  const nextSemantic = db.prepare(`SELECT * FROM resource_index_files f WHERE ${embedFilter}
    AND embed_retry_at <= ? ORDER BY f.id LIMIT 1`);
  const insert = db.prepare(`INSERT INTO resource_index_files (id, generation, file, semantic, done, extract_retry_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const updateFile = db.prepare('UPDATE resource_index_files SET file = ? WHERE id = ?');
  const titleChunk = db.prepare(`SELECT text, vector IS NOT NULL AS ready FROM resource_index_chunks
    WHERE file_id = ? AND is_title = 1`);
  const eraseTitle = db.prepare('DELETE FROM resource_index_chunks WHERE file_id = ? AND is_title = 1');
  const saveTitle = db.prepare(`INSERT INTO resource_index_chunks (file_id, location, text, normalized, is_title)
    VALUES (?, 'Filename', ?, ?, 1)`);
  const setSemantic = db.prepare(`UPDATE resource_index_files
    SET semantic = ?, embed_error = NULL, embed_failures = 0, embed_retry_at = 0 WHERE id = ?`);
  const eraseVectors = db.prepare('UPDATE resource_index_chunks SET vector = NULL WHERE file_id = ? AND vector IS NOT NULL');
  const saveChunk = db.prepare('INSERT INTO resource_index_chunks (file_id, location, text, normalized) VALUES (?, ?, ?, ?)');
  const savePage = db.prepare('INSERT OR REPLACE INTO resource_index_pages VALUES (?, ?, ?)');
  const skippedPages = db.prepare("SELECT page FROM resource_index_pages WHERE file_id = ? AND status IN ('ocr_failed','truncated') ORDER BY page LIMIT 50");
  const advance = db.prepare(`UPDATE resource_index_files SET cursor = ?, chunk_count = chunk_count + ?,
    done = ?, partial = MAX(partial, ?), coverage = COALESCE(?, coverage),
    extract_error = NULL, extract_failures = 0, extract_retry_at = 0 WHERE id = ?`);
  function retryState(stage: Stage, filter: string) {
    return {
      update: db.prepare(`UPDATE resource_index_files SET ${stage}_error = ?, ${stage}_failures = ?,
        ${stage}_retry_at = ? WHERE id = ?`),
      next: db.prepare(`SELECT MIN(${stage}_retry_at) AS next FROM resource_index_files f WHERE ${filter}`),
    };
  }
  const extractionRetry = retryState('extract', extractFilter);
  const embeddingRetry = retryState('embed', embedFilter);
  const chunkBatch = db.prepare(`SELECT id, file_id, location, text FROM resource_index_chunks
    WHERE file_id = ? AND vector IS NULL ORDER BY id LIMIT ${embeddingBatch}`);
  const vectorPending = db.prepare('SELECT 1 FROM resource_index_chunks WHERE file_id = ? AND vector IS NULL LIMIT 1');
  const saveVector = db.prepare('UPDATE resource_index_chunks SET vector = ? WHERE id = ?');
  const forget = db.prepare('DELETE FROM resource_index_files WHERE id = ?');
  const lexicalScores = `WITH allowed AS MATERIALIZED (SELECT value AS id FROM json_each(?)),
    terms AS MATERIALIZED (SELECT value AS term FROM json_each(?)),
    scored AS MATERIALIZED (
      SELECT c.id, c.file_id, CASE WHEN instr(c.normalized, ?) THEN 12
        ELSE MIN(8, (SELECT count(*) FROM terms WHERE instr(c.normalized, term))) END AS score
      FROM allowed a CROSS JOIN resource_index_chunks c ON c.file_id = a.id WHERE c.is_title = 0
    )`;
  const lexical = [false, true].map(distinct => db.prepare(rankMatches(lexicalScores, distinct)));
  const vectorScores = `WITH distances AS MATERIALIZED (
      SELECT c.id, c.file_id, vec_distance_cosine(c.vector, ?) AS distance
      FROM json_each(?) a CROSS JOIN resource_index_chunks c ON c.file_id = a.value
      JOIN resource_index_files f ON f.id = c.file_id
      WHERE f.semantic = 1 AND c.vector IS NOT NULL AND (? OR c.is_title = 1)
    ), scored AS (
      SELECT id, file_id, 1.0 - distance AS score FROM distances WHERE distance <= ${maxCosineDistance}
    )
  `;
  const nearest = embed && [false, true].map(distinct => db.prepare(rankMatches(vectorScores, distinct)));

  function transaction(callback: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      callback();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  if (embed) {
    const version = options.embeddingVersion ?? 'default-256';
    const previous = db.prepare("SELECT value FROM resource_index_config WHERE key = 'embedding_version'").get();
    if (previous?.value !== version) transaction(() => {
      db.exec(`UPDATE resource_index_chunks SET vector = NULL WHERE vector IS NOT NULL;
        UPDATE resource_index_files SET embed_error = NULL, embed_failures = 0, embed_retry_at = 0;`);
      db.prepare("INSERT OR REPLACE INTO resource_index_config VALUES ('embedding_version', ?)").run(version);
    });
  }

  let activeExtract: { id: string; controller: AbortController } | undefined;
  let activeEmbed: { id: string; controller: AbortController } | undefined;
  const lifetime = new AbortController();
  let closing: Promise<void> | undefined;

  function recordFailure(stage: Stage, id: string, generation: string, error: unknown) {
    const entry = row(find, id);
    if (!entry || entry.generation !== generation) return;
    const failures = stage === 'extract' ? entry.extract_failures : entry.embed_failures;
    const delay = retryable(error) ? retryDelays[failures] : undefined;
    const at = delay === undefined ? null : Date.now() + delay;
    const state = stage === 'extract' ? extractionRetry : embeddingRetry;
    state.update.run(stage === 'extract' ? textError : vectorError, failures + 1, at, id);
  }

  async function extract() {
    while (!lifetime.signal.aborted) {
      const entry = row(nextExtract, Date.now());
      if (!entry) break;
      const controller = new AbortController();
      activeExtract = { id: entry.id, controller };
      const { signal } = controller;
      try {
        const batch = await options.load(JSON.parse(entry.file) as ChatFile, entry.cursor, signal);
        signal.throwIfAborted();
        if (batch.next !== null && (!Number.isSafeInteger(batch.next) || batch.next <= entry.cursor)) {
          throw new Error('Invalid resource extraction cursor.');
        }
        const chunks = split(batch.items);
        if (row(find, entry.id)?.generation !== entry.generation) continue;
        transaction(() => {
          for (const chunk of chunks) saveChunk.run(entry.id, chunk.location, chunk.text, chunk.normalized);
          for (const page of batch.pages ?? []) savePage.run(entry.id, page.page, page.status);
          advance.run(batch.next ?? entry.cursor, chunks.length, Number(batch.next === null),
            Number(Boolean(batch.partial)), batch.coverage ? JSON.stringify(batch.coverage) : null, entry.id);
        });
        embedding?.start();
      } catch (error) {
        if (!signal.aborted) recordFailure('extract', entry.id, entry.generation, error);
      } finally {
        activeExtract = undefined;
      }
      await yieldToIo();
    }
  }

  function setVectorPolicy(entry: Entry, enabled: boolean) {
    if (!enabled && activeEmbed?.id === entry.id) activeEmbed.controller.abort();
    transaction(() => {
      setSemantic.run(Number(enabled), entry.id);
      if (!enabled) eraseVectors.run(entry.id);
    });
  }

  async function embedMissing() {
    if (!embed) return;
    while (!lifetime.signal.aborted) {
      const entry = row(nextSemantic, Date.now());
      if (!entry) break;
      const file = JSON.parse(entry.file) as ChatFile;
      if (options.canEmbed && !options.canEmbed(file)) {
        setVectorPolicy(entry, false);
        continue;
      }
      const controller = new AbortController();
      activeEmbed = { id: entry.id, controller };
      const { signal } = controller;
      try {
        const batch = chunkBatch.all(entry.id) as unknown as Chunk[];
        const vectors = await embed(batch.map(chunk => chunk.text), signal, 'index');
        signal.throwIfAborted();
        if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new Error('Invalid resource embedding count.');
        const blobs = vectors.map(vectorBlob);
        const current = row(find, entry.id);
        if (current?.generation !== entry.generation || !current.semantic) continue;
        if (options.canEmbed && !options.canEmbed(file)) {
          setVectorPolicy(current, false);
          continue;
        }
        transaction(() => {
          batch.forEach((chunk, index) => saveVector.run(blobs[index], chunk.id));
          embeddingRetry.update.run(null, 0, 0, entry.id);
        });
      } catch (error) {
        if (!signal.aborted) recordFailure('embed', entry.id, entry.generation, error);
      } finally {
        activeEmbed = undefined;
      }
      await yieldToIo();
    }
  }

  function worker(label: string, work: () => Promise<void>, next: StatementSync) {
    let running: Promise<void> | undefined;
    let wake: NodeJS.Timeout | undefined;
    function start() {
      if (running || lifetime.signal.aborted) return;
      clearTimeout(wake);
      running = yieldToIo().then(work).then(() => {
        if (lifetime.signal.aborted) return;
        const at = next.get()?.next;
        if (typeof at === 'number') wake = setTimeout(start, Math.max(0, at - Date.now())).unref();
      }).catch(() => console.error(`[agent-chat] Resource ${label} indexing failed`))
        .finally(() => { running = undefined; });
    }
    return { start, stop() { clearTimeout(wake); return running; } };
  }

  const extraction = worker('text', extract, extractionRetry.next);
  const embedding = embed && worker('semantic', embedMissing, embeddingRetry.next);
  extraction.start();
  embedding?.start();

  function replaceTitle(file: ChatFile, title: string) {
    // File extraction uses the immutable original filename, never the editable display name.
    if (activeEmbed?.id === file.id) activeEmbed.controller.abort();
    transaction(() => {
      updateFile.run(JSON.stringify(file), file.id);
      eraseTitle.run(file.id);
      saveTitle.run(file.id, title, normalize(title));
      embeddingRetry.update.run(null, 0, 0, file.id);
    });
  }

  function authorized(entry: Entry) {
    return options.canEmbed?.(JSON.parse(entry.file) as ChatFile) ?? true;
  }

  function vectorCandidates(files: Map<string, ChatFile>) {
    const ids: string[] = [];
    for (const file of files.values()) {
      const entry = row(find, file.id);
      if (!entry?.semantic) continue;
      if (!authorized(entry)) setVectorPolicy(entry, false);
      else if (titleChunk.get(file.id)?.text === file.name) ids.push(file.id);
    }
    return ids;
  }

  return {
    queue(file: ChatFile, { semantic, retry, title = file.name, content = true }: {
      semantic?: boolean; retry?: boolean; title?: string; content?: boolean;
    } = {}) {
      lifetime.signal.throwIfAborted();
      const previous = row(find, file.id);
      const enabled = (semantic ?? Boolean(previous?.semantic)) && (options.canEmbed?.(file) ?? true);
      if (!previous) {
        const draft = file.mediaType === 'application/x-email-draft';
        transaction(() => {
          insert.run(file.id, randomUUID(), JSON.stringify(file), Number(enabled), Number(draft), content ? 0 : null);
          saveTitle.run(file.id, title, normalize(title));
        });
      } else {
        if (Number(enabled) !== previous.semantic) setVectorPolicy(previous, enabled);
        if (titleChunk.get(file.id)?.text !== title) replaceTitle(file, title);
        // A title-only request defers new extraction until the first content request or backfill.
        if ((retry && previous.extract_error) || (content && !previous.done && !previous.extract_error && previous.extract_retry_at === null)) {
          extractionRetry.update.run(null, 0, 0, file.id);
        }
        if (retry && previous.embed_error) embeddingRetry.update.run(null, 0, 0, file.id);
      }
      if (content) extraction.start();
      embedding?.start();
    },
    rename(id: string, title: string) {
      const entry = row(find, id);
      if (!entry || titleChunk.get(id)?.text === title) return;
      replaceTitle(JSON.parse(entry.file) as ChatFile, title);
      embedding?.start();
    },
    recheckPolicy(id: string) {
      const entry = row(find, id);
      if (entry?.semantic && (!options.canEmbed || !authorized(entry))) setVectorPolicy(entry, false);
    },
    status(id: string, content = true) {
      const file = row(find, id);
      const textStatus: State = file?.extract_error && file.extract_retry_at === null ? (file.chunk_count ? 'partial' : 'failed') :
        file?.done ? (file.partial ? 'partial' : 'ready') : 'processing';
      let semanticStatus: VectorState = 'disabled';
      if (embed && file?.semantic) {
        const titleReady = Boolean(titleChunk.get(id)?.ready);
        if (!content && titleReady) semanticStatus = 'ready';
        else if ((file.embed_error && file.embed_retry_at === null) || (content && (textStatus === 'failed' || textStatus === 'partial'))) {
          semanticStatus = 'partial';
        } else semanticStatus = !titleReady || textStatus === 'processing' || vectorPending.get(id) ? 'processing' : 'ready';
      }
      const indexStatus: State = textStatus === 'ready' ? (semanticStatus === 'disabled' ? 'ready' : semanticStatus) : textStatus;
      const indexError = file?.extract_error ?? (embed && file?.semantic ? file.embed_error : undefined);
      const coverage = file?.coverage ? JSON.parse(file.coverage) as IndexCoverage : undefined;
      const incompletePages = textStatus === 'partial' ? skippedPages.all(id).map(row => Number(row.page)) : undefined;
      return { indexStatus, textStatus, semanticStatus, indexedChunks: file?.chunk_count ?? 0, indexError: indexError ?? undefined, coverage, incompletePages };
    },
    async search(files: readonly ChatFile[], phrase: string, limit: number, signal: AbortSignal,
      type: SearchType | true = 'exact_text', { distinctFiles = false, content = true, keywords = false } = {}) {
      const mode = searchType(type === true ? undefined : type);
      const query = normalize(phrase.trim());
      if (!query || !Number.isSafeInteger(limit) || limit < 1) return [];
      signal.throwIfAborted();
      const fileMap = new Map(files.map(file => [file.id, file]));
      const statement = Number(distinctFiles);
      const candidates: Match[] = [];
      const terms = keywords && mode === 'exact_text' ? termsOf(query) : [];
      if (mode === 'semantic') {
        if (!nearest || (fileMap.size && !vectorCandidates(fileMap).length)) {
          throw new HttpError(503, 'Semantic search is not enabled for these artifacts. Use exact_text.');
        }
        if (!fileMap.size) return [];
        const vector = await queryVector(embed, phrase.trim(), AbortSignal.any([signal, lifetime.signal]));
        // Revalidate both access and title after the remote request.
        const allowed = JSON.stringify(vectorCandidates(fileMap));
        candidates.push(...nearest[statement].all(vector, allowed, Number(content), limit) as unknown as Match[]);
      } else {
        for (const file of fileMap.values()) {
          const name = normalize(file.name);
          const score = name.includes(query) ? 30 : terms.filter(term => name.includes(term)).length * 2;
          if (score) candidates.push({ id: 0, file_id: file.id, location: 'Filename', text: file.name, score });
        }
        if (content) {
          const allowed = JSON.stringify([...fileMap.keys()]);
          candidates.push(...lexical[statement].all(allowed, JSON.stringify(terms), query, limit) as unknown as Match[]);
        }
        candidates.sort((a, b) => b.score - a.score);
      }
      signal.throwIfAborted();
      const seen = new Set<string>();
      const hits = distinctFiles ? candidates.filter(hit => {
        if (seen.has(hit.file_id)) return false;
        seen.add(hit.file_id);
        return true;
      }) : candidates;
      return hits.slice(0, limit).map(hit => {
        const file = fileMap.get(hit.file_id)!;
        return { id: file.id, version: file.revisionId ?? file.id, resourceId: file.resourceId,
          name: file.name, location: hit.location,
          ...(mode === 'semantic' ? { score: hit.score, excerpt: clipExcerpt(hit.text, 650) } : { excerpt: excerpt(hit.text, query, terms) }) };
      });
    },
    remove(id: string) {
      if (activeExtract?.id === id) activeExtract.controller.abort();
      if (activeEmbed?.id === id) activeEmbed.controller.abort();
      forget.run(id);
    },
    close() {
      lifetime.abort();
      activeExtract?.controller.abort();
      activeEmbed?.controller.abort();
      closing ??= Promise.allSettled([extraction.stop(), embedding?.stop()]).then(() => { db.close(); });
      return closing;
    },
  };
}
