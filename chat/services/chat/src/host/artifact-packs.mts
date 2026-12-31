import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdDecompress, zstdDecompressSync } from 'node:zlib';

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);
const MiB = 1024 * 1024;
const maxBytes = 2 * MiB;
const maxSaves = 16;
const highWater = 16 * MiB, lowWater = 4 * MiB;
const hour = 3_600_000;
const decode = { maxOutputLength: maxBytes, params: { [constants.ZSTD_d_windowLogMax]: 21 } };

export const revisionPackSchema = `
  CREATE TABLE artifact_revision_packs (
    id INTEGER PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifact_documents(id),
    codec TEXT NOT NULL CHECK(codec='zstd'), raw_bytes INTEGER NOT NULL CHECK(raw_bytes BETWEEN 0 AND ${maxBytes}),
    compressed_data BLOB NOT NULL, checksum BLOB NOT NULL, created_at TEXT NOT NULL, draining INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX artifact_packs_by_document ON artifact_revision_packs(artifact_id, id);
  CREATE INDEX artifact_pack_members ON artifact_document_revisions(pack_id, ordinal) WHERE pack_id IS NOT NULL;
  CREATE INDEX artifact_hot_saves ON artifact_document_revisions(artifact_id, ordinal, id, created_at, body_bytes) WHERE pack_id IS NULL;
`;

type Member = { id: string; offset: number; bytes: number };
type Pack = { codec: string; rawBytes: number; data: Uint8Array; checksum: Uint8Array };
type Pending = { id: string; body: Uint8Array; createdAt: string };
export type StoredBody = { revisionId: string; inlineBody: string; packId: number | null };

// Bind the offset table as well as the frame: an intact frame alone cannot detect a misdirected reference.
function digest(document: string, members: Member[], data: Uint8Array) {
  return createHash('sha256').update(JSON.stringify([document, members.map(m => [m.id, m.offset, m.bytes])])).update(data).digest();
}

