import test from 'node:test';
import assert from 'node:assert/strict';
import {ArtifactError, listArtifacts} from '../apps/web/src/artifact-api.ts';

globalThis.location ??= new URL('http://localhost');

test('artifact search sends search_type and only uses semantic for a nonempty query', async () => {
  const requests = [];
  const reply = search_type => ({items: [], nextOffset: null, search_type, incomplete: false});
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    assert.equal(url.pathname, '/api/chat/artifacts');
    assert.equal(init.method, 'GET');
    const params = Object.fromEntries(url.searchParams);
    requests.push(params);
    return Response.json(reply(params.search_type));
  };
  assert.deepEqual(await listArtifacts('plan.md'), reply('exact_text'));
  assert.deepEqual(await listArtifacts('  Ocean  ', 20, undefined, 'semantic'), reply('semantic'));
  assert.deepEqual(await listArtifacts('   ', 0, undefined, 'semantic'), reply('exact_text'));
  assert.deepEqual(await listArtifacts('notes.md', 4, undefined, 'semantic'), reply('semantic'));
  assert.deepEqual(requests, [
    {q: 'plan', offset: '0', search_type: 'exact_text'},
    {q: 'Ocean', offset: '20', search_type: 'semantic'},
    {q: '', offset: '0', search_type: 'exact_text'},
    {q: 'notes', offset: '4', search_type: 'semantic'},
  ]);
  assert.equal(requests.some(request => request.q === '' && request.search_type === 'semantic'), false);
  assert.deepEqual(await listArtifacts('ocean', 40, undefined, 'semantic').then(() => requests.at(-1)),
    {q: 'ocean', offset: '40', search_type: 'semantic'});
});

test('a semantic list failure keeps its status for the caller', async () => {
  globalThis.fetch = async () => Response.json({error: 'semantic_search_unavailable'}, {status: 503});
  await assert.rejects(() => listArtifacts('ocean', 0, undefined, 'semantic'),
    error => error instanceof ArtifactError && error.status === 503 && error.detail === 'semantic_search_unavailable');
});

test('semantic and exact results must name the requested mode', async () => {
  globalThis.fetch = async () => Response.json({items: [], nextOffset: null, incomplete: false});
  await assert.rejects(() => listArtifacts('ocean', 0, undefined, 'semantic'),
    error => error instanceof ArtifactError && error.status === 502 && error.detail === 'search_type_mismatch');
  await assert.rejects(() => listArtifacts('ocean'),
    error => error instanceof ArtifactError && error.status === 502 && error.detail === 'search_type_mismatch');
  globalThis.fetch = async () => Response.json({items: [], nextOffset: null, search_type: 'exact_text', incomplete: false});
  await assert.rejects(() => listArtifacts('ocean', 0, undefined, 'semantic'),
    error => error instanceof ArtifactError && error.status === 502 && error.detail === 'search_type_mismatch');
  assert.deepEqual(await listArtifacts('ocean'),
    {items: [], nextOffset: null, search_type: 'exact_text', incomplete: false});
  globalThis.fetch = async () => Response.json({items: [], nextOffset: null, search_type: 'semantic', incomplete: false});
  await assert.rejects(() => listArtifacts('ocean'),
    error => error instanceof ArtifactError && error.status === 502 && error.detail === 'search_type_mismatch');
  assert.deepEqual(await listArtifacts('ocean', 0, undefined, 'semantic'),
    {items: [], nextOffset: null, search_type: 'semantic', incomplete: false});
});
