import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readTextPage, textPreview } from '../dist/host/text-files.mjs';

async function logFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'run.log');
}

test('text previews and reads strip SGR but reject binary, malformed encoding and other controls', async t => {
  const path = await logFile(t);
  const line = Buffer.from('\x1b[1;31m错误\x1b[0m: \x1b[38;5;123mdetail\x1b[m\n');
  await writeFile(path, line);
  const expected = { text: '错误: detail\n', nextOffset: null };
  assert.deepEqual(await textPreview(path, line.length), expected);
  assert.deepEqual(await readTextPage(path, line.length, 0), expected);
  for (const tail of ['\x00', '\x1b', '\x1b[31', '\x1b[2J', '\x1b]0;title\x07', Buffer.from([0xff])]) {
    const bytes = Buffer.concat([line, Buffer.from(tail)]);
    await writeFile(path, bytes);
    assert.equal(await textPreview(path, bytes.length), undefined);
    assert.equal(await readTextPage(path, bytes.length, 0), undefined);
  }
});

test('SGR split at preview and page boundaries preserves source byte offsets', async t => {
  const path = await logFile(t);
  for (const encoding of ['utf8', 'utf16le']) {
    const width = encoding === 'utf8' ? 1 : 2;
    const bom = width === 1 ? '' : '\ufeff';
    const prefix = 'A'.repeat(5120 / width - bom.length - 2);
    const middle = 'B'.repeat(20480 / width - 6);
    const raw = bom + prefix + '\x1b[31m' + middle + '\x1b[0m结束\n';
    const bytes = Buffer.from(raw, encoding);
    await writeFile(path, bytes);
    const preview = await textPreview(path, bytes.length);
    assert.deepEqual(preview, { text: prefix, nextOffset: 5120 - 2 * width });
    const page = await readTextPage(path, bytes.length, preview.nextOffset);
    assert.deepEqual(page, { text: middle, nextOffset: preview.nextOffset + 20480 - width });
    assert.deepEqual(await readTextPage(path, bytes.length, page.nextOffset), { text: '结束\n', nextOffset: null });
  }
});
