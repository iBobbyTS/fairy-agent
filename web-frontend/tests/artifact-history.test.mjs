import test from 'node:test';
import assert from 'node:assert/strict';
import {compareSaves, documentText, fileText} from '../apps/web/src/artifact-text.ts';
import {leavesWithSave} from '../apps/web/src/artifact-api.ts';
import {createPortalUpstreams, portalApi} from '../services/gateway/src/portal-upstreams.ts';

const id = crypto.randomUUID();
const versionId = crypto.randomUUID();
const middle = crypto.randomUUID();
const last = crypto.randomUUID();
const path = '/api/chat/artifacts/' + id;
const point = {revisionId: middle, versionId, title: 'Before', createdBy: 'user', createdAt: 1000, startedAt: 1000, saveCount: 1};
const first = {...point, revisionId: versionId, title: 'First', createdAt: 500, startedAt: 500};
const group = {...point, restoredFrom: null, startedAt: first.createdAt, revisionId: last, title: 'Final', createdAt: 5000, saveCount: 3};
const document = {kind: 'document', id, title: group.title, markdown: 'Final text', versionId, revisionId: last};

test('history expands a version through the portal without changing a pinned revision address', async t => {
  const forwarded = [];
  const binding = {fetch: async target => {
    forwarded.push(target.pathname + target.search);
    if (target.pathname === path) return Response.json({...document, revisionId: middle, title: point.title, markdown: 'Pinned'});
    if (target.search) return Response.json({items: [{...group, startedAt: group.createdAt, saveCount: 1}, point, first]});
    return Response.json({items: [{...point, revisionId: 'restored', versionId: 'restore', restoredFrom: middle}, group]});
  }};
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(input, 'https://agent.example.test');
    const upstreams = createPortalUpstreams({APP_HOST: url.hostname, NAS_CHAT: binding}, url, false);
    return portalApi(new Request(url, init), url, upstreams);
  });
  const [restored, summary] = await documentText.versions({id});
  assert.equal(restored.restoredFrom, middle);
  assert.deepEqual(summary, {revisionId: last, versionId, title: 'Final', maker: 'user', at: 5000,
    startedAt: 500, saveCount: 3, restoredFrom: null});
  const pinned = await documentText.load({id}, middle);
  assert.equal(pinned.text, 'Pinned');
  assert.equal(pinned.revisionId, middle);
  assert.equal(pinned.versionId, versionId);
  const points = await documentText.versions({id}, pinned.versionId);
  assert.deepEqual(points.map(entry => [entry.versionId, entry.revisionId]),
    [[versionId, last], [versionId, middle], [versionId, versionId]]);
  assert.deepEqual(forwarded, [path + '/revisions', path + '?revisionId=' + middle, path + '/revisions?versionId=' + versionId]);
});

test('create, replay, explicit save and restore send distinct metadata and keep the exact receipt', async t => {
  const editSessionId = crypto.randomUUID();
  const auto = {editSessionId, operationId: crypto.randomUUID(), saveKind: 'auto'};
  const explicit = {editSessionId, operationId: crypto.randomUUID(), saveKind: 'explicit'};
  const restoreId = crypto.randomUUID();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.method, JSON.parse(init.body)]);
    if (calls.length === 1) throw new TypeError('Lost receipt');
    if (calls.length === 2) return Response.json({...document, changed: true, replayed: true});
    if (calls.length === 3) return Response.json({...document, changed: false, concurrentHuman: true});
    return Response.json({...document, revisionId: 'new', versionId: 'restore', changed: true, markdown: 'Pinned'});
  });
  await assert.rejects(documentText.create('Final', 'Final text', auto), /Lost receipt/);
  const created = await documentText.create('Final', 'Final text', auto);
  assert.equal(created.replayed, true);
  const saved = await documentText.save(created, created.title, created.text, explicit);
  assert.equal(saved.changed, false);
  assert.equal(saved.concurrentHuman, true);
  assert.equal(saved.versionId, versionId);
  const restored = await documentText.restore(saved, middle, restoreId);
  assert.equal(restored.revisionId, 'new');
  assert.equal(restored.versionId, 'restore');
  assert.equal(restored.text, 'Pinned');
  const create = ['/api/chat/artifacts', 'POST', {title: 'Final', markdown: 'Final text', ...auto}];
  assert.deepEqual(calls, [create, create,
    [path, 'PATCH', {baseRevisionId: last, title: 'Final', markdown: 'Final text', ...explicit}],
    [path + '/restore', 'POST', {baseRevisionId: last, revisionId: middle, operationId: restoreId}],
  ]);
});

test('the leave warning includes the UTF-8 size of the save metadata at the keepalive boundary', async t => {
  const save = {editSessionId: crypto.randomUUID(), operationId: crypto.randomUUID(), saveKind: 'explicit'};
  const title = '计划';
  const overhead = Buffer.byteLength(JSON.stringify({baseRevisionId: last, title, markdown: '', ...save}));
  const fits = 'x'.repeat(60 * 1024 - overhead);
  const keepalive = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    keepalive.push(!!init.keepalive);
    return Response.json(document);
  });
  for (const markdown of [fits, fits + 'x']) {
    await documentText.save(document, title, markdown, save);
    assert.equal(leavesWithSave(title, markdown), keepalive.at(-1));
  }
  assert.deepEqual(keepalive, [true, false]);
});

test('a comparison reads both exact bodies, including changes of title alone', async t => {
  const urls = [];
  let body = 'Same\nAfter';
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return Response.json(url.endsWith(middle)
      ? {...document, revisionId: middle, title: point.title, markdown: 'Same\nBefore'}
      : {...document, markdown: body});
  });
  const comparison = await compareSaves({id}, point, group);
  assert.deepEqual(urls, [path + '?revisionId=' + middle, path + '?revisionId=' + last]);
  assert.deepEqual(comparison.changes.filter(c => c.removed).map(c => c.value), ['Before']);
  assert.deepEqual(comparison.changes.filter(c => c.added).map(c => c.value), ['After']);
  body = 'Same\nBefore';
  const renamed = await compareSaves({id}, point, group);
  assert.deepEqual(renamed.changes, []);
  assert.deepEqual([renamed.before.title, renamed.after.title], ['Before', 'Final']);
});

test('ordinary file history retains the endpoint, names, authors, times and ordinals', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/chat/resources/' + id + '/revisions');
    return Response.json({files: [{id: last, resourceId: id, revisionId: last, previewKind: 'text', name: 'file.md', versionAt: 5000, createdBy: 'chat'},
      {id: middle, resourceId: id, revisionId: middle, previewKind: 'text', name: 'old.md', versionAt: 1000, createdBy: 'user'}]});
  });
  assert.deepEqual(await fileText.versions({id}), [
    {revisionId: last, title: 'file.md', ordinal: 2, at: 5000, maker: 'chat'},
    {revisionId: middle, title: 'old.md', ordinal: 1, at: 1000, maker: 'user'},
  ]);
});
