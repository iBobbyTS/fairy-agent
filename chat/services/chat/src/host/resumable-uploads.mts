import { createHash, randomUUID } from 'node:crypto';
import { constants, mkdirSync, realpathSync, statfsSync } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { confirmFileBytes, maxFileBytes } from './upload-limits.mjs';

export const uploadPartBytes = 16 * 1024 ** 2;
const defaultTtl = 24 * 60 * 60 * 1000;
const digestPattern = /^[a-f0-9]{64}$/;
const uploadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const openDirectories = new Set<string>();

export type UploadScope = { owner: string; target: string };
type CreateUpload = UploadScope & {
  name: string;
  bytes: number;
  manifest: string;
  confirmed: boolean;
  idempotencyKey?: string;
};
type UploadRow = {
  id: string;
  name: string;
  bytes: number;
  manifest: string;
  offset: number;
  expiresAt: number;
  state: 'open' | 'complete' | 'cancelled' | 'expired';
  sha256: string | null;
  released: number;
};
type UploadStatus = Omit<UploadRow, 'state' | 'sha256' | 'released'> & {
  state: 'open' | 'complete';
  sha256?: string;
  partBytes: number;
};
type Part = {
  offset: number;
  digest: string;
  data: AsyncIterable<Uint8Array>;
  signal?: AbortSignal;
};

export class UploadError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly offset?: number) {
    super(message);
  }
}

function validateCreate(input: CreateUpload) {
  const { owner, target, name, bytes, manifest, idempotencyKey } = input;
  if (!owner || !target || owner.length > 1024 || target.length > 1024) {
    throw new UploadError(400, 'invalid_scope', 'Choose a valid upload target.');
  }
  if (!name.trim() || name.length > 240 || /[\u0000-\u001f/\\]/.test(name)) {
    throw new UploadError(400, 'invalid_filename', 'Use a valid filename.');
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new UploadError(400, 'invalid_size', 'Supply the exact file size.');
  }
  if (bytes > maxFileBytes) throw new UploadError(413, 'file_too_large', 'Files can be up to 10 GiB each.');
  if (bytes > confirmFileBytes && input.confirmed !== true) {
    throw new UploadError(428, 'confirmation_required', 'Confirm uploads over 100 MiB.');
  }
  if (!digestPattern.test(manifest)) throw new UploadError(400, 'invalid_manifest', 'Supply a SHA-256 manifest digest.');
  if (idempotencyKey !== undefined && !/^[a-zA-Z0-9._~-]{1,128}$/.test(idempotencyKey)) {
    throw new UploadError(400, 'invalid_retry_key', 'Supply a valid upload retry key.');
  }
}

function conflict(offset: number) {
  return new UploadError(409, 'offset_conflict', 'Resume at the confirmed upload offset.', offset);
}

function ioError(error: unknown): never {
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOSPC') {
    throw new UploadError(507, 'insufficient_space', 'There is not enough space for this upload.');
  }
  throw error;
}

function availableBytes(directory: string) {
  const { bsize, bavail } = statfsSync(directory, { bigint: true });
  return bsize * bavail;
}

