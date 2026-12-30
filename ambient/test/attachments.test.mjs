import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalAttachmentStore } from '../../chat/packages/runtime/index.mjs';
import { artifactTimeout, attachmentBlocks, attachmentCards, fileAttachmentContext, fileHandle, resolveAttachments } from '../src/attachments.mjs';
import { peerClient } from '../src/interop.mjs';

const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
const resourceId = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function memoryStore(limits = {}) {
  let serial = 0;
  const files = [];
  const images = [];
  return {
    files, images,
    imageLimits: { maxImageBytes: 50 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 * 1024, ...limits },
    async saveFileStream({ name, data }) {
      const chunks = [];
      for await (const chunk of data) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, '0'), name, bytes: bytes.length };
      files.push({ ref, bytes });
      return ref;
    },
    readFileStream(ref) {
      const found = files.find(item => item.ref === ref);
      return (async function* () { if (!found) throw new Error('No attachment.'); yield found.bytes; })();
    },
    async saveImage({ mediaType, data, name }) {
      const ref = { attachmentId: 'sha256:' + String(++serial).padStart(64, 'f'), mediaType, bytes: data.length,
        width: 1, height: 1, name };
      images.push({ ref, data: Buffer.from(data) });
      return ref;
    },
    isAttachmentError() { return false; },
  };
}

function bytesResponse(bytes, length = String(bytes.length)) {
  return {
    ok: true,
    headers: { get: name => name.toLowerCase() === 'content-length' ? length : null },
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); controller.close(); } }),
  };
}

test('a file artifact is pinned to its revision and stored locally with text preview and handle', async () => {
  const store = memoryStore();
  const body = Buffer.from('look at this text');
  const calls = [];
  const inputs = [];
  const chat = async (path, payload, signal, timeout) => {
    calls.push({ path, payload, timeout });
    return { id: fileId, kind: 'file', title: 'Renamed file.txt', filename: 'original.txt', revisionId: fileId,
      resourceId, bytes: body.length, mediaType: 'text/plain', previewKind: 'text',
      preview: { text: 'look at', nextOffset: 7 } };
  };
  const chatInput = async (id, signal) => { inputs.push([id, signal]); return bytesResponse(body); };
  const resolved = await resolveAttachments(chat, [{ kind: 'file', id: fileId, title: 'Old name' }], undefined,
    { attachments: store, chatInput });
  assert.deepEqual(calls, [{ path: '/internal/v1/artifacts', timeout: artifactTimeout,
    payload: { action: 'attach', id: fileId } }]);
  assert.equal(artifactTimeout, 60_000);
  assert.deepEqual(inputs.map(([id]) => id), [fileId]);
  const item = resolved[0];
  assert.equal(item.id, fileId);
  assert.equal(item.revisionId, fileId);
  assert.equal(item.title, 'Old name');
  assert.equal(item.filename, 'original.txt');
  assert.deepEqual(item.preview, { text: 'look at', nextOffset: 7 });
  assert.equal(item.localFile.bytes, body.length);
  assert.equal(item.localFile, store.files[0].ref);
  assert.equal(item.localImage, undefined);
  assert.deepEqual(store.files[0].bytes, body);
  assert.deepEqual(attachmentCards(resolved), [{ kind: 'file', id: fileId, revisionId: fileId, title: 'Old name',
    mediaType: 'text/plain' }]);
  const card = attachmentCards(resolved)[0];
  assert.equal('preview' in card, false);
  assert.equal('localFile' in card, false);
  assert.equal('filename' in card, false);
  const context = fileAttachmentContext(resolved);
  assert.ok(context.startsWith('Chat attachment handles:\n'));
  assert.match(context, /artifact_read/);
  const handle = JSON.parse(context.trimEnd().split('\n').at(-1));
  assert.deepEqual(handle, { id: fileId, name: 'original.txt', bytes: body.length, mediaType: 'text/plain',
    resourceId, revisionId: fileId, preview: { text: 'look at', nextOffset: 7 } });
  assert.equal('localFile' in handle, false);
  assert.equal('localImage' in handle, false);
  assert.deepEqual(attachmentBlocks(resolved, { imageCapable: false, imageLimits: store.imageLimits }),
    [{ type: 'file', attachment: item.localFile }]);
});

