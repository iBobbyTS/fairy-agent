import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createDocumentServer } from '../runtime/documents.mjs';
import { createDocuments } from '../dist/host/documents.mjs';

test('document index passes a 64 MiB PDF in bounded pieces and reuses the staged bytes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'chat-document-stream-'));
  const socket = join(directory, 'service.sock');
  const parser = join(directory, 'parser.mjs');
  const bytes = 64 * 1024 * 1024;
  const id = '345de8d4-93d9-45e7-b634-1ce4f4643a83';
  const file = { id, revisionId: id, resourceId: 'resource', name: 'doc.pdf', bytes, mediaType: 'application/pdf' };
  let server;
  async function start() {
    server = createDocumentServer({ python: process.execPath, parser, tempRoot: directory });
    server.listen(socket);
    await once(server, 'listening');
  }
  async function stop() {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  }
  try {
    await writeFile(parser, `
      import { statSync } from 'node:fs';
      const options = JSON.parse(process.argv[3]);
      if (statSync(process.argv[2]).size !== ${bytes}) process.exit(1);
      const page = options.cursor + 1;
      console.log(JSON.stringify({
        kind: 'pdf', pageCount: 300, next: page < 300 ? page : null,
        items: [{ location: 'Page ' + page, text: 'test index content' }],
      }));
    `);
    let uploads = 0;
    function stream() {
      uploads++;
      const first = Buffer.alloc(1024 * 1024);
      first.write('%PDF-1.7');
      const padding = Buffer.alloc(first.length);
      // Do not release the rest of the file until the server sees actual body bytes.
      let receiver;
      server.once('request', req => req.once('readable', () => {
        if (req.readableLength) receiver = req.socket;
      }));
      return Readable.from((async function* () {
        yield first;
        await t.waitFor(() => assert.ok(receiver, 'Expected the PDF header before producing more bytes'));
        for (let sent = first.length; sent < bytes; sent += padding.length) {
          // Allow socket and stream buffering, but not unbounded read-ahead after the header.
          assert.ok(sent + padding.length - receiver.bytesRead <= 8 * padding.length, 'PDF producer outran the receiver');
          yield padding;
        }
      })());
    }
    const documents = createDocuments(socket, {});
    const indexAt = cursor => documents.index(file, stream, AbortSignal.timeout(15_000), { cursor });
    await start();
    assert.deepEqual((await indexAt(0)).items, [{ location: 'Page 1', text: 'test index content' }]);
    assert.deepEqual((await indexAt(279)).items, [{ location: 'Page 280', text: 'test index content' }]);
    assert.equal(uploads, 1);
    await stop();
    await start();
    assert.equal((await indexAt(299)).next, null);
    assert.equal(uploads, 2);
  } finally {
    await stop();
    await rm(directory, { force: true, recursive: true });
  }
});