// The Chat Host is the sole writer to this local directory. SQLite records only
// durable offsets, and serial access per upload spans both disk and database writes.
export function openResumableUploads(directory: string, {
  now = Date.now, ttlMs = defaultTtl, freeBytes,
}: { now?: () => number; ttlMs?: number; freeBytes?: () => bigint } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Invalid upload retention period.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  directory = realpathSync(directory);
  if (openDirectories.has(directory)) throw new Error('This upload store already has a writer.');
  const stage = join(directory, 'staged');
  mkdirSync(stage, { mode: 0o700, recursive: true });
  const db = new DatabaseSync(join(directory, 'uploads.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, target TEXT NOT NULL, name TEXT NOT NULL,
        bytes INTEGER NOT NULL, manifest TEXT NOT NULL, idempotency_key TEXT,
        offset INTEGER NOT NULL DEFAULT 0, expiresAt INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', sha256 TEXT, released INTEGER NOT NULL DEFAULT 0,
        UNIQUE(owner, target, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS upload_expiry ON uploads(expiresAt);
      CREATE TABLE IF NOT EXISTS upload_parts (
        id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
        offset INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(id, offset)
      );
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  openDirectories.add(directory);
  const busy = new Set<string>();
  const show = 'SELECT id, name, bytes, manifest, offset, expiresAt, state, sha256, released FROM uploads';
  const find = db.prepare(show + ' WHERE id = ?');
  const scoped = db.prepare(show + ' WHERE id = ? AND owner = ? AND target = ?');
  const retry = db.prepare(show + ' WHERE owner = ? AND target = ? AND idempotency_key = ?');
  const insert = db.prepare(`INSERT INTO uploads(id, owner, target, name, bytes, manifest, idempotency_key, expiresAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const reserved = db.prepare(`SELECT coalesce(sum(bytes - offset), 0) AS bytes FROM uploads
    WHERE state = 'open' AND expiresAt > ?`);
  reserved.setReadBigInts(true);
  const part = db.prepare('SELECT digest FROM upload_parts WHERE id = ? AND offset = ?');
  const addPart = db.prepare('INSERT INTO upload_parts VALUES (?, ?, ?)');
  const advance = db.prepare('UPDATE uploads SET offset = ?, expiresAt = ? WHERE id = ?');
  const finish = db.prepare("UPDATE uploads SET state = 'complete', sha256 = ?, expiresAt = ? WHERE id = ?");
  const released = db.prepare("UPDATE uploads SET released = 1 WHERE id = ?");
  // 1 records the release intent before unlink. 2 confirms no staged bytes remain;
  // keep the upload and retry key for one more retention period after expiry.
  const cleaned = db.prepare('UPDATE uploads SET released = 2 WHERE id = ?');
  const retire = db.prepare('UPDATE uploads SET state = ? WHERE id = ?');
  const cleanupDue = `CASE WHEN released = 2 THEN expiresAt + ?
    WHEN released = 1 OR state IN ('cancelled', 'expired') THEN 0 ELSE expiresAt END`;
  const cleanup = db.prepare(`SELECT id FROM uploads WHERE ${cleanupDue} <= ?`);
  const deadline = db.prepare(`SELECT min(${cleanupDue}) AS due FROM uploads
    WHERE id NOT IN (SELECT value FROM json_each(?))`);
  const forget = db.prepare('DELETE FROM uploads WHERE id = ?');

  function transaction<T>(write: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function path(id: string) {
    return join(stage, id + '.part');
  }

  function row(scope: UploadScope, id: string) {
    const result = uploadIdPattern.test(id) ? scoped.get(id, scope.owner, scope.target) as UploadRow | undefined : undefined;
    if (!result) throw new UploadError(404, 'upload_not_found', 'Upload not found.');
    return result;
  }

  function statusOf(row: UploadRow): UploadStatus {
    const { id, name, bytes, manifest, offset, expiresAt, state, sha256 } = row;
    if (state === 'expired' || state === 'cancelled' || expiresAt <= now()) {
      throw new UploadError(410, 'upload_expired', 'This upload has ended. Start a new upload.');
    }
    return { id, name, bytes, manifest, offset, expiresAt, state, partBytes: uploadPartBytes,
      ...(sha256 === null ? {} : { sha256 }) };
  }

  async function exclusive<T>(id: string, work: () => Promise<T>) {
    if (busy.has(id)) throw new UploadError(409, 'upload_busy', 'Another operation is in progress for this upload.');
    busy.add(id);
    try { return await work(); } finally { busy.delete(id); }
  }

  async function writableStage(id: string, offset: number) {
    const flags = constants.O_RDWR | constants.O_NOFOLLOW;
    const file = await open(path(id), flags).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      if (offset !== 0) throw new UploadError(409, 'upload_incomplete', 'The saved upload is incomplete.');
      const created = await open(path(id), flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        const directory = await open(stage, constants.O_RDONLY | constants.O_DIRECTORY);
        try { await directory.sync(); } finally { await directory.close(); }
        return created;
      } catch (error) {
        await created.close();
        throw error;
      }
    });
    try {
      const entry = await file.stat();
      if (!entry.isFile() || entry.size < offset) {
        throw new UploadError(409, 'upload_incomplete', 'The saved upload is incomplete.');
      }
      if (entry.size > offset) await file.truncate(offset);
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async function consume(pending: Part, expected: number, file?: FileHandle) {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of pending.data) {
      pending.signal?.throwIfAborted();
      if (chunk.byteLength > expected - bytes) throw new UploadError(400, 'part_size', 'The upload part has the wrong size.');
      hash.update(chunk);
      if (file) {
        let written = 0;
        while (written < chunk.byteLength) {
          const { bytesWritten } = await file.write(chunk, written, chunk.byteLength - written, pending.offset + bytes + written);
          if (bytesWritten === 0) throw new Error('Could not write upload bytes.');
          written += bytesWritten;
        }
      }
      bytes += chunk.byteLength;
    }
    pending.signal?.throwIfAborted();
    if (bytes !== expected) throw new UploadError(400, 'part_size', 'The upload part has the wrong size.');
    if (hash.digest('hex') !== pending.digest) throw new UploadError(422, 'part_digest', 'The upload part checksum does not match.');
  }

  async function validateStream(file: FileHandle, request: UploadRow, signal?: AbortSignal) {
    const manifest = createHash('sha256');
    const fullHash = createHash('sha256');
    let partHash = createHash('sha256');
    let remaining = uploadPartBytes;
    let size = 0;
    const stream = file.createReadStream({ autoClose: false, signal, start: 0 });
    for await (const data of stream) {
      const buffer = data as Buffer;
      fullHash.update(buffer);
      size += buffer.length;
      for (let start = 0; start < buffer.length;) {
        const length = Math.min(buffer.length - start, remaining);
        partHash.update(buffer.subarray(start, start + length));
        remaining -= length;
        start += length;
        if (remaining === 0) {
          manifest.update(partHash.digest());
          partHash = createHash('sha256');
          remaining = uploadPartBytes;
        }
      }
    }
    if (remaining !== uploadPartBytes) manifest.update(partHash.digest());
    if (size !== request.bytes || manifest.digest('hex') !== request.manifest) {
      throw new UploadError(422, 'manifest_mismatch', 'The saved file does not match the upload manifest.');
    }
    return fullHash.digest('hex');
  }

  return {
    create(input: CreateUpload, admit?: () => void) {
      validateCreate(input);
      const { owner, target, name, bytes, manifest, idempotencyKey } = input;
      try {
        return transaction(() => {
          if (idempotencyKey !== undefined) {
            const existing = retry.get(owner, target, idempotencyKey) as UploadRow | undefined;
            if (existing) {
              if (existing.name !== name || existing.bytes !== bytes || existing.manifest !== manifest) {
                throw new UploadError(409, 'retry_key_conflict', 'This retry key belongs to a different upload.');
              }
              return statusOf(existing);
            }
          }
          admit?.();
          const expiresAt = now() + ttlMs;
          const outstanding = reserved.get(now())!.bytes as bigint;
          if (BigInt(bytes) + outstanding > (freeBytes ? freeBytes() : availableBytes(directory))) {
            throw new UploadError(507, 'insufficient_space', 'There is not enough space for this upload.');
          }
          const id = randomUUID();
          insert.run(id, owner, target, name, bytes, manifest, idempotencyKey ?? null, expiresAt);
          return statusOf({ id, name, bytes, manifest, expiresAt, state: 'open', offset: 0, sha256: null, released: 0 });
        });
      } catch (error) { return ioError(error); }
    },
    status(scope: UploadScope, id: string) {
      return statusOf(row(scope, id));
    },
    async append(scope: UploadScope, id: string, pending: Part) {
      const { offset, digest, signal } = pending;
      const initial = row(scope, id);
      statusOf(initial);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= initial.bytes || offset % uploadPartBytes) {
        throw conflict(initial.offset);
      }
      if (!digestPattern.test(digest)) throw new UploadError(400, 'invalid_digest', 'Supply a SHA-256 part digest.');
      try {
        return await exclusive(id, async () => {
          signal?.throwIfAborted();
          const current = row(scope, id);
          statusOf(current);
          const expected = Math.min(uploadPartBytes, current.bytes - offset);
          if (offset < current.offset) {
            if (part.get(id, offset)?.digest !== digest) throw conflict(current.offset);
            await consume(pending, expected);
            return statusOf(row(scope, id));
          }
          if (offset !== current.offset || current.state !== 'open') throw conflict(current.offset);
          const file = await writableStage(id, offset);
          try {
            try {
              await consume(pending, expected, file);
              await file.sync();
              signal?.throwIfAborted();
            } catch (error) {
              // The catalog still points to offset. A later writer can trim the
              // tail if this best-effort cleanup is interrupted.
              await file.truncate(offset).catch(() => {});
              throw error;
            }
            transaction(() => {
              addPart.run(id, offset, digest);
              advance.run(offset + expected, now() + ttlMs, id);
            });
          } finally {
            await file.close();
          }
          return statusOf(row(scope, id));
        });
      } catch (error) { return ioError(error); }
    },
    async complete(scope: UploadScope, id: string, { signal }: { signal?: AbortSignal } = {}) {
      statusOf(row(scope, id));
      try {
        return await exclusive(id, async () => {
          signal?.throwIfAborted();
          const current = row(scope, id);
          const status = statusOf(current);
          if (status.state === 'complete') return status;
          if (current.offset !== current.bytes) throw conflict(current.offset);
          const file = await writableStage(id, current.offset);
          try {
            const sha256 = await validateStream(file, current, signal);
            await file.sync();
            signal?.throwIfAborted();
            finish.run(sha256, now() + ttlMs, id);
          } finally {
            await file.close();
          }
          return statusOf(row(scope, id));
        });
      } catch (error) { return ioError(error); }
    },
    async openCompleted(scope: UploadScope, id: string) {
      statusOf(row(scope, id));
      return exclusive(id, async () => {
        const saved = row(scope, id);
        const current = statusOf(saved);
        if (current.state !== 'complete') throw conflict(current.offset);
        if (saved.released) throw new UploadError(410, 'upload_released', 'This staged file has been released.');
        const file = await open(path(id), constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') throw new UploadError(409, 'upload_incomplete', 'The saved upload is incomplete.');
          throw error;
        });
        try {
          const entry = await file.stat();
          if (!entry.isFile() || entry.size !== current.bytes) {
            throw new UploadError(409, 'upload_incomplete', 'The saved upload is incomplete.');
          }
          return file.createReadStream();
        } catch (error) {
          await file.close();
          throw error;
        }
      });
    },
    async release(scope: UploadScope, id: string) {
      row(scope, id);
      await exclusive(id, async () => {
        const saved = row(scope, id);
        if (saved.state !== 'complete') throw conflict(saved.offset);
        released.run(id);
        await rm(path(id), { force: true });
        cleaned.run(id);
      });
    },
    async cancel(scope: UploadScope, id: string) {
      row(scope, id);
      await exclusive(id, async () => {
        retire.run('cancelled', id);
        await rm(path(id), { force: true });
        cleaned.run(id);
      });
    },
    nextCleanup() {
      // An append can span expiry. Its completion wakes cleanup with the renewed deadline.
      const due = deadline.get(ttlMs, JSON.stringify([...busy]))?.due;
      if (typeof due === 'number') return due;
    },
    async reapExpired() {
      let removed = 0;
      for (const { id } of cleanup.all(ttlMs, now()) as { id: string }[]) {
        if (busy.has(id)) continue;
        await exclusive(id, async () => {
          const saved = find.get(id) as UploadRow | undefined;
          if (!saved) return;
          const expire = saved.expiresAt <= now();
          if (!expire && !saved.released && saved.state !== 'cancelled' && saved.state !== 'expired') return;
          if (expire && saved.state !== 'cancelled' && saved.state !== 'expired') {
            retire.run('expired', id);
            removed++;
          }
          await rm(path(id), { force: true });
          if (saved.expiresAt <= now() - ttlMs) forget.run(id);
          else cleaned.run(id);
        });
      }
      return removed;
    },
    close() {
      if (busy.size) throw new Error('Wait for active uploads before closing the store.');
      db.close();
      openDirectories.delete(directory);
    },
  };
}