test('an image file becomes an image block within model limits and a file block otherwise', async () => {
  const store = memoryStore();
  const chat = async (_path, payload) => ({ id: fileId, kind: 'file', title: 'dot.png', filename: 'dot.png',
    revisionId: fileId, resourceId, bytes: png.length, mediaType: 'image/png', previewKind: 'image' });
  const chatInput = async () => bytesResponse(png);
  const resolved = await resolveAttachments(chat, [{ kind: 'file', id: fileId }], undefined,
    { attachments: store, chatInput });
  const item = resolved[0];
  assert.ok(item.localImage);
  assert.deepEqual(store.images[0].data, png);
  assert.deepEqual(attachmentBlocks(resolved, { imageCapable: true, imageLimits: store.imageLimits }),
    [{ type: 'image', attachment: item.localImage }]);
  assert.deepEqual(attachmentBlocks(resolved, { imageCapable: false, imageLimits: store.imageLimits }),
    [{ type: 'file', attachment: item.localFile }]);
  // The deployment limits count images and their original uploaded bytes, as Chat does.
  assert.deepEqual(attachmentBlocks(resolved, { imageCapable: true,
    imageLimits: { maxImagesPerMessage: 0, maxMessageImageBytes: 1024 } }), [{ type: 'file', attachment: item.localFile }]);
  assert.deepEqual(attachmentBlocks(resolved, { imageCapable: true,
    imageLimits: { maxImagesPerMessage: 20, maxMessageImageBytes: png.length - 1 } }),
    [{ type: 'file', attachment: item.localFile }]);
  // A second image beyond the remaining aggregate bytes also falls back to a file block.
  const second = { ...item, localFile: { ...item.localFile, attachmentId: 'sha256:second' },
    localImage: { ...item.localImage, attachmentId: 'sha256:image-second' }, bytes: png.length };
  const pair = [item, second];
  const limits = { maxImagesPerMessage: 1, maxMessageImageBytes: 1024 };
  assert.deepEqual(attachmentBlocks(pair, { imageCapable: true, imageLimits: limits }).map(block => block.type),
    ['image', 'file']);
  assert.deepEqual(attachmentBlocks([second], { imageCapable: true,
    imageLimits: { maxImagesPerMessage: 20, maxMessageImageBytes: png.length - 1 } }),
    [{ type: 'file', attachment: second.localFile }]);
});

test('an oversized or unreadable file stays a reference with its preview', async () => {
  const payload = Buffer.alloc(20, 1);
  const chat = async () => ({ id: fileId, kind: 'file', title: 'big.bin', filename: 'big.bin',
    revisionId: fileId, resourceId, bytes: 20, mediaType: 'application/octet-stream', previewKind: 'unknown',
    preview: { text: 'head', nextOffset: null } });
  const small = async () => ({ id: fileId, kind: 'file', title: 'big.bin', filename: 'big.bin',
    revisionId: fileId, resourceId, bytes: 8, mediaType: 'application/octet-stream', previewKind: 'unknown',
    preview: { text: 'head', nextOffset: null } });
  const store = memoryStore();
  // The size from the attach answer already exceeds the local copy limit: no bytes are requested.
  let asked = 0;
  const resolved = await resolveAttachments(chat, [{ kind: 'file', id: fileId }], undefined,
    { attachments: store, chatInput: async () => { asked++; return bytesResponse(payload); }, maxFileBytes: 10 });
  assert.equal(asked, 0);
  assert.equal(resolved[0].localFile, undefined);
  assert.equal(store.files.length, 0);
  assert.deepEqual(resolved[0].preview, { text: 'head', nextOffset: null });
  assert.match(fileAttachmentContext(resolved), /"id":"7c53d0e1/);
  // A declared byte length over the limit cancels that response without buffering its body.
  let cancel = 0;
  const response = { ok: true, headers: { get: name => name === 'content-length' ? '20' : null },
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(payload)); controller.close(); },
      cancel() { cancel++; } }) };
  let headerAsked = 0;
  const byHeader = await resolveAttachments(small, [{ kind: 'file', id: fileId }], undefined,
    { attachments: store, chatInput: async () => { headerAsked++; return response; }, maxFileBytes: 10 });
  assert.equal(headerAsked, 1);
  assert.equal(cancel, 1);
  assert.equal(byHeader[0].localFile, undefined);
  // When the header does not say the size, the stream ends the local copy the moment it passes the limit.
  const noHeader = [];
  const chatInput = async () => {
    noHeader.push(1);
    return { ok: true, headers: { get: () => null },
      body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(payload)); controller.close(); } }) };
  };
  const streamed = await resolveAttachments(small, [{ kind: 'file', id: fileId }], undefined,
    { attachments: store, chatInput, maxFileBytes: 10 });
  assert.equal(noHeader.length, 1);
  assert.equal(streamed[0].localFile, undefined);
  assert.equal(store.files.length, 0);
  // A file Chat will not send bytes for fails the message before anything is stored.
  await assert.rejects(resolveAttachments(small, [{ kind: 'file', id: fileId }], undefined,
    { attachments: store, chatInput: async () => ({ ok: false, headers: { get: () => null } }) }), { status: 502 });
});

