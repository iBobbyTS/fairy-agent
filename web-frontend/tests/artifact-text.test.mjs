import test from 'node:test';
import assert from 'node:assert/strict';
import {fileBytes, fileText} from '../apps/web/src/artifact-text.ts';
import {ArtifactError} from '../apps/web/src/artifact-api.ts';
import {encodeText, maxTextBytes} from '../apps/web/src/text-files.ts';

// The address of the page whose files are read, which the artifact calls resolve against.
globalThis.location ??= new URL('http://localhost');

function record(id, target = {}) {
  return {kind: 'file', id, revisionId: id, title: 'notes.txt', mediaType: 'text/plain', bytes: 4,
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
const json = value => new Response(JSON.stringify(value), {status: 200, headers: {'content-type': 'application/json'}});
const bytesResponse = (bytes, status = 200) => new Response(bytes, {status});

test('a text file keeps its encoding, byte order mark and line ends to write them back', async () => {
  const original = encodeText('a\r\nb\r\n', 'utf-16le', true);
  service(url => url.endsWith('/content') ? bytesResponse(original) : undefined);
  const value = await fileText.load({id: 'f1', file: record('f1', {title: 'wide.txt', bytes: original.length})});
  assert.equal(value.text, 'a\nb\n');
  assert.equal(value.encoding, 'utf-16le');
  assert.equal(value.bom, true);
  assert.equal(value.ends, '\r\n');
  assert.deepEqual(fileBytes(value, value.text), original);
});

test('Markdown reads without its byte order mark and writes it back after its line ends', async () => {
  const original = Buffer.from('\ufeff# Hi\r\n\r\nBody\r\n', 'utf8');
  service(url => url.endsWith('/content') ? bytesResponse(original) : undefined);
  const value = await fileText.load({id: 'm1', file: record('m1', {title: 'notes.md', mediaType: 'text/markdown', bytes: original.length})});
  assert.equal(value.text, '# Hi\n\nBody\n');
  assert.equal(value.bom, true);
  assert.equal(value.ends, '\r\n');
  assert.deepEqual(Buffer.from(fileBytes(value, '# Bye\n\nBody\n')), Buffer.from('\ufeff# Bye\r\n\r\nBody\r\n', 'utf8'));
});

test('a partial read is refused and never saved', async () => {
  const bytes = new Uint8Array(maxTextBytes).fill(65);
  const requests = service((url, init) => {
    assert.equal(init.headers?.range, 'bytes=0-' + (maxTextBytes - 1));
    return bytesResponse(bytes, 206);
  });
  await assert.rejects(() => fileText.load({id: 'big', file: record('big', {bytes: maxTextBytes + 1})}),
    error => error instanceof ArtifactError && error.status === 422);
  assert.equal(requests.length, 1);
  assert.ok(requests.every(([url, method]) => method === 'GET'));
});

test('a file with no stated size is kept to the limit too', async () => {
  const bytes = new Uint8Array(maxTextBytes + 1).fill(65);
  service(() => bytesResponse(bytes));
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
  service(() => bytesResponse(new Uint8Array([65, 0, 66, 67])));
  await assert.rejects(() => fileText.load({id: 'bin', file: record('bin', {bytes: 4})}),
    error => error instanceof ArtifactError && error.status === 422);
});
