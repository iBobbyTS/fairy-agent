import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { LocalAttachmentStore } from '../../../packages/runtime/attachments.mjs';
import { executionPublisher, stageExecutionBatch } from '../dist/host/execution-files.mjs';
import { createFiles } from '../dist/host/files.mjs';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import { createResourceLibrary } from '../dist/host/resource-library.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'batch-'));
  const catalog = createResourceCatalog(':memory:');
  t.after(async () => { catalog.close(); await rm(home, { recursive: true, force: true }); });
  const files = createFiles(join(home, 'files'), new LocalAttachmentStore({ home }), catalog);
  const library = createResourceLibrary({ files, catalog, projects: { activeProjects: () => [] }, index: { status: () => ({}) } });
  const publisher = executionPublisher(files, library);
  const signal = AbortSignal.timeout(5000);
  const stage = (items, change = bytes => bytes) => {
    const manifest = items.map(([declaration, value]) => ({ declaration, bytes: Buffer.byteLength(value),
      sha256: createHash('sha256').update(value).digest('hex') }));
    const bytes = change(Buffer.concat(items.map(([, value]) => Buffer.from(value))));
    const chunks = [bytes.subarray(0, 2), bytes.subarray(2)].filter(part => part.length);
    return stageExecutionBatch(files, Buffer.from(JSON.stringify(manifest)).toString('base64url'), Readable.from(chunks), signal);
  };
  const deliver = async items => publisher.deliverNative(await stage(items), signal);
  return { home, catalog, files, publisher, stage, deliver, signal };
}

test('Ambient streams exact batch bytes and rejects incomplete, corrupt and invalid batches without publication', async t => {
  const { catalog, files, stage, deliver, publisher, signal } = await fixture(t);
  const first = [{ name: 'hello.txt' }, 'hello'];
  const empty = [{ name: 'empty.log', allow_empty: true }, ''];
  const json = [{ name: 'content.bin', title: '内容.json' }, '{}'];
  const batch = [first, empty, json];
  await assert.rejects(stage(batch, bytes => bytes.subarray(0, -1)), /Invalid execution batch/);
  await assert.rejects(stage(batch, bytes => Buffer.concat([bytes, Buffer.from('!')])), /Invalid execution batch/);
  await assert.rejects(stage(batch, bytes => bytes.fill(1)), /Invalid execution batch/);
  await assert.rejects(stage([first, first]), /Declare each output filename once/);
  await assert.rejects(deliver([first, [json[0], 'bad']]), /Invalid JSON.*No files published/);
  await assert.rejects(deliver([first, [{ name: 'empty.log' }, '']]), /Empty file/);
  await assert.rejects(deliver([first, [{ ...empty[0], title: 'empty.pdf' }, '']]), /Empty file/);
  assert.equal(catalog.allRevisions().length, 0);
  const { checks, saved } = await deliver(batch);
  assert.deepEqual(checks.map(text => text.split(' ')[0]), ['Nonempty', 'Empty', 'JSON']);
  assert.deepEqual(saved.map(file => file.name), ['hello.txt', 'empty.log', '内容.json']);
  for (const [i, file] of saved.entries()) {
    assert.equal(catalog.lookup(file.id).producer, 'run_container');
    assert.equal(catalog.lookup(file.id).createdBy, 'ambient');
    assert.deepEqual(await buffer(files.stream(file.id)), Buffer.from(batch[i][1]));
  }
  const update = [{ name: 'updated.bin', base_revision_id: saved[2].id }, '[]'];
  await assert.rejects(deliver([first, [update[0], 'bad']]), /Invalid JSON/);
  const pending = [first, update].map(([declaration, data]) => ({ declaration, data: Buffer.from(data) }));
  const { saved: [next] } = await deliver([update]);
  assert.equal(next.resourceId, saved[2].resourceId);
  assert.equal(next.version, 2);
  assert.equal(next.name, '内容.json');
  await assert.rejects(deliver([first, update]), { status: 409 });
  for (const actor of ['chat', 'ambient']) {
    await assert.rejects(publisher.publishPython(pending, actor, signal), { status: 409 });
  }
  assert.equal(catalog.allRevisions().length, 4);
  pending[1].declaration.base_revision_id = next.id;
  const [created, updated] = await publisher.publishPython(pending, 'ambient', signal);
  assert.equal(created.version, 1);
  assert.equal(updated.version, 3);
  assert.equal(catalog.lookup(updated.id).producer, 'run_python');
});

test('Ambient verifies document limits and rechecks all bases after a concurrent change during rendering', async t => {
  const { home, catalog, deliver } = await fixture(t);
  const { saved: [base] } = await deliver([[{ name: 'base.txt' }, 'old']]);
  const prior = process.env.CHAT_DOCUMENT_SOCKET;
  const socket = join(home, 'doc.sock');
  process.env.CHAT_DOCUMENT_SOCKET = socket;
  let change = false;
  const server = createServer(async (req, res) => {
    assert.equal((await buffer(req)).toString(), 'pdf');
    if (change) await deliver([[{ name: 'next.txt', base_revision_id: base.id }, 'new']]);
    res.end(JSON.stringify({ kind: 'pdf', pageCount: 1, structure: {}, renderedPages: [1], errors: [] }));
  });
  t.after(() => {
    server.close();
    if (prior === undefined) delete process.env.CHAT_DOCUMENT_SOCKET;
    else process.env.CHAT_DOCUMENT_SOCKET = prior;
  });
  await once(server.listen(socket), 'listening');
  const batch = min_pages => [[{ name: 'report.pdf', min_pages }, 'pdf'], [{ name: 'result.txt', base_revision_id: base.id }, 'value']];
  await assert.rejects(deliver(batch(2)), /Rendered page count: 1/);
  assert.equal(catalog.allRevisions().length, 1);
  change = true;
  await assert.rejects(deliver(batch(1)), { status: 409 });
  assert.equal(catalog.allRevisions().length, 2);
  assert.equal(catalog.revisions(base.resourceId).length, 2);
});