test('file attachment requires the returned revision, never an inferred artifact ID', async () => {
  const chat = async () => ({ kind: 'file', id: fileId, resourceId });
  await assert.rejects(resolveAttachments(chat, [{ kind: 'file', id: fileId }]), { status: 404 });
});

test('the attach answer pins the revision used for the preview, card and bytes', async () => {
  const store = memoryStore();
  const body = Buffer.from('pinned');
  const calls = [];
  const inputs = [];
  const chat = async (path, payload) => {
    calls.push(payload);
    return { id: fileId, kind: 'file', title: 'Plan.txt', filename: 'Original.txt', revisionId: fileId,
      resourceId, bytes: body.length, mediaType: 'text/plain', previewKind: 'text',
      preview: { text: 'pinned', nextOffset: null } };
  };
  const resolved = await resolveAttachments(chat, [{ kind: 'file', id: resourceId }], undefined,
    { attachments: store, chatInput: async id => { inputs.push(id); return bytesResponse(body); } });
  assert.deepEqual(calls, [{ action: 'attach', id: resourceId }]);
  assert.deepEqual(inputs, [fileId]);
  assert.equal(resolved[0].id, fileId);
  assert.equal(resolved[0].revisionId, fileId);
  assert.equal(resolved[0].resourceId, resourceId);
  assert.deepEqual(attachmentCards(resolved), [{ kind: 'file', id: fileId, revisionId: fileId,
    title: 'Plan.txt', mediaType: 'text/plain' }]);
  assert.equal(fileHandle(resolved[0]).id, fileId);
});

test('an attachment card with a pinned revision passes revisionId to Chat', async () => {
  const seen = [];
  const chat = async (path, payload) => {
    seen.push(payload);
    return { id: fileId, kind: 'file', title: 'x.txt', filename: 'x.txt', revisionId: fileId,
      bytes: 1, mediaType: 'text/plain' };
  };
  await resolveAttachments(chat, [{ kind: 'file', id: resourceId, revisionId: fileId }], undefined,
    { attachments: memoryStore(), chatInput: async () => bytesResponse(Buffer.from('x')) });
  assert.deepEqual(seen, [{ action: 'attach', id: resourceId, revisionId: fileId }]);
});

test('the artifact client timeout can be raised to match Chat', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    if (calls === 1) {
      assert.equal(String(url), 'http://chat.test/internal/v1/artifacts');
      assert.deepEqual(JSON.parse(init.body), { action: 'attach', id: fileId });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  };
  try {
    const client = peerClient('http://chat.test', 'token');
    assert.deepEqual(await client('/internal/v1/artifacts', { action: 'attach', id: fileId }, undefined, 60_000), { ok: true });
    const started = Date.now();
    await assert.rejects(client('/internal/v1/artifacts', {}, undefined, 30), error => error?.name === 'TimeoutError');
    assert.ok(Date.now() - started >= 20);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('the Fairy attachment store persists files and images that Ambient saved', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ambient-file-attachment-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new LocalAttachmentStore({ home });
  const text = Buffer.from('persistent file body');
  const ids = { text: fileId, image: resourceId };
  const chat = async (_path, payload) => ({
    ...ids,
    id: payload.id, kind: 'file', title: payload.id === ids.text ? 'notes.txt' : 'dot.png',
    filename: payload.id === ids.text ? 'notes.txt' : 'dot.png', revisionId: payload.id, resourceId,
    bytes: payload.id === ids.text ? text.length : png.length,
    mediaType: payload.id === ids.text ? 'text/plain' : 'image/png', previewKind: payload.id === ids.text ? 'text' : 'image',
    ...(payload.id === ids.text ? { preview: { text: 'persistent', nextOffset: null } } : {}),
  });
  const chatInput = async id => bytesResponse(id === ids.text ? text : png);
  const resolved = await resolveAttachments(chat, [{ kind: 'file', id: ids.text }, { kind: 'file', id: ids.image }],
    undefined, { attachments: store, chatInput });
  assert.ok(resolved[0].localFile);
  assert.ok(resolved[1].localImage);
  const blocks = attachmentBlocks(resolved, { imageCapable: true, imageLimits: store.imageLimits });
  assert.deepEqual(blocks.map(block => block.type), ['file', 'image']);
  assert.equal(blocks[1].attachment.attachmentId, resolved[1].localImage.attachmentId);
  // A fresh store on the same FAIRY_HOME reads the durable objects back by their references.
  const again = new LocalAttachmentStore({ home });
  const chunks = [];
  for await (const chunk of again.readFileStream(resolved[0].localFile)) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), text);
  const image = await again.readImage(resolved[1].localImage);
  assert.equal(image.ref.attachmentId, resolved[1].localImage.attachmentId);
  assert.equal(image.ref.mediaType, 'image/png');
  assert.ok(image.data.length > 0);
});
