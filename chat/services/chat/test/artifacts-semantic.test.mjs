import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { load as loadSqliteVec } from 'sqlite-vec';
import { createArtifactStore } from '../dist/host/artifact-store.mjs';
import { artifactTools, createArtifacts } from '../dist/host/artifacts.mjs';
import { createFiles } from '../dist/host/files.mjs';
import { createProjectSources } from '../dist/host/project-sources.mjs';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import { createResourceIndex } from '../dist/host/resource-index.mjs';
import { createResourceLibrary } from '../dist/host/resource-library.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

const signal = new AbortController().signal;
const query = { query: 'transport', search_type: 'semantic' };
const body = text => Object.assign(Readable.from([Buffer.from(text)]), { headers: {} });

async function ready(index, ...ids) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (ids.every(id => index.status(id).indexStatus === 'ready')) return;
    await setTimeout(5);
  }
  assert.fail('Index did not finish: ' + JSON.stringify(ids.map(id => index.status(id))));
}

async function fixture(t, attachments = true) {
  const home = await mkdtemp(join(tmpdir(), 'artifacts-semantic-'));
  const store = createArtifactStore(join(home, 'artifacts.sqlite'));
  const catalog = createResourceCatalog(join(home, 'catalog.sqlite'));
  const threads = new ThreadStore(join(home, 'threads.json'));
  const project = threads.createCollection('project', 'Imports', '');
  const storage = {
    async saveFileStream({ name, data }) {
      const path = join(home, randomUUID());
      const chunks = [];
      for await (const chunk of data) chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      await writeFile(path, buffer);
      return { name, bytes: buffer.length, path };
    },
    fileHostPath: ref => ref.path,
  };
  const files = createFiles(join(home, 'files'), storage, catalog);
  const projects = createProjectSources(join(home, 'sources'), storage, threads, catalog);
  const calls = { indexed: [], queries: [], loads: [] };
  const index = createResourceIndex(join(home, 'index.sqlite'), {
    loadVectorExtension: loadSqliteVec,
    canEmbed: file => attachments || (!files.available(file.id) && Boolean(projects.indexedRevision(file.id))),
    async load(file) {
      calls.loads.push(file);
      const doc = store.byRevision(file.id);
      const source = files.available(file.id) ? files : projects.retained;
      const text = doc ? doc.markdown : (await source.readText(file.id, 0)).text;
      return { items: [{ text, location: 'Body' }], next: null };
    },
    async embed(input, _signal, purpose) {
      if (purpose === 'query') {
        calls.queries.push(...input);
        await calls.beforeQuery?.();
      } else {
        calls.indexed.push(...input);
        if (calls.failIndex) throw new Error('Indexing unavailable');
      }
      return input.map(text => {
        const xy = purpose === 'query' || /Bike|train/.test(text) ? [1, 0] : /cycle/.test(text) ? [4, 3] : [0, 1];
        return [...xy, ...Array(254).fill(0)];
      });
    },
  });
  projects.configure(index);
  const library = createResourceLibrary({ catalog, files, projects, index, rescan() {},
    async entries() {
      return catalog.allRevisions().flatMap(({ revisionId }) => files.available(revisionId) ? [{ file: files.info(revisionId) }] : []);
    },
  });
  const artifacts = createArtifacts(store, library, index, attachments);
  t.after(async () => {
    await index.close();
    catalog.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  return { index, store, projects, files, library, artifacts, project, calls };
}

test('backfill and tools search current titles and bodies by cosine only, never reading draft mail', async t => {
  const { index, store, files, library, artifacts, calls } = await fixture(t);
  const doc = store.create({ title: 'Report', markdown: 'train schedule' }, 'user');
  const draft = store.recordEmailDraft({ accountId: randomUUID(), draftId: 'private', title: 'cycle lane' });
  const file = await files.upload(body('review'), 'original.txt', false);
  library.rename(file.resourceId, { name: 'Bike parking' });
  const literal = await files.upload(body('transport prices'), 'transport.txt', false);
  await artifacts.backfill(signal);
  await ready(index, doc.revisionId, draft.id, file.id, literal.id);
  assert.deepEqual(new Set(calls.loads.map(file => file.name)), new Set(['original.txt', 'transport.txt', doc.title]));
  assert.ok(!calls.indexed.includes('original.txt'));
  assert.ok(!calls.indexed.includes('private'));
  const browse = await artifacts.search({ search_type: 'semantic', query: '  ' }, signal);
  assert.equal(browse.items.length, 4);
  const exact = await artifacts.search({ query: 'transport' }, signal);
  assert.equal(exact.search_type, 'exact_text');
  assert.deepEqual(exact.items.map(item => item.id), [literal.id]);
  const panel = await library.list(new URLSearchParams({ query: 'transport missing' }), signal);
  assert.deepEqual(panel.files.map(file => file.id), [literal.id]);
  assert.deepEqual(calls.queries, []);
  const result = JSON.parse(await artifactTools(artifacts).search.execute(query, { signal }));
  assert.equal(result.search_type, 'semantic');
  assert.equal(result.incomplete, false);
  assert.deepEqual(new Set(result.items.map(item => item.id)), new Set([file.id, doc.id, draft.id]));
  assert.equal(result.items.find(item => item.id === doc.id).excerpt, 'train schedule');
  assert.equal(result.items[0].score, 1);
  assert.ok(Math.abs(result.items.at(-1).score - 0.8) < 1e-6);
  const titles = await artifacts.search({ ...query, content: false }, signal);
  assert.deepEqual(titles.items.map(item => item.id), [file.id, draft.id]);
  assert.deepEqual(calls.queries, ['transport', 'transport']);
  calls.beforeQuery = () => { throw new Error('Offline'); };
  await assert.rejects(artifacts.search(query, signal), { status: 503 });
});

test('document replacement, restore, file rename and draft updates cannot return stale titles', async t => {
  const { index, artifacts, files, library, calls } = await fixture(t);
  const first = artifacts.create({ title: 'Bike plan', markdown: '' }, 'chat');
  const draftRef = { accountId: randomUUID(), draftId: 'private', title: 'cycle notes' };
  const draft = artifacts.recordEmailDraft(draftRef);
  const file = await files.upload(body('shelter'), 'Bike.txt', false);
  await artifacts.backfill(signal);
  await ready(index, first.revisionId, draft.id, file.id);
  let edited;
  calls.beforeQuery = () => {
    edited = artifacts.edit(first.id, { baseRevisionId: first.revisionId, title: 'Parking' }, 'chat');
    artifacts.action({ ...draftRef, action: 'record_email_draft', title: 'Fishing' }, 'ambient', signal);
    library.rename(file.resourceId, { name: 'Review' });
  };
  assert.deepEqual((await artifacts.search(query, signal)).items, []);
  calls.beforeQuery = undefined;
  await ready(index, edited.revisionId, draft.id, file.id);
  assert.deepEqual((await artifacts.search(query, signal)).items, []);
  const restored = artifacts.restore(first.id, { baseRevisionId: edited.revisionId, revisionId: first.revisionId });
  await ready(index, restored.revisionId);
  assert.deepEqual((await artifacts.search(query, signal)).items.map(item => item.revisionId), [restored.revisionId]);
  assert.equal(calls.loads.filter(item => item.id === file.id).length, 1);
  assert.ok(!calls.loads.some(item => item.id === draft.id));
});

test('linking an ordinary attachment cannot bypass opt-out; active project sources obey revocation', async t => {
  const { index, files, library, artifacts, project, projects, calls } = await fixture(t, false);
  const ordinary = await files.upload(body('not for provider'), 'confidential.txt', false);
  await library.link(ordinary.resourceId, { projectId: project.id, revisionId: ordinary.id });
  const doc = artifacts.create({ title: 'private document', markdown: 'private text' }, 'user');
  const draft = artifacts.recordEmailDraft({ accountId: randomUUID(), draftId: 'private', title: 'private draft' });
  await artifacts.backfill(signal);
  await ready(index, doc.revisionId, draft.id, ordinary.id);
  await assert.rejects(artifacts.search(query, signal), { status: 503 });
  assert.deepEqual(calls.queries, []);
  assert.deepEqual(calls.indexed, []);
  const source = await projects.upload(body('train timetable'), project.id, 'Bike source.txt', false);
  await ready(index, source.id);
  const partial = await artifacts.search(query, signal);
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.items.map(file => file.id), [source.id]);
  assert.deepEqual(new Set(calls.indexed), new Set(['train timetable', source.name]));
  calls.beforeQuery = () => projects.remove(project.id, source.id);
  assert.deepEqual((await artifacts.search(query, signal)).items, []);
  assert.equal(index.status(source.id).semanticStatus, 'disabled');
  await assert.rejects(artifacts.search(query, signal), { status: 503 });
});

test('a scoped query drops a source unlinked from just that project, replaced or deleted during embedding', async t => {
  const { index, library, artifacts, project, projects, calls, files } = await fixture(t);
  const file = await files.upload(body('train times'), 'Bike details.txt', false);
  await library.link(file.resourceId, { projectId: project.id, revisionId: file.id });
  await ready(index, file.id);
  calls.beforeQuery = () => library.unlink(file.resourceId, project.id);
  assert.deepEqual((await artifacts.search({ ...query, projectId: project.id }, signal)).items, []);
  let next;
  calls.beforeQuery = async () => {
    next = await files.upload(body('train times'), 'Bike summary.txt', false, file.id);
  };
  assert.deepEqual((await artifacts.search(query, signal)).items, []);
  await artifacts.backfill(signal);
  await ready(index, next.id);
  calls.beforeQuery = () => library.remove(file.resourceId);
  assert.deepEqual((await artifacts.search(query, signal)).items, []);
  assert.equal(index.status(next.id).semanticStatus, 'disabled');
  assert.deepEqual(projects.list(project.id), []);
});

test('a failed title index is incomplete and never recommends expanding scope or substitutes literal hits', async t => {
  const { index, project, artifacts, calls } = await fixture(t);
  calls.failIndex = true;
  const doc = artifacts.create({ title: 'transport', markdown: '', source: { projectId: project.id } }, 'user');
  for (let attempt = 0; attempt < 300 && !index.status(doc.revisionId).indexError; attempt++) await setTimeout(5);
  assert.equal(index.status(doc.revisionId).semanticStatus, 'partial');
  const tools = artifactTools(artifacts, { projectFor: () => project.id });
  const result = JSON.parse(await tools.projectSearch.execute({ ...query, content: false }, { signal, agent: { id: 'chat' } }));
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.items, []);
  assert.equal(result.notice, undefined);
});