export function revisionPacks(db: DatabaseSync, now: () => number, atomic: <T>(fn: () => T) => T) {
  const frame = db.prepare(`SELECT codec, raw_bytes AS rawBytes, compressed_data AS data, checksum
    FROM artifact_revision_packs WHERE id=? AND artifact_id=?`);
  const directory = db.prepare(`SELECT id, pack_offset AS offset, body_bytes AS bytes
    FROM artifact_document_revisions WHERE pack_id=? ORDER BY ordinal`);
  function unpack(document: string, id: number) {
    const pack = frame.get(id, document) as Pack | undefined;
    const members = directory.all(id) as Member[];
    if (!pack || pack.codec !== 'zstd' || !digest(document, members, pack.data).equals(pack.checksum)) {
      throw new Error('Invalid document archive or save directory.');
    }
    const raw = zstdDecompressSync(pack.data, decode);
    if (raw.length !== pack.rawBytes) throw new Error('Incomplete document archive.');
    return { id, document, raw, members };
  }

  // Synchronous compound operations (notably three-way merges) walk saves in commit order.
  // Keep just their last pack. Never retain plaintext across requests or an await.
  let active: ReturnType<typeof unpack> | undefined;
  let reading = false;
  function batch<T>(work: () => T): T {
    if (reading) return work();
    reading = true;
    try { return work(); } finally { active = undefined; reading = false; }
  }
  function body(document: string, row: StoredBody) {
    if (row.packId === null) return row.inlineBody;
    const pack = active?.id === row.packId && active.document === document ? active : unpack(document, row.packId);
    if (reading) active = pack;
    const member = pack.members.find(m => m.id === row.revisionId);
    if (!member || member.offset < 0 || member.bytes < 0 || member.offset + member.bytes > pack.raw.length) {
      throw new Error('Invalid archived document save.');
    }
    return pack.raw.toString('utf8', member.offset, member.offset + member.bytes);
  }

  const hot = `FROM artifact_document_revisions INDEXED BY artifact_hot_saves
    WHERE pack_id IS NULL AND artifact_id=? AND id<>(SELECT head FROM artifact_documents WHERE id=?)`;
  const total = db.prepare(`SELECT sum(body_bytes) AS bytes,
    min(created_at) AS oldest ${hot}`);
  const candidates = db.prepare(`SELECT id, cast(inline_body AS BLOB) AS body, created_at AS createdAt
    ${hot} ORDER BY ordinal LIMIT ${maxSaves}`);
  const documents = db.prepare(`SELECT DISTINCT r.artifact_id AS id FROM artifact_document_revisions r
    JOIN artifact_documents d ON d.id=r.artifact_id WHERE r.pack_id IS NULL AND r.id<>d.head`);
  // The last committed pack carries the low-water target across interruptions, not a separate job ledger.
  const last = db.prepare(`SELECT draining FROM artifact_revision_packs WHERE artifact_id=? ORDER BY id DESC LIMIT 1`);
  const insert = db.prepare(`INSERT INTO artifact_revision_packs
    (artifact_id, codec, raw_bytes, compressed_data, checksum, created_at, draining) VALUES (?, 'zstd', ?, ?, ?, ?, ?)`);
  const move = db.prepare(`UPDATE artifact_document_revisions
    SET inline_body='', pack_id=?, pack_offset=?, body_bytes=?
    WHERE id=? AND artifact_id=? AND pack_id IS NULL AND cast(inline_body AS BLOB)=?
      AND id<>(SELECT head FROM artifact_documents WHERE id=?)`);

  const pending = new Set<string>();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let scan = false;

  async function archiveOne(document: string) {
    const cutoff = now() - 24 * hour;
    const state = total.get(document, document)!;
    let remaining = Number(state.bytes);
    const pressure = remaining > highWater || (remaining > lowWater && last.get(document)?.draining === 1);
    if (!pressure && (state.oldest === null || Date.parse(String(state.oldest)) > cutoff)) return;

    const members: Member[] = [];
    const bodies: Uint8Array[] = [];
    let size = 0;
    for (const row of candidates.iterate(document, document) as Iterable<Pending>) {
      if (Date.parse(row.createdAt) > cutoff && (!pressure || remaining <= lowWater)) break;
      const bytes = row.body.byteLength;
      if (size + bytes > maxBytes) break;
      members.push({ id: row.id, offset: size, bytes });
      bodies.push(row.body);
      size += bytes;
      remaining -= bytes;
    }
    if (!members.length) return;
    // Never keep a SQLite statement or write lock open during compression and round-trip verification.
    const raw = Buffer.concat(bodies, size);
    const data = await compress(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
    if (closed) return;
    if (!(await decompress(data, decode)).equals(raw)) throw new Error('Document archive verification failed.');
    if (closed) return;
    const checksum = digest(document, members, data);
    atomic(() => {
      const { lastInsertRowid } = insert.run(document, size, data, checksum, new Date(now()).toISOString(),
        Number(pressure && remaining > lowWater));
      for (const [i, member] of members.entries()) {
        const result = move.run(lastInsertRowid, member.offset, member.bytes, member.id, document, bodies[i], document);
        if (result.changes !== 1) throw new Error('Document archive candidates changed during compression.');
      }
    });
    pending.add(document);
  }

  async function processQueue() {
    let failure: unknown;
    try {
      while (!closed && (scan || pending.size)) {
        await yieldToIO();
        if (closed) break;
        if (scan) {
          scan = false;
          for (const row of documents.iterate()) pending.add(String(row.id));
        }
        const document = pending.values().next().value;
        if (document === undefined) break;
        pending.delete(document);
        try { await archiveOne(document); }
        catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
    } finally { running = undefined; }
  }
  function schedule(document?: string) {
    if (closed) return Promise.resolve();
    if (document) pending.add(document);
    else scan = true;
    if (!running) {
      running = processQueue();
      running.catch(() => console.warn('[agent-chat] Document history archival deferred.'));
    }
    return running;
  }
  return {
    batch, body,
    archiveHistory: () => schedule(),
    start() {
      if (closed || timer) return;
      timer = setInterval(() => void schedule(), hour).unref();
      void schedule();
    },
    updated(document: string) { if (timer) void schedule(document); },
    stop() {
      closed = true;
      clearInterval(timer);
      pending.clear();
      return running?.catch(() => {});
    },
  };
}
