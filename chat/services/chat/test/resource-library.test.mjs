import { buffer } from 'node:stream/consumers';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFiles } from '../dist/host/files.mjs';
import { createProjectSources } from '../dist/host/project-sources.mjs';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import { createResourceLibrary } from '../dist/host/resource-library.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

test('resource management preserves revision identity and revokes old access paths', async t => {
  const home = await mkdtemp(join(tmpdir(), 'resource-library-'));
  const catalog = createResourceCatalog(join(home, 'catalog.sqlite'));
  t.after(async () => {
    catalog.close();
    await rm(home, { recursive: true, force: true });
  });
  const store = new ThreadStore(join(home, 'threads.json'));
  const project = store.createCollection('project', 'Project', '');
  const other = store.createCollection('project', 'Another project', '');
  const storage = {
    async saveFileStream({ name, data }) {
      const chunks = [];
      for await (const chunk of data) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const path = join(home, randomUUID());
      await writeFile(path, bytes);
      return { name, bytes: bytes.length, path };
    },
    fileHostPath: ref => ref.path,
    imageLimits: { maxImageBytes: 4096 },
    async saveImage({ data, mediaType }) {
      const path = join(home, randomUUID());
      await writeFile(path, data);
      return { path, mediaType };
    },
  };
  const files = createFiles(join(home, 'files'), storage, catalog);
  const projects = createProjectSources(join(home, 'sources'), storage, store, catalog);
  const upload = text => Object.assign(new EventEmitter(), {
    headers: {},
    async *iterator() { yield Buffer.from(text); },
  });
  // Neither a loose handle nor a message pointing to it authorizes a new catalog entry.
  const loose = randomUUID();
  const ref = { name: 'loose.txt', bytes: 4 };
  await writeFile(join(home, 'files', loose + '.json'), JSON.stringify({ ref, mediaType: 'text/plain' }));
  files.assign('missing', [loose]);
  assert.equal(files.available(loose), false);
  assert.throws(() => files.info(loose), { status: 404 });
  assert.throws(() => files.linkHandle(loose, ref), { status: 404 });
  assert.deepEqual(files.forMessage('missing'), []);
  assert.equal(files.hasRemovedAttachment('missing'), true);
  assert.deepEqual(catalog.allRevisions(), []);

  // Resume an upload interrupted after catalog registration, then replay after the handle was saved.
  const id = randomUUID();
  const staged = catalog.register({ id, ...ref, mediaType: 'text/plain' }, { createdBy: 'user', createdAt: 100 });
  const resumed = await files.importUpload(id, ref.name, [Buffer.from('test')]);
  assert.equal(resumed.resourceId, staged.resourceId);
  assert.deepEqual(await files.importUpload(id, ref.name, []), resumed);
  assert.deepEqual(catalog.allRevisions(), [staged]);
  assert.equal(catalog.origin(id), undefined);
  const ordinary = await files.upload(upload('original'), '备忘.txt', false);
  const photo = await files.upload(upload('native image fixture'), 'photo.png', false);
  const first = await projects.upload(upload('v1'), project.id, '合同.pdf', false);
  const latest = await projects.upload(upload('v2'), project.id, '合同.pdf', false, first.id);
  const removed = [];
  const retried = [];
  const renamed = [];
  const library = createResourceLibrary({
    catalog, files, projects, rescan() {},
    index: {
      status: id => id === ordinary.id ? { indexError: 'Indexing failed.' } : { indexStatus: 'ready' },
      remove: id => removed.push(id), queue: (...args) => retried.push(args),
      rename: (id, title) => renamed.push([id, title]), recheckPolicy() {},
    },
    async entries(scope, params) {
      return scope === 'project' ? projects.list(params.get('projectId')).map(file => ({
        file, projectId: params.get('projectId'),
      })) : [{ file: ordinary }];
    },
  });
  assert.deepEqual(library.revisions(latest.resourceId).files.map(file => file.revisionId), [latest.id, first.id]);
  library.rename(latest.resourceId, { name: '客户合同' });
  assert.deepEqual(renamed, [[first.id, '客户合同'], [latest.id, '客户合同']]);
  assert.equal(library.meta(first.id).name, '客户合同');
  assert.equal(library.meta(first.id).filename, '合同.pdf');
  assert.equal(projects.info(project.id, latest.id).name, '合同.pdf');

  const linked = await library.link(ordinary.resourceId, { projectId: other.id, revisionId: ordinary.id });
  assert.equal(linked.revisionId, ordinary.id);
  assert.deepEqual(library.meta(ordinary.id).projectIds, [other.id]);
  library.unlink(ordinary.resourceId, other.id);
  assert.deepEqual(library.meta(ordinary.id).projectIds, []);
  assert.equal((await buffer(files.stream(ordinary.id))).toString(), 'original');

  library.unlink(latest.resourceId, project.id);
  assert.throws(() => library.meta(first.id), { status: 404 });
  assert.throws(() => library.attach(first.id), { status: 404 });
  assert.throws(() => library.meta(latest.id), { status: 404 });
  library.retryIndex(ordinary.id);
  assert.deepEqual(retried, [[ordinary, { retry: true }]]);
  const admittedImage = await files.image(photo.id);
  assert.equal(admittedImage.mediaType, 'image/png');
  library.remove(photo.resourceId);
  await assert.rejects(files.image(photo.id), { status: 404 });
  assert.throws(() => library.attach(photo.id), { status: 404 });
  assert.equal((await readFile(admittedImage.path)).toString(), 'native image fixture');
  files.assign('pending-message', [ordinary.id]);
  assert.equal(files.hasRemovedAttachment('pending-message'), false);
  library.remove(ordinary.resourceId);
  assert.deepEqual(removed, [photo.id, ordinary.id]);
  assert.deepEqual(files.forMessage('pending-message'), []);
  assert.equal(files.hasRemovedAttachment('pending-message'), true);
  assert.throws(() => files.info(ordinary.id), { status: 404 });
  assert.throws(() => library.meta(ordinary.id), { status: 404 });
  assert.throws(() => library.attach(ordinary.id), { status: 404 });
  assert.throws(() => library.retryIndex(ordinary.id), { status: 404 });

  const projectOnly = await projects.upload(upload('project original'), project.id, 'notes.txt', false);
  const next = await projects.upload(upload('project revision'), project.id, 'notes.txt', false, projectOnly.id);
  assert.equal(files.available(projectOnly.id), false);
  const attached = library.attach(projectOnly.id);
  assert.equal(attached.id, projectOnly.id);
  assert.equal(attached.resourceId, next.resourceId);
  assert.equal(attached.revisionId, projectOnly.id);
  assert.deepEqual(files.original(attached.id), projects.retained.original(projectOnly.id));
  assert.deepEqual(library.attach(projectOnly.id), attached);
  assert.equal((await buffer(files.stream(attached.id))).toString(), 'project original');
  library.remove(next.resourceId);
  assert.throws(() => library.attach(projectOnly.id), { status: 404 });
  assert.equal(files.available(attached.id), false);
});