test('rapid saves coalesce pending indexing; no-op and old receipts do not displace the new head', async t => {
  const { index, artifacts, calls } = await fixture(t);
  const editSessionId = randomUUID();
  const first = artifacts.create({ title: 'Archive', markdown: 'old marker', editSessionId }, 'user');
  const patch = { editSessionId, baseRevisionId: first.revisionId, operationId: randomUUID(), markdown: 'middle marker' };
  const middle = artifacts.edit(first.id, patch, 'user');
  const last = artifacts.edit(first.id, { ...patch, operationId: randomUUID(), baseRevisionId: middle.revisionId, markdown: 'current marker' }, 'user');
  await ready(index, last.revisionId);
  assert.deepEqual(calls.loads.map(file => file.id), [last.revisionId]);
  const same = artifacts.edit(first.id, { editSessionId, baseRevisionId: last.revisionId, markdown: last.markdown }, 'user');
  assert.equal(same.changed, false);
  assert.equal(artifacts.edit(first.id, patch, 'user').replayed, true);
  const found = await artifacts.search({ query: 'current marker', kind: 'document' }, signal);
  assert.deepEqual(found.items.map(item => item.revisionId), [last.revisionId]);
  assert.deepEqual(calls.loads.map(file => file.id), [last.revisionId]);
  assert.equal(artifacts.revisions(first.id).items[0].saveCount, 3);
});
