import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';

test('browser and Ambient share the artifact collection without sharing container scratch files', async t => {
  const token = randomUUID();
  const env = { CHAT_HTTP_PORT: '8781', FAIRY_INTEROP_TOKEN: token };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let handler;
  t.mock.method(http, 'createServer', (_, callback) => {
    handler = callback;
    return { listen() {}, close() {}, closeAllConnections() {} };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { startHttp } = await import('../dist/host/http.mjs');
  const { artifactTools, createArtifacts } = await import('../dist/host/artifacts.mjs');
  const { createArtifactStore } = await import('../dist/host/artifact-store.mjs');
  const { createArtifactEdits } = await import('../dist/host/artifact-edits.mjs');
  const { createFiles } = await import('../dist/host/files.mjs');
  const { createProjectSources } = await import('../dist/host/project-sources.mjs');
  const { createResourceCatalog } = await import('../dist/host/resource-catalog.mjs');
  const { createResourceIndex } = await import('../dist/host/resource-index.mjs');
  const { createResourceLibrary } = await import('../dist/host/resource-library.mjs');
  const { ThreadStore } = await import('../dist/host/store.mjs');

  const home = await mkdtemp(join(tmpdir(), 'chat-artifacts-'));
  const catalog = createResourceCatalog(join(home, 'files.sqlite'));
  const artifactPath = join(home, 'artifacts.sqlite');
  const store = createArtifactStore(artifactPath);
  const storage = {
    async saveFile({ name, data }) {
      const path = join(home, randomUUID());
      await writeFile(path, data);
      return { name, bytes: data.length, path, attachmentId: 'sha256:' + createHash('sha256').update(data).digest('hex') };
    },
    async saveFileStream({ name, data }) {
      const chunks = [];
      for await (const chunk of data) chunks.push(chunk);
      return storage.saveFile({ name, data: Buffer.concat(chunks) });
    },
    fileHostPath: ref => ref.path,
  };
  const threads = new ThreadStore(join(home, 'threads.json'));
  const project = threads.createCollection('project', 'Launch project', '');
  const files = createFiles(join(home, 'files'), storage, catalog);
  const projects = createProjectSources(join(home, 'project'), storage, threads, catalog);
  const attachment = await files.upload(Object.assign(Readable.from([Buffer.from('previous conversation attachment')]), { headers: {} }),
    'Upload.txt', false);
  const notes = await projects.upload(Object.assign(Readable.from([Buffer.from('supplier budget')]), { headers: {} }),
    project.id, 'Project budget.txt', false);
  const saveOutput = async (name, data) => files.saveOutput(await storage.saveFile({ name, data }), undefined, undefined, 'chat', 'run_container');
  const output = await saveOutput('Container report.txt', Buffer.from('verified VM output'));
  const pdf = await saveOutput('Contract.pdf', Buffer.from('%PDF-1.7'));
  const word = await saveOutput('Terms.docx', Buffer.from('PK'));
  catalog.rename(word.resourceId, 'Supplier terms');
  const extractedDocuments = new Map([
    [pdf.id, { filename: 'Contract.pdf', location: 'Page 7', text: 'Applies to the fuselage inspection.' }],
    [word.id, { filename: 'Terms.docx', location: 'Paragraph 3', text: 'Applies to the fuselage inspection.' }],
  ]);
  await writeFile(join(home, 'Scratch.txt'), 'working file from an unpublished task');
  const index = createResourceIndex(join(home, 'search.sqlite'), {
    async load(file, offset) {
      const doc = store.byRevision(file.id);
      if (doc) return { items: [{ text: doc.markdown, location: 'Document' }], next: null };
      const extracted = extractedDocuments.get(file.id);
      if (extracted) {
        assert.equal(file.name, extracted.filename);
        return { items: [{ text: extracted.text, location: extracted.location }], next: null };
      }
      const source = files.available(file.id) ? files : projects.retained;
      const content = await source.readText(file.id, offset);
      return { items: [{ text: content.text, location: 'Text' }], next: content.nextOffset };
    },
  });
  // The chats that carry a document or any version of a file are named by the threads of Chat, which are not read here.
  const asked = [];
  const carried = [{ threadId: 'thread-1', title: 'Launch review', archived: false, branchId: 'branch-1', messageId: 4, at: 7 }];
  const chatsUsing = async (target, signal) => {
    asked.push([target.kind, target.id, signal instanceof AbortSignal]);
    return carried;
  };
  // The document service stands in for the parser: it records the located reads it is asked for.
  const reads = [];
  const parser = {
    async index() { return { items: [], next: null }; },
    async media(source, kind, location, signal, visual, inline) {
      signal.throwIfAborted();
      return { media: kind, ...location, ...(visual ? inline ? { imageData: 'cG5n' } : { image: { id: 'local' } } : {}) };
    },
    async read(source, location, signal, imageModel) {
      reads.push([source.file.name, location, imageModel]);
      return { text: JSON.stringify({ kind: 'pdf', page: location.page, text: 'Page text.' }) };
    },
  };
  const library = createResourceLibrary({ catalog, files, projects, index, rescan() {}, chatsUsing, documents: parser,
    async entries() { return [{ file: attachment }, { file: notes, projectId: project.id }]; } });
  const artifacts = createArtifacts(store, library, index, false, chatsUsing);
  let stop;
  const { executionPublisher, outputDeclarations, stageExecutionBatch } = await import('../dist/host/execution-files.mjs');
  const publisher = executionPublisher(files, library);
  const producers = [];
  startHttp({ effect(effect) { stop = effect(); } }, { artifacts, resourceLibrary: library, files, execution: {
    async deliverBatch(manifest, data, signal) {
      return publisher.deliverNative(await stageExecutionBatch(files, manifest, data, signal), signal);
    },
    async deliver(name, data, producer, signal, declaration) {
      producers.push(producer);
      return publisher.publish(await files.stageOutput(name, data, signal), declaration, 'ambient', producer);
    },
  } });
  t.after(async () => {
    stop();
    await index.close();
    store.close();
    catalog.close();
    await rm(home, { recursive: true, force: true });
  });

  const url = 'http://127.0.0.1:8781';
  const internal = '/internal/v1/artifacts';
  const api = '/api/chat/artifacts';
  // An upload sends its bytes as they are, with no JSON around them.
  async function request(path, input, options = {}) {
    const raw = typeof input === 'string' && options.raw === true;
    const headers = { host: '127.0.0.1:8781', ...options.headers };
    if (input !== undefined && !raw) headers['content-type'] = 'application/json';
    const req = Object.assign(Readable.from(input === undefined ? [] : [Buffer.from(raw ? input : JSON.stringify(input))]), {
      url: path, headers, method: options.method ?? (input === undefined ? 'GET' : 'POST'), setTimeout() {},
    });
    let status = 200;
    let content;
    const responseHeaders = new Headers();
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, headersSent: false,
      setHeader(name, value) { responseHeaders.set(name, String(value)); },
      writeHead(code, values) {
        status = code;
        res.headersSent = true;
        for (const [name, value] of Object.entries(values ?? {})) res.setHeader(name, value);
      },
      end(body) { content = body; },
    });
    await handler(req, res);
    assert.equal(res.headersSent, true);
    return new Response(content, { status, headers: responseHeaders });
  }
  const auth = { authorization: 'Bearer ' + token };
  const ambient = (action, input = {}) => request(internal, { action, ...input }, { headers: auth });
  assert.equal((await request(internal, { action: 'search' })).status, 403);
  assert.equal((await request(internal, { action: 'search' }, { headers: { ...auth, origin: url } })).status, 403);

  const list = await (await ambient('search')).json();
  assert.deepEqual(new Set(list.items.map(item => item.id)), new Set([attachment.id, notes.id, output.id, pdf.id, word.id]));
  assert.equal(list.items.find(item => item.id === notes.id).projectId, project.id);
  const byProject = await (await request(api + '?projectId=' + project.id)).json();
  assert.deepEqual(byProject.items.map(item => item.id), [notes.id]);
  const deadline = t.mock.method(AbortSignal, 'timeout');
  assert.equal((await (await ambient('read', { id: output.id })).json()).text, 'verified VM output');
  assert.equal((await ambient('read', { id: pdf.id, list_revisions: true })).status, 200);
  assert.equal((await ambient('read', { id: pdf.id })).status, 200);
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments[0]), [50_000, 50_000, 300_000]);
  deadline.mock.restore();
  const selected = library.executionInput(notes.id);
  assert.equal(selected.file.id, notes.id);
  const inputBytes = [];
  for await (const chunk of await selected.open()) inputBytes.push(chunk);
  assert.equal(Buffer.concat(inputBytes).toString(), 'supplier budget');
  assert.equal(library.executionInput(randomUUID()), undefined);

  const byName = await (await request(api + '?q=Supplier%20terms&content=false')).json();
  assert.equal(byName.items[0].id, word.id);
  assert.equal(byName.incomplete, false);
  assert.equal(byName.search_type, 'exact_text');
  assert.equal((await request(api + '?q=Supplier&search_type=semantic&exact=1')).status, 400);
  assert.equal((await request(api + '?q=Supplier&search_type=mixed')).status, 400);
  assert.equal((await request(api + '?q=Supplier&search_type=semantic&content=false')).status, 503);
  assert.equal((await ambient('search', { query: 'Supplier', search_type: 'semantic', exact: true })).status, 400);
  for (const exact of [true, false]) {
    assert.equal((await ambient('search', { query: 'Supplier', exact, content: false })).status, 400);
    assert.equal((await request(api + '?q=Supplier&exact=' + Number(exact))).status, 400);
  }
  assert.equal((await (await ambient('search', { query: 'Supplier', search_type: 'exact_text', content: false })).json()).search_type, 'exact_text');
  assert.equal((await request(api + '?content=maybe')).status, 400);
  assert.equal((await ambient('search', { content: 'false' })).status, 400);

  const edits = createArtifactEdits(store, (id, input) => artifacts.edit(id, input, 'chat'));
  const agentTools = artifactTools(artifacts, { edits, projectFor: id => id === 'project-chat' ? project.id : undefined,
    viewable: async () => false });
  const agentSearch = agentTools.search;
  const call = (tool, args, session = 'project-chat') => tool.execute(args, { agent: { id: session }, signal: new AbortController().signal });
  const as = args => call(agentTools.read, typeof args === 'string' ? { id: args } : args, 'loose-chat').then(result => result.text);
  // A chat inside a project searches the project by default, and every file with scope all. A chat outside any
  // project has no scope to choose and searches everything.
  assert.equal(agentSearch.parameters.properties.scope, undefined);
  assert.deepEqual(agentSearch.parameters.properties.search_type.enum, ['exact_text', 'semantic']);
  assert.deepEqual(agentTools.projectSearch.parameters.properties.scope.enum, ['project', 'all']);
  assert.deepEqual(JSON.parse(await call(agentTools.projectSearch, { query: 'budget', content: false })).items.map(item => item.id), [notes.id]);
  const outside = JSON.parse(await call(agentTools.projectSearch, { query: 'Supplier terms', content: false }));
  assert.deepEqual(outside.items, []);
  assert.match(outside.notice, /scope all/);
  assert.deepEqual(JSON.parse(await call(agentTools.projectSearch, { query: 'Supplier terms', content: false, scope: 'all' })).items.map(item => item.id), [word.id]);
  assert.deepEqual(JSON.parse(await call(agentTools.projectSearch, { query: 'Supplier terms', content: false, scope: 'project' }, 'loose-chat')).items.map(item => item.id), [word.id]);
  assert.deepEqual(JSON.parse(await call(agentSearch, { query: 'Supplier terms', content: false }, 'loose-chat')).items.map(item => item.id), [word.id]);
  const search = { query: 'fuselage inspection', kind: 'file' };
  const indexed = await (await ambient('search', { ...search, content: true })).json();
  assert.equal(indexed.incomplete, true);
  for (let attempt = 0; attempt < 100 && [pdf, word].some(file => index.status(file.id).textStatus === 'processing'); attempt++) {
    await setTimeout(10);
  }
  assert.equal(index.status(pdf.id).textStatus, 'ready');
  assert.equal(index.status(word.id).textStatus, 'ready');
  const byDocumentBody = JSON.parse(await agentSearch.execute({ ...search, content: true }, { signal: new AbortController().signal }));
  assert.deepEqual(new Map(byDocumentBody.items.map(item => [item.id, item.location])), new Map([
    [pdf.id, 'Page 7'], [word.id, 'Paragraph 3'],
  ]));
  assert.ok(byDocumentBody.items.every(item => item.excerpt.includes('fuselage inspection')));
  assert.deepEqual((await (await ambient('search', { ...search, content: false })).json()).items, []);
  const defaultContent = await (await request(api + '?q=fuselage%20inspection')).json();
  assert.equal(defaultContent.items.length, 2);

  const assistantId = randomUUID();
  const creation = { title: 'Weekly update', markdown: '# Launch\n\nFirst version.', editSessionId: randomUUID(),
    operationId: 'e'.repeat(64), source: { assistantId, assistantName: 'Planning' } };
  assert.equal((await ambient('create', { title: creation.title, markdown: creation.markdown })).status, 400);
  const created = await (await ambient('create', creation)).json();
  assert.equal(created.replayed, false);
  assert.deepEqual(await (await ambient('create', creation)).json(), { ...created, replayed: true });
  assert.equal((await ambient('create', { ...creation, title: 'Different' })).status, 409);
  const first = artifacts.get(created.id, created.revisionId);
  assert.equal(first.createdBy, 'ambient');
  assert.deepEqual(first.source, { assistantId, assistantName: 'Planning' });
  const path = api + '/' + first.id;
  const visible = await (await request(api + '?q=Weekly%20update')).json();
  assert.equal(visible.items[0].id, first.id);
  assert.equal((await (await request(api + '?assistantId=' + assistantId)).json()).items[0].id, first.id);
  assert.equal((await (await request(api + '?assistantId=' + randomUUID())).json()).items.length, 0);
  const operationId = randomUUID();
  assert.equal((await request(api, { title: 'Invalid', markdown: 'A\ud800B', operationId })).status, 400);
  const invalidEdit = { baseRevisionId: first.revisionId, markdown: 'A\udc00B', operationId };
  assert.equal((await request(path, invalidEdit, { method: 'PATCH' })).status, 400);
  assert.equal((await (await request(path)).json()).revisionId, first.revisionId);
  const browserSave = await request(path, { baseRevisionId: first.revisionId, markdown: '# Launch\n\nReady for review.', operationId }, { method: 'PATCH' });
  assert.equal(browserSave.status, 200);
  const second = await browserSave.json();
  assert.equal(second.createdBy, 'user');
  const stale = await ambient('edit', { id: first.id, baseRevisionId: first.revisionId, text: 'Stale write' });
  assert.equal(stale.status, 409);
  const opened = await ambient('open', { id: first.id });
  assert.equal(opened.status, 200);
  assert.deepEqual(await opened.json(), await (await request(path)).json());
  const pinnedOpen = await (await ambient('open', { id: first.id, revisionId: first.revisionId })).json();
  assert.equal(pinnedOpen.revisionId, first.revisionId);
  assert.equal(pinnedOpen.markdown, first.markdown);
  const fileOpen = await (await ambient('open', { id: output.id })).json();
  assert.equal(fileOpen.kind, 'file');
  assert.equal(fileOpen.title, 'Container report.txt');
  assert.equal(fileOpen.revisionId, output.id);
  assert.equal(fileOpen.mediaType, output.mediaType);
  assert.equal(fileOpen.downloadUrl, '/api/chat/resource-revisions/' + output.id + '/content');
  assert.equal(fileOpen.previewUrl, fileOpen.downloadUrl + '?preview');
  assert.equal(fileOpen.previewKind, 'text');
  assert.deepEqual((await (await ambient('attach', { id: notes.id })).json()).preview, { text: 'supplier budget', nextOffset: null });
  assert.equal((await ambient('attach', { id: first.id })).status, 400);
  const renamed = await (await request(api + '/' + word.id)).json();
  assert.equal(renamed.title, 'Supplier terms');
  assert.equal(renamed.previewKind, 'office');
  assert.equal(renamed.filename, 'Terms.docx');
  assert.equal((await ambient('open', { id: randomUUID() })).status, 404);
  assert.equal((await ambient('open', { id: first.id, revisionId: randomUUID() })).status, 404);
  assert.equal((await ambient('open', { id: 'not-an-artifact' })).status, 400);
  // The chats that carry a document are asked at the document, and those that carry a file at the resource of the file.
  assert.deepEqual(await (await request(path + '/uses')).json(), { uses: carried });
  assert.deepEqual(asked.at(-1), ['document', first.id, true]);
  assert.equal((await request(api + '/' + randomUUID() + '/uses')).status, 404);
  assert.equal((await request(api + '/' + output.id + '/uses')).status, 404);
  assert.deepEqual(await (await request('/api/chat/resources/' + output.resourceId + '/uses')).json(), { uses: carried });
  assert.deepEqual(asked.at(-1), ['file', output.resourceId, true]);
  assert.equal((await request('/api/chat/resources/' + randomUUID() + '/uses')).status, 404);

  // A file is saved as a new version of itself: the upload names the version it replaces, and the file keeps its
  // resource. The library lists it once, as that version and where it came from. The version that was replaced is
  // still read by its own ID, as a message that carries it still delivers it.
  assert.equal((await (await ambient('open', { id: output.id })).json()).resourceId, output.resourceId);
  const replaced = await request('/api/chat/files?name=Upload.txt&replace=' + attachment.id, 'second version of the attachment', { raw: true });
  assert.equal(replaced.status, 201);
  const version = await replaced.json();
  assert.equal(version.resourceId, attachment.resourceId);
  assert.notEqual(version.id, attachment.id);
  assert.equal((await (await ambient('read', { id: attachment.id })).json()).text, 'previous conversation attachment');
  assert.equal((await (await ambient('read', { id: version.id })).json()).text, 'second version of the attachment');
  // artifact_read names a file by its resource or by one version of it, and takes the latest version by default.
  assert.equal(JSON.parse(await as(version.resourceId)).text, 'second version of the attachment');
  assert.equal(JSON.parse(await as(version.resourceId)).revisionId, version.id);
  const attached = await (await ambient('attach', { id: version.resourceId })).json();
  assert.equal(attached.revisionId, version.id);
  assert.equal(attached.preview.text, 'second version of the attachment');
  const pinned = await (await ambient('attach', { id: version.resourceId, revisionId: attachment.id })).json();
  assert.equal(pinned.preview.text, 'previous conversation attachment');
  assert.equal((await ambient('attach', { id: version.resourceId, revisionId: pdf.id })).status, 404);
  assert.equal(JSON.parse(await as({ id: version.resourceId, revision_id: attachment.id })).text, 'previous conversation attachment');
  await assert.rejects(as({ id: version.resourceId, revision_id: pdf.id }), { status: 404 });
  await assert.rejects(as(randomUUID()), { status: 404 });
  // A PDF, Word, Excel or PowerPoint file is read in large pages, or at one place the call names.
  assert.deepEqual(JSON.parse(await as(pdf.id)).items, []);
  const located = JSON.parse(await as({ id: pdf.id, sheet: 'Summary', range: 'A1:B2' }));
  assert.equal(located.kind, 'file');
  assert.equal(JSON.parse(located.text).page, undefined);
  assert.deepEqual(reads.at(-1), ['Contract.pdf', { sheet: 'Summary', range: 'A1:B2', offset: 0 }, true]);
  const paged = JSON.parse(await as({ id: word.id, page: 3, offset: 40, ocr: true }));
  assert.equal(JSON.parse(paged.text).page, 3);
  assert.deepEqual(reads.at(-1), ['Terms.docx', { page: 3, offset: 40, ocr: true }, true]);
  // Whether the model can view images is decided before the document service is asked.
  await as({ id: pdf.id, page: 2, image: 1 });
  assert.deepEqual(reads.at(-1), ['Contract.pdf', { page: 2, image: 1, offset: 0 }, false]);
  await assert.rejects(as({ id: pdf.id, bbox: [1, 2, 3] }), /Invalid artifact location/);
  // The tool schema refuses a value of the wrong kind before the library sees it.
  await assert.rejects(as({ id: pdf.id, sheet: 5 }), /must be a string/);
  assert.equal(reads.length, 3);
  const video = await saveOutput('recording.MP4', Buffer.from([0, 2]));
  const sample = { id: video.id, at_seconds: 2.5, transcribe: true };
  const hidden = JSON.parse(await as(sample));
  assert.equal(hidden.media, 'video');
  assert.equal(hidden.atSeconds, 2.5);
  assert.equal(hidden.image, undefined);
  const visual = artifactTools(artifacts, { viewable: async () => true });
  const frame = await call(visual.read, sample);
  assert.deepEqual(JSON.parse(frame.image), { id: 'local' });
  assert.equal(JSON.parse(frame.text).transcribe, true);
  const remote = await (await ambient('read', { ...sample, imageModel: true })).json();
  assert.equal(remote.imageData, 'cG5n');
  assert.equal(remote.image, undefined);
  assert.equal((await (await ambient('read', sample)).json()).imageData, undefined);
  assert.equal((await ambient('read', { ...sample, at_seconds: -1 })).status, 400);
  assert.equal((await ambient('read', { ...sample, transcribe: 'yes' })).status, 400);
  const afterReplace = (await (await ambient('search')).json()).items.filter(item => item.resourceId === attachment.resourceId);
  assert.deepEqual(afterReplace.map(item => [item.id, item.revisionId, item.resourceId]), [[version.id, version.id, attachment.resourceId]]);
  const history = (await (await request('/api/chat/resources/' + attachment.resourceId + '/revisions')).json()).files;
  assert.deepEqual(history.map(file => file.id), [version.id, attachment.id]);
  assert.equal((await request('/api/chat/files?name=Upload.txt&replace=' + attachment.id, 'a fork', { raw: true })).status, 409);
  assert.equal((await request('/api/chat/files?name=Upload.txt&replace=' + randomUUID(), 'nobody', { raw: true })).status, 404);
  assert.equal((await request('/api/chat/files?name=Upload.txt&replace=' + notes.id, 'a project source', { raw: true })).status, 404);
  const report = { name: 'report.txt', title: '销售报告.txt' };
  const python = async (item, text) => publisher.publish(await storage.saveFile({ name: item.name, data: Buffer.from(text) }),
    outputDeclarations([item])[0], 'chat', 'run_python');
  const manifest = Buffer.from(JSON.stringify([{ declaration: { name: 'batch.txt' }, bytes: 3,
    sha256: createHash('sha256').update('two').digest('hex') }])).toString('base64url');
  const batch = (headers, data = 'two') => request('/internal/v1/execution/batch', data, { raw: true, headers: {
    'x-fairy-outputs': manifest, 'x-fairy-file-producer': 'run_container', ...headers,
  } });
  assert.equal((await batch({})).status, 403);
  assert.equal((await batch({ ...auth, origin: 'http://localhost' })).status, 403);
  assert.equal((await batch({ ...auth, 'x-fairy-file-producer': 'imagegen' })).status, 400);
  assert.equal((await batch({ ...auth, 'x-fairy-outputs': 'bad' })).status, 400);
  assert.equal((await batch(auth, 'corrupt')).status, 400);
  const receipt = await (await batch(auth)).json();
  assert.equal(receipt.saved[0].version, 1);
  assert.equal(catalog.lookup(receipt.saved[0].id).producer, 'run_container');
  assert.match(receipt.checks[0], /Nonempty file: batch.txt/);
  const v1 = await python(report, 'one');
  const declaration = { name: 'next.txt', base_revision_id: v1.id };
  const deliver = (item, overrides = {}) => request('/internal/v1/execution/deliver', 'two', { raw: true, headers: {
    ...auth, 'x-fairy-file-name': item.name, 'x-fairy-file-producer': 'run_container',
    'x-fairy-output': encodeURIComponent(JSON.stringify(item)), ...overrides,
  } });
  for (const producer of [undefined, 'run_python', 'unknown']) {
    assert.equal((await deliver(declaration, { 'x-fairy-file-producer': producer })).status, 400);
  }
  for (const output of [undefined, '%', 'null', JSON.stringify(declaration.name), JSON.stringify({ name: 'other.txt' })]) {
    assert.equal((await deliver(declaration, { 'x-fairy-output': output })).status, 400);
  }
  assert.deepEqual(producers, []);
  const image = await (await deliver({ name: 'image.png' }, { 'x-fairy-file-producer': 'imagegen' })).json();
  assert.equal(catalog.lookup(image.revisionId).producer, 'imagegen');
  const send = () => deliver(declaration);
  const v2 = await (await send()).json();
  assert.deepEqual(producers, ['imagegen', 'run_container']);
  assert.equal(v2.version, 2);
  assert.equal(v2.name, report.title);
  assert.equal((await send()).status, 409);
  await assert.rejects(python(declaration, 'stale'), { status: 409 });
  const v3 = await python({ ...declaration, base_revision_id: v2.id }, 'three');
  assert.equal(v3.resourceId, v1.resourceId);
  assert.notEqual((await python(report, 'independent')).resourceId, v1.resourceId);
  const timeline = JSON.parse(await as({ id: v1.id, list_revisions: true }));
  assert.equal(timeline.current_revision_id, v3.id);
  assert.deepEqual(timeline.revisions.map(v => [v.version, v.producer, v.id]), [
    [3, 'run_python', v3.id], [2, 'run_container', v2.id], [1, 'run_python', v1.id],
  ]);
  assert.equal(JSON.parse(await as(v1.id)).text, 'one');
  assert.equal(JSON.parse(await as(v1.resourceId)).text, 'three');
  assert.throws(() => outputDeclarations([declaration, declaration]), { status: 400 });
  assert.ok(JSON.parse(await as({ id: first.id, list_revisions: true })).revisions.some(v => v.id === first.revisionId));
  library.remove(version.resourceId);
  assert.equal((await request('/api/chat/files?name=Upload.txt&replace=' + version.id, 'removed', { raw: true })).status, 404);
  assert.equal((await request('/api/chat/resources/' + version.resourceId + '/uses')).status, 404);
  assert.equal((await ambient('attach', { id: version.id })).status, 404);
  const fromChat = await request(path + '?revisionId=' + first.revisionId);
  assert.equal((await fromChat.json()).markdown, first.markdown);
  assert.equal(await (await request(first.downloadUrl)).text(), first.markdown);
  const restore = await request(path + '/restore', { baseRevisionId: second.revisionId, revisionId: first.revisionId });
  assert.equal(restore.status, 200);
  const restored = await restore.json();
  assert.notEqual(restored.revisionId, first.revisionId);
  assert.equal(restored.markdown, first.markdown);
  assert.equal((await (await request(path + '/revisions')).json()).items.length, 3);

  // artifact_edit replaces literal text. Edits that save no version change the working copy of this chat only, and
  // the edit that saves makes one version of everything the task changed.
  const editing = (args, session = 'loose-chat') => call(agentTools.edit, {
    id: first.id, base_revision_id: edits.working(session, first.id)?.baseRevisionId ?? store.read(first.id).revisionId, ...args,
  }, session);
  const held = await editing({ old_string: 'First version.', new_string: 'A calm launch.' });
  assert.deepEqual(held, { id: first.id, kind: 'document', title: first.title, revisionId: restored.revisionId, uncommitted: true, replaced: 1 });
  assert.equal(store.read(first.id).markdown, first.markdown);
  assert.equal(agentTools.edit.output.presentationMeta({}, held), null);
  const working = JSON.parse((await call(agentTools.read, { id: first.id }, 'loose-chat')).text);
  assert.equal(working.markdown, '# Launch\n\nA calm launch.');
  assert.equal(working.uncommitted, true);
  assert.equal(working.revisionId, restored.revisionId);
  assert.equal(working.latestRevisionId, restored.revisionId);
  assert.equal((await (await ambient('read', { id: first.id })).json()).markdown, first.markdown);
  await assert.rejects(editing({ old_string: 'Launch pad', new_string: 'x' }), /not found/);
  await assert.rejects(editing({ old_string: 'a', new_string: 'b' }), /occurs \d+ times/);
  // Another chat starts from the version the library holds.
  await assert.rejects(editing({ old_string: 'A calm', new_string: 'x' }, 'another-chat'), /not found/);
  const done = await editing({ old_string: 'A calm', new_string: 'An easy', create_revision: true });
  assert.equal(done.uncommitted, false);
  assert.equal(done.replaced, 1);
  assert.equal(store.read(first.id).markdown, '# Launch\n\nAn easy launch.');
  assert.equal(store.read(first.id).revisionId, done.revisionId);
  assert.equal((await (await request(path + '/revisions')).json()).items.length, 4);
  assert.deepEqual(agentTools.edit.output.presentationMeta({}, done), { kind: 'chat-artifact', artifact: { id: first.id, kind: 'document', title: done.title, revisionId: done.revisionId } });
  assert.equal((await (await ambient('read', { id: first.id })).json()).markdown, '# Launch\n\nAn easy launch.');
  for (let attempt = 0; attempt < 500 && index.status(done.revisionId).indexStatus !== 'ready'; attempt++) await setTimeout(10);
  const byBody = await (await ambient('search', { query: 'An easy', kind: 'document' })).json();
  assert.equal(byBody.items[0].revisionId, done.revisionId);
  const reopened = createArtifactStore(artifactPath);
  assert.equal(reopened.read(first.id).revisionId, done.revisionId);
  reopened.close();
  // artifact_edit also takes the complete text with a title, refuses a different working base, and
  // keeps the one-document rule for the two shapes of an edit.
  const rewritten = await editing({ text: '# Launch\n\nAn easy launch.\n\nRisks: none.', title: 'Weekly launch', base_revision_id: done.revisionId });
  assert.deepEqual(rewritten, { id: first.id, kind: 'document', title: 'Weekly launch', revisionId: done.revisionId, uncommitted: true, replaced: 1 });
  const rewriteWorking = JSON.parse((await call(agentTools.read, { id: first.id }, 'loose-chat')).text);
  assert.equal(rewriteWorking.title, 'Weekly launch');
  assert.equal(rewriteWorking.markdown, '# Launch\n\nAn easy launch.\n\nRisks: none.');
  await assert.rejects(editing({ old_string: 'x', new_string: 'y', base_revision_id: first.revisionId }), /different base/);
  await assert.rejects(editing({ old_string: 'An', new_string: 'x', text: '# both' }), /Pass old_string with new_string, or the complete text/);
  await assert.rejects(editing({ old_string: 'An' }), /Supply the text to replace and its replacement/);
  await assert.rejects(editing({ text: '# Launch', title: '  ' }), /Enter a title/);
  const savedRewrite = await editing({ text: '# Launch\n\nAn easy launch.\n\nRisks: reviewed.', create_revision: true });
  assert.equal(savedRewrite.uncommitted, false);
  assert.equal(store.read(first.id).title, 'Weekly launch');
  assert.equal(store.read(first.id).markdown, '# Launch\n\nAn easy launch.\n\nRisks: reviewed.');
  // A product without a working copy, as Ambient, sends the same edit to the internal route: the literal replacement
  // is applied to the revision it read and saved immediately.
  const routeEdit = await ambient('edit', { id: first.id, old_string: 'Risks: reviewed.', new_string: 'Risks: none.', baseRevisionId: savedRewrite.revisionId });
  assert.equal(routeEdit.status, 200);
  const routeSaved = await routeEdit.json();
  assert.equal(routeSaved.uncommitted, false);
  assert.equal(routeSaved.replaced, 1);
  assert.equal(routeSaved.changed, true);
  assert.equal(routeSaved.markdown, '# Launch\n\nAn easy launch.\n\nRisks: none.');
  assert.notEqual(routeSaved.revisionId, savedRewrite.revisionId);
  assert.equal((await ambient('edit', { id: first.id, baseRevisionId: routeSaved.revisionId, old_string: 'Risks: reviewed.', new_string: 'x' })).status, 409);
  assert.equal((await ambient('edit', { id: first.id, baseRevisionId: routeSaved.revisionId, old_string: 'e', new_string: 'x' })).status, 409);
  assert.equal((await ambient('edit', { id: first.id, baseRevisionId: routeSaved.revisionId, old_string: 'Risks', new_string: 'x', text: '# both' })).status, 400);
  const routeAll = await ambient('edit', { id: first.id, old_string: 'launch', new_string: 'start', replace_all: true, baseRevisionId: routeSaved.revisionId });
  assert.equal((await routeAll.json()).markdown, '# Launch\n\nAn easy start.\n\nRisks: none.');
  assert.equal((await ambient('edit', { id: first.id, old_string: 'start', new_string: 'x', baseRevisionId: routeSaved.revisionId })).status, 409);

  // A stale literal edit applies against its own base, never to text added after it was read.
  const shared = artifacts.create({ title: 'Joint', markdown: 'alpha\nbeta\nend' }, 'user');
  const sharedPath = api + '/' + shared.id;
  const patch = body => request(sharedPath, { baseRevisionId: shared.revisionId, ...body }, { method: 'PATCH' });
  const human = await (await patch({ title: 'User title', markdown: 'human\nbeta\nend' })).json();
  assert.equal((await ambient('edit', { id: shared.id, text: 'unsafe' })).status, 400);
  await assert.rejects(call(agentTools.edit, { id: shared.id, text: 'unsafe' }), /base_revision_id/);
  const fromBase = { id: shared.id, baseRevisionId: shared.revisionId };
  const concurrent = await ambient('edit', { ...fromBase, old_string: 'beta', new_string: 'model' });
  assert.equal(concurrent.status, 200);
  const merged = await concurrent.json();
  assert.equal(merged.markdown, 'human\nmodel\nend');
  assert.equal(merged.title, 'User title');
  assert.equal((await ambient('edit', { ...fromBase, text: 'bad\nbeta\nend' })).status, 409);
  await assert.rejects(call(agentTools.edit, { id: shared.id, base_revision_id: shared.revisionId,
    old_string: 'alpha', new_string: 'bad', create_revision: true }), /same text/);
  await assert.rejects(call(agentTools.edit, { id: shared.id, base_revision_id: shared.revisionId,
    text: 'overlap\nbeta\nend' }), /same text/);
  assert.equal(edits.working('project-chat', shared.id), undefined);
  const draftEdit = await call(agentTools.edit, { id: shared.id, base_revision_id: shared.revisionId,
    text: 'alpha\nbeta\nupdated' });
  assert.equal(draftEdit.revisionId, shared.revisionId);
  assert.equal(edits.working('project-chat', shared.id).markdown, 'alpha\nbeta\nupdated');
  edits.discard('project-chat');
  assert.equal(store.read(shared.id).revisionId, merged.revisionId);
  assert.equal((await patch({ markdown: 'another user\nbeta\nend' })).status, 409);
  const latest = await (await patch({ baseRevisionId: human.revisionId, markdown: 'human\nmanual\nend' })).json();
  assert.equal(latest.markdown, 'human\nmanual\nend');
  assert.equal(latest.createdBy, 'user');
  assert.equal((await ambient('edit', { ...fromBase, baseRevisionId: restored.revisionId, text: 'foreign' })).status, 404);
  assert.equal(store.read(shared.id, merged.revisionId).markdown, 'human\nmodel\nend');

  // Ambient uses a trusted run identity, not the document ID, for adjacent version grouping.
  const run = { id: shared.id, editSessionId: 'ambient-run-a', baseRevisionId: latest.revisionId,
    operationId: 'a'.repeat(64), text: 'one' };
  const startRun = await (await ambient('edit', run)).json();
  const endRun = await (await ambient('edit', { ...run, baseRevisionId: startRun.revisionId, text: 'two', operationId: 'b'.repeat(64) })).json();
  assert.equal(startRun.versionId, endRun.versionId);
  const another = await (await ambient('edit', { ...run, editSessionId: 'ambient-run-b', baseRevisionId: endRun.revisionId,
    text: 'three', operationId: 'c'.repeat(64) })).json();
  assert.notEqual(another.versionId, startRun.versionId);
  const retry = await (await ambient('edit', run)).json();
  assert.equal(retry.replayed, true);
  assert.equal(retry.revisionId, startRun.revisionId);
  assert.equal((await ambient('edit', { ...run, text: 'other' })).status, 409);
  const listRequest = { id: shared.id, list_revisions: true };
  const grouped = JSON.parse(await as(listRequest));
  assert.equal(grouped.revisions[1].id, endRun.revisionId);
  assert.equal(grouped.revisions[1].saveCount, 2);
  const within = { ...listRequest, version_id: startRun.versionId };
  const expanded = JSON.parse(await as(within));
  assert.equal(expanded.current_revision_id, another.revisionId);
  assert.deepEqual(expanded.revisions.map(item => item.id), [endRun.revisionId, startRun.revisionId]);
  assert.deepEqual(await (await ambient('read', within)).json(), expanded);
  assert.equal((await request(path + '/revisions?versionId=' + startRun.versionId)).status, 404);
  assert.equal((await request(sharedPath + '/revisions?versionId=bad')).status, 400);
  await assert.rejects(as({ id: shared.id, version_id: startRun.versionId }), /list_revisions/);
  await assert.rejects(as({ ...within, id: v1.id }), /document/);

  const accountId = randomUUID();
  const draftId = 'draft-123';
  const ref = await (await ambient('record_email_draft', { accountId, draftId, title: 'Supplier quote' })).json();
  assert.equal(ref.kind, 'email_draft');
  const repeat = await (await ambient('record_email_draft', { accountId, draftId })).json();
  assert.equal(repeat.id, ref.id);
  assert.equal(repeat.title, ref.title);
  const result = await (await request(api + '?q=Supplier%20quote&kind=email_draft')).json();
  assert.equal(result.items[0].id, ref.id);
  assert.equal(result.items[0].markdown, undefined);
  assert.equal((await (await request(api + '?q=Scratch')).json()).items.length, 0);
});
