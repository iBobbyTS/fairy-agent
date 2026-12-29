import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { LocalAttachmentStore } from '../attachments.mjs';

async function directory(t) {
  const home = await mkdtemp(join(tmpdir(), 'fairy-attachments-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('streaming concurrent writers publish one read-only blob, independent of display names', async t => {
  const home = await directory(t);
  const store = new LocalAttachmentStore({ home });
  const chunk = Buffer.alloc(97_531, 7);
  const data = Buffer.concat([chunk, chunk, chunk]);
  const [a, b] = await Promise.all([
    store.saveFileStream({ name: '结果.dat', data: [chunk, chunk, chunk] }),
    store.saveFile({ name: 'alias.bin', data }),
  ]);
  assert.equal(a.attachmentId, `sha256:${createHash('sha256').update(data).digest('hex')}`);
  assert.equal(a.attachmentId, b.attachmentId);
  assert.equal(a.bytes, data.length);
  const again = new LocalAttachmentStore({ home });
  assert.equal(again.fileHostPath(a), store.fileHostPath(b));
  assert.deepEqual(await buffer(again.readFileStream(a)), data);
  assert.equal((await readdir(join(home, 'attachments'))).length, 1);
  if (process.platform !== 'win32') assert.equal((await stat(store.fileHostPath(a))).mode & 0o222, 0);
  const empty = await store.saveFile({ name: a.name, data: Buffer.alloc(0) });
  assert.equal((await buffer(again.readFileStream(empty))).length, 0);
  assert.deepEqual(await buffer(again.readFileStream(a)), data);
});

test('aborted and failed streams never publish partial data, invalid IDs cannot resolve host paths', async t => {
  const home = await directory(t);
  const store = new LocalAttachmentStore({ home });
  const controller = new AbortController();
  async function* interrupted(cancel) {
    yield Buffer.from('partial');
    if (cancel) controller.abort(new Error('cancelled'));
    else throw new Error('source failure');
  }
  const name = 'upload.txt';
  await assert.rejects(store.saveFileStream({ name, data: interrupted(false) }), /source failure/);
  await assert.rejects(store.saveFileStream({ name, data: interrupted(true), signal: controller.signal }), /cancelled/);
  assert.deepEqual(await readdir(join(home, 'attachments')), []);
  await assert.rejects(store.saveFile({ name: '../outside', data: Buffer.of(1) }), store.isAttachmentError);
  const ref = await store.saveFile({ name, data: Buffer.of(1) });
  await assert.rejects(buffer(store.readFileStream({ ...ref, attachmentId: 'sha256:../../outside' })), store.isAttachmentError);
  await assert.rejects(buffer(store.readFileStream({ ...ref, bytes: 0 })), store.isAttachmentError);
  await assert.rejects(buffer(store.readFileStream(ref, controller.signal)), /cancelled/);
  if (process.platform !== 'win32') {
    const digest = '1'.repeat(64);
    await symlink(store.fileHostPath(ref), join(home, 'attachments', digest));
    assert.equal(store.fileHostPath({ ...ref, attachmentId: `sha256:${digest}` }), undefined);
  }
});

test('memory-only stores retain no shared bytes or mutable buffer references', async () => {
  const store = new LocalAttachmentStore();
  const data = Buffer.from('private');
  const ref = await store.saveFile({ name: 'notes.txt', data });
  data.fill(0);
  assert.equal(store.fileHostPath(ref), undefined);
  const copy = await buffer(store.readFileStream(ref));
  copy.fill(0);
  assert.equal((await buffer(store.readFileStream(ref))).toString(), 'private');
  await assert.rejects(buffer(new LocalAttachmentStore().readFileStream(ref)), store.isAttachmentError);
});

// The same synthetic 3×2 grayscale image encoded four ways.
const images = {
  'image/png': 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAC0lEQVR42mNggAAAAAgAAST8BHIAAAAASUVORK5CYII=',
  'image/jpeg': '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP7//2Q==',
  'image/gif': 'R0lGODdhAwACAIEAAAAAAAAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7',
  'image/webp': 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoDAAIAAUAmJaQAA3AA/v02aAA=',
};

test('image references persist with verified dimensions and do not trust declared media type', async t => {
  const home = await directory(t);
  const store = new LocalAttachmentStore({ home });
  for (const [mediaType, encoded] of Object.entries(images)) {
    const data = Buffer.from(encoded, 'base64');
    const ref = await store.saveImage({ mediaType, data });
    assert.deepEqual([ref.width, ref.height], [3, 2]);
    const again = new LocalAttachmentStore({ home });
    assert.deepEqual(await again.readImage(ref), { ref, data });
    await assert.rejects(again.readImage({ ...ref, mediaType: 'text/html' }), store.isAttachmentError);
    await assert.rejects(store.saveImage({ mediaType, data: Buffer.from('not an image') }), store.isAttachmentError);
  }
});
