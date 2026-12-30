import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createFiles } from '../dist/host/files.mjs';
import { createProjectSources } from '../dist/host/project-sources.mjs';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import { createResourceUploads } from '../dist/host/resource-upload-http.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

test('persistent upload publication resumes, stays scoped, and preserves replaced project revisions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'chat-uploads-http-'));
  const catalog = createResourceCatalog(join(home, 'catalog.sqlite'));
  const storage = {
    async saveFileStream({ name, data }) {
      const path = join(home, randomUUID());
      const chunks = [];
      for await (const chunk of data) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      await writeFile(path, bytes);
      return { name, path, bytes: bytes.length };
    },
    fileHostPath: ref => ref.path,
  };
  const threads = new ThreadStore(join(home, 'threads.json'));
  const project = threads.createCollection('project', 'My project', '');
  const files = createFiles(join(home, 'files'), storage, catalog);
  const sources = createProjectSources(join(home, 'sources'), storage, threads, catalog);
  const directory = join(home, 'uploads');
  let uploads = createResourceUploads(directory, files, sources);
  t.after(async () => {
    await uploads.close();
    catalog.close();
    await rm(home, { recursive: true, force: true });
  });

  async function stage(text, target, key) {
    const data = Buffer.from(text);
    const digest = createHash('sha256').update(data).digest();
    const manifest = createHash('sha256').update(digest).digest('hex');
    const upload = await uploads.create('owner', { name: 'notes.txt', bytes: data.length, manifest, ...target }, key);
    assert.throws(() => uploads.status('other', upload.id, target), { status: 404 });
    if (target.projectId) assert.throws(() => uploads.status('owner', upload.id, {}), { status: 404 });
    const req = Object.assign(Readable.from([data]), {
      headers: { 'x-chat-part-sha256': digest.toString('hex') },
      setTimeout() {},
    });
    const part = await uploads.append('owner', upload.id, target, 0, req);
    assert.equal(part.offset, data.length);
    assert.equal((await uploads.complete('owner', upload.id, target)).status, 202);
    return upload.id;
  }

  async function completed(id, target) {
    for (let tries = 0; tries < 50; tries++) {
      const result = await uploads.complete('owner', id, target);
      if (result.status === 200) return result.result.file;
      assert.equal(result.status, 202, JSON.stringify(result));
      await setTimeout(10);
    }
    assert.fail('Publication did not complete.');
  }

  const ordinary = await stage('Ordinary attachment', {}, 'test-chat');
  await uploads.close();
  assert.equal(files.available(ordinary), false);
  uploads = createResourceUploads(directory, files, sources);
  // A complete request also wakes publication. Observe recovery before replaying it.
  await t.waitFor(() => assert.ok(files.available(ordinary), 'Startup must publish the pending attachment'), { timeout: 500 });
  assert.equal(await text(files.stream(ordinary)), 'Ordinary attachment');
  const first = files.info(ordinary);
  assert.equal(first.revisionId, ordinary);
  const receipt = { status: 200, result: { file: first } };
  assert.deepEqual(await uploads.complete('owner', ordinary, {}), receipt);
  assert.deepEqual(await uploads.complete('owner', ordinary, {}), receipt);

  const target = { projectId: project.id };
  const initial = await stage('First version', target, 'test-project');
  const initialFile = await completed(initial, target);
  const replacement = { ...target, replace: initial };
  const next = await stage('Second version', replacement, 'test-replacement');
  const nextFile = await completed(next, replacement);
  assert.equal(nextFile.resourceId, initialFile.resourceId);
  assert.equal(catalog.lookup(next)?.parentRevisionId, initial);
  assert.deepEqual(sources.list(project.id).map(file => file.id), [next]);
  const digest = createHash('sha256').update('Second version').digest();
  const replayed = await uploads.create('owner', { name: 'notes.txt', bytes: Buffer.byteLength('Second version'),
    manifest: createHash('sha256').update(digest).digest('hex'), ...replacement }, 'test-replacement');
  assert.equal(replayed.id, next);
  assert.deepEqual(await completed(replayed.id, replacement), nextFile);
  assert.throws(() => sources.info(project.id, initial), { status: 404 });
  assert.throws(() => files.info(next), { status: 404 });
  sources.remove(project.id, next);
  await assert.rejects(uploads.complete('owner', next, replacement), { status: 404 });
  assert.deepEqual(sources.list(project.id), []);
});
