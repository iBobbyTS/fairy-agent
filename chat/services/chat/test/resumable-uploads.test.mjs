import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buffer } from 'node:stream/consumers';
import { openResumableUploads, uploadPartBytes } from '../dist/host/resumable-uploads.mjs';
import { confirmFileBytes, maxFileBytes } from '../dist/host/upload-limits.mjs';

const scope = { owner: 'access-user-a', target: 'chat' };
const digest = data => createHash('sha256').update(data).digest('hex');
const manifest = (...parts) => digest(Buffer.concat(parts.map(part => Buffer.from(digest(part), 'hex'))));
const part = (offset, data, checksum = digest(data)) => ({
  offset,
  digest: checksum,
  data: (async function* () { yield data; })(),
});
const uploadError = (status, code, offset) => error => error.status === status && error.code === code &&
  (offset === undefined || error.offset === offset);

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'chat-upload-test-'));
  let store = openResumableUploads(directory, { freeBytes: () => BigInt(maxFileBytes) * 2n, ...options });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get store() { return store; },
    reopen() {
      store.close();
      store = openResumableUploads(directory, { freeBytes: () => BigInt(maxFileBytes) * 2n, ...options });
    },
    path: id => join(directory, 'staged', id + '.part'),
  };
}

function metadata(...parts) {
  return { ...scope, name: 'report.txt', bytes: parts.reduce((sum, data) => sum + data.length, 0),
    confirmed: false, manifest: manifest(...parts), idempotencyKey: 'attempt-a' };
}

test('commits a large part durably, trims uncommitted tail on reopen, and completes idempotently', async t => {
  const files = await fixture(t);
  const first = Buffer.alloc(uploadPartBytes, 97);
  const second = Buffer.from('last bytes');
  const { id, partBytes } = files.store.create(metadata(first, second));
  assert.equal(partBytes, uploadPartBytes);
  await assert.rejects(files.store.append(scope, id, part(uploadPartBytes, second)), uploadError(409, 'offset_conflict', 0));
  await assert.rejects(files.store.complete(scope, id), uploadError(409, 'offset_conflict', 0));
  assert.equal((await files.store.append(scope, id, part(0, first))).offset, uploadPartBytes);
  await appendFile(files.path(id), 'simulated crash after file write but before database commit');
  files.reopen();
  assert.equal(files.store.create(metadata(first, second)).id, id);
  assert.equal(files.store.status(scope, id).offset, uploadPartBytes);
  assert.equal((await files.store.append(scope, id, part(0, first))).offset, uploadPartBytes);
  await assert.rejects(files.store.append(scope, id, part(0, second, digest(first))), uploadError(400, 'part_size'));
  const corrupt = Buffer.alloc(uploadPartBytes, 98);
  await assert.rejects(files.store.append(scope, id, part(0, corrupt, digest(first))), uploadError(422, 'part_digest'));
  assert.equal((await files.store.append(scope, id, part(uploadPartBytes, second))).offset, first.length + second.length);
  const complete = await files.store.complete(scope, id);
  assert.equal(complete.state, 'complete');
  assert.equal(complete.sha256, createHash('sha256').update(first).update(second).digest('hex'));
  files.reopen();
  assert.deepEqual(await files.store.complete(scope, id), complete);
  assert.deepEqual(await buffer(await files.store.openCompleted(scope, id)), Buffer.concat([first, second]));
  await files.store.release(scope, id);
  await files.store.release(scope, id);
  assert.deepEqual(await files.store.complete(scope, id), complete);
  await assert.rejects(files.store.openCompleted(scope, id), uploadError(410, 'upload_released'));
  await assert.rejects(stat(files.path(id)), { code: 'ENOENT' });
});

test('keeps unconfirmed bytes outside the durable offset and verifies the staged file against its manifest', async t => {
  const files = await fixture(t);
  const good = Buffer.from('one part');
  const bad = Buffer.from('two part');
  const { id } = files.store.create(metadata(good));
  await assert.rejects(files.store.append(scope, id, part(0, bad, digest(good))), uploadError(422, 'part_digest'));
  assert.equal(files.store.status(scope, id).offset, 0);
  await files.store.append(scope, id, part(0, good));
  await writeFile(files.path(id), bad);
  await assert.rejects(files.store.complete(scope, id), uploadError(422, 'manifest_mismatch'));
  assert.equal(files.store.status(scope, id).state, 'open');
  await assert.rejects(files.store.openCompleted(scope, id), uploadError(409, 'offset_conflict', good.length));
});

