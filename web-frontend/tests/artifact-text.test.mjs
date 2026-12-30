import test from 'node:test';
import assert from 'node:assert/strict';
import {fileBytes, fileText} from '../apps/web/src/artifact-text.ts';
import {ArtifactError, loadArtifact, listFileVersions, saveFileVersion, uploadFile} from '../apps/web/src/artifact-api.ts';
import {encodeText, maxTextBytes} from '../apps/web/src/text-files.ts';

// The address of the page whose files are read, which the artifact calls resolve against.
globalThis.location ??= new URL('http://localhost');

function record(id, target = {}) {
  return {kind: 'file', id, resourceId: 'resource-' + id, revisionId: id, previewKind: 'text', name: 'notes.txt', title: 'notes.txt', mediaType: 'text/plain', bytes: 4,
    downloadUrl: '/api/chat/artifacts/' + id + '/content', ...target};
}
function service(routes) {
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    requests.push([url, init.method ?? 'GET', init.headers]);
    const response = routes(url, init, requests.length);
    if (response === undefined) throw Error('Unexpected request: ' + url);
    return response;
  };
  return requests;
}
const json = (value, status = 200) => new Response(JSON.stringify(value), {status, headers: {'content-type': 'application/json'}});
function singleRevision(content) {
  return service((url, init) => {
    const history = /^\/api\/chat\/resources\/resource-([^/]+)\/revisions$/.exec(url);
    return history ? json({files: [record(history[1])]}) : content(url, init);
  });
}
const bytesResponse = (bytes, status = 200) => new Response(bytes, {status});

test('missing or invalid file identity and preview declarations are not inferred', async () => {
  const valid = record('r1');
  for (const field of ['revisionId', 'resourceId', 'previewKind']) {
    for (const value of [undefined, '', null]) {
      const file = {...valid, [field]: value};
      service(() => json(file));
      await assert.rejects(loadArtifact('r1'), /invalid_file_record/);
      service(() => json({files: [file]}));
      await assert.rejects(listFileVersions(valid.resourceId), /invalid_file_record/);
    }
  }
  service(() => json({...valid, previewKind: 'docx'}));
  await assert.rejects(loadArtifact('r1'), /invalid_file_record/);
  service(() => json({...valid, previewKind: 'unknown'}));
  assert.equal((await loadArtifact('r1')).previewKind, 'unknown');
});

test('upload and replacement reject receipts without a resource and revision', async t => {
  const original = globalThis.XMLHttpRequest;
  t.after(() => { if (original) globalThis.XMLHttpRequest = original; else delete globalThis.XMLHttpRequest; });
  for (const field of ['resourceId', 'revisionId']) {
    const receipt = {...record('r1'), [field]: undefined};
    globalThis.XMLHttpRequest = class {
      upload = {}; status = 201; response = receipt; open() {} send() { this.onload(); }
    };
    await assert.rejects(uploadFile(new File(['text'], receipt.name)), /invalid_upload_receipt/);
    service(() => json(receipt, 201));
    await assert.rejects(saveFileVersion(receipt.name, 'previous', 'text'), /invalid_upload_receipt/);
  }
});

test('a text file keeps its encoding, byte order mark and line ends to write them back', async () => {
  const original = encodeText('a\r\nb\r\n', 'utf-16le', true);
  singleRevision(url => url.endsWith('/content') ? bytesResponse(original) : undefined);
  const value = await fileText.load({id: 'f1', file: record('f1', {title: 'wide.txt', bytes: original.length})});
  assert.equal(value.text, 'a\nb\n');
  assert.equal(value.encoding, 'utf-16le');
  assert.equal(value.bom, true);
  assert.equal(value.ends, '\r\n');
  assert.deepEqual(fileBytes(value, value.text), original);
});

test('Markdown reads without its byte order mark and writes it back after its line ends', async () => {
  const original = Buffer.from('\ufeff# Hi\r\n\r\nBody\r\n', 'utf8');
  singleRevision(url => url.endsWith('/content') ? bytesResponse(original) : undefined);
  const value = await fileText.load({id: 'm1', file: record('m1', {title: 'notes.md', mediaType: 'text/markdown', bytes: original.length})});
  assert.equal(value.text, '# Hi\n\nBody\n');
  assert.equal(value.bom, true);
  assert.equal(value.ends, '\r\n');
  assert.deepEqual(Buffer.from(fileBytes(value, '# Bye\n\nBody\n')), Buffer.from('\ufeff# Bye\r\n\r\nBody\r\n', 'utf8'));
});

test('a partial read is refused and never saved', async () => {
  const bytes = new Uint8Array(maxTextBytes).fill(65);
  const requests = singleRevision((url, init) => {
    assert.equal(init.headers?.range, 'bytes=0-' + (maxTextBytes - 1));
    return bytesResponse(bytes, 206);
  });
  await assert.rejects(() => fileText.load({id: 'big', file: record('big', {bytes: maxTextBytes + 1})}),
    error => error instanceof ArtifactError && error.status === 422);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(([url, method]) => method === 'GET'));
});

