import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { attachmentContext, createFiles } from '../dist/host/files.mjs';
import { readTextPage, textPreview } from '../dist/host/text-files.mjs';
import { confirmFileBytes, maxFileBytes } from '../dist/host/upload-limits.mjs';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-attachment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('sniffs contents and combines text previews in one attachment block', async t => {
  const dir = await temp(t);
  async function sample(name, data) {
    const path = join(dir, name);
    await writeFile(path, data);
    return textPreview(path, data.length);
  }
  const small = await sample('no-suffix', Buffer.from('第一行\nsecond line'));
  assert.deepEqual(small, { text: '第一行\nsecond line', nextOffset: null });
  assert.equal((await sample('short.txt', Buffer.alloc(20 * 1024 - 1, 'A'))).text.length, 20 * 1024 - 1);
  const large = await sample('large.csv', Buffer.alloc(20 * 1024, 'A'));
  assert.equal(large.nextOffset, 5120);
  assert.equal(large.text.length, 5120);
  assert.equal(await sample('wrong.txt', Buffer.from([0x61, 0, 0xff])), undefined);
  assert.equal(await sample('pdf-without-suffix', Buffer.from('%PDF-1.7\nhello')), undefined);
  const context = attachmentContext([small, large, large].map((preview, i) => ({
    id: String(i), name: String(i), mediaType: 'text/plain', bytes: 20 * 1024, preview,
  })));
  assert.doesNotMatch(context, /artifact_read|run_container|run_python/);
  // A handle names its file by ID; there is no workspace path to read it by.
  const handles = context.split('\n').slice(1).map(line => JSON.parse(line));
  assert.ok(handles.every(handle => handle.id !== undefined && handle.path === undefined));
  assert.equal(context.match(/Chat attachment handles/g)?.length, 1);
  assert.equal(handles.length, 3);
  assert.deepEqual(handles.map(h => h.preview.nextOffset), [null, 5120, 5120]);
});

test('paged reads reconstruct UTF-8 and BOM-marked UTF-16 without splitting characters', async t => {
  const dir = await temp(t);
  for (const encoding of ['utf8', 'utf16le']) {
    const path = join(dir, encoding);
    const source = 'A' + '📎漢'.repeat(16000) + '\nend';
    const data = Buffer.from((encoding === 'utf16le' ? '\ufeff' : '') + source, encoding);
    await writeFile(path, data);
    const preview = await textPreview(path, data.length);
    assert.ok(preview.nextOffset <= 5120);
    let output = preview.text;
    let previous = preview.nextOffset;
    while (previous !== null) {
      const page = await readTextPage(path, data.length, previous);
      output += page.text;
      assert.ok(page.nextOffset === null || (page.nextOffset > previous && page.nextOffset - previous <= 20480));
      previous = page.nextOffset;
    }
    assert.equal(output, source);
  }
});

test('file size is checked for both announced and streamed bytes', async t => {
  const catalog = createResourceCatalog(':memory:');
  t.after(() => catalog.close());
  const files = createFiles(await temp(t), {
    async saveFileStream({ name, data }) {
      let size = 0;
      try {
        for await (const chunk of data) size += chunk.length;
      } catch (error) {
        throw new Error('Storage wrapped the failure', { cause: error });
      }
      return { name, bytes: size };
    },
  }, catalog);
  const chunk = Buffer.alloc(1024 ** 2);
  function request(bytes, announced) {
    return Object.assign(new EventEmitter(), {
      headers: announced === undefined ? {} : { 'content-length': String(announced) },
      async *iterator() {
        for (let offset = 0; offset < bytes; offset += chunk.length) yield chunk.subarray(0, bytes - offset);
      },
    });
  }
  await assert.rejects(files.upload(request(0, maxFileBytes + 1), 'big', true), { status: 413 });
  await assert.rejects(files.upload(request(0, confirmFileBytes + 1), 'large', false), { status: 428 });
  await assert.rejects(files.upload(request(confirmFileBytes + 1), 'large', false), { status: 428 });
  assert.equal((await files.upload(request(confirmFileBytes), 'exact', false)).bytes, confirmFileBytes);
  assert.equal((await files.upload(request(maxFileBytes), 'exact', true)).bytes, maxFileBytes);
  await assert.rejects(files.upload(request(maxFileBytes + 1), 'oversize', true), { status: 413 });
});