test('enforces caller and target scope, retry keys, expiry and cancellation', async t => {
  let now = 100;
  const files = await fixture(t, { now: () => now, ttlMs: 100 });
  const data = Buffer.from('abc');
  const upload = metadata(data);
  const { id } = files.store.create(upload);
  assert.equal(files.store.create(upload).id, id);
  assert.throws(() => files.store.create({ ...upload, manifest: manifest(Buffer.from('xyz')) }), uploadError(409, 'retry_key_conflict'));
  assert.notEqual(files.store.create({ ...upload, owner: 'other' }).id, id);
  assert.notEqual(files.store.create({ ...upload, target: 'project:test' }).id, id);
  const wrongTarget = { ...scope, target: 'project:test' };
  assert.throws(() => files.store.status(wrongTarget, id), uploadError(404, 'upload_not_found'));
  await assert.rejects(files.store.append({ ...scope, owner: 'other' }, id, part(0, data)), uploadError(404, 'upload_not_found'));
  await assert.rejects(files.store.cancel(wrongTarget, id), uploadError(404, 'upload_not_found'));
  await files.store.append(scope, id, part(0, data));
  await files.store.cancel(scope, id);
  await files.store.cancel(scope, id);
  assert.throws(() => files.store.status(scope, id), uploadError(410, 'upload_expired'));
  await assert.rejects(stat(files.path(id)), { code: 'ENOENT' });
  const expiring = files.store.create({ ...upload, idempotencyKey: 'expiring' });
  await files.store.append(scope, expiring.id, part(0, data));
  assert.equal(files.store.nextCleanup(), 200);
  now += 101;
  assert.throws(() => files.store.status(scope, expiring.id), uploadError(410, 'upload_expired'));
  assert.equal(await files.store.reapExpired(), 3);
  await assert.rejects(stat(files.path(expiring.id)), { code: 'ENOENT' });
  assert.equal(files.store.nextCleanup(), 300);
  now = 300;
  await files.store.reapExpired();
  assert.equal(files.store.nextCleanup(), undefined);
  assert.throws(() => files.store.status(scope, expiring.id), uploadError(404, 'upload_not_found'));
});

test('an interrupted expiry still clears its staging bytes after a clock correction', async t => {
  let now = 100;
  const files = await fixture(t, { now: () => now, ttlMs: 100 });
  const { id } = files.store.create(metadata());
  // Simulate failing to unlink after the durable expired state was written.
  await mkdir(files.path(id));
  now = 200;
  await assert.rejects(files.store.reapExpired());
  await rm(files.path(id), { recursive: true });
  files.reopen();
  now = 150;
  assert.equal(files.store.nextCleanup(), 0);
  await files.store.reapExpired();
  assert.equal(files.store.nextCleanup(), 300);
});

test('enforces byte bounds and available space without allocating outstanding bytes', async t => {
  const { store } = await fixture(t, { freeBytes: () => BigInt(maxFileBytes + confirmFileBytes) });
  const input = metadata();
  assert.throws(() => store.create({ ...input, bytes: maxFileBytes + 1, confirmed: true }), uploadError(413, 'file_too_large'));
  assert.throws(() => store.create({ ...input, bytes: confirmFileBytes + 1 }), uploadError(428, 'confirmation_required'));
  const exact = store.create({ ...input, bytes: confirmFileBytes });
  assert.equal(exact.bytes, confirmFileBytes);
  const large = store.create({ ...input, bytes: maxFileBytes, confirmed: true, idempotencyKey: 'largest' });
  assert.equal(large.bytes, maxFileBytes);
  assert.throws(() => store.create({ ...input, bytes: 1, idempotencyKey: 'no-space' }), uploadError(507, 'insufficient_space'));
  await store.cancel(scope, exact.id);
  const empty = store.create({ ...input, idempotencyKey: 'empty' });
  assert.equal((await store.complete(scope, empty.id)).sha256, digest(Buffer.alloc(0)));
  assert.deepEqual(await buffer(await store.openCompleted(scope, empty.id)), Buffer.alloc(0));
});

test('serializes writes and leaves an aborted part resumable', async t => {
  const files = await fixture(t);
  const data = Buffer.from('abcdef');
  const controller = new AbortController();
  let pause;
  const paused = new Promise(resolve => { pause = resolve; });
  let resume;
  const resumed = new Promise(resolve => { resume = resolve; });
  const { id } = files.store.create(metadata(data));
  const dataStream = (async function* () {
    yield data.subarray(0, 3);
    pause();
    await resumed;
    yield data.subarray(3);
  })();
  const writing = files.store.append(scope, id, { offset: 0, digest: digest(data), data: dataStream, signal: controller.signal });
  await paused;
  assert.equal(files.store.nextCleanup(), undefined);
  await assert.rejects(files.store.append(scope, id, part(0, data)), uploadError(409, 'upload_busy'));
  assert.equal(files.store.status(scope, id).offset, 0);
  controller.abort();
  resume();
  await assert.rejects(writing, { name: 'AbortError' });
  assert.equal(files.store.nextCleanup(), files.store.status(scope, id).expiresAt);
  assert.equal(files.store.status(scope, id).offset, 0);
  assert.equal((await files.store.append(scope, id, part(0, data))).offset, data.length);
  assert.equal((await files.store.complete(scope, id)).sha256, digest(data));
});