test('a file with no stated size is kept to the limit too', async () => {
  const bytes = new Uint8Array(maxTextBytes + 1).fill(65);
  singleRevision(() => bytesResponse(bytes));
  await assert.rejects(() => fileText.load({id: 'unstated', file: record('unstated', {bytes: undefined})}),
    error => error instanceof ArtifactError && error.status === 422);
});

test('a latest version over the limit is refused when an older version was opened', async () => {
  const old = record('old', {resourceId: 'resource-1', revisionId: 'old', bytes: 4});
  const big = record('new', {resourceId: 'resource-1', revisionId: 'new', bytes: maxTextBytes + 1,
    downloadUrl: '/api/chat/resource-revisions/new/content'});
  const requests = service(url => {
    if (url === '/api/chat/resources/resource-1/revisions') return json({files: [big, old]});
    if (url === '/api/chat/artifacts/new') return json(big);
    if (url === '/api/chat/resource-revisions/new/content') return bytesResponse(new Uint8Array(maxTextBytes).fill(65), 206);
    return undefined;
  });
  await assert.rejects(() => fileText.load({id: 'old', file: old}), 'The latest version must be read whole before it is edited.');
  assert.deepEqual(requests.map(([url]) => url), ['/api/chat/resources/resource-1/revisions', '/api/chat/artifacts/new',
    '/api/chat/resource-revisions/new/content']);
});

test('a historical version over the limit is refused when restoring it', async () => {
  const big = record('old-version', {resourceId: 'resource-1', revisionId: 'old-version', bytes: maxTextBytes + 1,
    downloadUrl: '/api/chat/resource-revisions/old-version/content'});
  const requests = service(url => {
    if (url === '/api/chat/artifacts/old-version') return json(big);
    if (url === '/api/chat/resource-revisions/old-version/content') return bytesResponse(new Uint8Array(maxTextBytes).fill(65), 206);
    return undefined;
  });
  const current = {id: 'resource-1', revisionId: 'current', title: 'notes.txt', text: 'cur', encoding: 'utf-8', bom: false, ends: '\n'};
  await assert.rejects(() => fileText.restore(current, 'old-version'), 'A partial version must not be restored.');
  assert.ok(requests.every(([, method]) => method === 'GET'));
  assert.ok(!requests.some(([url]) => url.startsWith('/api/chat/files')));
});

test('bytes that are not text are refused even when their name says text', async () => {
  singleRevision(() => bytesResponse(new Uint8Array([65, 0, 66, 67])));
  await assert.rejects(() => fileText.load({id: 'bin', file: record('bin', {bytes: 4})}),
    error => error instanceof ArtifactError && error.status === 422);
});

test('an ordinary file advances from its 201 receipt when a follow-up read is unavailable', async () => {
  const name = '计划 & notes #1 %.txt';
  const first = {id: 'resource-1', revisionId: 'r1', title: name, text: '上一稿\n',
    encoding: 'utf-16le', bom: true, ends: '\r\n'};
  const firstBody = fileBytes(first, '改好了\n');
  const secondBody = fileBytes(first, '再改一次\n');
  const uploads = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    if (init.method !== 'POST') throw new TypeError('A saved version should not be read back.');
    assert.equal(url.pathname, '/api/chat/files');
    assert.equal(url.searchParams.get('name'), name);
    assert.equal(url.hash, '');
    assert.equal(init.headers['content-type'], 'text/plain;charset=utf-8');
    const sent = new Uint8Array(await init.body.arrayBuffer());
    uploads.push([url.searchParams.get('replace'), Buffer.from(sent)]);
    if (uploads.length === 1) {
      assert.deepEqual(uploads[0][1], Buffer.from(firstBody));
      return json({id: 'r2', name, bytes: sent.length, mediaType: 'text/plain', resourceId: 'resource-1',
        revisionId: 'r2'}, 201);
    }
    assert.deepEqual(uploads[1][1], Buffer.from(secondBody));
    return json({id: 'r3', name, bytes: sent.length, mediaType: 'text/plain', resourceId: 'resource-1',
      revisionId: 'r3'}, 201);
  };
  const saved = await fileText.save(first, name, '改好了\n');
  assert.equal(saved.id, 'resource-1');
  assert.equal(saved.revisionId, 'r2');
  assert.equal(saved.title, name);
  assert.equal(saved.text, '改好了\n');
  assert.equal(saved.bytes, firstBody.length);
  assert.equal(saved.encoding, 'utf-16le');
  assert.equal(saved.bom, true);
  assert.equal(saved.ends, '\r\n');
  assert.equal(saved.project, undefined);
  assert.equal(typeof saved.savedAt, 'number');
  const next = await fileText.save(saved, name, '再改一次\n');
  assert.equal(next.id, 'resource-1');
  assert.equal(next.revisionId, 'r3');
  assert.equal(next.title, name);
  assert.equal(next.text, '再改一次\n');
  assert.equal(next.encoding, 'utf-16le');
  assert.equal(next.bom, true);
  assert.equal(next.ends, '\r\n');
  assert.deepEqual(uploads.map(([replace]) => replace), ['r1', 'r2']);
});

