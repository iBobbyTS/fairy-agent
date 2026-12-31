import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDocuments, verifyDocument } from '../dist/host/documents.mjs';

test('a located read reaches the document service, and saves the image it returns', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-documents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const asked = [];
  // The document service stands in for the parser: it answers with what was asked of it.
  const server = http.createServer((req, res) => {
    const options = JSON.parse(Buffer.from(req.headers['x-document-options'], 'base64url').toString());
    asked.push(options);
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      assert.equal(Buffer.concat(chunks).toString(), '%PDF-1.7');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (options.action === 'verify') {
        return res.end(JSON.stringify({ kind: 'pdf', pageCount: 1, structure: {}, errors: [], renderedPages: [1] }));
      }
      res.end(JSON.stringify(options.action === 'media'
        ? { media: options.kind, transcript: 'speech', image: 'cG5n', nextSeconds: 34 }
        : options.action === 'image'
        ? { page: options.page, bbox: [1, 2, 3, 4], image: Buffer.from('not-really-a-png').toString('base64') }
        : { kind: 'xlsx', location: 'Sheet1!A1:B2', rows: [[1, 2]] }));
    });
  });
  const socket = join(directory, 'documents.sock');
  server.listen(socket);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const saved = [];
  const documents = createDocuments(socket, { attachments: { async saveImage(image) { saved.push(image); return { id: 'image-ref' }; } } });
  const source = { file: { id: 'revision', revisionId: 'revision', resourceId: 'resource', name: 'Report.pdf', bytes: 8, mediaType: 'application/pdf' },
    stream: () => Readable.from([Buffer.from('%PDF-'), Buffer.from('1.7')]) };
  const signal = new AbortController().signal;

  // Viewing needs a model that can inspect images. The document service is not asked otherwise.
  await assert.rejects(documents.read(source, { page: 2, image: 1 }, signal, false), /image-capable/);
  await assert.rejects(documents.read(source, { bbox: [0, 0, 1, 1] }, signal, false), /image-capable/);
  await assert.rejects(documents.read(source, { page: 0 }, signal), /valid page/);
  await assert.rejects(documents.read(source, { bbox: [1, 2, 3] }, signal), /valid page/);
  assert.deepEqual(asked, []);

  const deadline = t.mock.method(AbortSignal, 'timeout');
  const sheet = await documents.read(source, { sheet: 'Sheet1', range: 'A1:B2' }, signal);
  assert.deepEqual(asked.at(-1), { action: 'read', page: 1, offset: 0, image: 1, sheet: 'Sheet1', range: 'A1:B2' });
  assert.deepEqual(JSON.parse(sheet.text), { file: 'Report.pdf', kind: 'xlsx', location: 'Sheet1!A1:B2', rows: [[1, 2]] });
  assert.equal(sheet.image, undefined);
  assert.equal((await verifyDocument(socket, 'pdf', 8, async () => source.stream(), signal)).pageCount, 1);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [298_000, 298_000]);
  deadline.mock.restore();

  const image = await documents.read(source, { page: 2, image: 1, ocr: true }, signal, true);
  assert.deepEqual(asked.at(-1), { action: 'image', page: 2, offset: 0, image: 1, sheet: '', range: '', ocr: true });
  assert.deepEqual(JSON.parse(image.text), { file: 'Report.pdf', page: 2, bbox: [1, 2, 3, 4] });
  assert.equal(image.image.id, 'image-ref');
  assert.equal(saved[0].name, 'document-page-2.png');
  assert.equal(saved[0].mediaType, 'image/png');
  const peer = await documents.read(source, { page: 2, image: 1 }, signal, true, true);
  assert.equal(Buffer.from(peer.imageData, 'base64').toString(), 'not-really-a-png');
  assert.equal(peer.image, undefined);
  const clip = { ...source, file: { ...source.file, name: 'movie.mp4', mediaType: 'video/mp4' } };
  const info = await documents.media(clip, 'video', { atSeconds: 4, transcribe: true }, signal, false, true);
  assert.equal(info.imageData, undefined);
  assert.equal(info.transcript, 'speech');
  assert.equal(info.nextSeconds, 34);
  assert.deepEqual(asked.at(-1), { action: 'media', kind: 'video', visual: false, atSeconds: 4, transcribe: true });
  assert.equal((await documents.media(clip, 'video', {}, signal, true, true)).imageData, 'cG5n');
  assert.equal(saved.length, 1);
  assert.equal((await documents.media(clip, 'video', {}, signal, true, false)).image.id, 'image-ref');
  await assert.rejects(documents.media({ ...clip, file: { ...clip.file, bytes: 64 * 1024 ** 2 + 1 } },
    'video', {}, signal, true, true), { status: 413 });

  const region = await documents.read(source, { page: 3, bbox: [1, 2, 3, 4] }, signal, true);
  assert.deepEqual(asked.at(-1), { action: 'region', page: 3, offset: 0, image: 1, sheet: '', range: '', bbox: [1, 2, 3, 4] });

  const broken = { ...source, stream: () => Readable.from((async function* () {
    yield Buffer.from('%PDF-');
    throw new Error('Source stream failed.');
  })()) };
  await assert.rejects(documents.read(broken, {}, signal), /Source stream failed/);
  await assert.rejects(documents.media(broken, 'video', {}, signal, true, false), { status: 422 });
});
