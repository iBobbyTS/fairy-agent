import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { statfs } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { deadline } from './deadline.mjs';
import type { createFiles } from './files.mjs';
import { fileIdPattern } from './files.mjs';
import type { createProjectSources } from './project-sources.mjs';
import { HttpError, type RequestBody } from './http.mjs';
import { openResumableUploads, UploadError, uploadPartBytes } from './resumable-uploads.mjs';

type Target = { projectId?: string; replace?: string };
type Job = { id: string; owner: string; projectId: string | null; replaceId: string | null; error: string | null; done: number };

function targetOf(raw: { projectId?: unknown; replace?: unknown }): Target {
  const { projectId, replace } = raw;
  if (projectId !== undefined && (typeof projectId !== 'string' || !fileIdPattern.test(projectId)) ||
      replace !== undefined && (typeof replace !== 'string' || !fileIdPattern.test(replace) || !projectId)) {
    throw new HttpError(400, 'Choose a valid upload target.');
  }
  return { projectId, replace };
}

function uploadScope(owner: string, target: Target) {
  return { owner, target: JSON.stringify([target.projectId ?? null, target.replace ?? null]) };
}

export function createResourceUploads(directory: string, files: ReturnType<typeof createFiles>,
  projects: ReturnType<typeof createProjectSources>) {
  const uploads = openResumableUploads(directory);
  const db = new DatabaseSync(join(directory, 'publish.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS upload_publications (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, projectId TEXT, replaceId TEXT,
      error TEXT, done INTEGER NOT NULL DEFAULT 0
    );`);
  const find = db.prepare('SELECT * FROM upload_publications WHERE id = ?');
  const add = db.prepare('INSERT INTO upload_publications (id, owner, projectId, replaceId) VALUES (?, ?, ?, ?)');
  const pending = db.prepare('SELECT * FROM upload_publications WHERE done = 0 AND error IS NULL ORDER BY rowid LIMIT 1');
  const finish = db.prepare('UPDATE upload_publications SET done = 1 WHERE id = ?');
  const fail = db.prepare('UPDATE upload_publications SET error = ? WHERE id = ?');
  const retry = db.prepare('UPDATE upload_publications SET error = NULL WHERE id = ?');
  const lifetime = new AbortController();
  const operations = new Set<Promise<unknown>>();
  let publication: Promise<void> | undefined;
  const arm = deadline(wake);
  let cleanupRetry = 0;
  let requested = false;

  function track<T>(promise: Promise<T>) {
    operations.add(promise);
    const settled = () => {
      operations.delete(promise);
      scheduleCleanup();
    };
    void promise.then(settled, settled);
    return promise;
  }

  async function publish() {
    while (!lifetime.signal.aborted) {
      const job = pending.get() as Job | undefined;
      if (!job) return;
      const target = { projectId: job.projectId ?? undefined, replace: job.replaceId ?? undefined };
      const scope = uploadScope(job.owner, target);
      try {
        const upload = await uploads.complete(scope, job.id, { signal: lifetime.signal });
        // The current attachment store streams a second copy before the staging file can be released.
        const volume = await statfs(directory, { bigint: true });
        if (volume.bavail * volume.bsize < BigInt(upload.bytes)) {
          throw new UploadError(507, 'insufficient_space', 'More space is needed to save this upload.');
        }
        const bytes = await uploads.openCompleted(scope, job.id);
        try {
          if (target.projectId) await projects.importUpload(job.id, target.projectId, upload.name, bytes, target.replace, lifetime.signal);
          else await files.importUpload(job.id, upload.name, bytes, undefined, lifetime.signal);
        } finally {
          bytes.destroy();
        }
        finish.run(job.id);
        await uploads.release(scope, job.id).catch(() => console.error('[agent-chat] Could not release upload staging bytes'));
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (!(error instanceof HttpError || error instanceof UploadError)) console.error('[agent-chat] Upload publication failed');
        fail.run(error instanceof HttpError || error instanceof UploadError ? error.message : 'Could not save the completed upload.', job.id);
      }
    }
  }

  function scheduleCleanup() {
    if (publication || lifetime.signal.aborted) return;
    if (cleanupRetry > Date.now()) return arm(cleanupRetry);
    try { arm(uploads.nextCleanup()); } catch {
      console.error('[agent-chat] Could not schedule upload cleanup');
      arm(Date.now() + 15 * 60_000);
    }
  }

  // Publish before reaping: a finalized upload can still be streaming its staging file.
  function wake() {
    if (lifetime.signal.aborted) return;
    if (publication) { requested = true; return; }
    arm();
    publication = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      await publish();
      if (lifetime.signal.aborted || Date.now() < cleanupRetry) return;
      const next = uploads.nextCleanup();
      if (next !== undefined && next <= Date.now()) await uploads.reapExpired();
    }).catch(() => {
      console.error('[agent-chat] Could not process pending uploads');
      cleanupRetry = Date.now() + 15 * 60_000;
    }).finally(() => {
      publication = undefined;
      if (requested) { requested = false; wake(); }
      else scheduleCleanup();
    });
  }
  function checkedJob(owner: string, id: string, target: Target) {
    const job = find.get(id) as Job | undefined;
    if (job && (job.owner !== owner || job.projectId !== (target.projectId ?? null) || job.replaceId !== (target.replace ?? null))) {
      throw new HttpError(404, 'Upload not found.');
    }
    return job;
  }
  wake();

  return {
    async close() {
      arm();
      lifetime.abort();
      await Promise.allSettled([...operations, publication]);
      db.close();
      uploads.close();
    },
    capabilities: { partBytes: uploadPartBytes },
    create(owner: string, input: RequestBody, key: string | undefined) {
      const { name, bytes, manifest, confirmed } = input;
      if (typeof name !== 'string' || typeof bytes !== 'number' || typeof manifest !== 'string' ||
          (confirmed !== undefined && typeof confirmed !== 'boolean')) {
        throw new HttpError(400, 'Supply the filename, size, and upload checksum.');
      }
      const target = targetOf(input);
      const upload = uploads.create({ ...uploadScope(owner, target), name, bytes, manifest, confirmed: confirmed === true,
        idempotencyKey: key }, () => {
          if (!target.projectId) return;
          const sources = projects.list(target.projectId);
          if (target.replace && !sources.some(file => file.id === target.replace)) {
            throw new HttpError(404, 'Project source not found.');
          }
        });
      scheduleCleanup();
      return upload;
    },
    status(owner: string, id: string, target: Target) {
      return uploads.status(uploadScope(owner, target), id);
    },
    append(owner: string, id: string, target: Target, offset: number, req: IncomingMessage) {
      const digest = req.headers['x-chat-part-sha256'];
      if (typeof digest !== 'string') throw new HttpError(400, 'Supply the part checksum.');
      req.setTimeout(120000, () => req.destroy());
      return track(uploads.append(uploadScope(owner, target), id, {
        offset, digest, data: req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>,
        signal: lifetime.signal,
      }));
    },
    async cancel(owner: string, id: string, target: Target) {
      const job = checkedJob(owner, id, target);
      if (job && !job.error) throw new HttpError(409, 'The upload is being finalized or has already been saved.');
      await track(uploads.cancel(uploadScope(owner, target), id));
      if (job) db.prepare('DELETE FROM upload_publications WHERE id = ?').run(id);
    },
    async complete(owner: string, id: string, target: Target) {
      const job = checkedJob(owner, id, target);
      if (job?.done) {
        const file = target.projectId ? projects.info(target.projectId, id) : files.info(id);
        return { status: 200, result: { file } };
      }
      const upload = uploads.status(uploadScope(owner, target), id);
      if (upload.offset !== upload.bytes) throw new UploadError(409, 'upload_incomplete', 'Upload all parts first.', upload.offset);
      if (job?.error) {
        retry.run(id);
        wake();
        return { status: 409, result: { error: job.error, code: 'publish_retrying' } };
      }
      if (!checkedJob(owner, id, target)) add.run(id, owner, target.projectId ?? null, target.replace ?? null);
      wake();
      return { status: 202, result: { state: 'finalizing' } };
    },
  };
}

export function uploadTarget(params: URLSearchParams) {
  return targetOf({
    projectId: params.get('projectId') ?? undefined,
    replace: params.get('replace') ?? undefined,
  });
}