test('a project source stays in its project and advances its base without a follow-up read', async () => {
  const name = '源 source & #2.txt';
  const project = 'project-1';
  const first = {id: 'resource-source', revisionId: 'p1', title: name, text: '旧稿\n', project,
    encoding: 'utf-8', bom: false, ends: '\n'};
  const uploads = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    if (init.method !== 'POST') throw new TypeError('connection reset');
    assert.equal(url.pathname, '/api/chat/collections/project-1/sources');
    assert.equal(url.searchParams.get('name'), name);
    assert.equal(url.hash, '');
    const sent = new Uint8Array(await init.body.arrayBuffer());
    const replace = url.searchParams.get('replace');
    uploads.push([replace, Buffer.from(sent)]);
    const id = replace === 'p1' ? 'p2' : 'p3';
    return json({id, name, bytes: sent.length, mediaType: 'text/plain', resourceId: 'resource-source',
      revisionId: id, indexed: false}, 201);
  };
  const saved = await fileText.save(first, name, '新内容\n');
  assert.equal(saved.id, 'resource-source');
  assert.equal(saved.revisionId, 'p2');
  assert.equal(saved.title, name);
  assert.equal(saved.text, '新内容\n');
  assert.equal(saved.project, project);
  assert.equal(saved.encoding, 'utf-8');
  assert.equal(saved.bom, false);
  assert.equal(saved.ends, '\n');
  const next = await fileText.save(saved, name, '又改了\n');
  assert.equal(next.id, 'resource-source');
  assert.equal(next.revisionId, 'p3');
  assert.equal(next.title, name);
  assert.equal(next.project, project);
  assert.equal(next.text, '又改了\n');
  assert.deepEqual(uploads.map(([replace]) => replace), ['p1', 'p2']);
  assert.deepEqual(uploads.map(([, body]) => body.toString('utf8')), ['新内容\n', '又改了\n']);
});

test('a newer or malformed follow-up record cannot move the next save past the version its upload wrote', async () => {
  for (const [label, reply] of [
    ['newer', {kind: 'file', id: 'r3', revisionId: 'r3', resourceId: 'resource-1', title: 'newer name',
      mediaType: 'text/plain', bytes: 99, downloadUrl: '/api/chat/resource-revisions/r3/content'}],
    ['malformed', {kind: 'file'}],
  ]) {
    const uploads = [];
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input), 'http://localhost');
      if (init.method === 'GET') {
        assert.equal(url.pathname, '/api/chat/artifacts/r2', label);
        return json(reply);
      }
      const replace = url.searchParams.get('replace');
      uploads.push(replace);
      const id = uploads.length === 1 ? 'r2' : 'r3';
      return json({id, name: 'notes.txt', bytes: 4, mediaType: 'text/plain', resourceId: 'resource-1',
        revisionId: id}, 201);
    };
    const current = {id: 'resource-1', revisionId: 'r1', title: 'notes.txt', text: 'old\n',
      encoding: 'utf-8', bom: false, ends: '\n'};
    const first = await fileText.save(current, 'notes.txt', 'one\n');
    assert.equal(first.revisionId, 'r2', label);
    assert.equal(first.title, 'notes.txt', label);
    const second = await fileText.save(first, 'notes.txt', 'two\n');
    assert.deepEqual(uploads, ['r1', 'r2'], label);
    assert.equal(second.revisionId, 'r3', label);
  }
});

test('a concurrent replacement still fails with 409 after the receipt advances the base', async () => {
  const name = 'notes.txt';
  const current = {id: 'resource-1', revisionId: 'r1', title: name, text: 'base\n',
    encoding: 'utf-8', bom: false, ends: '\n'};
  const uploads = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    if (init.method !== 'POST') throw new TypeError('A saved version should not be read back.');
    assert.equal(url.pathname, '/api/chat/files');
    const replace = url.searchParams.get('replace');
    uploads.push(replace);
    if (replace === 'r1') {
      return json({id: 'r2', name, bytes: 5, mediaType: 'text/plain', resourceId: 'resource-1',
        revisionId: 'r2'}, 201);
    }
    assert.equal(replace, 'r2');
    return json({error: 'The file was replaced by a newer version.'}, 409);
  };
  const saved = await fileText.save(current, name, 'one\n');
  assert.equal(saved.revisionId, 'r2');
  await assert.rejects(() => fileText.save(saved, name, 'lost\n'),
    error => error instanceof ArtifactError && error.status === 409 &&
      error.detail === 'The file was replaced by a newer version.');
  assert.deepEqual(uploads, ['r1', 'r2']);
});
