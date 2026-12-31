import {modelCatalog, modelPanelContract, organizerPanelContract, searchProviders} from './fixtures/settings-panels.mjs';
import {documentHistory} from './fixtures/document-history.mjs';
import {checkAmbientSettings} from './ambient-settings-browser.mjs';
import assert from 'node:assert/strict';
import {timeText} from '../packages/ui/time-format.ts';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const repo = fileURLToPath(new URL('../', import.meta.url));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const temp = await mkdtemp(join(tmpdir(), 'dsh-portal-browser-'));
const servers = [];
async function upstream(handler, host = '127.0.0.1') {
  const server = createServer(handler).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://${host}:${server.address().port}`;
}

let child, closed, browser, stream;
try {
  const modelPanel = process.env.FAIRY_MODEL_SETTINGS_PANEL && await readFile(process.env.FAIRY_MODEL_SETTINGS_PANEL, 'utf8');
  const chatPanel = process.env.FAIRY_CHAT_SETTINGS_PANEL && await readFile(process.env.FAIRY_CHAT_SETTINGS_PANEL, 'utf8');
  async function installChatPanel(page) {
    if (chatPanel) await page.route('**/__portal/chat.js?settings-fixture', route => route.fulfill({
      contentType: 'text/javascript', body: chatPanel,
    }));
  }

  const assets = join(temp, 'assets');
  await mkdir(join(assets, '__portal'), {recursive: true});
  await writeFile(join(assets, '__portal/chat.js'), `let layout;
  export function setLanguage(locale) { if (layout) layout.lang = locale; }
  export function setArtifactPanel(open) { window.__artifactPanel = open; }
  export async function mount(root, {apiBase, onPortalNavigation, locale}) {
    const response = await fetch(apiBase + '/threads');
    layout = document.createElement('div');
    setLanguage(locale);
    layout.className = 'ac-layout';
    layout.dataset.sidebar = 'true';
    const conversation = document.createElement('div');
    conversation.className = 'ac-conversation';
    conversation.textContent = await response.text();
    const toggle = document.createElement('button');
    toggle.textContent = 'Toggle fixture sidebar';
    const report = () => onPortalNavigation({title: 'Chat fixture', detail: true, sidebarOpen: layout.dataset.sidebar === 'true', project: false, creating: false, threadId: 'thread-fixture'});
    toggle.onclick = () => { layout.dataset.sidebar = String(layout.dataset.sidebar !== 'true'); report(); };
    conversation.append(toggle);
    layout.append(conversation);
    root.append(layout);
    report();
  }${chatPanel ? `
    export async function mountChatOrganizer(root, base) {
      const module = await import('./chat.js?settings-fixture');
      return module.mountChatOrganizer(root, base);
    }` : organizerPanelContract}`);
  await writeFile(join(assets, '__portal/memory.js'), 'throw new Error("stale asset")');
  const memoryRequests = [];
  const instructionsWrites = [];
  const preferences = {
    tone: 'Default', warmth: 'Default', enthusiasm: 'Default',
    emoji: 'Default', visualization: 'Default', headers: 'Default', customInstructions: '',
  };
  const organizerSettings = {
    organizerModel: null,
    models: [{id: 'flash', name: 'DeepSeek Flash'}, {id: 'pro', name: 'DeepSeek Pro'}],
  };
  const modelSettings = {
    catalog: modelCatalog,
    providers: [
      {id: 'opencode-go', name: 'OpenCode Go'},
      {id: 'other', name: 'Example AI'},
    ],
    assignmentRevision: 'initial',
    assignments: {
      chat: {models: ['flash', 'pro'], defaultModel: 'flash'},
      ambient: {models: ['old-vision'], defaultModel: 'old-vision'},
      memory: {models: ['flash'], defaultModel: 'flash'},
    },
    searchProviders: structuredClone(searchProviders),
    applied: true,
  };
  const settingsChanges = [];
  const modelRequests = [];
  const models = await upstream(async (request, response) => {
    modelRequests.push([request.method, request.url]);
    if (request.url === '/panel.js' && request.method === 'GET') {
      response.writeHead(200, {'content-type': 'text/javascript'}).end(modelPanel || modelPanelContract);
      return;
    }
    if (request.url === '/v1/settings') {
      if (request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const change = JSON.parse(body);
        const {assignments, assignmentRevision, searchProviders, retryPublish} = change;
        if (assignments && assignmentRevision !== modelSettings.assignmentRevision) {
          response.writeHead(409).end();
          return;
        }
        settingsChanges.push(change);
        if (retryPublish === true) modelSettings.applied = true;
        if (assignments) Object.assign(modelSettings, {assignments, assignmentRevision: crypto.randomUUID()});
        if (searchProviders) modelSettings.searchProviders = {...modelSettings.searchProviders, ...searchProviders};
      }
    } else {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(modelSettings));
  });
  let memoryDeleted = false;
  const artifactDocuments = {
    'doc-1': {id: 'doc-1', kind: 'document', title: 'Weekly plan', revisionId: 'rev-1', markdown: '# Weekly plan\n', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z'},
    'doc-2': {id: 'doc-2', kind: 'document', title: 'Backlog', revisionId: 'rev-2', markdown: '# Backlog\n', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z'},
  };
  const linkedDocument = {id: '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13', kind: 'document', title: 'Roadmap', revisionId: 'rev-3',
    markdown: '# Roadmap\n', createdAt: '2026-12-04T10:00:00Z', updatedAt: '2026-12-04T10:00:00Z'};
  artifactDocuments[linkedDocument.id] = linkedDocument;
  const linkedFile = '9a1d0c52-3e4f-4a67-8b21-5c7d9e2f4a66';
  const linkableFile = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const notesFile = crypto.randomUUID();
  const firstFileAt = Date.parse('2026-12-04T10:00:00Z');
  const markdownFile = '4d8a1c62-9e3f-4b7a-8c15-2f6e9a0b3d71';
  const jsonFile = 'b5e2f971-3c4d-4a68-9d10-7f1c88e5a243';
  const [voice, clip] = await Promise.all([
    readFile(join(repo, 'tests/fixtures/artifacts/voice.wav')),
    readFile(join(repo, 'tests/fixtures/artifacts/clip.webm')),
  ]);
  const artifactFiles = {
    [linkedFile]: {title: 'brief.txt', mediaType: 'text/plain', text: 'brief from the file\n'},
    [notesFile]: {title: 'notes.txt', mediaType: 'text/plain', text: 'hello from the file\n'},
    'file-png': {title: 'chart.png', mediaType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='},
    'file-pdf': {title: 'report.pdf', mediaType: 'application/pdf', text: '%PDF-1.4\n'},
    'file-bin': {title: 'archive.zip', mediaType: 'application/octet-stream', text: 'PK\u0003\u0004'},
    // A second text file, under an ID of the service's shape, so that a link to it opens it.
    [linkableFile]: {title: 'memo.log', mediaType: 'text/plain', text: 'memo from the file\n'},
    // Files of a service that keeps versions of them, under IDs of the service's shape. They are opened for writing.
    [markdownFile]: {title: 'plan.md', mediaType: 'text/markdown', text: '# Plan\n\nFirst note\n', versions: true},
    [jsonFile]: {title: 'data.json', mediaType: 'application/octet-stream', text: '{"a": 1}\n', versions: true},
    'file-readme': {title: 'README', mediaType: 'application/octet-stream', text: 'read me\n', versions: true},
    'file-crlf': {title: 'win.txt', mediaType: 'text/plain', text: 'one\r\ntwo\r\n', versions: true},
    // A file that one project holds as a source.
    'file-source': {title: 'source.md', mediaType: 'text/markdown', text: '# Source\n', versions: true, project: 'project-1'},
    // Text in an encoding that a field of the page would not write back as it was.
    'file-wide': {title: 'wide.txt', mediaType: 'text/plain', versions: true,
      base64: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi there\n', 'utf16le')]).toString('base64')},
    // The preview kinds the Chat service states: Office previews are PDFs of the document, and media are shown as
    // themselves. A text file whose name says nothing is read by content.
    'file-docx': {title: 'brief.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', text: '%PDF-1.4\n'},
    'file-xlsx': {title: 'sheet.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', text: '%PDF-1.4\n'},
    'file-pptx': {title: 'slides.pptx', mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', text: '%PDF-1.4\n'},
    'file-wav': {title: 'voice.wav', mediaType: 'audio/wav', base64: voice.toString('base64')},
    'file-webm': {title: 'clip.webm', mediaType: 'video/webm', base64: clip.toString('base64')},
    'file-unknown-text': {title: 'mystery.dat', mediaType: 'application/octet-stream', text: 'not by its name\n', versions: true},
    'file-bom-markdown': {title: 'bom.md', mediaType: 'text/markdown', text: '\ufeff# Heading\r\n\r\nBody\r\n', versions: true},
    'file-wide-be': {title: 'widebe.txt', mediaType: 'text/plain', versions: true,
      base64: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('big endian\n', 'utf16le').swap16()]).toString('base64')},
  };
  // Each of those files starts with the one version it was uploaded as.
  for (const [id, file] of Object.entries(artifactFiles)) if (file.versions === true) file.versions = [id];
  // The chats that carry an artifact, as the service lists them: the one that carried it last first, each at the message
  // that carries the artifact last in it.
  const threadA = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000001';
  const branchA = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000011';
  const threadB = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000002';
  const branchB = 'a1b2c3d4-e5f6-4a7b-8c9d-000000000012';
  const firstUse = {threadId: threadA, title: 'Quarterly planning', archived: false, branchId: branchA, messageId: 42, at: Date.UTC(2026, 11, 9, 15, 20)};
  const secondUse = {threadId: threadB, title: 'Old notes', archived: true, branchId: branchB, messageId: 7, at: Date.UTC(2026, 11, 2, 9, 5)};
  const artifactUses = {
    'doc-1': [firstUse, secondUse],
    ['resource-' + markdownFile]: [{threadId: threadB, title: 'Old notes', archived: false, branchId: branchB, messageId: 9, at: Date.UTC(2026, 11, 8, 12)}],
  };
  // What is asked of the service about the chats that carry an artifact, by what it is asked for.
  const useRequests = [];
  // The tools show the shared compact time in the page's language and this run's browser time zone.
  const whenIn = (at, timeZone) => timeText(at, 'en', {now: new Date(), timeZone})?.label ?? '';
  const when = at => whenIn(at, undefined);
  const fileUploads = [];
  const fileRenames = [];
  // A file saved as a new version of itself: its name, the version it replaces, and what it holds.
  const fileVersions = [];
  // The exact bytes of each of those versions, as a text file keeps its encoding and line ends.
  const fileVersionBodies = [];
  // The saves that went to the project a file is a source of.
  const projectSaves = [];
  // What the Portal asks for: the searches of the list, and the requests that find the resource a file is renamed as.
  const artifactQueries = [];
  const resourceRequests = [];
  // Each write carries its editor, logical operation and boundary, including saves sent on page exit.
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  function savedContent({editSessionId, operationId, saveKind, ...content}) {
    assert.match(editSessionId, uuid);
    assert.match(operationId, uuid);
    assert.ok(saveKind === 'auto' || saveKind === 'explicit');
    return content;
  }
  const documentSaves = [];
  let documentSaveArrived;
  const histories = new Map();
  function resetDocument(doc, editor) {
    const history = documentHistory(doc, editor);
    histories.set(doc.id, history);
    artifactDocuments[doc.id] = history.read();
  }
  for (const doc of Object.values(artifactDocuments)) resetDocument(doc);
  const firstRevision = artifactDocuments['doc-1'];
  // A file of a service that keeps versions is named by the version that is current and by its resource. Its versions
  // are listed newest first in one array that each of them shares.
  const previewKindOf = file => {
    if (/\.(docx|xlsx|pptx)$/i.test(file.title)) return 'office';
    if (file.mediaType === 'application/pdf' || /\.pdf$/i.test(file.title)) return 'pdf';
    const family = (file.mediaType ?? '').split('/')[0];
    return ['image', 'audio', 'video', 'text'].includes(family) ? family : 'unknown';
  };
  const artifactFile = (id, file) => ({
    id, kind: 'file', title: file.title, filename: file.uploadedAs ?? file.title, previewKind: previewKindOf(file),
    revisionId: id, mediaType: file.mediaType,
    resourceId: 'resource-' + (file.resource ?? id),
    // Multi-project sources are read-only even when the content is plain text.
    ...(!file.versions ? {projectIds: ['project-a', 'project-b']} : {}),
    ...(file.project ? {projectId: file.project, projectIds: [file.project]} : {}),
    bytes: file.base64 ? Buffer.byteLength(file.base64, 'base64') : Buffer.byteLength(file.text),
    downloadUrl: '/api/chat/resource-revisions/' + id + '/content',
    previewUrl: '/api/chat/resource-revisions/' + id + '/content?preview',
  });
  // The library lists a file once, as the version that is current.
  const current = ([id, file]) => !file.versions || file.versions[0] === id;
  const chat = await upstream(async (request, response) => {
    if (request.url === '/api/chat/events') {
      stream = response;
      response.writeHead(200, {'content-type': 'text/event-stream'});
      response.write('data: first\n\n');
    } else if (request.url === '/api/chat/memory/preferences') {
      memoryRequests.push([request.method, request.url]);
      let result = {content: '', revision: 0};
      if (request.method === 'PUT') {
        let body = '';
        for await (const chunk of request) body += chunk;
        assert.deepEqual(JSON.parse(body), {content: 'Keep decisions', revision: 0});
        result = {content: 'Keep decisions', revision: 1};
      } else assert.equal(request.method, 'GET');
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(result));
    } else if (request.url.startsWith('/api/chat/memory')) {
      const params = new URL(request.url, 'http://localhost').searchParams;
      memoryRequests.push([request.method, request.url]);
      let result;
      if (request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        assert.deepEqual(JSON.parse(body), {space: 'chat:global', id: 'm1', action: 'forget'});
        memoryDeleted = true;
        result = {ok: true};
      } else {
        assert.equal(request.method, 'GET');
        if (params.has('space')) assert.deepEqual(Object.fromEntries(params), {space: 'chat:global', q: ''});
        result = !params.has('space') ? {enabled: true, spaces: [{id: 'chat:global', label: 'All chats'}]}
          : {items: memoryDeleted ? [] : [{
            id: 'm1', title: 'main', content: 'A remembered preference', updatedAt: '2026-11-25T00:00:00+00:00',
          }]};
      }
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(result));
    } else if (request.url === '/api/chat/model-settings') {
      if (request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        organizerSettings.organizerModel = JSON.parse(body).organizerModel;
      }
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(organizerSettings));
    } else if (request.url === '/api/chat/personalization') {
      if (request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const change = JSON.parse(body);
        if (Object.hasOwn(change, 'customInstructions')) instructionsWrites.push(change.customInstructions);
        Object.assign(preferences, change);
      }
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(preferences));
    } else if (request.url === '/api/chat/collections/project-1/sources' && request.method === 'GET') {
      // What the project holds as its sources: the versions that are current.
      const sources = Object.entries(artifactFiles).filter(([id, file]) => file.project && file.versions[0] === id)
        .map(([id, file]) => artifactFile(id, file));
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(sources));
    } else if (request.url.startsWith('/api/chat/files?') || request.url.startsWith('/api/chat/collections/project-1/sources?')) {
      // Upload file on the artifact page sends the bytes as the body and the name as a query parameter. A project
      // receives the new version of one of its sources the same way.
      const project = request.url.includes('/collections/');
      const params = new URL(request.url, 'http://localhost').searchParams;
      const name = params.get('name');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = raw.toString('utf8');
      fileUploads.push([params.toString(), raw.length]);
      // The service states a limit it enforces, and asks before it accepts a file over 100 MiB.
      const refused = name === 'too-large.bin' ? [413, 'Files can be up to 10 GiB each.']
        : name === 'large.bin' && !params.has('confirmLarge') ? [428, 'Confirm uploads over 100 MiB.'] : undefined;
      if (refused) {
        response.writeHead(refused[0], {'content-type': 'application/json'}).end(JSON.stringify({error: refused[1]}));
        return;
      }
      // Every upload is its own file, as the service's generated IDs make them.
      const id = crypto.randomUUID();
      // One that names the file it replaces is a new version of that file, which answers with the service's reasons.
      const replace = params.get('replace');
      let versions;
      const version = !replace ? undefined
        : !artifactFiles[replace]?.versions ? [404, 'File not found.']
        : artifactFiles[replace].versions[0] !== replace || body.includes('elsewhere') ? [409, 'The file was replaced by a newer version.']
        : body.includes('refused') ? [500] : undefined;
      if (version) {
        response.writeHead(version[0], {'content-type': 'application/json'}).end(JSON.stringify(version[1] ? {error: version[1]} : {}));
        return;
      }
      if (replace) {
        versions = artifactFiles[replace].versions;
        fileVersions.push([name, replace, body]);
        fileVersionBodies.push(raw);
        if (project) projectSaves.push([params.toString(), id]);
      }
      artifactFiles[id] = {title: name, uploadedAs: name, mediaType: /\.md$/i.test(name) ? 'text/markdown' : 'text/plain',
        base64: raw.toString('base64'),
        versionAt: firstFileAt + fileUploads.length * 60_000,
        ...(versions ? {versions, resource: versions.at(-1)} : {}),
        ...(replace && artifactFiles[replace].project ? {project: artifactFiles[replace].project} : {})};
      if (versions) versions.unshift(id);
      const saved = artifactFile(id, artifactFiles[id]);
      response.writeHead(201, {'content-type': 'application/json'}).end(JSON.stringify({
        id: saved.id, name: saved.title, bytes: saved.bytes, mediaType: saved.mediaType,
        resourceId: saved.resourceId, revisionId: saved.revisionId}));
    } else if (request.url.startsWith('/api/chat/artifacts')) {
      const {pathname: path, searchParams} = new URL(request.url, 'http://localhost');
      if (path === '/api/chat/artifacts') {
        if (request.method === 'POST') {
          // A document exists once its first save has created it.
          let body = '';
          for await (const chunk of request) body += chunk;
          const change = JSON.parse(body);
          documentSaves.push(change);
          documentSaveArrived?.();
          const createdAt = new Date().toISOString();
          resetDocument({id: 'doc-3', kind: 'document', title: change.title, markdown: change.markdown,
            revisionId: 'rev-9', createdAt, updatedAt: createdAt}, change.saveKind === 'auto' ? change.editSessionId : undefined);
          response.writeHead(201, {'content-type': 'application/json'}).end(JSON.stringify(artifactDocuments['doc-3']));
          return;
        }
        artifactQueries.push(new URL(request.url, 'http://localhost').searchParams.get('q'));
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          items: [
            {...artifactDocuments['doc-1'],
              source: {assistantId: 'assistant-1', assistantName: 'Planner', threadId: 'thread-1'}},
            artifactDocuments['doc-2'],
            ...Object.entries(artifactFiles).filter(current).map(([id, file]) => ({
              ...artifactFile(id, file), updatedAt: '2026-12-04T10:00:00Z',
            })),
          ],
          nextOffset: null, search_type: new URL(request.url, 'http://localhost').searchParams.get('search_type') ?? 'exact_text',
        }));
        return;
      }
      const id = path.slice('/api/chat/artifacts/'.length);
      // The chats that carry a document.
      if (request.method === 'GET' && id.endsWith('/uses')) {
        const document = id.slice(0, -'/uses'.length);
        useRequests.push('document ' + document);
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({uses: artifactUses[document] ?? []}));
        return;
      }
      if (request.method === 'GET' && id.endsWith('/revisions')) {
        const history = histories.get(id.slice(0, -'/revisions'.length));
        const items = history?.revisions(searchParams.get('versionId'));
        if (!items?.length) return response.writeHead(404).end();
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({items}));
        return;
      }
      if (request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const change = JSON.parse(body);
        documentSaves.push(change);
        documentSaveArrived?.();
        // A save the service refuses is reported, and what was typed stays in the editor.
        if (change.markdown.includes('refused on leaving')) {
          response.writeHead(422, {'content-type': 'application/json'}).end('{}');
          return;
        }
        const history = histories.get(id);
        if (!history) return response.writeHead(404).end();
        const at = new Date(Date.parse('2026-12-10T02:00:00Z') + documentSaves.length * 1000);
        const saved = history.save(change, 'rev-' + (documentSaves.length + 2), at.toISOString());
        artifactDocuments[id] = saved;
        const reply = () => response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(saved));
        if (change.markdown.includes('slow save')) setTimeout(reply, 800); else reply();
        return;
      }
      const fixture = histories.get(id)?.read(searchParams.get('revisionId')) ?? (artifactFiles[id] && artifactFile(id, artifactFiles[id]));
      if (fixture) {
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(fixture));
        return;
      }
      response.writeHead(404).end();
    } else if (request.url.startsWith('/api/chat/resources')) {
      const url = new URL(request.url, 'http://localhost');
      // The library is what names the resource a file belongs to, and a rename is sent to that resource.
      if (url.pathname.startsWith('/api/chat/resources') && !url.pathname.endsWith('/uses')) {
        resourceRequests.push(request.method + ' ' + url.pathname + url.search);
      }
      // The library lists the files that a conversation carries, and none of these is carried by one.
      if (url.pathname === '/api/chat/resources' && request.method === 'GET') {
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({files: [], nextOffset: null}));
        return;
      }
      // The versions of a file, the one that is current first.
      const history = /^\/api\/chat\/resources\/resource-(.+)\/revisions$/.exec(url.pathname);
      if (history && request.method === 'GET') {
        const first = artifactFiles[history[1]];
        // As the service lists them: by name, with the name the file was saved under, and without a title.
        const files = (first?.versions ?? []).map(id => {
          const {title, ...version} = artifactFile(id, artifactFiles[id]);
          return {...version, name: title, filename: artifactFiles[id].uploadedAs ?? title,
            createdBy: id === markdownFile ? 'chat' : 'user', versionAt: artifactFiles[id].versionAt ?? firstFileAt};
        });
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({files}));
        return;
      }
      // The chats that carry a file, which are asked for by the resource of the file.
      const uses = /^\/api\/chat\/resources\/resource-(.+)\/uses$/.exec(url.pathname);
      if (uses && request.method === 'GET') {
        useRequests.push('file ' + uses[1]);
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({uses: artifactUses['resource-' + uses[1]] ?? []}));
        return;
      }
      const resource = /^\/api\/chat\/resources\/(.+)$/.exec(url.pathname);
      if (resource?.[1].startsWith('resource-') && request.method === 'PATCH') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const name = JSON.parse(body).name;
        if (name.includes('refused')) {
          response.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: 'Enter a valid display name.'}));
          return;
        }
        const id = resource[1].slice('resource-'.length);
        fileRenames.push([artifactFiles[id].title, name]);
        // The name belongs to the file as a whole, so every version of it carries it.
        for (const version of artifactFiles[id].versions ?? [id]) artifactFiles[version].title = name;
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({name}));
        return;
      }
      response.writeHead(404).end();
    } else if (request.url.startsWith('/api/chat/resource-revisions/')) {
      const url = new URL(request.url, 'http://localhost');
      const id = url.pathname.split('/')[4];
      const file = artifactFiles[id];
      if (!file) {
        response.writeHead(404).end();
        return;
      }
      // The record of a revision is what names the resource a file belongs to.
      if (url.searchParams.has('meta')) {
        resourceRequests.push(request.method + ' ' + url.pathname + url.search);
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          ...artifactFile(id, file), name: file.title}));
        return;
      }
      const body = file.base64 ? Buffer.from(file.base64, 'base64') : Buffer.from(file.text);
      // As the service does, the address of the content names the file as it was uploaded, and inline as a preview.
      response.writeHead(200, {'content-type': file.mediaType, 'content-length': body.length,
        ...(url.searchParams.has('preview') ? {} : {'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file.uploadedAs ?? file.title)})})
        .end(body);
    } else if (request.url === '/api/chat/threads') {
      response.end('Chat fixture');
    } else if (request.url === '/') {
      response.writeHead(200, {'content-type': 'text/html'}).end('<title>Foreign origin fixture</title>');
    } else {
      response.writeHead(404).end();
    }
  }, 'localhost');
  // Ambient and Connector requests leave the Worker with the interop token as a bearer credential.
  const interopToken = 'fixture-interop-token';
  let ambientReads = 0;
  const ambientSends = [];
  const ambientStart = Date.now();
  const ambientTimes = [];
  const ambient = await upstream(async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + interopToken) {
      response.writeHead(403).end();
    } else if (request.url === '/api/ambient/assistants') {
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({assistants: [{id: 'a1', name: 'Ava'}, {id: 'a2', name: 'Ben'}]}));
    } else if (request.url === '/api/ambient/assistants/a2/messages') {
      // A conversation that is longer than the view and whose reply carries an image.
      const messages = [
        {id: 'b1', role: 'assistant', createdAt: '2026-12-08T10:05:00Z', text: ['## Report', '',
          ...Array.from({length: 30}, (_, index) => 'Note ' + (index + 1) + ': confirm the owner, the date and the expected outcome of every thread.'), '',
          '![chart](https://example.com/chart.png)'].join('\n')},
      ];
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({messages}));
    } else if (request.url === '/api/ambient/assistants/a1/messages') {
      if (request.method === 'POST') {
        // A message comes back as it was stored, with the artifacts it carries.
        let body = '';
        for await (const chunk of request) body += chunk;
        // As the service does, each artifact comes back with the name the library has for it.
        const sent = JSON.parse(body);
        sent.artifacts = (sent.artifacts ?? []).map(item => {
          const document = artifactDocuments[item.id];
          const title = document?.title ?? artifactFiles[item.id]?.title;
          return title ? {...item, title, ...(document ? {revisionId: document.revisionId} : {})} : item;
        });
        ambientSends.push(sent);
        response.writeHead(202, {'content-type': 'application/json'}).end(JSON.stringify({message: {
          id: 'sent-' + ambientSends.length, role: 'user', text: sent.text, createdAt: '2026-12-08T10:02:00Z', artifacts: sent.artifacts}}));
        return;
      }
      // The first read is the baseline; a later poll brings a card that asks to be opened and a reply written in Markdown.
      ambientTimes.push(Date.now() - ambientStart);
      const reply = ['## Backlog', '', 'Here is the **plan**:', '', '- first', '- second', '',
        '[Open](https://example.com/plan) [unsafe](javascript:alert(1))', '',
        '<img src=x onerror=alert(1)><script>alert(1)</script>', '', '![chart](https://example.com/chart.png)', '',
        '| a | b |', '|---|---|', '| 1 | 2 |', '',
        ...[1, 2].map(() => 'Before the review ' + 'confirm the owner, the date and the expected outcome of every thread. '.repeat(2))].join('\n');
      const messages = ambientReads++ === 0 ? [] : [
        {id: 'u1', role: 'user', text: 'Draft the *plan*', createdAt: '2026-12-08T09:59:00Z'},
        {id: 'm1', role: 'assistant', text: reply, createdAt: '2026-12-08T10:00:00Z',
          artifacts: [{kind: 'document', id: 'doc-2', title: 'Backlog', open: true}]},
        {id: 'm2', role: 'assistant', text: 'The task failed: *retry* later', createdAt: '2026-12-08T10:01:00Z', error: true},
        ...ambientSends.map(sent => ({id: 'sent-' + ambientSends.indexOf(sent), role: 'user', text: sent.text,
          createdAt: '2026-12-08T10:02:00Z', artifacts: sent.artifacts})),
      ];
      response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({messages}));
    } else {
      response.writeHead(404).end();
    }
  });
  const config = JSON.parse(await readFile(join(repo, 'wrangler.portal-local.jsonc'), 'utf8'));
  config.main = join(repo, config.main);
  config.build.cwd = repo;
  config.build.watch_dir = config.build.watch_dir.map(path => join(repo, path));
  config.assets.directory = assets;
  assert.equal(config.vars.PORTAL_CHAT_UPSTREAM_BASE, 'http://127.0.0.1:8781/api/chat');
  config.vars.PORTAL_CHAT_UPSTREAM_BASE = chat + new URL(config.vars.PORTAL_CHAT_UPSTREAM_BASE).pathname;
  config.vars.PORTAL_MODELS_UPSTREAM_BASE = models;
  config.vars.PORTAL_AMBIENT_UPSTREAM_BASE = ambient + '/api/ambient';
  config.vars.FAIRY_INTEROP_TOKEN = interopToken;
  const configPath = join(temp, 'wrangler.json');
  const envFile = join(temp, 'empty.env');
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(envFile, '');
  child = spawn(process.execPath, [join(repo, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--config', configPath,
    '--local', '--ip', '127.0.0.1', '--port', '0', '--env-file', envFile, '--persist-to', join(temp, 'state')], {
    cwd: repo, env: {PATH: process.env.PATH, HOME: temp, CI: 'true', WRANGLER_SEND_METRICS: 'false'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  closed = once(child, 'close');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
  child.stderr.pipe(process.stderr, {end: false});
  let origin;
  for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
    origin = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    if (origin) break;
    await delay(100);
  }
  assert.ok(origin, 'isolated Wrangler preview did not start');

  browser = await chromium.launch({headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {})});
  await checkAmbientSettings(browser, origin);
  const page = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, locale: 'en-US'});
  await installChatPanel(page);
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/#chat');
  await page.locator('.ac-conversation').filter({hasText: 'Chat fixture'}).waitFor();
  const sidebarToggle = page.getByRole('button', {name: 'Toggle fixture sidebar'});
  assert.equal(await page.getByRole('tab').count(), 4);
  await sidebarToggle.click();
  await page.getByRole('tablist').waitFor({state: 'hidden'});
  await sidebarToggle.click();
  await page.getByRole('tablist').waitFor();
  assert.equal(await page.locator('header.device-detail-bar').isVisible(), false);
  assert.equal(await page.locator('[data-view="memory"]').count(), 0);
  assert.equal((await fetch(origin + '/__portal/memory.js')).status, 404);
  await page.getByRole('tab', {name: 'Code', exact: true}).click();
  assert.equal(await page.locator('header.device-detail-bar').isVisible(), false);
  assert.equal(await page.locator('header.device-detail-bar:visible button').count(), 0);
  await page.getByRole('tab', {name: 'Chat', exact: true}).click();
  assert.equal(await page.locator('header.device-detail-bar').isVisible(), false);
  const retiredRoutes = await page.evaluate(async () => {
    const url = '/api/shared/memory/memories/m1';
    const listed = await fetch('/api/shared/memory/memories');
    const disabled = await fetch(url + '/disable', {method: 'POST'});
    const deleted = await fetch(url, {method: 'DELETE'});
    return [listed.status, disabled.status, deleted.status];
  });
  assert.deepEqual(retiredRoutes, [404, 404, 404]);
  assert.deepEqual(memoryRequests, []);
  assert.deepEqual(await page.getByRole('tab').allTextContents(), ['Chat', 'Code', 'Ambient', 'More']);

  // More is the way to four pages on a phone. It lists them, stays selected on each, and its tab returns to it.
  const openFromMore = async (target, name) => {
    await target.getByRole('tab', {name: 'More', exact: true}).click();
    await target.locator('[data-view=more]').getByRole('link', {name, exact: true}).click();
  };
  const moreEntries = [['Artifacts', 'artifacts'], ['Port Forward', 'port-forward'], ['Connectors', 'connectors'], ['Settings', 'settings']];
  await page.getByRole('tab', {name: 'More', exact: true}).click();
  assert.equal(new URL(page.url()).hash, '#more');
  await page.getByRole('heading', {name: 'More', level: 1}).waitFor();
  assert.deepEqual(await page.locator('[data-view=more] a').evaluateAll(links =>
    links.map(link => [link.textContent.trim(), link.getAttribute('href')])),
  moreEntries.map(([name, id]) => [name, '#' + id]));
  for (const [name, id] of moreEntries) {
    await openFromMore(page, name);
    await page.locator('[data-view=' + id + ']').waitFor({state: 'visible'});
    assert.equal(await page.locator('[data-view=more]').count(), 0);
    assert.equal(await page.getByRole('tab', {name: 'More', exact: true}).getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('.tabbar').isVisible(), true);
  }
  await page.goBack();
  await page.getByRole('heading', {name: 'More', level: 1}).waitFor();
  // The address alone opens it, as it does when a link to it is followed.
  await page.reload();
  await page.getByRole('heading', {name: 'More', level: 1}).waitFor();
  await page.getByRole('tab', {name: 'Chat', exact: true}).click();

  // Artifact page: it has the Chat structure (list column, then the main column of open artifacts), chat and ambient report
  // the side panel handshake, phone width stays single.
  const nothingOpen = 'Nothing is open yet. Choose an artifact from the list.';
  const panelDesktop = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    // A computer keeps a tab for each page and has no More. The address a phone link carries opens Code there.
    await panelDesktop.goto(origin + '/#more');
    await panelDesktop.waitForFunction(() => location.hash === '#code');
    assert.equal(await panelDesktop.locator('[data-view=more], .tab[data-tab=more]').count(), 0);
    assert.deepEqual(await panelDesktop.locator('.tabbar').getByRole('tab').allTextContents(),
      ['Chat', 'Code', 'Ambient', 'Artifacts', 'Port Forward', 'Connectors', 'Settings']);
    await panelDesktop.goto(origin + '/#artifacts');
    const shelf = panelDesktop.locator('.artifact-shelf');
    const desktopPanel = panelDesktop.locator('aside.artifact-panel');
    await desktopPanel.getByText(nothingOpen).waitFor();
    assert.equal(await desktopPanel.getByRole('tab').count(), 0);
    // The list is already beside the main column, so the page has no picker: no add button sits in the tab bar or under the
    // empty state, and the tab bar itself leaves when it has no tab to show.
    assert.equal(await panelDesktop.getByRole('button', {name: 'Open an artifact'}).count(), 0);
    assert.equal(await desktopPanel.locator('.artifact-empty button, .artifact-tabbar').count(), 0);
    assert.equal(await shelf.getByRole('button', {name: 'New Markdown document'}).count(), 1);
    assert.equal(await shelf.getByRole('button', {name: 'Upload file'}).count(), 1);
    assert.equal(await panelDesktop.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1')), null);
    // A document is listed under the name of a Markdown file, with its extension, while the library keeps the title it
    // is stored with. A search by that name leaves the extension out, and so finds the document either way.
    await shelf.getByRole('button', {name: /^memo\.log/}).waitFor();
    assert.deepEqual(await shelf.locator('.artifact-row-content strong').allInnerTexts(),
      ['Weekly plan.md', 'Backlog.md', 'brief.txt', 'notes.txt', 'chart.png', 'report.pdf', 'archive.zip', 'memo.log',
        'plan.md', 'data.json', 'README', 'win.txt', 'source.md', 'wide.txt', 'brief.docx', 'sheet.xlsx', 'slides.pptx',
        'voice.wav', 'clip.webm', 'mystery.dat', 'bom.md', 'widebe.txt']);
    // A source is not a filter of the list: no row carries a source button under its name.
    assert.equal(await shelf.locator('.artifact-sources, .active-filter').count(), 0);
    assert.equal(await shelf.getByRole('button', {name: /Only show artifacts from/}).count(), 0);
    // A list row shows the shared compact time after its kind, with the complete localized time on hover.
    const weeklyRow = shelf.locator('.artifact-row').filter({hasText: 'Weekly plan.md'});
    assert.equal(await weeklyRow.locator('.artifact-row-content small').first().innerText(),
      'Document · ' + when(Date.parse('2026-12-04T10:00:00Z')));
    assert.equal(await weeklyRow.locator('time').getAttribute('title'),
      await panelDesktop.evaluate(value => new Date(value).toLocaleString('en'), '2026-12-04T10:00:00Z'));
    const search = shelf.locator('input[type=search]');
    const searched = async (text, query) => {
      await search.fill(text);
      for (let attempt = 0; attempt < 100 && artifactQueries.at(-1) !== query; attempt++) await delay(50);
      assert.equal(artifactQueries.at(-1), query, text);
      await shelf.getByRole('button', {name: /Weekly plan/}).waitFor();
    };
    await searched('plan.md', 'plan');
    await searched(' BACKLOG.MD ', 'BACKLOG');
    await searched('notes.txt', 'notes.txt');
    await searched('', '');
    const shelfToggle = panelDesktop.getByRole('button', {name: 'Close Artifacts sidebar'});
    assert.equal(await shelfToggle.getAttribute('aria-expanded'), 'true');
    const measure = () => panelDesktop.evaluate(() => {
      const list = document.querySelector('.artifact-shelf').getBoundingClientRect();
      const panel = document.querySelector('aside.artifact-panel').getBoundingClientRect();
      const view = document.querySelector('[data-view="artifacts"]').getBoundingClientRect();
      return {listWidth: list.width, listRight: list.right, panelLeft: panel.left, panelRight: panel.right, panelTop: panel.top,
        viewTop: view.top, viewHeight: view.height, panelHeight: panel.height, width: innerWidth};
    });
    const columns = await measure();
    // The list is a fixed sidebar and the main column takes the rest of the width and the full height.
    assert.ok(Math.abs(columns.listWidth - 260) <= 1, JSON.stringify(columns));
    assert.ok(Math.abs(columns.panelLeft - columns.listRight) <= 1, JSON.stringify(columns));
    assert.ok(Math.abs(columns.panelRight - columns.width) <= 1, JSON.stringify(columns));
    assert.ok(Math.abs(columns.panelTop - columns.viewTop) <= 1 && Math.abs(columns.panelHeight - columns.viewHeight) <= 1,
      JSON.stringify(columns));
    await shelf.getByRole('button', {name: /Weekly plan/}).dblclick();
    assert.equal(await desktopPanel.getByRole('tab').count(), 1);
    // The tab carries the name with its extension. What is kept for the tab is the title as the library has it.
    assert.equal((await desktopPanel.getByRole('tab').first().innerText()).trim(), 'Weekly plan.md');
    assert.equal(await shelf.getByRole('button', {name: /Weekly plan/}).getAttribute('aria-current'), 'page');
    const stored = await panelDesktop.evaluate(() => JSON.parse(localStorage.getItem('fairy:artifact-tabs:v1') ?? '{}'));
    assert.deepEqual(stored, {library: {tabs: [{kind: 'document', id: 'doc-1', title: 'Weekly plan'}], active: 0}});
    // The rail button collapses the list; the main column then starts at the rail.
    await shelfToggle.click();
    await shelf.waitFor({state: 'hidden'});
    assert.equal(await panelDesktop.getByRole('button', {name: 'Open Artifacts sidebar'}).getAttribute('aria-expanded'), 'false');
    const collapsed = await measure();
    assert.equal(await shelf.isVisible(), false);
    assert.ok(Math.abs(collapsed.panelLeft - 60) <= 1 && Math.abs(collapsed.panelRight - collapsed.width) <= 1,
      JSON.stringify(collapsed));
    assert.ok(Math.abs(collapsed.panelTop - collapsed.viewTop) <= 1 && Math.abs(collapsed.panelHeight - collapsed.viewHeight) <= 1,
      JSON.stringify(collapsed));
    await panelDesktop.getByRole('button', {name: 'Open Artifacts sidebar'}).click();
    await shelf.waitFor();
    // Files open from the list alone, and the tab bar keeps no add button once tabs are open either.
    const openFile = async name => {
      await shelf.getByRole('button', {name}).dblclick();
    };
    await openFile(/notes\.txt/);
    await desktopPanel.locator('.file-text').waitFor();
    assert.match(await desktopPanel.locator('.file-text').innerText(), /hello from the file/);
    await openFile(/chart\.png/);
    await desktopPanel.locator('img[alt="chart.png"]').waitFor();
    await openFile(/report\.pdf/);
    await desktopPanel.getByRole('link', {name: 'Open in browser'}).waitFor();
    if (await panelDesktop.evaluate(() => navigator.pdfViewerEnabled)) {
      assert.equal(await desktopPanel.locator('iframe.file-frame').count(), 1);
    }
    await openFile(/archive\.zip/);
    await desktopPanel.getByText('Preview is not available for this file type. Download the file to open it.').waitFor();
    assert.equal(await desktopPanel.getByRole('tab').count(), 5);
    assert.equal(await desktopPanel.getByRole('button', {name: 'Open an artifact'}).count(), 0);
    assert.equal(await desktopPanel.getByRole('tab', {name: 'archive.zip'}).isVisible(), true);
    assert.equal(await shelf.locator('.artifact-row[aria-current]').count(), 1);
    assert.equal(await shelf.getByRole('button', {name: /archive\.zip/}).getAttribute('aria-current'), 'page');
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelDesktop.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'artifact-panel-desktop.png')});
    }
    // The kind of preview the Chat service states decides what is shown: Office documents as their PDF preview, audio
    // and video as themselves, and text that its name does not call text is read by its content where it is opened.
    const shown = () => desktopPanel.locator('.artifact-pane:not([hidden])');
    for (const name of ['brief.docx', 'sheet.xlsx', 'slides.pptx']) {
      await openFile(new RegExp('^' + name.replaceAll('.', '\\.')));
      await shown().locator('iframe.file-frame').waitFor();
      assert.equal(await shown().locator('iframe.file-frame').count(), 1, name);
      assert.equal(await shown().getByRole('link', {name: 'Open in browser'}).count(), 1, name);
    }
    await openFile(/voice\.wav/);
    await shown().locator('audio').waitFor();
    await panelDesktop.waitForFunction(() => document.querySelector('.artifact-pane:not([hidden]) audio')?.readyState >= 1);
    await openFile(/clip\.webm/);
    await shown().locator('video').waitFor();
    await panelDesktop.waitForFunction(() => document.querySelector('.artifact-pane:not([hidden]) video')?.readyState >= 1);
    // The button left of the tools button in the tab bar closes every open artifact at once, each as its own close button
    // does. It leaves with the last tab.
    const closeAllTabs = desktopPanel.locator('.artifact-tabbar').getByRole('button', {name: 'Close all open artifacts'});
    assert.equal(await closeAllTabs.evaluate(node => node.nextElementSibling === node.parentElement.lastElementChild &&
      node.nextElementSibling.classList.contains('tools-toggle')), true);
    await desktopPanel.getByRole('button', {name: 'Close Weekly plan'}).click();
    await closeAllTabs.click();
    // Closing the last tab leaves the page in place with nothing open.
    await desktopPanel.getByText(nothingOpen).waitFor();
    assert.equal(await desktopPanel.getByRole('tab').count(), 0);
    assert.equal(await desktopPanel.locator('.artifact-tabbar').count(), 0);
    assert.equal(await desktopPanel.getByRole('button', {name: 'Close all open artifacts'}).count(), 0);
    assert.equal(await shelf.locator('.artifact-row[aria-current]').count(), 0);
    assert.equal(await panelDesktop.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1')), '{}');
    // Upload file sends each chosen file to the Chat file store with its name; the library lists it from there and it opens.
    const chooser = panelDesktop.locator('.artifact-shelf input[type=file]');
    await chooser.setInputFiles({name: 'upload-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded notes\n')});
    await desktopPanel.locator('.file-text').waitFor();
    assert.match(await desktopPanel.locator('.file-text').innerText(), /uploaded notes/);
    assert.deepEqual((await desktopPanel.getByRole('tab').allTextContents()).map(text => text.trim()), ['upload-notes.txt']);
    assert.equal(await shelf.getByRole('button', {name: /^upload-notes\.txt/}).count(), 1);
    // The service asks before a file over 100 MiB. Declined, nothing is sent again or changed; accepted, it is sent confirmed.
    let answer = 'dismiss';
    const questions = [];
    panelDesktop.on('dialog', async dialog => { questions.push(dialog.message()); await dialog[answer](); });
    await chooser.setInputFiles({name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8)});
    await panelDesktop.waitForFunction(() => ![...document.querySelectorAll('.artifact-shelf button.shelf-new')]
      .some(button => button.disabled));
    assert.deepEqual(questions, ['large.bin is over 100 MiB. Upload it anyway?']);
    assert.equal(await shelf.getByRole('alert').count(), 0);
    assert.deepEqual((await desktopPanel.getByRole('tab').allTextContents()).map(text => text.trim()), ['upload-notes.txt']);
    answer = 'accept';
    await chooser.setInputFiles({name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8)});
    await desktopPanel.getByRole('tab', {name: 'large.bin'}).waitFor();
    await panelDesktop.waitForFunction(() => ![...document.querySelectorAll('.artifact-shelf button.shelf-new')]
      .some(button => button.disabled));
    // A file the service refuses is named in a notice with the service's reason, and what is open stays open.
    await chooser.setInputFiles({name: 'too-large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8)});
    const notice = shelf.getByRole('alert');
    await notice.waitFor();
    assert.match(await notice.innerText(), /Could not upload too-large\.bin\. Files can be up to 10 GiB each\./);
    assert.equal(await desktopPanel.getByRole('tab').count(), 2);
    assert.deepEqual(fileUploads, [
      ['name=upload-notes.txt', 15], ['name=large.bin', 8], ['name=large.bin', 8],
      ['name=large.bin&confirmLarge=1', 8], ['name=too-large.bin', 8],
    ]);
    // A document opens as the page a reader sees: its rendered blocks, and nothing above them. Its name is carried by
    // the tab and changed from the tools column. There is no field label and no mode to choose.
    await shelf.getByRole('button', {name: /Weekly plan/}).dblclick();
    const pane = desktopPanel.locator('.artifact-pane:not([hidden])');
    const documentBody = pane.locator('.document-body');
    const source = desktopPanel.getByRole('textbox', {name: 'Markdown content'});
    const tab = desktopPanel.getByRole('tab', {name: /Weekly plan/});
    const shownTools = () => desktopPanel.locator('.artifact-pane:not([hidden]) aside.artifact-tools');
    const caret = () => source.evaluate(field => field.value.slice(field.selectionStart));
    assert.equal(await source.count(), 0);
    assert.equal(await documentBody.locator('h1').innerText(), 'Weekly plan');
    assert.equal(await desktopPanel.getByRole('button', {name: 'Edit', exact: true}).count(), 0);
    assert.equal(await desktopPanel.getByRole('button', {name: 'Preview', exact: true}).count(), 0);
    assert.equal(await desktopPanel.getByText('Title', {exact: true}).count(), 0);
    assert.equal(await pane.locator('label').count(), 0);
    // The content column holds the document alone: nothing stands above its first block.
    const alone = () => desktopPanel.locator('.artifact-pane:not([hidden]) .artifact-content .document-body')
      .evaluate(node => !node.previousElementSibling && !node.parentElement.previousElementSibling);
    assert.equal(await alone(), true);
    assert.equal(await pane.locator('.artifact-content input').count(), 0);
    const below = await pane.evaluate(node =>
      node.querySelector('.document-body').getBoundingClientRect().top - node.querySelector('.artifact-content').getBoundingClientRect().top);
    assert.ok(Math.abs(below) <= 1, 'the document starts ' + below + 'px below its column');
    // A click opens the block it lands on as the Markdown of that block alone, with the caret where it was clicked.
    await documentBody.locator('h1').click();
    await source.waitFor();
    assert.equal(await source.inputValue(), '# Weekly plan');
    assert.equal(await caret(), 'Weekly plan');
    // A save leaves no status text: the time of the last save lives in the tools column.
    const saved = () => pane.locator('.status .artifact-note:visible').filter({hasText: 'All changes saved'}).waitFor();
    const versions = desktopPanel.locator('.versions');
    // Rename stands in the tools column above Download. In its place it opens a field with the name, as the list
    // shows it: with its extension, and with the name without the extension selected, so that what is typed replaces
    // the name and keeps the extension. Enter saves the name at once as a version of its own, and the tab carries it
    // from then on. The block that was open joins the document first, as by any click outside it.
    // Under the version history the tools count the chats that carry the document.
    await shownTools().getByRole('button', {name: 'Used in 2 chats'}).waitFor();
    assert.deepEqual(await shownTools().locator('.tool-row').allInnerTexts(),
      ['Rename', 'Download', 'Copy internal link', 'Version history', 'Used in 2 chats']);
    const documentLink = origin + '/#artifacts/document/doc-1';
    await panelDesktop.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
    // The link copied from the tools column, once the note of a copy before it has gone.
    const copyLink = async () => {
      await shownTools().getByRole('status').waitFor({state: 'detached'});
      await shownTools().getByRole('button', {name: 'Copy internal link'}).click();
      await shownTools().getByRole('status').waitFor();
      return panelDesktop.evaluate(() => navigator.clipboard.readText());
    };
    assert.equal(await copyLink(), documentLink);
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    const nameField = shownTools().getByRole('textbox', {name: 'Name'});
    await nameField.waitFor();
    assert.equal(await nameField.inputValue(), 'Weekly plan.md');
    assert.deepEqual(await nameField.evaluate(field => [field.value.slice(field.selectionStart, field.selectionEnd), field.selectionStart]),
      ['Weekly plan', 0]);
    assert.equal(await source.count(), 0);
    await nameField.pressSequentially('Weekly plan v2');
    assert.equal(await nameField.inputValue(), 'Weekly plan v2.md');
    await nameField.press('Enter');
    await nameField.waitFor({state: 'detached'});
    await saved();
    assert.deepEqual(documentSaves.map(savedContent), [{baseRevisionId: 'rev-1', title: 'Weekly plan v2.md', markdown: '# Weekly plan\n'}]);
    await desktopPanel.getByRole('tab', {name: 'Weekly plan v2.md'}).waitFor();
    // The list is where the name is read, so it shows the new name at once.
    await shelf.getByRole('button', {name: 'Weekly plan v2.md'}).waitFor();
    assert.equal(await shelf.getByRole('button', {name: 'Weekly plan', exact: true}).count(), 0);
    // A name that only drops the extension changes nothing the library shows, so nothing is written for it.
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    await nameField.fill('Weekly plan v2');
    await nameField.press('Enter');
    await nameField.waitFor({state: 'detached'});
    assert.equal(documentSaves.length, 1);
    // The link names the document, not its name: it is the same after the rename as before.
    assert.equal(await copyLink(), documentLink);
    // Escape puts the old name back. Nothing is written for it, and the focus returns to Rename.
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    await nameField.fill('Not this name');
    await nameField.press('Escape');
    await nameField.waitFor({state: 'detached'});
    assert.equal(documentSaves.length, 1);
    assert.equal(await desktopPanel.getByRole('tab', {name: 'Weekly plan v2'}).count(), 1);
    assert.equal(await shownTools().getByRole('button', {name: 'Rename'}).evaluate(node => document.activeElement === node), true);
    // Defocus and leaving still save immediately. Typing alone waits three seconds.
    await documentBody.locator('h1').click();
    await source.fill('# Weekly plan\n\nFirst note');
    await panelDesktop.waitForTimeout(2200);
    assert.equal(documentSaves.length, 1);
    await desktopPanel.getByText('Unsaved changes').waitFor();
    // Leaving the editor saves once, with the body.
    await tab.click();
    await saved();
    assert.equal(documentSaves.length, 2);
    assert.deepEqual(savedContent(documentSaves[1]), {baseRevisionId: 'rev-3', title: 'Weekly plan v2.md', markdown: '# Weekly plan\n\nFirst note'});
    // Leaving a block by clicking another one saves the first and opens the second. The click lands although the
    // block it leaves changes height, and what was written in place of the heading becomes the blocks it names.
    const head = '# Weekly plan v2\n\nAnother line\n\nand another\n\n';
    await documentBody.locator('h1').click();
    await source.fill('# Weekly plan v2\n\nAnother line\n\nand another');
    await documentBody.getByText('First note').click();
    await saved();
    assert.equal(documentSaves.length, 3);
    assert.equal(documentSaves[2].baseRevisionId, 'rev-4');
    assert.equal(documentSaves[2].markdown, head + 'First note');
    assert.equal(await source.inputValue(), 'First note');
    // Save writes at once.
    await source.fill('Second note');
    await desktopPanel.locator('.status').getByRole('button', {name: 'Save', exact: true}).click();
    await saved();
    assert.equal(documentSaves.length, 4);
    assert.equal(documentSaves[3].markdown, head + 'Second note');
    assert.equal(documentSaves[3].saveKind, 'explicit');
    assert.equal(new Set(documentSaves.map(save => save.editSessionId)).size, 1);
    assert.equal(new Set(documentSaves.map(save => save.operationId)).size, 4);
    // The click starts a save and opens history. The next edit starts a new version.
    let written = documentSaves.length;
    await documentBody.getByText('Second note').click();
    await source.fill('Fourth note');
    await desktopPanel.getByRole('button', {name: 'Version history'}).click();
    await versions.getByRole('button', {name: /Current version/}).waitFor();
    // Creation, four saves in one edit session (closed by Save), then a new session.
    assert.equal(await versions.locator('.version').count(), 3);
    const expandSaves = versions.getByRole('button', {name: '4 saves'});
    await expandSaves.click();
    await versions.locator('.points .version').last().waitFor();
    assert.equal(await versions.locator('.points .version').count(), 3);
    assert.equal(await versions.locator('.version').count(), 6);
    await expandSaves.click();
    assert.notEqual(documentSaves.at(-1).editSessionId, documentSaves[3].editSessionId);
    await desktopPanel.getByRole('button', {name: 'Version history'}).click();
    await documentBody.getByText('Fourth note').click();
    await source.fill('Fifth note');
    await desktopPanel.getByRole('button', {name: 'Ask Fairy to edit'}).click();
    await desktopPanel.getByRole('textbox', {name: 'Describe what you want to change'}).waitFor();
    await desktopPanel.getByRole('button', {name: 'Cancel', exact: true}).click();
    await saved();
    assert.deepEqual(documentSaves.slice(written).map(change => change.markdown), [head + 'Fourth note', head + 'Fifth note']);
    // A defocus while a save is still running is kept, so the newer changes are saved once that save has ended.
    written = documentSaves.length;
    await documentBody.getByText('Fifth note').click();
    await source.fill('slow save');
    await tab.click();
    await documentBody.getByText('slow save').click();
    await source.fill('slow save, then more');
    await tab.click();
    await saved();
    assert.deepEqual(documentSaves.slice(written).map(change => change.markdown), [head + 'slow save', head + 'slow save, then more']);
    // Closing the tab right after editing lets that save finish, so the tab closes without asking.
    written = documentSaves.length;
    await documentBody.getByText('slow save, then more').click();
    await source.fill('Sixth note');
    await desktopPanel.getByRole('button', {name: 'Close Weekly plan'}).click();
    await tab.waitFor({state: 'detached'});
    assert.equal(await desktopPanel.getByText('Save your changes before closing?').count(), 0);
    assert.deepEqual(documentSaves.slice(written).map(change => change.markdown), [head + 'Sixth note']);
    await shelf.getByRole('button', {name: /Weekly plan/}).dblclick();
    // A page that is being left sends its changes once, although the browser can report such a save as failed although
    // it was delivered. Sent again, the same changes would be written a second time.
    written = documentSaves.length;
    await documentBody.getByText('Sixth note').click();
    await source.fill('refused on leaving');
    await panelDesktop.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'});
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
    });
    await desktopPanel.getByText('Could not save your changes. They are still in the editor.').waitFor();
    await panelDesktop.waitForTimeout(400);
    assert.deepEqual(documentSaves.slice(written).map(change => change.markdown), [head + 'refused on leaving']);
    // Once the page is back, its changes are saved again as usual.
    await panelDesktop.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(await panelDesktop.evaluate(() => document.visibilityState), 'visible');
    // Edits that were never blurred still reach the service when the page is left for another address.
    written = documentSaves.length;
    await source.fill('Last note');
    const arrived = new Promise((resolve, reject) => {
      documentSaveArrived = resolve;
      delay(5000).then(() => reject(new Error('The save sent while the page was left did not arrive.')));
    });
    await panelDesktop.goto('about:blank');
    await arrived;
    await delay(300);
    // Exactly one version is written for it.
    assert.deepEqual(documentSaves.slice(written).map(change => change.markdown), [head + 'Last note']);
    // A new document that was never blurred is created by its first save when the page is left.
    await panelDesktop.goto(origin + '/#artifacts');
    written = documentSaves.length;
    await shelf.getByRole('button', {name: 'New Markdown document'}).click();
    // A new document is an empty page that is written in where it stands.
    await source.waitFor();
    assert.equal(await source.inputValue(), '');
    assert.equal(await source.getAttribute('placeholder'), 'Write in Markdown…');
    // The hint is for a page that nothing was written in. Writing that is deleted again leaves an empty line.
    await source.fill('Deleted again');
    await source.fill('');
    assert.equal(await source.getAttribute('placeholder'), null);
    await source.fill('Written without leaving the editor');
    const created = new Promise((resolve, reject) => {
      documentSaveArrived = resolve;
      delay(5000).then(() => reject(new Error('The new document was not saved when the page was left.')));
    });
    await panelDesktop.goto('about:blank');
    await created;
    await delay(300);
    assert.deepEqual(documentSaves.slice(written).map(savedContent), [{title: 'Untitled document.md', markdown: 'Written without leaving the editor'}]);
    // A document that is being created is named the same way. Its name is saved at once, so the document exists from
    // its name, and the tab of the new document carries it.
    await panelDesktop.goto(origin + '/#artifacts');
    written = documentSaves.length;
    await shelf.getByRole('button', {name: 'New Markdown document'}).click();
    await source.waitFor();
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    await nameField.waitFor();
    // The field offers the name the document would be saved under, and selects the name without its extension.
    assert.equal(await nameField.inputValue(), 'Untitled document.md');
    assert.equal(await nameField.evaluate(field => field.value.slice(field.selectionStart, field.selectionEnd)), 'Untitled document');
    await nameField.pressSequentially('Named before it was written');
    await nameField.press('Enter');
    await nameField.waitFor({state: 'detached'});
    await saved();
    assert.deepEqual(documentSaves.slice(written).map(savedContent), [{title: 'Named before it was written.md', markdown: ''}]);
    await desktopPanel.locator('.artifact-tab.active').filter({hasText: 'Named before it was written'}).waitFor();
    await desktopPanel.getByRole('button', {name: 'Close Named before it was written'}).click();
    // Changes too large for the browser to send while the page closes ask before the page is left.
    await panelDesktop.goto(origin + '/#artifacts');
    // A click opens the block it lands on with the caret where it was clicked, and every other block stays as it
    // reads. Reading this way writes no version.
    await shelf.getByRole('button', {name: /Weekly plan/}).dblclick();
    await documentBody.getByText('Last note').click();
    // A block that renders nothing keeps its place: the blocks after it are found at theirs.
    await source.fill(['Intro.', '', '<!-- a comment of its own -->', '', '- one', '- two', '  - nested a', '  - nested b', '', '> first', '>', '> second', '',
      '| a | b |', '|---|:-:|', '| 1 | 2 |', '', '```js', 'console.log(1)', '```', '',
      'See [Link](https://example.com) and text.'].join('\n'));
    await tab.click();
    await saved();
    const before = documentSaves.length;
    assert.equal(await documentBody.locator('h1').innerText(), 'Weekly plan v2');
    assert.equal(await documentBody.locator('li').count(), 4);
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelDesktop.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'document-reading.png')});
    }
    // A short document reaches the bottom of the pane. Below it stand only its state and the padding.
    const reach = await panelDesktop.evaluate(() => {
      const open = document.querySelector('.artifact-pane:not([hidden])');
      const body = open.querySelector('.document-body').getBoundingClientRect();
      const scroll = open.closest('.artifact-body');
      return {gap: scroll.getBoundingClientRect().bottom - body.bottom, scroll: scroll.scrollHeight - scroll.clientHeight};
    });
    assert.ok(reach.gap >= 70 && reach.gap <= 125 && reach.scroll <= 0, JSON.stringify(reach));
    await documentBody.getByText('nested a').click();
    assert.equal(await source.inputValue(), '- one\n- two\n  - nested a\n  - nested b');
    assert.equal(await caret(), 'nested a\n  - nested b');
    assert.equal(await documentBody.locator('blockquote').count(), 1);
    // The editor is as tall as what is written in it, and nothing resizes it by hand.
    const editor = await source.evaluate(field => ({
      scroll: field.scrollHeight, client: field.clientHeight, resize: getComputedStyle(field).resize,
      lines: field.value.split('\n').length, height: field.getBoundingClientRect().height,
      line: parseFloat(getComputedStyle(field).lineHeight),
    }));
    assert.ok(editor.resize === 'none' && editor.scroll <= editor.client + 1, JSON.stringify(editor));
    assert.ok(Math.abs(editor.height - editor.lines * editor.line) <= 2, JSON.stringify(editor));
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelDesktop.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'document-block-editing.png')});
    }
    await documentBody.locator('tbody tr').click();
    assert.equal(await source.inputValue(), '| a | b |\n|---|:-:|\n| 1 | 2 |');
    assert.equal(await caret(), '1 | 2 |');
    await documentBody.locator('blockquote').getByText('second').click();
    assert.equal(await source.inputValue(), '> first\n>\n> second');
    assert.equal(await caret(), 'second');
    // A link is followed without opening its block, and text that is being selected is read.
    await panelDesktop.evaluate(() => {
      window.__opened = undefined;
      window.open = href => { window.__opened = href; return null; };
    });
    await documentBody.getByRole('link', {name: 'Link'}).click();
    assert.equal(await source.count(), 0);
    assert.equal(await panelDesktop.evaluate(() => window.__opened), 'https://example.com');
    const line = await documentBody.getByText('See Link and text.').boundingBox();
    await panelDesktop.mouse.move(line.x + 1, line.y + line.height / 2);
    await panelDesktop.mouse.down();
    await panelDesktop.mouse.move(line.x + line.width - 1, line.y + line.height / 2, {steps: 4});
    await panelDesktop.mouse.up();
    assert.equal(await panelDesktop.evaluate(() => String(getSelection()).trim()), 'See Link and text.');
    assert.equal(await source.count(), 0);
    // The document is reached with Tab, and Enter opens its first block with the caret where its writing begins.
    await documentBody.focus();
    await panelDesktop.keyboard.press('Enter');
    await source.waitFor();
    assert.equal(await caret(), 'Weekly plan v2');
    // A click below the document continues its last block at its end, when that block takes more writing.
    await tab.click();
    await saved();
    const space = await documentBody.boundingBox();
    await panelDesktop.mouse.click(space.x + space.width / 2, space.y + space.height - 24);
    await source.waitFor();
    assert.equal(await source.inputValue(), 'See [Link](https://example.com) and text.');
    assert.equal(await caret(), '');
    assert.equal(documentSaves.length, before);
    // Below a block that is complete, the document grows by one.
    await source.fill('| last |\n|---|\n| row |');
    await tab.click();
    await saved();
    await panelDesktop.mouse.click(space.x + space.width / 2, space.y + space.height - 24);
    await source.waitFor();
    assert.equal(await source.inputValue(), '');
    await source.fill('After the table');
    await tab.click();
    await saved();
    assert.ok(documentSaves.at(-1).markdown.endsWith('| last |\n|---|\n| row |\n\nAfter the table'), documentSaves.at(-1).markdown);
    await documentBody.getByText('After the table').click();
    await source.fill('# Large\n' + 'x'.repeat(70000));
    const asked = questions.length;
    await panelDesktop.goto('about:blank');
    assert.equal(questions.length, asked + 1);
    // Far down a long document, the line that was clicked stays under the pointer while it shows its source.
    await panelDesktop.goto(origin + '/#artifacts');
    await shelf.getByRole('button', {name: /Backlog/}).dblclick();
    // A block that is cleared is an empty line to write on: it keeps the focus and has no hint over what was deleted.
    await documentBody.locator('h1').click();
    await source.fill('');
    assert.equal(await source.getAttribute('placeholder'), null);
    assert.equal(await source.evaluate(field => document.activeElement === field), true);
    const empty = await source.evaluate(field => ({height: field.getBoundingClientRect().height, line: parseFloat(getComputedStyle(field).lineHeight)}));
    assert.ok(Math.abs(empty.height - empty.line) <= 1, JSON.stringify(empty));
    // Left cleared, the block leaves the document. A document of that one block is an empty page, and no hint
    // comes to stand on it, neither there nor once it is opened again.
    await desktopPanel.getByRole('tab', {name: 'Backlog'}).click();
    await saved();
    assert.equal(documentSaves.at(-1).markdown, '');
    assert.equal(await documentBody.locator('.doc-block').count(), 0);
    assert.equal(await source.getAttribute('placeholder'), null);
    await desktopPanel.getByRole('button', {name: 'Close Backlog'}).click();
    await shelf.getByRole('button', {name: /Backlog/}).dblclick();
    await source.waitFor();
    assert.equal(await source.inputValue(), '');
    assert.equal(await source.getAttribute('placeholder'), null);
    await source.fill(Array.from({length: 70}, (_, index) => index % 10 === 0 ? '## Part ' + (index / 10 + 1)
      : index === 33 ? '- first\n- second\n- third' : 'Paragraph ' + index + ' of a long document.').join('\n\n'));
    await desktopPanel.getByRole('tab', {name: 'Backlog'}).click();
    await saved();
    const stays = async target => {
      await target.evaluate(node => node.scrollIntoView({block: 'center'}));
      const under = (await target.boundingBox()).y;
      await target.click();
      await source.waitFor();
      const line = await source.evaluate(field => {
        const before = field.value.slice(0, field.selectionStart).split('\n').length - 1;
        return field.getBoundingClientRect().top + before * parseFloat(getComputedStyle(field).lineHeight);
      });
      assert.ok(Math.abs(line - under) <= 2, JSON.stringify({under, line, text: await caret()}));
    };
    await stays(documentBody.getByText('Paragraph 55 of a long document.'));
    assert.equal(await caret(), 'Paragraph 55 of a long document.');
    await stays(documentBody.getByRole('heading', {name: 'Part 7'}));
    assert.equal(await caret(), 'Part 7');
    await stays(documentBody.getByRole('listitem').filter({hasText: /^second$/}));
    assert.equal(await caret(), 'second\n- third');
    // A block that is cleared among other blocks leaves the document once it is left. The block that is clicked
    // next is found at its place although the one before it has shrunk.
    await documentBody.getByRole('heading', {name: 'Part 1'}).click();
    await source.fill('');
    assert.equal(await source.getAttribute('placeholder'), null);
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelDesktop.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'document-cleared-block.png')});
    }
    await documentBody.getByRole('heading', {name: 'Part 2'}).click();
    await saved();
    // The block that was clicked next is the one that opened, and it is still in the document.
    assert.equal(await source.inputValue(), '## Part 2');
    assert.equal(await documentBody.getByRole('heading', {name: 'Part 1'}).count(), 0);
    const kept = documentSaves.at(-1).markdown;
    assert.ok(kept.startsWith('Paragraph 1 of a long document.') && kept.includes('## Part 2\n\nParagraph 11'), kept.slice(0, 40));
    await desktopPanel.getByRole('button', {name: 'Close Backlog'}).click();
    // The document is a content column with a tools column beside it: download, the internal link and a version history
    // that starts folded. One state opens and closes the column for every open artifact.
    await panelDesktop.goto(origin + '/#artifacts');
    await shelf.getByRole('button', {name: /Weekly plan/}).dblclick();
    await panelDesktop.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
    const toolColumns = () => panelDesktop.evaluate(() => {
      const content = document.querySelector('.artifact-pane:not([hidden]) .artifact-content').getBoundingClientRect();
      const tools = document.querySelector('.artifact-pane:not([hidden]) aside.artifact-tools')?.getBoundingClientRect();
      return {contentWidth: content.width, contentRight: content.right, toolsLeft: tools?.left, toolsWidth: tools?.width};
    });
    const sideBySide = await toolColumns();
    assert.ok(sideBySide.toolsLeft > sideBySide.contentRight && Math.abs(sideBySide.toolsWidth - 256) <= 1, JSON.stringify(sideBySide));
    // A hairline divider stands between the content and the tools, and the tools need no heading of their own.
    const divider = await panelDesktop.evaluate(() => {
      const content = document.querySelector('.artifact-pane:not([hidden]) .artifact-content').getBoundingClientRect();
      const line = document.querySelector('.artifact-pane:not([hidden]) .artifact-divider').getBoundingClientRect();
      const tools = document.querySelector('.artifact-pane:not([hidden]) aside.artifact-tools').getBoundingClientRect();
      return {width: line.width, height: line.height, between: line.left >= content.right && line.right <= tools.left,
        background: getComputedStyle(document.querySelector('.artifact-pane:not([hidden]) .artifact-divider')).backgroundColor};
    });
    assert.ok(divider.width <= 1 && divider.height > 100 && divider.between && divider.background !== 'rgba(0, 0, 0, 0)',
      JSON.stringify(divider));
    assert.equal(await shownTools().getByText('Document tools').count(), 0);
    assert.equal(await desktopPanel.getByRole('button', {name: 'Tools', exact: true}).count(), 0);
    // The time of the last save stands above Rename, which stands above Download, with the shared format and title.
    const lastSaved = artifactDocuments['doc-1'].updatedAt;
    assert.notEqual(lastSaved, firstRevision.updatedAt);
    assert.equal(await shownTools().locator('.tools-saved').innerText(), 'Last saved: ' + when(Date.parse(lastSaved)));
    const savedTimeElement = shownTools().locator('.tools-saved time');
    assert.equal(await savedTimeElement.getAttribute('datetime'), lastSaved);
    assert.equal(await savedTimeElement.getAttribute('title'), await panelDesktop.evaluate(value => new Date(value).toLocaleString('en'), lastSaved));
    await shownTools().getByRole('button', {name: 'Used in 2 chats'}).waitFor();
    assert.deepEqual(await shownTools().locator('.tool-row').allInnerTexts(),
      ['Rename', 'Download', 'Copy internal link', 'Version history', 'Used in 2 chats']);
    // A download carries the name of the document, with the one extension it has.
    const [download] = await Promise.all([panelDesktop.waitForEvent('download'),
      shownTools().getByRole('button', {name: 'Download'}).click()]);
    assert.equal(download.suggestedFilename(), 'Weekly plan v2.md');
    // The button of the tools stands at the end of the tab bar, and none stands in the content.
    const toolsButton = desktopPanel.locator('.artifact-tabbar').getByRole('button', {name: /tools/});
    assert.equal(await toolsButton.count(), 1);
    assert.equal(await desktopPanel.locator('.artifact-content').getByRole('button', {name: /tools/}).count(), 0);
    assert.equal(await toolsButton.getAttribute('aria-expanded'), 'true');
    assert.equal(await shownTools().getByRole('button', {name: 'Version history'}).getAttribute('aria-expanded'), 'false');
    assert.equal(await desktopPanel.locator('.versions').count(), 0);
    // The link names the artifact; the address of the page does not change.
    await shownTools().getByRole('button', {name: 'Copy internal link'}).click();
    await shownTools().getByRole('status').waitFor();
    assert.equal(await shownTools().getByRole('status').innerText(), 'Link copied');
    assert.equal(await panelDesktop.evaluate(() => navigator.clipboard.readText()), origin + '/#artifacts/document/doc-1');
    // Closing the tools gives the content the full width, and opening them again restores the column.
    await toolsButton.click();
    await shownTools().waitFor({state: 'detached'});
    const fullWidth = await toolColumns();
    assert.ok(fullWidth.toolsLeft === undefined && fullWidth.contentWidth > sideBySide.contentWidth + 200, JSON.stringify(fullWidth));
    assert.equal(await toolsButton.getAttribute('aria-expanded'), 'false');
    // Nothing but the document is in the content column.
    assert.equal(await alone(), true);
    await toolsButton.click();
    await shownTools().waitFor();
    // The version history unfolds in the column and stays open after a version is chosen.
    await shownTools().getByRole('button', {name: 'Version history'}).click();
    await desktopPanel.locator('.versions').getByRole('button', {name: /Current version/}).click();
    assert.equal(await shownTools().getByRole('button', {name: 'Version history'}).getAttribute('aria-expanded'), 'true');
    const groups = histories.get('doc-1').revisions();
    const documentRows = shownTools().locator('.versions .version');
    await shownTools().locator('.versions .version[aria-current=true]:enabled').waitFor();
    assert.ok(groups.length > 0);
    assert.equal(await documentRows.count(), groups.length);
    assert.equal(await desktopPanel.locator('.versions .saves').count(), groups.filter(group => group.saveCount > 1).length);
    // The title has its own field. Line breaks between it and the author depend on layout.
    assert.deepEqual(await documentRows.locator('span').allInnerTexts(),
      groups.map(({title}) => title.endsWith('.md') ? title : title + '.md'));
    assert.deepEqual(await documentRows.locator('small:first-of-type').allInnerTexts(),
      groups.map(({saveCount}, index) => (index === 0 ? 'Current version · ' : '') + 'You' + (saveCount === 1 ? ' · 1 save' : '')));
    // Under the version history the tools count the chats that carry the document and unfold them, the one that carried
    // it last first. A chat opens at the message that carries the document last in it.
    const uses = () => desktopPanel.locator('aside.artifact-tools .uses');
    const usesToggle = () => shownTools().getByRole('button', {name: 'Used in 2 chats'});
    const usePath = '**/api/chat/artifacts/doc-1/uses';
    for (const [status, message] of [[404, 'This item is unavailable.'], [503, 'Could not load the chats that used it.']]) {
      await panelDesktop.route(usePath, route => route.fulfill({status}), {times: 1});
      await usesToggle().click();
      const alert = shownTools().getByRole('alert');
      await alert.filter({hasText: message}).waitFor();
      await alert.getByRole('button', {name: 'Try again'}).click();
      await usesToggle().click();
    }
    await usesToggle().click();
    await uses().getByRole('button').nth(1).waitFor();
    assert.equal(await usesToggle().getAttribute('aria-expanded'), 'true');
    assert.deepEqual((await uses().getByRole('button').allInnerTexts()).map(text => text.trim().split(/\s+/).join(' ')),
      ['Quarterly planning ' + when(firstUse.at), 'Old notes Archived · ' + when(secondUse.at)]);
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelDesktop.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'artifact-chats-that-used-it.png')});
    }
    // What is written is saved before the page goes to the chat.
    written = documentSaves.length;
    await documentBody.getByRole('heading', {name: 'Weekly plan v2', exact: true}).click();
    await source.fill('# Weekly plan v3');
    await uses().getByRole('button', {name: /Quarterly planning/}).click();
    await panelDesktop.waitForFunction(hash => location.hash === hash, '#chat/' + threadA + '/' + branchA + '/42');
    assert.equal(documentSaves.length, written + 1);
    assert.ok(documentSaves.at(-1).markdown.startsWith('# Weekly plan v3\n\nAnother line'), documentSaves.at(-1).markdown.slice(0, 60));
    // The conversation takes the place of the artifact page.
    await panelDesktop.locator('[data-view="chat"]:not([hidden]) .ac-conversation').waitFor();
    assert.equal(await panelDesktop.locator('[data-view="artifacts"]').count(), 0);
    // Going back returns to the artifact page with what was open in it.
    await panelDesktop.goBack();
    await shownTools().waitFor();
    await usesToggle().waitFor();
    // A file has Rename, the download and the link in the same column and no version history. Its content holds the
    // file alone: neither its name nor its size is written above it, and its size is in the column instead.
    await shelf.getByRole('button', {name: /^notes\.txt/}).dblclick();
    await shownTools().getByRole('link', {name: 'Download'}).waitFor();
    assert.equal(await shownTools().getByRole('button', {name: 'Version history'}).count(), 0);
    await pane.locator('.file-text').waitFor();
    assert.equal(await pane.locator('.artifact-content input, .artifact-content button, .file-head').count(), 0);
    await shownTools().getByText('Not used in any chat').waitFor();
    assert.deepEqual(await shownTools().locator('.tool-row').allInnerTexts(), ['Rename', 'Download', 'Copy internal link', 'Not used in any chat']);
    assert.equal(await shownTools().locator('.tool-note').innerText(), 'Size: 20 byte');
    const fileLink = origin + '/#artifacts/file/' + notesFile;
    const downloadHref = await shownTools().getByRole('link', {name: 'Download'}).getAttribute('href');
    assert.equal(await copyLink(), fileLink);
    // The name is changed in the same place. The field selects the name of the file without its extension, which a
    // new name keeps. The service takes the name of the resource the file belongs to, and states its reason for a
    // name it takes none of: the name stands until a fitting one is given.
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    const fileName = shownTools().getByRole('textbox', {name: 'Name'});
    await fileName.waitFor();
    assert.equal(await fileName.inputValue(), 'notes.txt');
    assert.deepEqual(await fileName.evaluate(field => [field.value.slice(field.selectionStart, field.selectionEnd), field.selectionStart]),
      ['notes', 0]);
    await fileName.fill('refused name');
    await fileName.press('Enter');
    await shownTools().getByRole('alert').waitFor();
    assert.equal(await shownTools().getByRole('alert').innerText(), 'Enter a valid display name.');
    assert.deepEqual(fileRenames, []);
    await fileName.fill('renamed-notes.txt');
    await fileName.press('Enter');
    await fileName.waitFor({state: 'detached'});
    assert.deepEqual(fileRenames, [['notes.txt', 'renamed-notes.txt']]);
    await desktopPanel.getByRole('tab', {name: 'renamed-notes.txt'}).waitFor();
    await shelf.getByRole('button', {name: /^renamed-notes\.txt/}).waitFor();
    // A rename changes the name alone. The link and the download address the file by its ID, so both are what they
    // were, and the link opens the file under its new name.
    assert.equal(await copyLink(), fileLink);
    assert.equal(await shownTools().getByRole('link', {name: 'Download'}).getAttribute('href'), downloadHref);
    assert.equal(await shownTools().getByRole('link', {name: 'Download'}).getAttribute('download'), 'renamed-notes.txt');
    // The download saves the file under the name the library shows, although the address of the content names the
    // file as it was uploaded.
    const [fileDownload] = await Promise.all([panelDesktop.waitForEvent('download'), shownTools().getByRole('link', {name: 'Download'}).click()]);
    assert.equal(fileDownload.suggestedFilename(), 'renamed-notes.txt');
    await desktopPanel.getByRole('button', {name: 'Close renamed-notes.txt'}).click();
    // List entries already identify the resource. Neither opening nor renaming requires a metadata probe.
    assert.deepEqual(resourceRequests, Array(2).fill('PATCH /api/chat/resources/resource-' + notesFile));
    // A second file is renamed the same way. Its link is what it was before, and opens the file under its new name.
    await shelf.getByRole('button', {name: /^memo\.log/}).dblclick();
    await pane.locator('.file-text').waitFor();
    const memoLink = await copyLink();
    assert.equal(memoLink, origin + '/#artifacts/file/' + linkableFile);
    await shownTools().getByRole('button', {name: 'Rename'}).click();
    await fileName.waitFor();
    await fileName.pressSequentially('minute');
    await fileName.press('Enter');
    await fileName.waitFor({state: 'detached'});
    assert.deepEqual(fileRenames.at(-1), ['memo.log', 'minute.log']);
    assert.equal(resourceRequests.at(-1), 'PATCH /api/chat/resources/resource-' + linkableFile);
    await desktopPanel.getByRole('tab', {name: 'minute.log'}).waitFor();
    assert.equal(await copyLink(), memoLink);
    await desktopPanel.getByRole('button', {name: 'Close minute.log'}).click();
    await panelDesktop.goto(memoLink);
    await desktopPanel.getByRole('tab', {name: 'minute.log'}).waitFor();
    assert.equal(new URL(panelDesktop.url()).hash, '#artifacts');
    assert.match(await pane.locator('.file-text').innerText(), /memo from the file/);
    await desktopPanel.getByRole('button', {name: 'Close minute.log'}).click();
    // An email draft has only the link. Its link names the mailbox account and the exact draft ID.
    const account = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
    await panelDesktop.route('**/api/connectors/accounts/' + account + '/drafts/*', route => route.fulfill({json: {draft: {
      accountId: account, draftId: 'provider/draft+1', draftKey: 'key-1', provider: 'outlook', from: 'me@example.com',
      to: ['recipient@example.test'], cc: [], bcc: [], subject: 'Hello', body: {format: 'text', content: 'Hi'}, attachments: [], version: 'v1',
      webLink: 'https://outlook.office.com/mail/deeplink', canSend: true}}}));
    await panelDesktop.evaluate(id => document.dispatchEvent(new CustomEvent('fairy:open-artifact',
      {detail: {kind: 'email_draft', accountId: id, draftId: 'provider/draft+1'}})), account);
    await desktopPanel.getByRole('tab', {name: 'Hello'}).waitFor();
    await shownTools().getByRole('button', {name: 'Copy internal link'}).click();
    await shownTools().getByRole('status').waitFor();
    assert.equal(await panelDesktop.evaluate(() => navigator.clipboard.readText()),
      origin + '/#artifacts/email_draft/' + account + '/' + Buffer.from('provider/draft+1').toString('base64url'));
    assert.equal(await shownTools().getByRole('button', {name: 'Version history'}).count(), 0);
    assert.equal(await shownTools().getByRole('link', {name: 'Download'}).count(), 0);
    // Its name is its subject, which is written in the form itself.
    assert.equal(await shownTools().getByRole('button', {name: 'Rename'}).count(), 0);
    assert.equal(await pane.locator('.artifact-content').getByRole('button', {name: /tools/}).count(), 0);
    // A definite refusal leaves the editor usable. A transport failure locks it until an authoritative recheck.
    let sends = 0;
    await panelDesktop.route('**/api/connectors/accounts/' + account + '/drafts/*/send', route =>
      route.fulfill({status: ++sends === 1 ? 422 : 502, json: {error: 'send failed'}}));
    const sendButton = desktopPanel.getByRole('button', {name: 'Send', exact: true});
    await sendButton.click();
    await desktopPanel.getByRole('alert').filter({hasText: 'The mailbox rejected this send'}).waitFor();
    await sendButton.click();
    const recheck = desktopPanel.locator('.send-status button');
    await recheck.waitFor();
    assert.equal(await sendButton.count(), 0);
    await recheck.click();
    await desktopPanel.getByRole('alert').filter({hasText: 'The mailbox did not send this draft'}).waitFor();
    assert.equal(await sendButton.isEnabled(), true);
    assert.equal(sends, 2);
    await desktopPanel.getByRole('button', {name: 'Close Hello'}).click();
    // A link opens its artifact, also while the page is already showing. The address returns to the page itself, so
    // going back does not open it again. Copying from the opened document gives the same link.
    const roadmap = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';
    await panelDesktop.goto(origin + '/#artifacts/document/' + roadmap);
    const linkedTab = desktopPanel.getByRole('tab', {name: 'Roadmap'});
    await linkedTab.waitFor();
    assert.equal(await linkedTab.getAttribute('aria-selected'), 'true');
    assert.equal(new URL(panelDesktop.url()).hash, '#artifacts');
    await shownTools().getByRole('button', {name: 'Copy internal link'}).click();
    await shownTools().getByRole('status').waitFor();
    assert.equal(await panelDesktop.evaluate(() => navigator.clipboard.readText()), origin + '/#artifacts/document/' + roadmap);
    await desktopPanel.getByRole('button', {name: 'Close Roadmap'}).click();
    // The flows that follow list this document under its first title.
    resetDocument(firstRevision);
  } finally {
    await panelDesktop.close();
  }

  // A card can name a save inside an open version. Compare exact saves and restore one without
  // replacing the group head. If the restore reply goes missing, retry the same operation.
  const historyPage = await browser.newPage({viewport: {width: 1280, height: 820}, locale: 'en-US'});
  try {
    await historyPage.clock.install();
    const {id} = linkedDocument;
    const versionId = crypto.randomUUID();
    const editor = crypto.randomUUID();
    const history = documentHistory({...linkedDocument, revisionId: versionId, title: 'First', markdown: 'First body'}, editor);
    const append = (title, updatedAt) => history.save({title, markdown: title + ' body', editSessionId: editor, saveKind: 'auto'},
      crypto.randomUUID(), updatedAt);
    const pinned = append('Pinned', '2026-12-04T10:01:00Z');
    const end = append('Latest', '2026-12-04T10:02:00Z');
    const restores = [];
    const edits = [];
    const restoredId = crypto.randomUUID();
    const requests = [];
    const path = '/api/chat/artifacts/' + id;
    await historyPage.route(url => url.pathname === path, route => {
      if (route.request().method() === 'PATCH') {
        const change = route.request().postDataJSON();
        edits.push(change);
        const saved = history.save(change, crypto.randomUUID(), '2026-12-04T10:04:00Z');
        return route.fulfill({json: {...saved, changed: true}});
      }
      const revision = new URL(route.request().url()).searchParams.get('revisionId');
      const value = history.read(revision);
      return value ? route.fulfill({json: value}) : route.fulfill({status: 404});
    });
    await historyPage.route(url => url.pathname === path + '/revisions', route => {
      const group = new URL(route.request().url()).searchParams.get('versionId');
      requests.push(group);
      return route.fulfill({json: {items: history.revisions(group)}});
    });
    await historyPage.route(url => url.pathname === path + '/restore', route => {
      restores.push(route.request().postDataJSON());
      if (restores.length === 1) {
        const saved = history.read(restores[0].revisionId);
        history.save({title: saved.title, markdown: saved.markdown, saveKind: 'restore'},
          restoredId, '2026-12-04T10:03:00Z', saved.revisionId);
        return route.fulfill({status: 503, json: {}});
      }
      return route.fulfill({json: {...history.read(), replayed: true, changed: true}});
    });
    await historyPage.goto(origin + '/#artifacts');
    await historyPage.getByRole('button', {name: 'New Markdown document'}).waitFor();
    const panel = historyPage.locator('aside.artifact-panel');
    const body = panel.locator('.document-body');
    const versions = panel.locator('aside.artifact-tools .versions');
    const open = revisionId => historyPage.evaluate(detail => document.dispatchEvent(
      new CustomEvent('fairy:open-artifact', {detail})), {kind: 'document', id, revisionId});
    await open(pinned.revisionId);
    await body.getByText('Pinned body').waitFor();
    await versions.locator('.points [aria-current=true]').getByText('Pinned.md').waitFor();
    assert.deepEqual(requests, [null, versionId]);
    assert.equal(await versions.locator('.version').count(), 3);
    const expand = versions.getByRole('button', {name: '3 saves'});
    await expand.click();
    assert.equal(await versions.locator('.version').count(), 1);
    await expand.click();
    const old = versions.locator('.points .version').filter({hasText: 'First.md'});
    await old.click();
    await body.getByText('First body').waitFor();
    await open(pinned.revisionId);
    await body.getByText('Pinned body').waitFor();
    assert.equal(await panel.getByRole('tab').count(), 1);
    await versions.getByRole('checkbox', {name: /Latest.md/}).check();
    await versions.getByRole('checkbox', {name: /Pinned.md/}).check();
    await panel.getByRole('button', {name: 'Compare (2/2)'}).click();
    const comparison = panel.getByRole('dialog', {name: 'Compare saves'});
    await comparison.locator('pre.removed').filter({hasText: 'Pinned body'}).waitFor();
    await comparison.locator('pre.added').filter({hasText: 'Latest body'}).waitFor();
    await comparison.getByRole('button', {name: 'Close'}).click();
    const restore = panel.getByRole('button', {name: 'Restore this version'});
    await restore.click();
    await panel.getByRole('alert').waitFor();
    await restore.click();
    await versions.getByText(/Restored from/).waitFor();
    assert.equal(restores.length, 2);
    assert.match(restores[0].operationId, uuid);
    assert.deepEqual(restores[0], {baseRevisionId: end.revisionId, revisionId: pinned.revisionId, operationId: restores[0].operationId});
    assert.deepEqual(restores[1], restores[0]);
    assert.equal(await panel.getByRole('button', {name: 'Open latest'}).count(), 0);
    assert.equal(await body.innerText(), 'Pinned body');
    // Selecting the current row returns to live editing, even after the next autosave moves the head.
    await versions.locator('.version').filter({hasText: 'Latest.md'}).click();
    await body.getByText('Latest body').waitFor();
    await versions.getByRole('button', {name: /Current version/}).click();
    await body.getByText('Pinned body').click();
    const source = body.locator('.doc-source');
    await source.fill('After restoring');
    await historyPage.clock.fastForward(3_100);
    await panel.locator('.status').getByText('All changes saved', {exact: false}).waitFor();
    assert.equal(edits.length, 1);
    assert.deepEqual(savedContent(edits[0]), {baseRevisionId: restoredId, title: 'Pinned', markdown: 'After restoring'});
    assert.equal(edits[0].saveKind, 'auto');
    assert.notEqual(edits[0].operationId, restores[0].operationId);
    assert.equal(history.read().markdown, 'After restoring');
    assert.deepEqual(history.revisions().map(group => group.saveCount), [1, 1, 3]);
    assert.equal(await source.isEditable(), true);
    assert.equal(await restore.count(), 0);
  } finally {
    await historyPage.close();
  }

  // A composition can outlast the autosave timer. An explicit boundary during the first request must
  // neither send overlapping requests nor include text entered after the shortcut.
  const writing = await browser.newPage({viewport: {width: 1200, height: 820}, locale: 'en-US'});
  try {
    await writing.clock.install();
    const doc = {...linkedDocument, versionId: 'first', markdown: 'Start'};
    const changes = [];
    const first = Promise.withResolvers();
    await writing.route('**/api/chat/artifacts/' + doc.id, async route => {
      if (route.request().method() === 'GET') return route.fulfill({json: doc});
      const change = route.request().postDataJSON();
      changes.push(change);
      if (changes.length === 1) await first.promise;
      Object.assign(doc, {revisionId: 'point-' + changes.length, markdown: change.markdown, changed: true});
      await route.fulfill({json: doc});
    });
    await writing.goto(origin + '/#artifacts/document/' + doc.id);
    const panel = writing.locator('aside.artifact-panel');
    const source = panel.locator('.doc-source');
    const saved = () => panel.locator('.status').getByText('All changes saved', {exact: false}).waitFor();
    await panel.locator('.document-body').getByText('Start').click();
    await source.dispatchEvent('compositionstart');
    await source.fill('pre-edit');
    await writing.clock.fastForward(3_500);
    await source.press('Control+s');
    assert.equal(changes.length, 0);
    await source.dispatchEvent('compositionend');
    const arrived = writing.waitForRequest(request => request.method() === 'PATCH', {timeout: 5000});
    await source.fill('输入');
    await writing.clock.fastForward(3_100);
    assert.equal((await arrived).postDataJSON().markdown, '输入');
    await source.fill('At the boundary');
    await source.press('Control+s');
    await source.fill('After the boundary');
    await writing.clock.fastForward(3_100);
    assert.equal(changes.length, 1);
    first.resolve();
    await saved();
    assert.deepEqual(changes.map(({markdown, saveKind, baseRevisionId}) => [markdown, saveKind, baseRevisionId]), [
      ['输入', 'auto', 'rev-3'], ['At the boundary', 'explicit', 'point-1'], ['After the boundary', 'auto', 'point-2'],
    ]);
    assert.equal(changes[0].editSessionId, changes[1].editSessionId);
    assert.notEqual(changes[1].editSessionId, changes[2].editSessionId);
    assert.equal(await source.inputValue(), 'After the boundary');
    assert.ok(await source.evaluate(field => document.activeElement === field));
    await source.press('Meta+s');
    await source.press('Control+s');
    await writing.clock.fastForward(31_000);
    assert.equal(changes.length, 3);
    await source.fill('Another version');
    await writing.clock.fastForward(3_100);
    await saved();
    assert.notEqual(changes[2].editSessionId, changes[3].editSessionId);
    assert.equal(await panel.getByRole('tab').count(), 1);
    await panel.getByRole('button', {name: 'End this version'}).click();
    assert.equal(changes.length, 4);
  } finally {
    await writing.close();
  }

  // A module switch or closing the Chat sheet must keep the writer alive until both saves finish.
  // Shortening the final paragraph is an edit, even when the new text is a prefix of the old one.
  for (const exit of ['tab', 'hash', 'sheet']) for (const refused of [false, true]) {
    const mobile = exit === 'sheet';
    const leaving = await browser.newPage({locale: 'en-US', ...(mobile
      ? {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true}
      : {viewport: {width: 1100, height: 820}})});
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    try {
      await installChatPanel(leaving);
      await leaving.clock.install();
      const doc = {...linkedDocument, markdown: mobile ? 'abcdef\n' : 'abcdef'};
      const changes = [];
      await leaving.route('**/api/chat/artifacts/' + doc.id, async route => {
        if (route.request().method() === 'GET') return route.fulfill({json: doc});
        const change = route.request().postDataJSON();
        changes.push(change);
        if (changes.length === 1) {
          await first.promise;
          if (refused) return route.fulfill({status: 503, json: {}});
        } else await second.promise;
        Object.assign(doc, {revisionId: 'saved-' + changes.length, markdown: change.markdown, changed: true});
        return route.fulfill({json: doc});
      });
      const openSheet = () => leaving.evaluate(id => document.dispatchEvent(
        new CustomEvent('fairy:open-artifact', {detail: {kind: 'document', id}})), doc.id);
      await leaving.goto(origin + (mobile ? '/#chat' : '/#artifacts/document/' + doc.id));
      if (mobile) {
        await leaving.locator('.ac-conversation').filter({hasText: 'Chat fixture'}).waitFor();
        await openSheet();
      }
      const panel = leaving.locator(mobile ? 'dialog.artifact-panel-mobile' : 'aside.artifact-panel');
      const body = panel.locator('.document-body');
      const source = body.locator('.doc-source');
      const patch = () => leaving.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith(doc.id));
      await body.getByText('abcdef').click();
      await source.fill('abc');
      await panel.locator('.status').getByText('Unsaved changes').waitFor();
      const sent = patch();
      await leaving.clock.fastForward(3_100);
      assert.equal((await sent).postDataJSON().markdown, 'abc');
      await panel.locator('.status').getByText('Saving…').waitFor();
      await source.fill('ab');
      if (mobile) await leaving.clock.fastForward(3_100);
      else await source.press('Control+s');
      if (exit === 'hash') {
        await leaving.evaluate(() => new Promise(resolve => {
          window.addEventListener('hashchange', () => resolve(), {once: true});
          location.hash = '#chat';
        }));
      } else if (exit === 'tab') {
        // A later tab click supersedes the earlier request while the editor is still saving.
        await leaving.locator('.tab[data-tab=settings]').click();
        await leaving.locator('.tab[data-tab=chat]').click();
      } else if (refused) await leaving.keyboard.press('Escape');
      else await panel.locator('.artifact-panel-header').getByRole('button', {name: 'Close', exact: true}).click();
      assert.ok(await panel.isVisible());
      assert.equal(changes.length, 1);
      const queued = !refused && patch();
      first.resolve();
      if (refused) {
        await panel.getByText('Could not save your changes. They are still in the editor.').waitFor();
        assert.equal(await source.count() ? await source.inputValue() : await body.innerText(), 'ab');
        assert.equal(changes.length, 1);
        assert.equal(new URL(leaving.url()).hash, mobile ? '#chat' : '#artifacts');
        if (mobile) await panel.getByRole('button', {name: 'Cancel', exact: true}).click();
        second.resolve();
        await panel.getByRole('button', {name: 'Try again'}).click();
        await panel.locator('.status').getByText('All changes saved', {exact: false}).waitFor();
        assert.deepEqual(changes[1], changes[0]);
        assert.equal(changes[2].baseRevisionId, 'saved-2');
        assert.equal(doc.markdown, 'ab');
      } else {
        await queued;
        assert.ok(await panel.isVisible());
        assert.deepEqual(changes.map(({baseRevisionId, markdown}) => [baseRevisionId, markdown]),
          [['rev-3', 'abc'], ['saved-1', 'ab']]);
        second.resolve();
        await panel.waitFor({state: 'detached'});
        assert.equal(new URL(leaving.url()).hash, '#chat');
        if (mobile) await openSheet();
        else await leaving.locator('.tab[data-tab=artifacts]').click();
        await body.getByText('ab', {exact: true}).waitFor();
      }
    } finally {
      first.resolve();
      second.resolve();
      await leaving.close();
    }
  }

  // The first POST committed but lost its response. A retry must recover its ID, then PATCH newer input.
  const creating = await browser.newPage({viewport: {width: 1200, height: 820}, locale: 'en-US'});
  try {
    await creating.clock.install();
    const creates = [], updates = [];
    const doc = {...linkedDocument, title: 'Untitled document.md', markdown: 'First draft', versionId: 'created'};
    await creating.route('**/api/chat/artifacts', route => {
      if (route.request().method() !== 'POST') return route.continue();
      creates.push(route.request().postDataJSON());
      return creates.length === 1 ? route.fulfill({status: 503, json: {}})
        : route.fulfill({json: {...doc, changed: true, replayed: true}});
    });
    await creating.route('**/api/chat/artifacts/' + doc.id, route => {
      const change = route.request().postDataJSON();
      updates.push(change);
      return route.fulfill({json: {...doc, markdown: change.markdown, revisionId: 'updated', changed: true}});
    });
    await creating.goto(origin + '/#artifacts');
    await creating.getByRole('button', {name: 'New Markdown document'}).click();
    const panel = creating.locator('aside.artifact-panel');
    const source = panel.locator('.doc-source');
    await source.waitFor();
    await creating.clock.fastForward(31_000);
    assert.equal(creates.length, 0);
    await source.fill('First draft');
    await creating.clock.fastForward(3_100);
    await panel.getByRole('alert').waitFor();
    await source.fill('Newer draft');
    await panel.getByRole('button', {name: 'Try again'}).click();
    await panel.locator('.status').getByText('All changes saved', {exact: false}).waitFor();
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1], creates[0]);
    assert.equal(creates[0].markdown, 'First draft');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].baseRevisionId, doc.revisionId);
    assert.equal(updates[0].markdown, 'Newer draft');
    assert.equal(updates[0].editSessionId, creates[0].editSessionId);
    assert.notEqual(updates[0].operationId, creates[0].operationId);
    assert.equal(await panel.locator('.artifact-tab').count(), 1);
  } finally {
    await creating.close();
  }

  // While the reply is in flight a different block can already be in use. The next save must extend the
  // returned revision, including changes made by Chat, without discarding what was typed in the meantime.
  const collaborating = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    const panel = collaborating.locator('aside.artifact-panel');
    const body = panel.locator('.document-body');
    const source = panel.getByRole('textbox', {name: 'Markdown content'});
    const tab = panel.getByRole('tab');
    const doc = {...linkedDocument, title: 'Backlog', revisionId: 'rev-2', markdown: '# Backlog\n\nDraft'};
    const changes = [];
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    await collaborating.route('**/api/chat/artifacts/' + doc.id, async route => {
      if (route.request().method() !== 'PATCH') return route.fulfill({json: doc});
      const change = route.request().postDataJSON();
      changes.push(change);
      if (changes.length === 1) {
        await first.promise;
        Object.assign(doc, {title: 'Team backlog', revisionId: 'team', markdown: 'From Chat\n\n' + change.markdown});
      } else if (changes.length === 2) {
        await second.promise;
        Object.assign(doc, {revisionId: 'shared', markdown: 'From Ambient\n\n' + change.markdown});
      } else if (changes.length === 3) {
        Object.assign(doc, {revisionId: 'final', markdown: change.markdown});
      } else return route.fulfill({status: 409, json: {}});
      await route.fulfill({json: doc});
    });
    await collaborating.goto(origin + '/#artifacts/document/' + doc.id);
    await body.locator('h1').click();
    await source.fill('# Today');
    await body.getByText('Draft').click();
    await source.fill('First edit');
    first.resolve();
    await panel.getByRole('tab', {name: 'Team backlog.md'}).waitFor();
    await body.getByText('From Chat').waitFor();
    assert.equal(await source.inputValue(), 'First edit');
    assert.ok(await source.evaluate(field => field === document.activeElement));
    await source.press('End');
    await source.press('!');
    await tab.click();
    await body.getByText('First edit!').click();
    await source.fill('Queued edit');
    await tab.click();
    second.resolve();
    await body.getByText('From Ambient').waitFor();
    await panel.locator('.status').getByText('All changes saved', {exact: false}).waitFor();
    assert.deepEqual(await body.locator('.doc-block').allInnerTexts(), ['From Ambient', 'From Chat', 'Today', 'Queued edit']);
    assert.deepEqual(changes.map(savedContent), [
      {baseRevisionId: 'rev-2', title: 'Backlog', markdown: '# Today\n\nDraft'},
      {baseRevisionId: 'team', title: 'Team backlog', markdown: 'From Chat\n\n# Today\n\nFirst edit!'},
      {baseRevisionId: 'shared', title: 'Team backlog', markdown: 'From Ambient\n\nFrom Chat\n\n# Today\n\nQueued edit'},
    ]);
    // Another person changed the document. Keep the local text, without retrying the refused save.
    await body.getByText('Queued edit').click();
    await source.fill('Local edit');
    await tab.click();
    await panel.getByText('This item changed somewhere else. Your edits are still here.').waitFor();
    assert.equal(await body.getByText('Local edit').count(), 1);
    assert.equal(changes.length, 4);
  } finally {
    await collaborating.close();
  }

  // Closing every tab asks the editor that is shown about unsaved changes first, as its own close button does: the other
  // tabs close at once, and keeping the changes keeps that tab.
  const asking = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    await asking.goto(origin + '/#artifacts');
    const askShelf = asking.locator('.artifact-shelf');
    const askPanel = asking.locator('aside.artifact-panel');
    const openTabs = async () => (await askPanel.getByRole('tab').allTextContents()).map(text => text.trim());
    await askShelf.getByRole('button', {name: /^chart\.png/}).dblclick();
    await askShelf.getByRole('button', {name: /^Weekly plan/}).click();
    await askPanel.locator('.document-body h1').click();
    await askPanel.getByRole('textbox', {name: 'Markdown content'}).fill('# Weekly plan\n\nrefused on leaving');
    const closeAllTabs = askPanel.getByRole('button', {name: 'Close all open artifacts'});
    await closeAllTabs.click();
    await askPanel.getByText('Save your changes before closing?').waitFor();
    assert.deepEqual(await openTabs(), ['Weekly plan.md']);
    await askPanel.getByRole('button', {name: 'Cancel', exact: true}).click();
    await askPanel.getByText('Save your changes before closing?').waitFor({state: 'hidden'});
    assert.deepEqual(await openTabs(), ['Weekly plan.md']);
    await closeAllTabs.click();
    await askPanel.getByText('Save your changes before closing?').waitFor();
    await askPanel.getByRole('button', {name: 'Discard changes'}).click();
    await askPanel.getByText('Nothing is open yet. Choose an artifact from the list.').waitFor();
    assert.deepEqual(await openTabs(), []);
    assert.equal(await asking.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1')), '{}');
  } finally {
    await asking.close();
  }

  // A single click opens an artifact in a preview tab; another single click takes its place, while a tab opened for
  // keeps stays. A double click on an item or on the preview tab makes the preview a tab that stays.
  const previewPage = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    await previewPage.goto(origin + '/#artifacts');
    const previewShelf = previewPage.locator('.artifact-shelf');
    const previewPanel = previewPage.locator('aside.artifact-panel');
    const previewTabs = async () => (await previewPanel.getByRole('tab').allTextContents()).map(text => text.trim());
    const previewLabel = async () => (await previewPanel.locator('.artifact-tab.preview [role=tab]').allTextContents()).map(text => text.trim());
    const previewRow = name => previewShelf.getByRole('button', {name});
    await previewRow(/Weekly plan/).dblclick();
    await previewPanel.getByRole('tab', {name: 'Weekly plan.md'}).waitFor();
    assert.deepEqual(await previewTabs(), ['Weekly plan.md']);
    assert.equal(await previewPanel.locator('.artifact-tab.preview').count(), 0);
    await previewRow(/Backlog/).click();
    await previewPanel.getByRole('tab', {name: 'Backlog.md'}).waitFor();
    assert.deepEqual(await previewTabs(), ['Weekly plan.md', 'Backlog.md']);
    assert.deepEqual(await previewLabel(), ['Backlog.md']);
    // The next single click replaces the preview tab and leaves the kept tab where it is.
    await previewRow(/chart\.png/).click();
    await previewPanel.locator('img[alt="chart.png"]').waitFor();
    assert.deepEqual(await previewTabs(), ['Weekly plan.md', 'chart.png']);
    assert.deepEqual(await previewLabel(), ['chart.png']);
    // A click on the kept tab shows it without giving up the preview.
    await previewPanel.getByRole('tab', {name: 'Weekly plan.md'}).click();
    assert.equal(await previewPanel.getByRole('tab', {name: 'Weekly plan.md'}).getAttribute('aria-selected'), 'true');
    assert.deepEqual(await previewLabel(), ['chart.png']);
    await previewRow(/Backlog/).click();
    await previewPanel.getByRole('tab', {name: 'Backlog.md'}).waitFor();
    assert.deepEqual(await previewTabs(), ['Weekly plan.md', 'Backlog.md']);
    assert.deepEqual(await previewLabel(), ['Backlog.md']);
    // A double click on the preview tab opens it for keeps: another file now gets a preview tab of its own.
    await previewPanel.locator('.artifact-tab.preview [role=tab]').dblclick();
    await previewPanel.locator('.artifact-tab.preview').waitFor({state: 'detached'});
    assert.deepEqual(await previewTabs(), ['Weekly plan.md', 'Backlog.md']);
    await previewRow(/chart\.png/).click();
    await previewPanel.getByRole('tab', {name: 'chart.png'}).waitFor();
    assert.deepEqual(await previewTabs(), ['Weekly plan.md', 'Backlog.md', 'chart.png']);
    assert.deepEqual(await previewLabel(), ['chart.png']);
    // Closing a tab before the preview keeps the preview on the file it names.
    await previewPanel.getByRole('button', {name: 'Close Weekly plan'}).click();
    await previewPanel.getByRole('tab', {name: 'Weekly plan.md'}).waitFor({state: 'detached'});
    assert.deepEqual(await previewTabs(), ['Backlog.md', 'chart.png']);
    assert.deepEqual(await previewLabel(), ['chart.png']);
    await previewRow(/report\.pdf/).click();
    await previewPanel.getByRole('tab', {name: 'report.pdf'}).waitFor();
    assert.deepEqual(await previewTabs(), ['Backlog.md', 'report.pdf']);
    assert.deepEqual(await previewLabel(), ['report.pdf']);
    // The record names the one preview tab, and along with the tabs it is kept for the next visit.
    const previewRecord = await previewPage.evaluate(() => JSON.parse(localStorage.getItem('fairy:artifact-tabs:v1')).library);
    assert.equal(previewRecord.preview, 1);
    assert.deepEqual(previewRecord.tabs.map(tab => tab.title ?? tab.kind), ['Backlog', 'report.pdf']);
    await previewPage.reload();
    await previewPanel.getByRole('tab', {name: 'report.pdf'}).waitFor();
    assert.deepEqual(await previewLabel(), ['report.pdf']);
    // Closing the preview tab leaves the tab that stays, with no preview left.
    await previewPanel.getByRole('button', {name: 'Close report.pdf'}).click();
    await previewPanel.getByRole('tab', {name: 'report.pdf'}).waitFor({state: 'detached'});
    assert.deepEqual(await previewTabs(), ['Backlog.md']);
    assert.equal(await previewPanel.locator('.artifact-tab.preview').count(), 0);
    // What is written in a preview tab is saved when the next single click takes its place.
    const backlogBefore = structuredClone(artifactDocuments['doc-2']);
    const previewSavesBefore = documentSaves.length;
    await previewPanel.getByRole('button', {name: 'Close Backlog'}).click();
    await previewPanel.locator('.artifact-empty').waitFor();
    await previewRow(/Backlog/).click();
    await previewPanel.locator('.document-body').waitFor();
    assert.deepEqual(await previewLabel(), ['Backlog.md']);
    await previewPanel.locator('.document-body').getByRole('heading').first().click();
    const previewSource = previewPanel.getByRole('textbox', {name: 'Markdown content'});
    await previewSource.waitFor();
    await previewSource.fill('# Backlog\n\nkept when the preview is replaced');
    const previewSaved = previewPage.waitForResponse(response => response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/api/chat/artifacts/doc-2');
    await previewRow(/report\.pdf/).click();
    assert.equal((await previewSaved).status(), 200);
    await previewPanel.getByRole('tab', {name: 'report.pdf'}).waitFor();
    assert.deepEqual(await previewTabs(), ['report.pdf']);
    await previewRow(/Backlog/).click();
    await previewPanel.getByText('kept when the preview is replaced').waitFor();
    // A failed save must not let a preview replacement silently discard the draft.
    await previewPanel.locator('.document-body').getByText('kept when the preview is replaced').click();
    await previewSource.fill('refused on leaving');
    await previewRow(/report\.pdf/).click();
    await previewPanel.getByRole('alert').waitFor();
    assert.deepEqual(await previewTabs(), ['Backlog.md']);
    await previewPanel.getByText('refused on leaving').waitFor();
    // The library is put back as it was for the tests that follow.
    documentSaves.length = previewSavesBefore;
    resetDocument(backlogBefore);
  } finally {
    await previewPage.close();
  }

  // Files of a service that keeps versions of them are opened for writing. Markdown is rendered and edited as a
  // document is; any other text is its own text in one field, unrendered. Every save is a version of the file: the
  // file stays one item of the library, its link keeps opening it, and its versions stay readable.
  const written = {};
  const versioned = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    await versioned.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
    await versioned.goto(origin + '/#artifacts');
    const shelf = versioned.locator('.artifact-shelf');
    const panel = versioned.locator('aside.artifact-panel');
    const pane = panel.locator('.artifact-pane:not([hidden])');
    const tools = () => panel.locator('.artifact-pane:not([hidden]) aside.artifact-tools');
    const field = name => versioned.getByRole('textbox', {name});
    const alert = () => panel.locator('.artifact-pane:not([hidden]) .artifact-alert');
    const nothingOpen = 'Nothing is open yet. Choose an artifact from the list.';
    // The tools stand in the column beside the file, and again in the sheet a phone opens: the column is what is read.
    const versions = () => panel.locator('aside.artifact-tools .versions .tool-row.version');
    // The save of a file, as the service answers it, and the moment nothing is left to save.
    // A save goes to the library, or to the project a file is a source of.
    const saving = () => versioned.waitForResponse(response => response.request().method() === 'POST' &&
      ['/api/chat/files', '/api/chat/collections/project-1/sources'].includes(new URL(response.url()).pathname));
    const savedId = async pending => (await (await pending).json()).id;
    const settled = () => versioned.waitForFunction(() => {
      const note = document.querySelector('.artifact-pane:not([hidden]) .status .artifact-note');
      return Boolean(note) && note.textContent.trim() === '';
    }, null, {polling: 100});
    // The field a text file is written in is a code editor, which is loaded when it is first shown. It holds one
    // element a line.
    const lines = () => [...document.querySelectorAll('.artifact-pane:not([hidden]) .cm-line')].map(line => line.textContent).join('\n');
    const holds = expected => versioned.waitForFunction(expected => [...document.querySelectorAll('.artifact-pane:not([hidden]) .cm-line')]
      .map(line => line.textContent).join('\n') === expected, expected, {polling: 100});
    const copy = async () => {
      const copied = tools().getByRole('status').filter({hasText: /^Link copied$/});
      await copied.waitFor({state: 'detached'});
      await tools().getByRole('button', {name: 'Copy internal link'}).click();
      await copied.waitFor();
      return versioned.evaluate(() => navigator.clipboard.readText());
    };
    // A fresh context cannot reopen a tab left in localStorage instead of following the copied link.
    const checkPlanLink = async (href, currentId, heading) => {
      const opened = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
      try {
        const reads = [];
        opened.on('response', response => {
          const url = new URL(response.url());
          if (url.pathname.endsWith('/content') && !url.searchParams.has('meta') && response.ok()) reads.push(url.pathname);
        });
        await opened.goto(href);
        const openedPanel = opened.locator('aside.artifact-panel');
        await openedPanel.locator('.document-body h1').waitFor();
        assert.equal(new URL(opened.url()).hash, '#artifacts');
        assert.deepEqual(await openedPanel.getByRole('tab').allInnerTexts(), ['plan.md']);
        assert.deepEqual(await openedPanel.locator('.doc-block').allInnerTexts(), [heading, 'First note']);
        assert.ok(reads.includes('/api/chat/resource-revisions/' + currentId + '/content'), JSON.stringify(reads));
      } finally {
        await opened.close();
      }
    };
    const rename = async name => {
      await tools().getByRole('button', {name: 'Rename'}).click();
      await field('Name').waitFor();
      await field('Name').fill(name);
      await field('Name').press('Enter');
      await field('Name').waitFor({state: 'detached'});
    };
    // What the library lists for a file: its version that is current, and its resource.
    const library = title => versioned.evaluate(async title => (await (await fetch('/api/chat/artifacts?offset=0')).json()).items
      .filter(item => item.title === title).map(item => [item.id, item.resourceId ?? null]), title);

    // A file of Markdown reads as its rendered blocks, with nothing above them. It has the tools of a document, and
    // nothing to ask of an assistant, as no tool of the Chat edits a file.
    await shelf.getByRole('button', {name: /^plan\.md/}).dblclick();
    await panel.getByRole('tab', {name: 'plan.md'}).waitFor();
    await pane.locator('.document-body h1').waitFor();
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Plan');
    assert.equal(await pane.locator('textarea, .file-text').count(), 0);
    assert.equal(await tools().locator('.tool-note').innerText(), 'Size: 19 byte');
    await tools().getByRole('button', {name: 'Used in 1 chat'}).waitFor();
    assert.deepEqual(await tools().locator('.tool-row').allInnerTexts(),
      ['Rename', 'Download', 'Copy internal link', 'Version history', 'Used in 1 chat']);
    assert.equal(await tools().getByRole('button', {name: 'Ask Fairy to edit'}).count(), 0);
    // A block is written at its place. Leaving it saves the file as a new version of itself: the upload names the
    // version it replaces and carries the name the library shows.
    await pane.locator('.document-body h1').click();
    await field('Markdown content').waitFor();
    assert.equal(await field('Markdown content').inputValue(), '# Plan');
    await field('Markdown content').fill('# Plan v2');
    let pending = saving();
    await field('Markdown content').blur();
    const second = await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions, [['plan.md', markdownFile, '# Plan v2\n\nFirst note\n']]);
    assert.notEqual(second, markdownFile);
    // The library lists the file once, as the version that is current.
    assert.deepEqual(await library('plan.md'), [[second, 'resource-' + markdownFile]]);
    assert.equal(await panel.getByRole('tab').count(), 1);
    // A tab of a file is kept by its resource: the file that the list names by its current version is the tab that
    // is open, also after the page was left and the tabs were read again.
    await shelf.getByRole('button', {name: /^plan\.md/}).dblclick();
    assert.equal(await panel.getByRole('tab').count(), 1);
    assert.deepEqual(await versioned.evaluate(() => JSON.parse(localStorage.getItem('fairy:artifact-tabs:v1')).library.tabs
      .map(tab => [tab.kind, tab.id, tab.resourceId, tab.title])), [['file', markdownFile, 'resource-' + markdownFile, 'plan.md']]);
    const link = await copy();
    assert.equal(link, origin + '/#artifacts/file/' + second);
    await checkPlanLink(link, second, 'Plan v2');
    await versioned.goto('about:blank');
    await versioned.goto(origin + '/#artifacts');
    await panel.getByRole('tab', {name: 'plan.md'}).waitFor();
    await shelf.getByRole('button', {name: /^plan\.md/}).waitFor();
    await shelf.getByRole('button', {name: /^plan\.md/}).dblclick();
    assert.equal(await panel.getByRole('tab').count(), 1);
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Plan v2');

    // The versions of the file are its history. One that is chosen is read alone, and is restored as a new version.
    await tools().getByRole('button', {name: 'Version history'}).click();
    const previous = versions().nth(1);
    await previous.waitFor();
    assert.equal(await versions().count(), 2);
    const checkPrevious = async (maker, at) => {
      const credit = await previous.locator('small').innerText();
      assert.equal(credit.replace(/\s*·\s*/g, ' · '), maker + ' · ' + when(at));
      assert.equal(await previous.locator('time').getAttribute('datetime'), new Date(at).toISOString());
    };
    assert.equal((await versions().first().innerText()).replace(/\s+/g, ' '), 'plan.md Current version');
    assert.equal(await previous.locator('span').innerText(), 'plan.md');
    await checkPrevious('Chat', firstFileAt);
    await previous.click();
    await panel.getByText('You’re viewing an earlier version.').waitFor();
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Plan');
    assert.equal(await versioned.getByRole('textbox', {name: 'Markdown content'}).count(), 0);
    assert.equal(await tools().getByRole('button', {name: 'Rename'}).isDisabled(), true);
    pending = saving();
    await panel.getByRole('button', {name: 'Restore this version'}).click();
    const third = await savedId(pending);
    await panel.getByText('You’re viewing an earlier version.').waitFor({state: 'hidden'});
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['plan.md', second, '# Plan\n\nFirst note\n']);
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Plan');
    await versions().nth(2).waitFor();
    assert.equal(await versions().count(), 3);
    await checkPrevious('You', artifactFiles[second].versionAt);
    // The link names the version that is current, which the restored version now is. The name belongs to the file as
    // a whole: changing it writes no version, and leaves the link as it is.
    const restoredLink = await copy();
    assert.equal(restoredLink, origin + '/#artifacts/file/' + third);
    await checkPlanLink(restoredLink, third, 'Plan');
    await checkPlanLink(link, third, 'Plan');
    await rename('roadmap.md');
    await panel.getByRole('tab', {name: 'roadmap.md'}).waitFor();
    assert.deepEqual(fileRenames.at(-1), ['plan.md', 'roadmap.md']);
    assert.equal(fileVersions.length, 2);
    assert.equal(await copy(), restoredLink);
    // What the page holds is saved under the name the library shows.
    const [download] = await Promise.all([versioned.waitForEvent('download'), tools().getByRole('button', {name: 'Download'}).click()]);
    assert.equal(download.suggestedFilename(), 'roadmap.md');
    assert.equal(await readFile(await download.path(), 'utf8'), '# Plan\n\nFirst note\n');
    // A file of Markdown that is renamed to something else is no longer rendered: it is its Markdown as text. Renamed
    // back, it reads as a document again.
    await rename('plan.txt');
    await holds('# Plan\n\nFirst note\n');
    assert.equal(await pane.locator('.cm-content').evaluate(lines), '# Plan\n\nFirst note\n');
    assert.equal(await pane.locator('.document-body').count(), 0);
    assert.equal(fileVersions.length, 2);
    await rename('plan.md');
    await pane.locator('.document-body h1').waitFor();
    // An older link also resolves to the existing tab instead of creating a duplicate.
    await versioned.goto(link);
    await versioned.waitForURL(origin + '/#artifacts');
    await panel.getByRole('tab', {name: 'plan.md'}).waitFor();
    assert.equal(await panel.getByRole('tab').count(), 1);
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Plan');
    await panel.getByRole('button', {name: 'Close plan.md'}).click();
    await panel.getByText(nothingOpen).waitFor();

    // Any other text file is its own text in one field, unrendered. Bytes that no name or type calls text are text
    // once a sample of them reads as text. The line ends a file was written with are written back.
    await shelf.getByRole('button', {name: /^data\.json/}).dblclick();
    const plain = () => pane.locator('.cm-content');
    // What the field holds, and writing all of it: the field is chosen and everything in it is replaced.
    const fieldText = () => plain().evaluate(lines);
    // The key of the page's shortcuts, which a Mac takes from Command and others from Control.
    const command = key => (process.platform === 'darwin' ? 'Meta+' : 'Control+') + key;
    const write = async value => {
      await plain().click();
      await versioned.keyboard.press(command('a'));
      await versioned.keyboard.insertText(value);
    };
    await plain().waitFor();
    await holds('{"a": 1}\n');
    assert.equal(await fieldText(), '{"a": 1}\n');
    // The editor knows the file for what it is: the language of its name colors what it holds, numbers line it, and
    // the field is named for what it is.
    assert.equal(await plain().getAttribute('aria-label'), 'File content');
    assert.ok(await pane.locator('.cm-line span').count() > 0, 'nothing of the file is colored');
    assert.equal(await pane.locator('.cm-lineNumbers').count(), 1);
    assert.equal(await pane.locator('.document-body').count(), 0);
    // Tab indents where the caret is, and is let go by Escape, so that the keyboard can leave the field.
    await plain().click();
    // To the first character of the file, which a Mac reaches from Command and others from Control.
    await versioned.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
    await versioned.keyboard.press('Tab');
    await holds('  {"a": 1}\n');
    await versioned.keyboard.press(command('z'));
    await holds('{"a": 1}\n');
    await versioned.keyboard.press(command('a'));
    await versioned.keyboard.press('Tab');
    assert.equal(await plain().evaluate(node => node === document.activeElement), true);
    await versioned.keyboard.press(command('z'));
    await holds('{"a": 1}\n');
    // Escape keeps the Tab for the keyboard for a moment, so that Tab moves the focus out of the field.
    await versioned.keyboard.press('Escape');
    await versioned.keyboard.press('Escape');
    await versioned.keyboard.press('Tab');
    assert.equal(await plain().evaluate(node => node === document.activeElement), false);
    // The search of the editor opens from the keyboard, above the text.
    await plain().focus();
    await versioned.keyboard.press(command('f'));
    await pane.locator('.cm-panels-top input[name=search]').waitFor();
    await versioned.keyboard.press('Escape');
    await write('{"a": 2}\n');
    pending = saving();
    await plain().blur();
    const json = await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['data.json', jsonFile, '{"a": 2}\n']);
    assert.deepEqual(await library('data.json'), [[json, 'resource-' + jsonFile]]);
    // A save the service refuses is reported, and what was typed stays in the field. The next save carries it.
    await write('{"a": 3}\nrefused');
    pending = saving();
    await plain().blur();
    await pending;
    await alert().waitFor();
    assert.match(await alert().innerText(), /Could not save your changes\. They are still in the editor\./);
    assert.equal(await fieldText(), '{"a": 3}\nrefused');
    await write('{"a": 3}\n');
    pending = saving();
    await plain().blur();
    await savedId(pending);
    await alert().waitFor({state: 'hidden'});
    await settled();
    // A version that was replaced elsewhere is not replaced again: the service refuses, what was typed stays, and
    // the latest version can be loaded in its place.
    await write('{"a": 4}\nelsewhere');
    pending = saving();
    await plain().blur();
    await pending;
    await alert().waitFor();
    assert.match(await alert().innerText(), /This item changed somewhere else\. Your edits are still here\./);
    assert.equal(await fieldText(), '{"a": 4}\nelsewhere');
    await panel.getByRole('button', {name: 'Load latest and discard my edits'}).click();
    await alert().waitFor({state: 'hidden'});
    await holds('{"a": 3}\n');
    assert.equal(await fieldText(), '{"a": 3}\n');
    // Closing the file with changes that were not saved asks first.
    await write('{"a": 5}\nrefused');
    pending = saving();
    await panel.getByRole('button', {name: 'Close data.json'}).click();
    await pending;
    await panel.getByText('Save your changes before closing?').waitFor();
    await panel.getByRole('button', {name: 'Discard changes'}).click();
    await panel.getByRole('tab', {name: 'data.json'}).waitFor({state: 'detached'});
    assert.equal(fileVersions.at(-1)[2], '{"a": 3}\n');
    await shelf.getByRole('button', {name: /^README/}).dblclick();
    await holds('read me\n');
    assert.equal(await fieldText(), 'read me\n');
    await write('read me too\n');
    // The save of the page is asked for from the keyboard as well, and is not the save of the browser.
    pending = saving();
    await versioned.keyboard.press(command('s'));
    await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['README', 'file-readme', 'read me too\n']);
    await shelf.getByRole('button', {name: /^win\.txt/}).dblclick();
    await holds('one\ntwo\n');
    assert.equal(await fieldText(), 'one\ntwo\n');
    await write('one\ntwo\nthree\n');
    pending = saving();
    await plain().blur();
    written.windows = await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['win.txt', 'file-crlf', 'one\r\ntwo\r\nthree\r\n']);
    // Text in UTF-16 with a byte order mark, of either endianness, is edited and written back in that encoding and
    // with that byte order mark. A name that says nothing about the file is read by its content.
    await shelf.getByRole('button', {name: /^wide\.txt/}).dblclick();
    await plain().waitFor();
    await holds('hi there\n');
    await write('hi there\nchanged\n');
    pending = saving();
    await plain().blur();
    await savedId(pending);
    await settled();
    assert.deepEqual(fileVersionBodies.at(-1),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi there\nchanged\n', 'utf16le')]));
    await shelf.getByRole('button', {name: /^widebe\.txt/}).dblclick();
    await holds('big endian\n');
    await write('big endian\nchanged\n');
    pending = saving();
    await plain().blur();
    await savedId(pending);
    await settled();
    assert.deepEqual(fileVersionBodies.at(-1), Buffer.concat([Buffer.from([0xfe, 0xff]),
      Buffer.from('big endian\nchanged\n', 'utf16le').swap16()]));
    await shelf.getByRole('button', {name: /^mystery\.dat/}).dblclick();
    await holds('not by its name\n');
    await write('read by its content\n');
    pending = saving();
    await plain().blur();
    await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['mystery.dat', 'file-unknown-text', 'read by its content\n']);
    // A Markdown file's byte order mark and CRLF line ends stay out of its blocks and are written back with its edits.
    await shelf.getByRole('button', {name: /^bom\.md/}).dblclick();
    await pane.locator('.document-body h1').waitFor();
    assert.equal(await pane.locator('.document-body h1').innerText(), 'Heading');
    await pane.locator('.document-body h1').click();
    await field('Markdown content').waitFor();
    await field('Markdown content').fill('# Changed');
    pending = saving();
    await field('Markdown content').blur();
    await savedId(pending);
    await settled();
    assert.deepEqual(fileVersionBodies.at(-1), Buffer.from('\ufeff# Changed\r\n\r\nBody\r\n', 'utf8'));
    // A file that one project holds as a source is written as a new version in that project, so the project reads it.
    await shelf.getByRole('button', {name: /^source\.md/}).dblclick();
    await pane.locator('.document-body h1').waitFor();
    await pane.locator('.document-body h1').click();
    await field('Markdown content').fill('# Source, edited');
    pending = saving();
    await field('Markdown content').blur();
    const source = await savedId(pending);
    await settled();
    assert.deepEqual(fileVersions.at(-1), ['source.md', 'file-source', '# Source, edited']);
    assert.deepEqual(projectSaves, [['name=source.md&replace=file-source', source]]);
    assert.deepEqual(await versioned.evaluate(async () => (await (await fetch('/api/chat/collections/project-1/sources')).json())
      .map(file => [file.id, file.resourceId])), [[source, 'resource-file-source']]);
    console.log('File versions', {markdown: [markdownFile, second, third].map(id => id.slice(0, 8)), json: json.slice(0, 8), saves: fileVersions.length});
  } finally {
    await versioned.close();
  }

  // A file is written from a phone as well: its text is saved as a version of the file.
  const phoneWriting = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, locale: 'en-US'});
  try {
    await phoneWriting.goto(origin + '/#artifacts');
    const shelf = phoneWriting.locator('.artifact-shelf');
    const mobile = phoneWriting.locator('.artifact-panel-mobile.page');
    await shelf.getByRole('button', {name: /^win\.txt/}).dblclick();
    const plain = mobile.locator('.cm-content');
    await plain.waitFor();
    assert.equal((await mobile.getByRole('heading', {level: 2}).innerText()).trim(), 'win.txt');
    await plain.click();
    await phoneWriting.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await phoneWriting.keyboard.insertText('one\ntwo\nthree\nfour\n');
    const pending = phoneWriting.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/chat/files');
    await plain.blur();
    await pending;
    assert.deepEqual(fileVersions.at(-1), ['win.txt', written.windows, 'one\r\ntwo\r\nthree\r\nfour\r\n']);
  } finally {
    await phoneWriting.close();
  }

  const panelChat = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  await installChatPanel(panelChat);
  try {
    await panelChat.goto(origin + '/#chat');
    await panelChat.locator('.ac-conversation').filter({hasText: 'Chat fixture'}).waitFor();
    await panelChat.evaluate(() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', {detail: {kind: 'document', id: 'doc-1'}})));
    const chatPanel = panelChat.locator('aside.artifact-panel');
    await chatPanel.waitFor();
    await panelChat.waitForFunction(() => window.__artifactPanel === true);
    assert.match(await panelChat.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1') ?? ''), /chat:thread-fixture/);
    // Beside a conversation there is no list, so the side panel keeps the add button and the picker it opens.
    await chatPanel.getByRole('button', {name: 'Open an artifact'}).click();
    await chatPanel.locator('.artifact-picker').getByRole('button', {name: /Backlog/}).click();
    await chatPanel.locator('.artifact-picker').waitFor({state: 'detached'});
    assert.deepEqual((await chatPanel.getByRole('tab').allTextContents()).map(text => text.trim()), ['Weekly plan.md', 'Backlog.md']);
    assert.equal(await chatPanel.getByRole('tab', {name: 'Backlog'}).getAttribute('aria-selected'), 'true');
    // The picker opens the chosen artifact in the preview tab, while the tab opened for keeps stays.
    assert.deepEqual((await chatPanel.locator('.artifact-tab.preview [role=tab]').allTextContents()).map(text => text.trim()), ['Backlog.md']);
    // The panel beside a conversation is too narrow for both columns. The button at the end of its tab bar opens the
    // tools as a sheet over the content, and the content holds the document alone.
    const sideButton = chatPanel.locator('.artifact-tabbar').getByRole('button', {name: /tools/});
    assert.equal(await sideButton.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(await chatPanel.locator('.artifact-pane:not([hidden]) aside.artifact-tools').count(), 0);
    assert.equal(await chatPanel.locator('.artifact-pane:not([hidden]) .artifact-content .document-body')
      .evaluate(node => !node.previousElementSibling && !node.parentElement.previousElementSibling), true);
    await sideButton.click();
    // Every artifact that is open has its own sheet, also the one that is not shown.
    const sideSheet = chatPanel.locator('.artifact-pane:not([hidden]) dialog.artifact-tools-sheet');
    await sideSheet.waitFor();
    assert.equal(await sideSheet.getByRole('button', {name: 'Copy internal link'}).count(), 1);
    assert.equal(await sideSheet.getByRole('button', {name: 'Rename'}).count(), 1);
    // The tools in the sheet count the chats that carry the artifact too, once the sheet is shown.
    await sideSheet.getByText('Not used in any chat').waitFor();
    await sideSheet.getByRole('button', {name: 'Close', exact: true}).click();
    await sideSheet.waitFor({state: 'hidden'});
    await chatPanel.getByRole('button', {name: 'Close Backlog'}).click();
    await chatPanel.getByRole('button', {name: 'Close Weekly plan'}).click();
    await chatPanel.waitFor({state: 'detached'});
    await panelChat.waitForFunction(() => window.__artifactPanel === false);
    // A single click on an attachment card opens its artifact in a preview tab.
    await panelChat.evaluate(() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', {detail: {kind: 'document', id: 'doc-2'}})));
    await chatPanel.waitFor();
    await chatPanel.getByRole('tab', {name: 'Backlog.md'}).waitFor();
    assert.deepEqual((await chatPanel.getByRole('tab').allTextContents()).map(text => text.trim()), ['Backlog.md']);
    assert.equal(await chatPanel.locator('.artifact-tab.preview').count(), 1);
    await chatPanel.getByRole('button', {name: 'Close Backlog'}).click();
    await chatPanel.waitFor({state: 'detached'});
  } finally {
    await panelChat.close();
  }

  // On a phone the artifact over a conversation is a sheet, and its tools a sheet over that. A chat that carries the
  // artifact opens once both have gone. The page says it in the words of its language.
  const phoneChat = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, locale: 'zh-CN'});
  try {
    await installChatPanel(phoneChat);
    await phoneChat.goto(origin + '/#chat');
    await phoneChat.locator('.ac-conversation').filter({hasText: 'Chat fixture'}).waitFor();
    await phoneChat.evaluate(() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', {detail: {kind: 'document', id: 'doc-1'}})));
    const overlay = phoneChat.locator('dialog.artifact-panel-mobile');
    await overlay.waitFor();
    await overlay.locator('.artifact-pane:not([hidden]) .document-body h1').waitFor();
    await overlay.getByRole('button', {name: '显示工具'}).click();
    const sheet = phoneChat.locator('.artifact-pane:not([hidden]) dialog.artifact-tools-sheet');
    await sheet.getByRole('button', {name: '2 个对话用过'}).click();
    await sheet.locator('.uses').getByRole('button').nth(1).waitFor();
    const rows = (await sheet.locator('.uses').getByRole('button').allInnerTexts()).map(text => text.trim().split(/\s+/).join(' '));
    assert.equal(rows.length, 2);
    assert.ok(rows[0].startsWith('Quarterly planning '), rows[0]);
    assert.ok(rows[1].startsWith('Old notes 已归档'), rows[1]);
    await sheet.locator('.uses').getByRole('button', {name: /Quarterly planning/}).click();
    await sheet.waitFor({state: 'hidden'});
    await overlay.waitFor({state: 'hidden'});
    await phoneChat.waitForFunction(hash => location.hash === hash, '#chat/' + threadA + '/' + branchA + '/42');
  } finally {
    await phoneChat.close();
  }

  // Ambient gives way to the side panel: a card that arrives with open: true opens it once, the assistant list leaves the
  // layout instead of stacking above the conversation, and polling keeps its cadence. An assistant reply is Markdown from
  // which unsafe markup is removed; an image it names is fetched and opens full size. A message of the user is rendered the
  // same way, and a failure notice, which is the service's own text, stays plain.
  const panelAmbient = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  // The named image is served here, so the check does not depend on the network. It is a 240×160 chart: tall enough to
  // move the conversation it is rendered into.
  const chart = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAPAAAACgCAIAAAC9uXYyAAABc0lEQVR42u3csQmAMBCG0T9i4XguZJWFHM/uXMBSwYT3FhDCx2GRS6uqwCwWR4CgQdAgaBA0ggZBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQYOgETSMZnUE49qP6+tPnH0zoUHQIGgQNIIGQYOgQdAgaBA0ggZBg6BB0AgaBA2CBkEjaBA0CBpi6zu2nTGhETQIGgQNggZBI2gQNAgaBA2CRtAgaBA0CBoEjaBB0CBoEDQIGkGDoEHQIGgQNIIGQYOgQdAIGgQNgob87AV/r+djQoOgQdAIGgQNggZBg6ARNAgaBA2CBkEjaBA0CBoEDXl1Y4XY3DGhQdAgaAQNggZBg6BB0AgaBA2CBkDoInbdpBhbx2a0PjlAEGDoEHQCBoEDYIGQYOgETQIGgQNggZBI2gQNAgaBA2CRtAgaBA0CBoEjaBB0CBoEDQImlm1qnIKmNAgaBA0CBpBg6BB0AgoNAg6BB0CBoEDSCBkGDoEHQIGgEDYIGQYOg4dENMoEWQ+dLr+UAAAAASUVORK5CYII=', 'base64');
  await panelAmbient.route('https://example.com/chart.png', route =>
    route.fulfill({contentType: 'image/png', body: chart}));
  const fetched = [];
  panelAmbient.on('request', request => {
    if (new URL(request.url()).hostname === 'example.com') fetched.push(request.url());
  });
  try {
    await panelAmbient.goto(origin + '/#ambient/a1');
    await panelAmbient.bringToFront();
    await panelAmbient.locator('.assistant-pane').getByRole('heading', {name: 'Ava', exact: true}).waitFor();
    assert.equal(await panelAmbient.locator('.assistant-list').isVisible(), true);
    const ambientPanel = panelAmbient.locator('aside.artifact-panel');
    await ambientPanel.waitFor({timeout: 15000});
    const layout = await panelAmbient.evaluate(() => {
      const view = document.querySelector('[data-view="ambient"]').getBoundingClientRect();
      const pane = document.querySelector('.assistant-pane').getBoundingClientRect();
      const panel = document.querySelector('aside.artifact-panel').getBoundingClientRect();
      return {listHidden: document.querySelector('.assistant-list').hidden, viewTop: view.top, viewHeight: view.height,
        paneTop: pane.top, paneHeight: pane.height, paneRight: pane.right, panelLeft: panel.left};
    });
    assert.equal(layout.listHidden, true);
    assert.ok(Math.abs(layout.paneTop - layout.viewTop) <= 1 && Math.abs(layout.paneHeight - layout.viewHeight) <= 1,
      JSON.stringify(layout));
    assert.ok(Math.abs(layout.paneRight - layout.panelLeft) <= 1, JSON.stringify(layout));
    assert.match(await ambientPanel.getByRole('tab').first().innerText(), /Backlog/);
    assert.match(await panelAmbient.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1') ?? ''), /"ambient:a1"/);
    const bubbles = panelAmbient.locator('.assistant-message');
    assert.equal(await bubbles.count(), 3);
    assert.equal(await bubbles.nth(0).locator('.markdown-text').innerText(), 'Draft the plan');
    assert.equal(await bubbles.nth(0).locator('.markdown-text em').innerText(), 'plan');
    assert.match(await bubbles.nth(2).innerText(), /The task failed: \*retry\* later/);
    assert.equal(await bubbles.nth(2).locator('.markdown-text').count(), 0);
    const reply = bubbles.nth(1).locator('.markdown-text');
    assert.equal(await reply.getByRole('heading', {level: 2}).innerText(), 'Backlog');
    assert.equal(await reply.locator('strong').innerText(), 'plan');
    assert.equal(await reply.getByRole('list').getByRole('listitem').count(), 2);
    assert.deepEqual(await reply.getByRole('table').getByRole('columnheader').allTextContents(), ['a', 'b']);
    assert.equal(await reply.getByRole('link', {name: 'Open', exact: true}).getAttribute('target'), '_blank');
    assert.equal(await reply.getByRole('link', {name: 'Open', exact: true}).getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await reply.getByText('unsafe', {exact: true}).getAttribute('href'), null);
    assert.equal(await reply.locator('script, [onerror], [onclick], [style]').count(), 0);
    assert.equal(await reply.locator('img[alt="chart"]').count(), 1);
    // The image is fetched with the reply. It opens full size and does not name the portal.
    await panelAmbient.waitForFunction(() => {
      const image = document.querySelector('.markdown-text img[alt="chart"]');
      return image?.complete && image.naturalWidth > 0;
    }, null, {timeout: 5000});
    assert.deepEqual(await reply.getByRole('img', {name: 'chart'}).evaluate(image => [image.src, image.naturalWidth, image.referrerPolicy,
      image.parentElement.target, image.parentElement.rel]),
    ['https://example.com/chart.png', 240, 'no-referrer', '_blank', 'noopener noreferrer']);
    assert.deepEqual(fetched, ['https://example.com/chart.png']);
    // A poll reads the conversation again. A reply that did not change keeps the nodes it was rendered into.
    await reply.locator('strong').evaluate(node => { node.dataset.probe = 'kept'; });
    // Responses must not restart polling, and a card that stays in the conversation must not open again.
    const readsAtOpen = ambientReads;
    await panelAmbient.waitForTimeout(5500);
    const gaps = ambientTimes.slice(1).map((time, index) => time - ambientTimes[index]);
    assert.ok(ambientReads - readsAtOpen <= 4 && gaps.every(gap => gap >= 2000),
      JSON.stringify({ambientReads, readsAtOpen, gaps}));
    assert.equal(await reply.locator('strong[data-probe="kept"]').count(), 1);
    // Entering settings or changing assistants removes this panel even though the module stays Ambient.
    await panelAmbient.route('**/api/chat/artifacts/doc-2', route => route.request().method() === 'PATCH'
      ? route.fulfill({status: 422, json: {}}) : route.continue());
    await ambientPanel.locator('.document-body .doc-block').first().click();
    await ambientPanel.locator('.doc-source').fill('Keep this draft');
    await panelAmbient.locator('.assistant-pane a[href="#ambient/a1/settings"]').click();
    await ambientPanel.getByText('Could not save your changes. They are still in the editor.').waitFor();
    await panelAmbient.waitForFunction(() => location.hash === '#ambient/a1');
    await panelAmbient.evaluate(() => { location.hash = '#ambient/a2'; });
    await panelAmbient.waitForFunction(() => location.hash === '#ambient/a1');
    await ambientPanel.getByText('Keep this draft', {exact: true}).waitFor();
    await ambientPanel.getByRole('button', {name: 'Close Backlog'}).click();
    await ambientPanel.getByRole('button', {name: 'Discard changes'}).click();
    await ambientPanel.waitFor({state: 'detached'});
    await panelAmbient.locator('.assistant-list').waitFor();
    await panelAmbient.waitForTimeout(3000);
    assert.equal(await ambientPanel.count(), 0);
  } finally {
    await panelAmbient.close();
  }

  if (chatPanel) {
    const scheduled = await browser.newPage({viewport: {width: 360, height: 760}, locale: 'zh-CN'});
    try {
      const schedule = {unit: 'month', monthMode: 'weekday', ordinal: -1, weekday: 7, interval: 2,
        startDate: '2027-01-01', time: '09:00', timeZone: 'America/Edmonton'};
      const remote = {id: 'shared', owner: 'ambient', assistantId: 'a1', target: {kind: 'ambient', assistantId: 'a1'},
        name: '月报', prompt: '整理报告', enabled: true, schedule, nextRunAt: Date.parse('2027-01-31T16:00:00Z'),
        runs: [{id: 'send', status: 'delivered', detail: '已发送到助理', startedAt: Date.parse('2026-11-29T16:00:00Z')}]};
      const local = {...remote, owner: 'chat', assistantId: undefined, name: '本地月报'};
      const changes = [];
      await scheduled.route('**/api/ambient/assistants', route => route.fulfill({json: {assistants: [{id: 'a1', name: 'Ava'}]}}));
      await scheduled.route('**/api/chat/tasks/all', route => route.fulfill({json: {tasks: [local, remote], events: []}}));
      await scheduled.route('**/api/chat/tasks/preview', route => route.fulfill({json: {occurrences: ['2027-01-31T16:00:00Z']}}));
      await scheduled.route('**/api/chat/tasks/ambient/shared', route => {
        assert.equal(route.request().method(), 'PATCH');
        changes.push(route.request().postDataJSON());
        remote.schedule = changes[0].schedule;
        return route.fulfill({json: remote});
      });
      await scheduled.route('**/__portal/chat.js', route => route.fulfill({contentType: 'text/javascript', body: chatPanel}));
      await scheduled.goto(origin + '/#settings/tasks');
      await scheduled.getByText('月报', {exact: true}).click();
      await scheduled.getByText('已发送到助理', {exact: true}).waitFor();
      await scheduled.getByRole('button', {name: '编辑', exact: true}).click();
      const form = scheduled.locator('.task-panel form');
      assert.equal(await form.getByRole('combobox', {name: '次序'}).inputValue(), '-1');
      const units = form.getByRole('combobox', {name: '重复单位'});
      assert.equal(await units.locator('option').count(), 7);
      await units.selectOption('week');
      const save = form.getByRole('button', {name: '保存', exact: true});
      assert.ok(await save.isDisabled());
      await form.getByRole('checkbox', {name: '星期日'}).check();
      await form.locator('.preview time').waitFor();
      const zone = form.getByRole('combobox', {name: '时区'});
      await zone.fill('Invalid/Zone');
      await form.getByText('请选择有效的时区。').waitFor();
      assert.ok(await zone.evaluate(node => !node.checkValidity()));
      await zone.fill('America/Edmonton');
      await form.locator('.preview time').waitFor();
      assert.ok(await form.evaluate(node => node.scrollWidth <= node.clientWidth));
      await save.click();
      await form.waitFor({state: 'detached'});
      assert.deepEqual(changes[0].target, {kind: 'ambient', assistant_id: 'a1'});
      assert.deepEqual(changes[0].schedule, {unit: 'week', interval: 2, time: '09:00',
        timeZone: 'America/Edmonton', startDate: '2027-01-01', weekdays: [7]});
    } finally {
      await scheduled.close();
    }
  }

  // A scheduled task the model saved is a card in the Ambient conversation: the task, its schedule, where it runs
  // and whether it still runs. The triggers panel names where a task runs, and offers the chats, groups and projects
  // of Chat for a task that runs there; what it sends names the place it chose.
  {
    const schedulePage = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
    const scheduleCard = {id: 'task-1', name: 'Morning brief', task: 'Summarize overnight mail.',
      schedule: {unit: 'day', interval: 1, startDate: '2026-12-01', time: '09:00', timeZone: 'America/Edmonton', weekdays: []},
      target: {module: 'chat', newChat: {title: 'Morning brief', organization: 'project', collectionId: 'project-1'}},
      nextRunAt: '2026-12-12T16:00:00.000Z', enabled: true, action: 'created'};
    const deletedCard = {...scheduleCard, id: 'task-2', name: 'Old report', action: 'deleted', enabled: false, nextRunAt: null,
      target: {module: 'ambient', assistantId: 'a1'}};
    const ruleSaves = [];
    await schedulePage.route('**/api/ambient/assistants/a1/messages', route => route.fulfill({json: {messages: [
      {id: 'u1', role: 'user', createdAt: '2026-12-11T09:00:00Z', text: 'Set up the morning brief'},
      {id: 's1', role: 'assistant', createdAt: '2026-12-11T09:00:01Z', text: '', schedule: scheduleCard},
      {id: 's2', role: 'assistant', createdAt: '2026-12-11T09:00:02Z', text: '', schedule: deletedCard},
      {id: 'd1', role: 'assistant', createdAt: '2026-12-11T09:00:03Z', text: '', delegation:
        {requestId: 'analysis', target: {module: 'chat'}, state: 'completed', instruction: 'Review results', href: '/#chat/abc/def'}},
      {id: 'd2', role: 'assistant', createdAt: '2026-12-11T09:00:04Z', text: '', delegation:
        {requestId: 'work', target: {module: 'code', workspaceId: 'camera'}, state: 'running', href: '#code/mac1/s1'}},
      {id: 'd3', role: 'assistant', createdAt: '2026-12-11T09:00:05Z', text: '', delegation:
        {requestId: 'untrusted', target: {module: 'code'}, state: 'failed', href: 'https://example.invalid'}},
    ]}}));
    // As the service does, a saved rule is listed again with its ID and its next run.
    const savedRules = [];
    await schedulePage.route('**/api/ambient/schedules/all', route => route.fulfill({json: {tasks: savedRules, events: []}}));
    await schedulePage.route('**/api/ambient/schedules/preview', route => route.fulfill({json: {occurrences: [scheduleCard.nextRunAt]}}));
    await schedulePage.route('**/api/ambient/schedules/ambient', route => {
      const body = route.request().postDataJSON();
      ruleSaves.push(body);
      const target = body.target.thread_id ? {kind: 'thread', threadId: body.target.thread_id}
        : {kind: 'new_chat', title: body.target.title, organization: body.target.organization, collectionId: body.target.collection_id};
      const rule = {...body, target, owner: 'ambient', runs: [], id: 'task-' + ruleSaves.length, nextRunAt: Date.parse(scheduleCard.nextRunAt)};
      savedRules.unshift(rule);
      return route.fulfill({status: 201, json: rule});
    });
    // The chats and the collections come from Chat, through the routes the Portal already exposes.
    await schedulePage.route(url => url.pathname === '/api/chat/threads' && url.searchParams.has('limit'), route =>
      route.fulfill({json: new URL(route.request().url()).searchParams.get('offset') === '200'
        ? {items: [{id: 'c1-1111-4111-8111-111111111111', title: 'Release planning', archived: false}], next: null, searchRevision: 2}
        : {items: [{id: 'c2-2222-4222-8222-222222222222', title: 'Old notes', archived: true}], next: 200, searchRevision: 2}}));
    await schedulePage.route('**/api/chat/collections', route => route.fulfill({json: [
      {id: 'project-1', kind: 'project', name: 'Apollo', description: ''},
      {id: 'group-1', kind: 'group', name: 'Misc', description: ''}]}));
    // The title of an existing chat is read when a task names the chat by its ID.
    await schedulePage.route(url => url.pathname === '/api/chat/threads/c1-1111-4111-8111-111111111111', route =>
      route.fulfill({json: {id: 'c1-1111-4111-8111-111111111111', title: 'Release planning'}}));
    try {
      await schedulePage.goto(origin + '/#ambient/a1');
      const cards = schedulePage.locator('.ambient-schedule-card');
      await cards.first().waitFor();
      const jumps = schedulePage.locator('.ambient-handoff a');
      assert.deepEqual(await jumps.evaluateAll(nodes => nodes.map(node => node.getAttribute('href'))), ['#chat/abc/def', '#code/mac1/s1']);
      await schedulePage.locator('.ambient-handoff').getByText('camera', {exact: true}).waitFor();
      assert.equal(await cards.count(), 2);
      // The card names the project the task is filed in, which it reads from Chat.
      await cards.nth(0).getByText('filed in the project “Apollo”').waitFor();
      const created = await cards.nth(0).innerText();
      assert.match(created, /Scheduled task created：Morning brief/);
      assert.match(created, /A new chat “Morning brief” every run, filed in the project “Apollo”/);
      assert.match(created, /Every day · 09:00 · America\/Edmonton/);
      assert.ok(created.includes('Next run · ' + whenIn(Date.parse('2026-12-12T16:00:00Z'), 'America/Edmonton')), created);
      assert.match(created, /Summarize overnight mail\./);
      // A deleted task says it no longer runs, and shows no next run.
      const deleted = await cards.nth(1).innerText();
      assert.match(deleted, /Scheduled task deleted：Old report/);
      assert.match(deleted, /This task no longer runs/);
      assert.doesNotMatch(deleted, /Next run/);
      // A card carries no action of its own: it reports what was saved.
      assert.equal(await cards.nth(0).locator('button, a').count(), 0);

      // Two tasks with the same title and task read apart in the list when they are filed in different projects
      // or groups. One whose project is gone keeps what remains of its ID, so that it stays apart as well.
      const cadence = {...scheduleCard.schedule};
      const filed = (id, organization, collectionId, enabled) => ({id, name: id, prompt: 'Same wording', enabled, schedule: cadence,
        owner: 'ambient', assistantId: 'a1', runs: [], target: {kind: 'new_chat', title: '周报', organization, collectionId},
        nextRunAt: enabled ? Date.parse(scheduleCard.nextRunAt) : null});
      savedRules.push(filed('task-gone', 'project', 'project-9', false), filed('task-misc', 'group', 'group-1', true),
        filed('task-apollo', 'project', 'project-1', true));

      // The triggers panel of this Assistant offers where a new task runs.
      await schedulePage.goto(origin + '/#ambient/a1/settings/triggers');
      await schedulePage.getByText('A new chat “周报” every run, filed in the project “Apollo”').waitFor();
      await schedulePage.getByText('A new chat “周报” every run, filed in the group “Misc”').waitFor();
      await schedulePage.getByText('A new chat “周报” every run, filed in a project that cannot be found · project-9').waitFor();
      assert.equal(await schedulePage.getByText('A new chat “周报” every run, filed in a project', {exact: true}).count(), 0);
      await schedulePage.getByRole('button', {name: 'Add trigger'}).click();
      const form = schedulePage.locator('form.setting-form');
      await form.getByRole('textbox', {name: 'Task', exact: true}).fill('Post the digest');
      const where = form.getByRole('combobox', {name: 'Runs in'});
      await where.selectOption('thread');
      await form.getByRole('combobox', {name: 'Chat', exact: true}).selectOption('c1-1111-4111-8111-111111111111');
      assert.equal(await form.getByRole('combobox', {name: 'Chat', exact: true}).locator('option').count(), 2,
        'an archived chat is not offered');
      await form.getByRole('button', {name: 'Save'}).click();
      await schedulePage.waitForFunction(() => document.querySelectorAll('form.setting-form').length === 0);
      assert.equal(ruleSaves.length, 1);
      assert.equal(ruleSaves[0].assistantId, 'a1');
      assert.deepEqual(ruleSaves[0].target, {kind: 'thread', thread_id: 'c1-1111-4111-8111-111111111111'});
      // The saved task is listed with where it runs, by the title of the chat.
      await schedulePage.getByText('Runs in the chat “Release planning”').waitFor();

      // A new chat for every run names its title and its filing.
      await schedulePage.getByRole('button', {name: 'Add trigger'}).click();
      await form.getByRole('textbox', {name: 'Task', exact: true}).fill('Weekly rollup');
      await where.selectOption('new_chat');
      // The save waits until the place is complete.
      assert.equal(await form.getByRole('button', {name: 'Save'}).isDisabled(), true);
      await form.getByRole('textbox', {name: 'Title of each new chat'}).fill('Rollup');
      await form.getByRole('combobox', {name: 'File in'}).selectOption('project');
      await form.getByRole('combobox', {name: 'Project', exact: true}).selectOption('project-1');
      assert.equal(await form.getByRole('button', {name: 'Save'}).isDisabled(), false);
      await form.getByRole('button', {name: 'Save'}).click();
      await schedulePage.waitForFunction(() => document.querySelectorAll('form.setting-form').length === 0);
      assert.equal(ruleSaves.length, 2);
      assert.deepEqual(ruleSaves[1].target, {kind: 'new_chat', title: 'Rollup', organization: 'project', collection_id: 'project-1'});
      await schedulePage.getByText('A new chat “Rollup” every run, filed in the project “Apollo”').waitFor();
      await schedulePage.getByRole('button', {name: 'Edit', exact: true}).first().click();
      assert.equal(await where.inputValue(), 'new_chat');
      assert.equal(await form.getByRole('textbox', {name: 'Title of each new chat'}).inputValue(), 'Rollup');
      await schedulePage.waitForFunction(() => document.querySelector('form.setting-form option[value="project-1"]')?.selected);
      assert.equal(await form.getByRole('combobox', {name: 'Project', exact: true}).inputValue(), 'project-1');
      await form.getByRole('button', {name: 'Cancel'}).click();

      // Ownership, not the destination, selects the edit and history routes. Both services may use the same ID.
      const remote = {...savedRules[0], owner: 'chat', name: 'Chat report', assistantId: undefined,
        runs: [{id: 'delivery', status: 'delivered', startedAt: Date.parse(scheduleCard.nextRunAt), detail: 'Report delivered'}]};
      savedRules.unshift(remote);
      const changes = [];
      await schedulePage.route('**/api/ambient/schedules/chat/' + remote.id, route => {
        if (route.request().method() === 'PATCH') {
          changes.push(route.request().postDataJSON());
          remote.schedule = changes[0].schedule;
        }
        return route.fulfill({json: remote});
      });
      await schedulePage.reload();
      await schedulePage.getByText('Chat report', {exact: true}).waitFor();
      await schedulePage.getByRole('button', {name: 'Run history'}).first().click();
      await schedulePage.getByText('Report delivered', {exact: true}).waitFor();
      await schedulePage.getByRole('button', {name: 'Edit', exact: true}).first().click();
      await form.getByRole('combobox', {name: 'Repeat unit'}).selectOption('once');
      assert.equal(await form.getByRole('spinbutton', {name: 'Repeat every'}).count(), 0);
      await form.locator('.preview time').waitFor();
      await form.getByRole('button', {name: 'Save'}).click();
      await form.waitFor({state: 'detached'});
      assert.equal(changes[0].schedule.unit, 'once');
      assert.equal(changes[0].target.collection_id, 'project-1');
      await schedulePage.route('**/api/ambient/assistants/a1/delegations', route => route.fulfill({json: {delegations: [
        {requestId: 'd1', state: 'completed', target: {module: 'code'}, href: '#code/mac1/s1'},
        {requestId: 'd2', state: 'completed', target: {module: 'chat'}, href: '/#chat/abc/def'},
      ]}}));
      await schedulePage.goto(origin + '/#ambient/a1/settings/delegations');
      await schedulePage.locator('a[href="#code/mac1/s1"]').waitFor();
      await schedulePage.locator('a[href="#chat/abc/def"]').waitFor();
    } finally {
      await schedulePage.close();
    }
  }

  // In the Ambient composer a pasted internal link leaves the text and waits as an attachment with its name from the
  // library. The message carries it and the conversation shows it as a card. A link to an artifact that no longer exists
  // is marked and keeps the message from being sent until it is removed.
  const pasteAmbient = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    await pasteAmbient.goto(origin + '/#ambient/a1');
    const composer = pasteAmbient.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    await input.waitFor();
    const chips = composer.locator('.ambient-attachments .ambient-attachment');
    const send = composer.getByRole('button', {name: 'Send'});
    const paste = text => input.evaluate((field, value) => {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      field.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true}));
    }, text);
    await input.fill('See ');
    const documentLink = origin + '/#artifacts/document/' + linkedDocument.id;
    await paste(documentLink + ' and tell me.');
    // The name comes from the library a moment later.
    await chips.filter({hasText: 'Roadmap'}).waitFor();
    assert.equal(await input.inputValue(), 'See  and tell me.');
    assert.equal(await chips.count(), 1);
    // The attachment in the composer opens its artifact in the preview tab, which closing leaves empty again.
    await chips.filter({hasText: 'Roadmap'}).locator('.ambient-attachment-open').click();
    const chipPanel = pasteAmbient.locator('aside.artifact-panel');
    await chipPanel.waitFor();
    await chipPanel.getByRole('tab', {name: 'Roadmap.md'}).waitFor();
    assert.deepEqual((await chipPanel.getByRole('tab').allTextContents()).map(text => text.trim()), ['Roadmap.md']);
    assert.equal(await chipPanel.locator('.artifact-tab.preview').count(), 1);
    await chipPanel.getByRole('button', {name: 'Close Roadmap'}).click();
    await chipPanel.waitFor({state: 'detached'});
    // The same link again adds nothing. An address of another site stays in the text.
    await paste(' Again ' + documentLink);
    assert.equal(await chips.count(), 1);
    assert.equal(await input.inputValue(), 'See  and tell me. Again ');
    // An address of another site is not an internal link: that paste is left to the browser.
    assert.equal(await input.evaluate((field, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      const event = new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true});
      field.dispatchEvent(event);
      return event.defaultPrevented;
    }, ' https://example.com/#artifacts/document/' + linkedDocument.id), false);
    assert.equal(await chips.count(), 1);
    // A link to an artifact that no longer exists is marked and keeps the message from being sent until it is removed.
    await paste(' ' + origin + '/#artifacts/document/00000000-0000-4000-8000-000000000000');
    const missing = chips.filter({hasText: 'Artifact unavailable'});
    await missing.waitFor();
    assert.equal(await send.isDisabled(), true);
    await missing.getByRole('button', {name: 'Remove Artifact unavailable'}).click();
    assert.equal(await send.isDisabled(), false);
    const posted = pasteAmbient.waitForRequest(request =>
      request.url().endsWith('/api/ambient/assistants/a1/messages') && request.method() === 'POST');
    await send.click();
    // The text is sent without its surrounding whitespace.
    assert.deepEqual((await posted).postDataJSON(), {text: 'See  and tell me. Again', artifacts: [{kind: 'document', id: linkedDocument.id}]});
    await chips.waitFor({state: 'detached'});
    const own = pasteAmbient.locator('.assistant-message.user-message').last();
    await own.locator('.ambient-artifact').waitFor();
    assert.match(await own.locator('.ambient-artifact').innerText(), /Roadmap/);
    // A message can be the attachment alone.
    await paste(origin + '/#artifacts/file/' + linkedFile);
    await chips.filter({hasText: 'brief.txt'}).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await send.isDisabled(), false);
    const alone = pasteAmbient.waitForRequest(request =>
      request.url().endsWith('/api/ambient/assistants/a1/messages') && request.method() === 'POST');
    await send.click();
    assert.deepEqual((await alone).postDataJSON(), {text: '', artifacts: [{kind: 'file', id: linkedFile}]});
  } finally {
    await pasteAmbient.close();
  }

  // An image that arrives after the conversation was scrolled makes the reply taller. The view, which was at the end
  // of the conversation, stays there instead of hiding what came last. The image sits in the view, so a browser that
  // anchors content above the view cannot account for it.
  const imageAmbient = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  try {
    await imageAmbient.route('https://example.com/chart.png', async route => {
      await delay(1500);
      await route.fulfill({contentType: 'image/png', body: chart});
    });
    // The page's load event would wait for the delayed image, so the check starts with the document.
    await imageAmbient.goto(origin + '/#ambient/a2', {waitUntil: 'domcontentloaded'});
    // An image without its content has no box, so the element is awaited without waiting for it to show.
    await imageAmbient.locator('.markdown-text img[alt="chart"]').waitFor({state: 'attached'});
    const before = await imageAmbient.evaluate(() => {
      const area = document.querySelector('.assistant-scroll');
      return {overflow: area.scrollHeight - area.clientHeight > 100, atEnd: area.scrollHeight - area.scrollTop - area.clientHeight <= 2,
        image: document.querySelector('.markdown-text img').complete};
    });
    assert.deepEqual(before, {overflow: true, atEnd: true, image: false});
    await imageAmbient.waitForFunction(() => {
      const area = document.querySelector('.assistant-scroll');
      const image = document.querySelector('.markdown-text img');
      return image.complete && image.naturalWidth > 0 && area.scrollHeight - area.scrollTop - area.clientHeight <= 2;
    }, null, {timeout: 8000});
    assert.ok(await imageAmbient.evaluate(() => {
      const area = document.querySelector('.assistant-scroll');
      return area.scrollHeight - area.scrollTop > 300;
    }));
  } finally {
    await imageAmbient.close();
  }

  // On a phone the artifact page is the list or one full-screen artifact; its header returns to the list.
  const panelMobile = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, locale: 'en-US'});
  try {
    await panelMobile.goto(origin + '/#artifacts');
    const shelf = panelMobile.locator('.artifact-shelf');
    const tabbar = panelMobile.locator('.tabbar');
    const mobilePanel = panelMobile.locator('.artifact-panel-mobile');
    await shelf.getByRole('button', {name: /Weekly plan/}).waitFor();
    assert.equal(await mobilePanel.isVisible(), false);
    assert.equal(await tabbar.isVisible(), true);
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelMobile.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'artifact-library-mobile.png')});
    }
    await shelf.getByRole('button', {name: /Weekly plan/}).click();
    await mobilePanel.waitFor();
    const box = await mobilePanel.boundingBox();
    assert.ok(box && box.width >= 389 && box.height >= 840, JSON.stringify(box));
    assert.equal(await panelMobile.locator('dialog.artifact-panel-mobile').count(), 0);
    assert.equal(await tabbar.isVisible(), false);
    assert.equal(await shelf.isVisible(), false);
    await mobilePanel.getByRole('heading', {name: 'Weekly plan', level: 2}).waitFor();
    assert.equal(await panelMobile.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1')), null);
    // The document reads as rendered blocks here too, and a tap opens the block it lands on.
    const phoneSource = mobilePanel.getByRole('textbox', {name: 'Markdown content'});
    assert.equal(await phoneSource.count(), 0);
    assert.equal(await mobilePanel.locator('.document-body h1').innerText(), 'Weekly plan');
    if (process.env.ARTIFACT_PANEL_SCREENSHOTS) {
      await panelMobile.screenshot({path: join(process.env.ARTIFACT_PANEL_SCREENSHOTS, 'artifact-panel-mobile.png')});
    }
    await mobilePanel.locator('.document-body h1').tap();
    await phoneSource.waitFor();
    assert.equal(await phoneSource.inputValue(), '# Weekly plan');
    assert.equal(await phoneSource.evaluate(field => field.value.slice(field.selectionStart)), 'Weekly plan');
    // On a phone the tools are a sheet that the button opens, and the sheet closes after a version is chosen.
    const sheet = panelMobile.locator('dialog.artifact-tools-sheet');
    const toolsButton = mobilePanel.getByRole('button', {name: 'Show tools'});
    assert.equal(await mobilePanel.locator('aside.artifact-tools').count(), 0);
    assert.equal(await sheet.isVisible(), false);
    assert.equal(await toolsButton.getAttribute('aria-haspopup'), 'dialog');
    await toolsButton.click();
    await sheet.waitFor();
    assert.equal(await mobilePanel.getByRole('button', {name: 'Hide tools'}).getAttribute('aria-expanded'), 'true');
    assert.equal(await sheet.getByRole('button', {name: 'Copy internal link'}).count(), 1);
    await sheet.getByRole('button', {name: 'Version history'}).click();
    await sheet.locator('.versions').getByRole('button', {name: /Current version/}).click();
    await sheet.waitFor({state: 'hidden'});
    await mobilePanel.getByRole('button', {name: 'Show tools'}).click();
    await sheet.waitFor();
    await sheet.getByRole('button', {name: 'Close', exact: true}).click();
    await sheet.waitFor({state: 'hidden'});
    assert.equal(await mobilePanel.getByRole('button', {name: 'Show tools'}).getAttribute('aria-expanded'), 'false');
    // The button of the tools is in the header, and nothing stands above the document.
    assert.equal(await mobilePanel.locator('.artifact-panel-header .tools-toggle').count(), 1);
    assert.equal(await mobilePanel.locator('.artifact-content .document-body')
      .evaluate(node => !node.previousElementSibling && !node.parentElement.previousElementSibling), true);
    // The name is changed here too. The sheet opens the field, and the header carries the new name. Escape in the
    // field closes the field alone and leaves the sheet open.
    await toolsButton.click();
    await sheet.waitFor();
    await sheet.getByRole('button', {name: 'Rename'}).click();
    const phoneName = sheet.getByRole('textbox', {name: 'Name'});
    await phoneName.fill('Not this name');
    await phoneName.press('Escape');
    await phoneName.waitFor({state: 'detached'});
    assert.equal(await sheet.isVisible(), true);
    await sheet.getByRole('button', {name: 'Rename'}).click();
    // The field shows the name with its extension and selects the name without it, so the typed name keeps the
    // extension, and the header carries the name with it.
    assert.equal(await phoneName.inputValue(), 'Weekly plan.md');
    await phoneName.pressSequentially('Weekly plan of the phone');
    await phoneName.press('Enter');
    await phoneName.waitFor({state: 'detached'});
    assert.equal((await mobilePanel.getByRole('heading', {level: 2}).innerText()).trim(), 'Weekly plan of the phone.md');
    assert.equal(artifactDocuments['doc-1'].title, 'Weekly plan of the phone.md');
    await sheet.getByRole('button', {name: 'Close', exact: true}).click();
    await sheet.waitFor({state: 'hidden'});
    await mobilePanel.getByRole('button', {name: 'Back to Artifacts'}).click();
    // The page keeps its main column in place; back only hides it and shows the list again.
    await mobilePanel.waitFor({state: 'hidden'});
    assert.equal(await tabbar.isVisible(), true);
    assert.equal(await shelf.isVisible(), true);
    // A new document opens the same way, and leaving the page closes whatever is open.
    await shelf.getByRole('button', {name: 'New Markdown document'}).click();
    await mobilePanel.getByRole('heading', {name: 'New Markdown document', level: 2}).waitFor();
    await mobilePanel.getByRole('button', {name: 'Back to Artifacts'}).click();
    await mobilePanel.waitFor({state: 'hidden'});
    await shelf.getByRole('button', {name: /Backlog/}).click();
    await mobilePanel.getByRole('heading', {name: 'Backlog', level: 2}).waitFor();
    assert.equal(await panelMobile.evaluate(() => localStorage.getItem('fairy:artifact-tabs:v1')), null);
    // Upload file is in the list column too, and the uploaded file then takes the whole screen.
    await mobilePanel.getByRole('button', {name: 'Back to Artifacts'}).click();
    await mobilePanel.waitFor({state: 'hidden'});
    await panelMobile.locator('.artifact-shelf input[type=file]').setInputFiles({name: 'phone-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('from the phone\n')});
    await mobilePanel.locator('.file-text').waitFor();
    assert.match(await mobilePanel.locator('.file-text').innerText(), /from the phone/);
    await mobilePanel.getByRole('button', {name: 'Back to Artifacts'}).click();
    await mobilePanel.waitFor({state: 'hidden'});
    await shelf.getByRole('button', {name: /^phone-notes\.txt/}).waitFor();
    await panelMobile.evaluate(() => { location.hash = '#code'; });
    await mobilePanel.waitFor({state: 'detached'});
    assert.equal(await shelf.count(), 0);
    // From the page of the library a chat that carries the artifact opens the conversation, and the sheet goes first.
    await panelMobile.evaluate(() => { location.hash = '#artifacts'; });
    await shelf.getByRole('button', {name: /Weekly plan/}).click();
    await mobilePanel.waitFor();
    await toolsButton.click();
    await sheet.waitFor();
    await sheet.getByRole('button', {name: 'Used in 2 chats'}).click();
    await sheet.locator('.uses').getByRole('button', {name: /Quarterly planning/}).click();
    await sheet.waitFor({state: 'hidden'});
    await panelMobile.waitForFunction(hash => location.hash === hash, '#chat/' + threadA + '/' + branchA + '/42');
    // The conversation takes the page of the artifact.
    await mobilePanel.waitFor({state: 'detached'});
  } finally {
    await panelMobile.close();
  }

  for (const [width, height] of [[320, 700], [1100, 820]]) {
    const preview = await browser.newPage({viewport: {width, height}, locale: 'en-US'});
    try {
      const email = 'work@example.test';
      const account = {id: 'work', label: 'Work', email, pollIntervalMinutes: 5, calendarPollIntervalMinutes: 1, provider: 'outlook', status: 'connected',
        chatPermissions: {mailRead: false, mailDraft: false, mailSend: false, calendarRead: false, calendarWrite: false},
        permissions: {mailRead: true, mailDraft: true, mailSend: false, calendarRead: true, calendarWrite: false},
        sources: [{kind: 'mail', lastSyncAt: '2026-12-04T10:14:00Z'}, {kind: 'calendar', lastSyncAt: '2026-12-04T10:16:00Z'}]};
      const personal = {...account, id: 'personal', label: 'Personal', email: 'personal@example.test', status: 'reauthorize'};
      const patches = [];
      const authorize = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=fixture';
      const gmail = {id: 'gmail-fixture', provider: 'gmail', identityKey: 'google-person', email: 'personal@gmail.example.test', label: 'Gmail fixture',
        status: 'connected', pollIntervalMinutes: 5, chatPermissions: {mailRead: false, mailDraft: false, mailSend: false}, permissions: {mailRead: true, mailDraft: false, mailSend: false},
        sources: [{kind: 'mail', lastSyncAt: '2026-12-04T10:14:00Z'}]};
      const googleChat = {id: 'google-chat-fixture', provider: 'google-chat', identityKey: gmail.identityKey, email: gmail.email, label: 'Chat fixture',
        status: 'connected', pollIntervalMinutes: 5, chatPermissions: {chatRead: false}, permissions: {chatRead: true},
        sources: [{kind: 'chat', lastSyncAt: '2026-12-04T10:16:00Z'}]};
      const gmailOnly = {...gmail, id: 'gmail-only', identityKey: 'gmail-only', email: 'other@gmail.example.test'};
      let accounts = [account, personal, gmail, googleChat, gmailOnly];
      const googleAuth = 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture';
      let googleRequest;
      await preview.route('**/api/connectors/google/connect', route => {
        googleRequest = route.request().postDataJSON();
        return route.fulfill({json: {url: googleAuth}});
      });
      await preview.route('**/api/connectors/google-chat/connect', route => {
        googleRequest = route.request().postDataJSON();
        return route.fulfill({json: {url: googleAuth}});
      });
      await preview.route(googleAuth, route => route.fulfill({body: 'Google authorization fixture'}));
      await preview.route('**/api/connectors/accounts', route => route.fulfill({json: {accounts}}));
      // One change in a queue can be refused by the service while the others are saved.
      let refuseNext = false;
      await preview.route('**/api/connectors/accounts/work', async route => {
        const patch = route.request().postDataJSON();
        patches.push(patch);
        if (refuseNext) {
          refuseNext = false;
          return route.fulfill({status: 503, json: {error: 'The setting is unavailable.'}});
        }
        const {permissions, consumer, ...settings} = patch;
        Object.assign(account, settings);
        Object.assign(consumer === 'chat' ? account.chatPermissions : account.permissions, permissions);
        await route.fulfill({json: {account}});
      });
      await preview.route('**/api/connectors/microsoft/connect', route => route.fulfill({json: {url: authorize}}));
      await preview.route(authorize, route => route.fulfill({body: 'Outlook authorization fixture'}));
      // A phone reaches Connectors through More; a computer has its tab.
      const openConnectors = async () => {
        if (width >= 740) {
          await preview.getByRole('tab', {name: 'Connectors', exact: true}).click();
          return;
        }
        await preview.getByRole('tab', {name: 'More', exact: true}).click();
        await preview.locator('[data-view=more]').getByRole('link', {name: 'Connectors', exact: true}).click();
      };
      await preview.goto(origin + '/#settings');
      assert.equal(await preview.getByRole('link', {name: 'Connectors', exact: true}).count(), 0);
      await openConnectors();
      // More belongs to phones, where it stays selected on the page it opened.
      assert.equal(await preview.getByRole('tab', {name: 'More', exact: true}).count(), width < 740 ? 1 : 0);
      await preview.locator('[data-view=connectors]').waitFor({state: 'visible'});
      if (width < 740) {
        assert.equal(await preview.getByRole('tab', {name: 'More', exact: true}).getAttribute('aria-selected'), 'true');
      }
      const card = preview.getByRole('link', {name: 'Microsoft ' + email});
      await preview.getByRole('link', {name: 'Microsoft ' + personal.email}).waitFor();
      await card.waitFor();
      assert.equal(await card.evaluate(link => link.parentElement.classList.contains('card-grid')), true);
      const add = preview.getByRole('link', {name: 'Add connector', exact: true});
      const addBox = await add.boundingBox();
      assert.ok(addBox.x + addBox.width <= width);
      assert.ok(addBox.x > width - 65);
      assert.equal(await preview.getByRole('tablist').evaluate(list =>
        [...list.querySelectorAll('.tab span')].filter(label => label.getClientRects().length).every(label => {
          const range = document.createRange();
          range.selectNodeContents(label);
          const tab = label.parentElement.getBoundingClientRect();
          return [...range.getClientRects()].every(line => line.left >= tab.left && line.right <= tab.right);
        })), true);
      if (process.env.CONNECTOR_SCREENSHOTS) {
        await preview.screenshot({path: join(process.env.CONNECTOR_SCREENSHOTS, 'connectors-' + width + '.png')});
      }
      await card.click();
      await preview.getByRole('heading', {name: email}).waitFor();
      assert.equal(await preview.getByRole('heading', {name: personal.email}).count(), 0);
      await preview.getByRole('link', {name: 'Outlook Authorized'}).click();
      await preview.locator('.account-panel').getByText(email, {exact: true}).waitFor();
      const hit = await preview.locator('.permission-table input').first().evaluate(box => box.labels[0].getBoundingClientRect().toJSON());
      assert.ok(hit.width >= 44 && hit.height >= 44);
      const name = preview.getByRole('textbox', {name: 'Account name'});
      await name.fill('Work inbox');
      await name.press('Tab');
      const interval = preview.getByRole('spinbutton', {name: 'Email poll interval (minutes)'});
      const calendar = preview.getByRole('spinbutton', {name: 'Calendar poll interval (minutes)'});
      assert.equal(await interval.inputValue(), '5');
      assert.equal(await calendar.inputValue(), '1');
      await interval.fill('15');
      await interval.press('Tab');
      const operationTable = preview.getByRole('table', {name: 'Allowed Operations'});
      assert.deepEqual(await operationTable.getByRole('columnheader').allTextContents(), ['Allowed Operations', 'Chat', 'Ambient']);
      // Sending is one permission for both, so the table says what the Ambient one means. The old wording, which
      // called it an automatic reply, is gone.
      assert.match(await preview.locator('.permission-note').innerText(),
        /new message, a reply, a reply to all, a forward and an existing draft, as it does for Chat/);
      assert.doesNotMatch(await preview.locator('.account-panel').innerText(), /automatic repl/i);
      assert.equal(await operationTable.getByRole('checkbox', {name: 'Ambient · Read email'}).isChecked(), true);
      assert.equal(await operationTable.getByRole('checkbox', {name: 'Chat · Read email'}).isChecked(), false);
      await operationTable.getByRole('checkbox', {name: 'Chat · Read email'}).check();
      await operationTable.getByRole('checkbox', {name: 'Ambient · Send email'}).check();
      assert.equal(await operationTable.getByRole('checkbox', {name: 'Chat · Send email'}).isChecked(), false);
      await preview.waitForFunction(() => !document.querySelector('.account-panel [role="status"]'));
      assert.deepEqual(patches, [{label: 'Work inbox'}, {pollIntervalMinutes: 15}, {consumer: 'chat', permissions: {mailRead: true}}, {consumer: 'ambient', permissions: {mailSend: true}}]);
      assert.equal(await preview.getByRole('checkbox').count(), 10);
      assert.equal(await preview.getByRole('button', {name: 'Save', exact: true}).count(), 0);
      assert.equal(await preview.getByRole('button', {name: 'Reconnect'}).count(), 0);
      assert.equal(await preview.getByRole('button', {name: 'Disconnect'}).count(), 1);
      assert.equal(await preview.locator('.sync-time time').count(), 2);
      assert.equal(await preview.locator('.sync-time').first().evaluate(el => getComputedStyle(el).textAlign), 'end');
      assert.equal(await preview.locator('[data-view="connectors"]').evaluate(view => view.scrollWidth - view.clientWidth), 0);
      // A change that is refused is reported for its own setting, and its control returns to what is saved. The
      // report stays while a change to another setting is saved beside it, until it is saved again or set aside.
      const ambientRead = operationTable.getByRole('checkbox', {name: 'Ambient · Read email'});
      const sent = async count => {
        for (let tries = 0; tries < 100 && patches.length < count; tries++) await delay(50);
        assert.equal(patches.length, count);
        await preview.waitForFunction(() => !document.querySelector('.account-panel [role="status"]'));
      };
      const alerts = preview.locator('.account-panel [role="alert"]');
      refuseNext = true;
      await ambientRead.uncheck();
      await operationTable.getByRole('checkbox', {name: 'Ambient · Create email drafts'}).uncheck();
      await sent(6);
      assert.equal(await ambientRead.isChecked(), true, 'the refused change returns to the saved value');
      assert.equal(await operationTable.getByRole('checkbox', {name: 'Ambient · Create email drafts'}).isChecked(), false);
      await alerts.getByText(/“Ambient · Read email” was not saved and keeps its previous value/).waitFor();
      assert.equal(await alerts.count(), 1, 'the report of the refused change outlives the change saved after it');
      assert.equal(await operationTable.getByText('Not saved', {exact: true}).count(), 1);
      // Asking again saves the change as it was asked for, and that ends the report.
      await alerts.getByRole('button', {name: 'Retry', exact: true}).click();
      await sent(7);
      assert.equal(await alerts.count(), 0);
      assert.equal(await ambientRead.isChecked(), false);
      assert.equal(await operationTable.getByText('Not saved', {exact: true}).count(), 0);
      // A report that is set aside ends as well, and leaves the saved value in place.
      refuseNext = true;
      await operationTable.getByRole('checkbox', {name: 'Chat · Read email'}).uncheck();
      await sent(8);
      await alerts.getByText(/“Chat · Read email” was not saved and keeps its previous value/).waitFor();
      await alerts.getByRole('button', {name: 'Dismiss', exact: true}).click();
      await alerts.first().waitFor({state: 'hidden'});
      assert.equal(await operationTable.getByRole('checkbox', {name: 'Chat · Read email'}).isChecked(), true);
      // Calendar failures must not roll back mail, or disappear when another interval is saved.
      refuseNext = true;
      await calendar.fill('9');
      await calendar.press('Tab');
      await interval.fill('2');
      await interval.press('Tab');
      await sent(10);
      assert.equal(await calendar.inputValue(), '1');
      assert.equal(await interval.inputValue(), '2');
      await alerts.getByText(/“Calendar poll interval \(minutes\)” was not saved/).waitFor();
      await alerts.getByRole('button', {name: 'Retry'}).click();
      await sent(11);
      assert.equal(await calendar.inputValue(), '9');
      assert.deepEqual(patches.slice(-3), [{calendarPollIntervalMinutes: 9}, {pollIntervalMinutes: 2}, {calendarPollIntervalMinutes: 9}]);
      if (process.env.CONNECTOR_SCREENSHOTS) {
        await preview.screenshot({path: join(process.env.CONNECTOR_SCREENSHOTS, 'outlook-account-' + width + '.png')});
      }
      const backToConnectors = preview.getByRole('link', {name: 'Back to Connectors'});
      await preview.getByRole('link', {name: 'Back to account', exact: true}).click();
      await backToConnectors.click();
      await preview.waitForURL('**/#connectors');
      await preview.getByRole('link', {name: 'Microsoft ' + personal.email}).click();
      await preview.getByRole('link', {name: 'Outlook Reconnect'}).click();
      await preview.getByRole('button', {name: 'Reconnect'}).waitFor();
      await preview.getByRole('link', {name: 'Back to account', exact: true}).click();
      await backToConnectors.click();
      await preview.waitForURL('**/#connectors');
      await add.click();
      const catalog = preview.getByRole('region', {name: 'Supported connectors'});
      await catalog.waitFor();
      assert.deepEqual((await catalog.getByRole('link').allTextContents()).map(text => text.trim()), ['Microsoft', 'Google']);
      await catalog.getByRole('link', {name: 'Google', exact: true}).click();
      await preview.getByRole('button', {name: 'Connect new account'}).waitFor();
      const googleAccount = preview.getByRole('link', {name: gmail.email + ' ' + gmail.label, exact: true});
      assert.equal(await googleAccount.count(), 1);
      await googleAccount.click();
      await preview.getByRole('link', {name: 'Google Chat Authorized', exact: true}).waitFor();
      assert.equal(await preview.getByRole('region', {name: 'Services'}).getByRole('link').count(), 2);
      if (process.env.CONNECTOR_SCREENSHOTS) {
        await preview.screenshot({path: join(process.env.CONNECTOR_SCREENSHOTS, 'google-services-' + width + '.png')});
      }
      for (const [fixture, service, permissions] of [
        [gmail, 'Gmail', ['Read email', 'Create email drafts', 'Send email']],
        [googleChat, 'Google Chat', ['Read chat messages']],
      ]) {
        await preview.getByRole('link', {name: service + ' Authorized', exact: true}).click();
        await preview.getByRole('heading', {name: service, exact: true}).waitFor();
        assert.equal(await preview.getByRole('checkbox').count(), permissions.length * 2);
        assert.equal(await preview.getByRole('spinbutton').count(), 1);
        assert.equal(await preview.getByRole('spinbutton', {name: 'Poll interval (minutes)', exact: true}).inputValue(), '5');
        for (const permission of permissions) await preview.getByRole('checkbox', {name: 'Chat · ' + permission, exact: true}).waitFor();
        assert.equal(await preview.locator('.sync-time time').count(), 1);
        assert.equal(await preview.locator('[data-view="connectors"]').evaluate(view => view.scrollWidth - view.clientWidth), 0);
        if (process.env.CONNECTOR_SCREENSHOTS) {
          await preview.screenshot({path: join(process.env.CONNECTOR_SCREENSHOTS, fixture.provider + '-account-' + width + '.png')});
        }
        await preview.getByRole('link', {name: 'Back to account', exact: true}).click();
      }
      await backToConnectors.click();
      await preview.getByRole('link', {name: 'Google ' + gmailOnly.email}).click();
      await preview.getByRole('button', {name: 'Google Chat Authorize this service'}).click();
      await preview.waitForURL(googleAuth);
      assert.deepEqual(googleRequest, {anchorId: gmailOnly.id});
      await preview.goto(origin + '/#connectors/google');
      await preview.getByRole('button', {name: 'Connect new account'}).click();
      await preview.waitForURL(googleAuth);
      assert.deepEqual(googleRequest, {});
      await preview.goto(origin + '/#connectors/add');
      await catalog.getByRole('link', {name: 'Microsoft'}).click();
      const bind = preview.getByRole('button', {name: 'Connect new account'});
      await bind.waitFor();
      const row = preview.getByRole('link', {name: email + ' Work inbox'});
      const bindBox = await bind.boundingBox();
      const accountsBox = await row.boundingBox();
      assert.ok(bindBox.y + bindBox.height <= accountsBox.y);
      assert.equal(await preview.getByRole('button', {name: 'Disconnect'}).count(), 0);
      assert.equal(await preview.getByRole('link', {name: 'Back to supported connectors'}).getAttribute('href'), '#connectors/add');
      assert.equal(await preview.locator('[data-view="connectors"]').evaluate(view => view.scrollWidth - view.clientWidth), 0);
      if (process.env.CONNECTOR_SCREENSHOTS) {
        await preview.screenshot({path: join(process.env.CONNECTOR_SCREENSHOTS, 'outlook-' + width + '.png')});
      }
      const backToCatalog = preview.getByRole('link', {name: 'Back to supported connectors'});
      await backToCatalog.click();
      await catalog.getByRole('link', {name: 'Microsoft'}).click();
      await bind.click();
      await preview.waitForURL(authorize, {timeout: 8000});
      await preview.goto(origin + '/?connector=error#connectors/microsoft');
      await preview.getByRole('alert').getByText('Could not connect the account.').waitFor();
      assert.equal(new URL(preview.url()).hash, '#connectors/microsoft');
      assert.equal(new URL(preview.url()).search, '');
      accounts = [];
      await preview.goto(origin + '/#code');
      await openConnectors();
      await preview.getByText('No connectors connected.').waitFor();
      console.log('Connectors', width, {catalog: 2, topAction: true, overflow: 0});
    } finally {
      await preview.close();
    }
  }

  await openFromMore(page, 'Settings');
  await page.getByRole('link', {name: 'General', exact: true}).click();
  const language = page.getByRole('combobox');
  assert.equal(await language.inputValue(), 'system');
  await language.selectOption('zh-CN');
  await page.locator('html[lang="zh-CN"]').waitFor();
  await page.getByRole('heading', {name: '设置 · 通用', exact: true}).waitFor();
  await page.locator('.ac-layout[lang="zh-CN"]').waitFor({state: 'attached'});
  await page.reload();
  assert.equal(await language.inputValue(), 'zh-CN');
  await page.getByRole('heading', {name: '设置 · 通用', exact: true}).waitFor();
  await language.selectOption('en');
  await page.locator('html[lang="en"]').waitFor();
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  await page.getByRole('tab', {name: 'Chat', exact: true}).click();
  await page.locator('.ac-layout[lang="en"]').waitFor();

  await openFromMore(page, 'Settings');
  await page.getByRole('link', {name: 'Memory', exact: true}).click();
  await page.getByText('Main entry', {exact: true}).waitFor();
  const memoryPreferences = page.getByRole('region', {name: 'Memory preferences', exact: true});
  await memoryPreferences.getByRole('textbox').fill('Keep decisions');
  await memoryPreferences.getByRole('button', {name: 'Save preferences'}).click();
  await memoryPreferences.getByText('Saved', {exact: true}).waitFor();
  assert.deepEqual(memoryRequests.filter(([, path]) => path.endsWith('/preferences')), [
    ['GET', '/api/chat/memory/preferences'], ['PUT', '/api/chat/memory/preferences'],
  ]);
  await page.getByText('A remembered preference').click();
  assert.equal(await page.locator('.memory-panel a').count(), 0);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Delete', exact: true}).click();
  await page.getByText('No memories found.').waitFor();
  await page.getByRole('button', {name: 'Update memory preferences'}).click();
  assert.ok(await memoryPreferences.getByRole('textbox').evaluate(node => node === document.activeElement));
  assert.equal(await memoryPreferences.getByRole('textbox').inputValue(), 'Keep decisions');
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  await page.getByRole('tab', {name: 'Chat', exact: true}).click();
  await page.locator('.ac-layout[lang="en"]').waitFor();
  await page.evaluate(() => { location.hash = '#settings/memory/preferences'; });
  await memoryPreferences.getByRole('textbox').waitFor();
  assert.ok(await memoryPreferences.getByRole('textbox').evaluate(node => node === document.activeElement));
  assert.deepEqual(memoryRequests.filter(([method]) => method === 'PUT'), [['PUT', '/api/chat/memory/preferences']]);
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  const settingsNavigation = page.getByRole('navigation', {name: 'Settings sections'});
  await settingsNavigation.getByRole('region', {name: 'Chat', exact: true})
    .getByRole('link', {name: 'Chat organizer', exact: true}).click();
  await page.getByRole('heading', {name: 'Settings · Chat organizer', exact: true}).waitFor();
  assert.equal(await page.getByRole('heading', {name: 'Model access'}).count(), 0);
  assert.deepEqual(modelRequests, []);
  if (chatPanel) {
    await page.getByRole('button', {name: 'Chat organizer', exact: true}).click();
    const modelSaved = page.waitForResponse(response =>
      response.url().endsWith('/api/chat/model-settings') && response.request().method() === 'PATCH');
    await page.getByRole('option', {name: 'DeepSeek Pro', exact: true}).click();
    assert.equal((await modelSaved).status(), 200);
    assert.equal(organizerSettings.organizerModel, 'pro');
  } else {
    await page.getByText('Organizer panel fixture', {exact: true}).waitFor();
    await page.getByRole('button', {name: 'Save fixture organizer model'}).click();
    await page.getByText('Organizer model fixture saved', {exact: true}).waitFor();
    assert.equal(organizerSettings.organizerModel, 'pro');
    assert.deepEqual(modelRequests, []);
  }
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  await settingsNavigation.getByRole('region', {name: 'Platform', exact: true})
    .getByRole('link', {name: 'Model', exact: true}).click();
  await page.getByRole('heading', {name: 'Settings · Model', exact: true}).waitFor();
  assert.equal(await page.getByRole('button', {name: 'Chat organizer', exact: true}).count(), 0);
  if (modelPanel) {
    await page.addInitScript(() => {
      let changes = 0;
      window.addEventListener('fairy:models-changed', () => {
        document.documentElement.dataset.modelChanges = String(++changes);
      });
    });
    await page.reload();
    const chatFlash = page.getByRole('checkbox', {name: 'Use DeepSeek Flash in Chat'});
    await chatFlash.waitFor();
    await page.getByRole('rowheader').filter({hasText: 'old-vision'}).getByText('Unavailable', {exact: true}).waitFor();
    assert.equal(await page.getByRole('checkbox', {name: 'Use old-vision in Chat'}).isDisabled(), true);
    assert.equal(await page.getByRole('button', {name: 'Ambient default', exact: true}).innerText(), 'old-vision (unavailable)');
    const oldAmbientVision = page.getByRole('checkbox', {name: 'Use old-vision in Ambient'});
    assert.equal(await oldAmbientVision.isChecked(), true);
    await oldAmbientVision.click();
    await oldAmbientVision.waitFor({state: 'detached'});
    assert.equal(await page.getByRole('button', {name: 'Ambient default', exact: true}).isDisabled(), true);
    assert.equal(await chatFlash.isChecked(), true);
    await chatFlash.uncheck();
    assert.equal(await page.getByRole('checkbox', {name: 'Use DeepSeek Pro in Chat'}).isDisabled(), true);
    assert.equal(await page.getByRole('button', {name: 'Chat default', exact: true}).innerText(), 'DeepSeek Pro');
    await page.getByRole('checkbox', {name: 'Use DeepSeek Flash in Ambient'}).check();
    await page.getByRole('checkbox', {name: 'Use Example Vision in Ambient'}).check();
    await page.getByRole('button', {name: 'Ambient default', exact: true}).click();
    await page.getByRole('option', {name: /Example Vision/}).click();
    assert.equal(await page.getByRole('checkbox', {name: 'Use DeepSeek Flash in Memory'}).isChecked(), true);
    assert.ok(await page.getByRole('checkbox', {name: 'Use Example Vision in Memory'}).isDisabled());
    await page.getByRole('checkbox', {name: 'Use DeepSeek Pro in Memory'}).check();
    await page.getByRole('button', {name: 'Memory default', exact: true}).click();
    await page.getByRole('option', {name: /DeepSeek Pro/}).click();
    const accessSaved = page.waitForResponse(response =>
      response.url().endsWith('/api/platform/models') && response.request().method() === 'PATCH');
    await page.getByRole('button', {name: 'Save model access', exact: true}).click();
    assert.equal((await accessSaved).status(), 200);
    await page.getByRole('status').filter({hasText: 'Model access saved.'}).waitFor();
    assert.equal(await page.locator('html').getAttribute('data-model-changes'), '1');
    // A selection that the service saved but could not publish is not in effect. The page says so, and asking
    // again publishes it without a change to the selection.
    modelSettings.applied = false;
    await page.reload();
    await chatFlash.waitFor();
    const notApplied = page.getByRole('alert').filter({hasText: 'The saved model access is not in effect yet. The service keeps trying to publish it.'});
    await notApplied.waitFor();
    const published = page.waitForResponse(response =>
      response.url().endsWith('/api/platform/models') && response.request().method() === 'PATCH');
    await notApplied.getByRole('button', {name: 'Retry', exact: true}).click();
    assert.equal((await published).status(), 200);
    assert.deepEqual(settingsChanges.at(-1), {retryPublish: true});
    await notApplied.waitFor({state: 'hidden'});
    assert.equal(await page.getByRole('button', {name: 'Save model access', exact: true}).isDisabled(), true);
    await page.reload();
    await chatFlash.waitFor();
    assert.equal(await chatFlash.isChecked(), false);

    assert.equal(await page.getByRole('checkbox', {name: 'Use Example Vision in Ambient'}).isChecked(), true);
    assert.equal(await page.getByRole('button', {name: 'Ambient default', exact: true}).innerText(), 'Example Vision');
    assert.equal(await page.getByRole('checkbox', {name: 'Use DeepSeek Flash in Memory'}).isChecked(), true);
    assert.equal(await page.getByRole('checkbox', {name: 'Use DeepSeek Pro in Memory'}).isChecked(), true);
    assert.equal(await page.getByRole('button', {name: 'Memory default', exact: true}).innerText(), 'DeepSeek Pro');
    assert.deepEqual(modelSettings.assignments, {
      chat: {models: ['pro'], defaultModel: 'pro'},
      ambient: {models: ['flash', 'other:vision'], defaultModel: 'other:vision'},
      memory: {models: ['flash', 'pro'], defaultModel: 'pro'},
    });
    assert.deepEqual(modelSettings.searchProviders, searchProviders);
  } else {
    await page.getByText('Model panel fixture', {exact: true}).waitFor();
    assert.deepEqual(modelRequests, [['GET', '/panel.js'], ['GET', '/v1/settings']]);
    const assignments = {
      chat: {models: ['flash', 'pro'], defaultModel: 'flash'},
      ambient: {models: ['old-vision'], defaultModel: 'old-vision'},
      memory: {models: ['flash'], defaultModel: 'flash'},
    };
    assert.deepEqual(modelSettings.assignments, assignments);
    assert.deepEqual(modelSettings.searchProviders, searchProviders);
    await page.getByRole('button', {name: 'Save fixture model access'}).click();
    await page.getByText('Model access fixture saved', {exact: true}).waitFor();
    assert.deepEqual(modelRequests.at(-1), ['PATCH', '/v1/settings']);
    assert.deepEqual(settingsChanges.at(-1), {assignments, assignmentRevision: 'initial', searchProviders: {order: searchProviders.order}});
    assert.deepEqual(modelSettings.assignments, assignments);
    assert.deepEqual(modelSettings.searchProviders, searchProviders);
  }
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  await page.getByRole('link', {name: /^Personalization/}).click();
  const simple = page.getByLabel('Visualization', {exact: true});
  const tone = page.getByLabel('Base style and tone', {exact: true});
  await simple.waitFor();
  assert.equal(new URL(page.url()).hash, '#settings/personalization');
  assert.equal(await page.locator('.preferences button[aria-haspopup="listbox"]').count(), 6);
  for (const [control, option] of [[simple, 'Simple'], [tone, 'Candid']]) {
    const saved = page.waitForResponse(response =>
      response.url().endsWith('/personalization') && response.request().method() === 'PATCH');
    await control.click();
    await page.getByRole('option', {name: option, exact: true}).click();
    assert.equal((await saved).status(), 200);
  }
  await page.clock.install();
  const instructions = page.getByRole('textbox', {name: 'Custom Instructions'});
  await instructions.fill('Answer');
  await page.clock.runFor(250);
  const instructionText = 'Answer in Mandarin.\nUse short examples.';
  await instructions.fill(instructionText);
  await page.clock.runFor(450);
  assert.deepEqual(instructionsWrites, []);
  const savedInstructions = page.waitForResponse(response =>
    response.url().endsWith('/personalization') && response.request().method() === 'PATCH');
  await page.clock.runFor(100);
  assert.equal((await savedInstructions).status(), 200);
  const savedStatus = page.getByRole('status').getByText('Saved', {exact: true});
  await savedStatus.waitFor();
  const statusBox = await savedStatus.boundingBox();
  const editorBox = await instructions.boundingBox();
  assert.ok(statusBox.y + statusBox.height <= editorBox.y);
  assert.ok(Math.abs(statusBox.x + statusBox.width - editorBox.x - editorBox.width) <= 1);
  assert.equal(await page.getByText('Applies to new replies.', {exact: true}).count(), 0);
  assert.deepEqual(instructionsWrites, [instructionText]);
  await page.reload();
  await simple.waitFor();
  assert.equal(await simple.innerText(), 'Simple');
  assert.equal(await tone.innerText(), 'Candid');
  assert.equal(await instructions.inputValue(), instructionText);
  for (const [width, height, colorScheme] of [[390, 844, 'dark'], [1100, 820, 'light']]) {
    const preview = await browser.newPage({viewport: {width, height}, locale: 'en-US', colorScheme});
    try {
      await installChatPanel(preview);
      if (modelPanel) {
        await preview.goto(origin + '/#settings/model');
        const modelAccess = preview.getByRole('table', {name: 'Available models', exact: true});
        await modelAccess.waitFor();
        const accessMetrics = await modelAccess.evaluate(table => ({
          width: table.getBoundingClientRect().width,
          overflow: table.scrollWidth - table.clientWidth,
          models: table.querySelectorAll('tbody tr').length,
          checkboxes: table.querySelectorAll('input[type=checkbox]').length,
        }));
        assert.equal(accessMetrics.overflow, 0);
        assert.equal(accessMetrics.models, 3);
        assert.equal(accessMetrics.checkboxes, 9);
        assert.ok(accessMetrics.width <= width);
        if (process.env.PERSONALIZATION_SCREENSHOTS) {
          await preview.screenshot({path: join(process.env.PERSONALIZATION_SCREENSHOTS, 'model-settings-' + width + '.png')});
        }
        console.log('Model settings', width, colorScheme, accessMetrics);
      }
      if (chatPanel) {
        await preview.goto(origin + '/#settings/chat-organizer');
        await preview.getByRole('button', {name: 'Chat organizer', exact: true}).click();
        const modelMenu = preview.getByRole('listbox', {name: 'Chat organizer', exact: true});
        assert.equal(await modelMenu.getByRole('option', {selected: true}).innerText(), 'DeepSeek Pro');
        const modelMenuBox = await modelMenu.boundingBox();
        assert.ok(modelMenuBox.x >= 0 && modelMenuBox.x + modelMenuBox.width <= width);
        assert.ok(modelMenuBox.y >= 0 && modelMenuBox.y + modelMenuBox.height <= height);
        if (process.env.PERSONALIZATION_SCREENSHOTS) {
          await preview.screenshot({path: join(process.env.PERSONALIZATION_SCREENSHOTS, 'organizer-model-' + width + '.png')});
        }
        await preview.keyboard.press('Escape');
      }
      await preview.goto(origin + '/#settings/personalization');
      const custom = preview.getByRole('textbox', {name: 'Custom Instructions'});
      await custom.scrollIntoViewIfNeeded();
      assert.equal(await custom.inputValue(), instructionText);
      await preview.getByRole('button', {name: 'Base style and tone', exact: true}).click();
      const menu = preview.getByRole('listbox', {name: 'Base style and tone', exact: true});
      assert.equal(await menu.getByRole('option', {selected: true}).innerText(), 'Candid');
      const menuBox = await menu.boundingBox();
      assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= width);
      assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= height);
      assert.equal(await menu.evaluate(list => getComputedStyle(list.closest('.suu-dropdown__menu')).backgroundColor),
        colorScheme === 'dark' ? 'rgb(33, 33, 33)' : 'rgb(255, 255, 255)');
      assert.equal(await menu.getByRole('option', {selected: true}).evaluate(option => getComputedStyle(option).color),
        colorScheme === 'dark' ? 'rgb(237, 237, 237)' : 'rgb(13, 13, 13)');
      await preview.keyboard.press('Escape');
      assert.equal(await menu.count(), 0);
      const metrics = await preview.locator('[data-view="settings"]').evaluate(view => ({
        content: view.scrollWidth, viewport: view.clientWidth, controls: view.querySelectorAll('button[aria-haspopup="listbox"]').length,
        navHidden: document.querySelector('.tabbar').hidden,
      }));
      assert.equal(metrics.content, metrics.viewport);
      assert.equal(metrics.controls, 6);
      assert.equal(metrics.navHidden, width < 800);
      if (process.env.PERSONALIZATION_SCREENSHOTS) {
        await preview.screenshot({path: join(process.env.PERSONALIZATION_SCREENSHOTS, 'personalization-' + width + '.png')});
      }
      console.log('Personalization', width, colorScheme, metrics);
    } finally {
      await preview.close();
    }
  }
  await instructions.fill('');
  const clearedInstructions = page.waitForResponse(response =>
    response.url().endsWith('/personalization') && response.request().method() === 'PATCH');
  await page.getByRole('link', {name: 'Back to Settings', exact: true}).click();
  await page.getByRole('tab', {name: 'Chat', exact: true}).click();
  assert.equal((await clearedInstructions).status(), 200);
  assert.deepEqual(instructionsWrites, [instructionText, '']);

  const response = await fetch(origin + '/api/chat/events', {signal: AbortSignal.timeout(5000)});
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let first = '';
  while (!first.endsWith('\n\n')) {
    const {done, value} = await reader.read();
    assert.equal(done, false);
    first += value;
  }
  assert.equal(first, 'data: first\n\n');
  stream.end('data: second\n\n');
  let rest = '';
  for (let chunk; !(chunk = await reader.read()).done;) rest += chunk.value;
  assert.equal(rest, 'data: second\n\n');

  const foreign = await browser.newPage();
  await foreign.goto(chat);
  const memoryCount = memoryRequests.length;
  for (const path of ['/api/shared/memory/memories', '/api/chat/memory']) {
    await foreign.evaluate(async target => {
      await fetch(target, {mode: 'no-cors'});
      await fetch(target + '/m1/disable', {method: 'POST', mode: 'no-cors'});
    }, origin + path);
  }
  assert.equal(memoryRequests.length, memoryCount);
  assert.deepEqual(await (await fetch(origin + '/api/devices')).json(), []);
  assert.equal((await fetch(origin + '/devices/mac1/')).status, 404);
  for (const path of ['/api/missing', '/api/shared/memory/v1/retrieve']) {
    const unknown = await fetch(origin + path, {headers: {accept: 'text/html'}});
    assert.equal(unknown.status, 404);
    assert.match(unknown.headers.get('content-type'), /application\/json/);
  }
  assert.equal((await fetch(origin.replace('127.0.0.1', 'localhost') + '/__portal/chat.js')).status, 404);

  await page.route('**/__portal/chat.js', route => route.fulfill({status: 404}));
  await page.reload();
  await page.locator('[data-mount-status] [role="status"]').filter({hasText: /refresh/i}).waitFor();
  // A document is asked for by its ID and a file by the resource of it. Read-only multi-project files also have a resource.
  for (const asked of ['document doc-1', 'document doc-2', 'file ' + markdownFile, 'file file-wide', 'file ' + notesFile]) assert.ok(useRequests.includes(asked), asked);
  assert.equal(useRequests.includes('file txt'), false);
  assert.deepEqual(errors, []);
  console.log('PASS: local Wrangler Access simulation, mounted deep links, streaming, origin isolation, API precedence, and missing asset state');
} finally {
  await browser?.close();
  if (child) {
    child.kill();
    const [code, signal] = await closed;
    console.log('Wrangler process exit', {code, signal});
  }
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await rm(temp, {recursive: true, force: true});
}
