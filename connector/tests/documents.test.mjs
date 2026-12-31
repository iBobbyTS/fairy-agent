import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMailDocumentParser, readAttachment } from '../src/mail-read.mjs';

test('attachment parsing waits for the document VM and keeps the response bounded', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-doc-'));
  const socket = join(directory, 'parser.sock');
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/document');
    const { page } = JSON.parse(Buffer.from(req.headers['x-document-options'], 'base64url').toString());
    req.resume();
    res.end(JSON.stringify({ text: page === 1 ? 'first page' : 'x'.repeat(96 * 1024), image: 'private' }));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  const parse = createMailDocumentParser(socket);
  const file = { name: 'notes.pdf', mediaType: 'application/pdf', bytes: Buffer.from('%PDF') };
  const deadline = t.mock.method(AbortSignal, 'timeout');
  const result = await readAttachment(file, { offset: 0, page: 1 }, parse);
  assert.equal(result.text, 'first page');
  assert.equal(result.image, undefined);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [298_000]);
  await assert.rejects(readAttachment(file, { offset: 0, page: 2 }, parse), { status: 503 });
});
